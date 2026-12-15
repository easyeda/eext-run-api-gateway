/**
 * eda_pcb（§4.8）：显式坐标布局 / 走线 / 覆铜 / 叠层 / 删除 / 导入变更；自动布线默认 optimization 1，0 导线自动降级重试。
 *
 * v3.2 降级（§9.8）：commandGroup / getStackup / wizard 类接口探测失败返回 UNSUPPORTED_IN_VERSION；
 * startAutoRouting 版本表标 ⚠️，运行时探测，不按版本号硬判断。
 */
import type { ToolCtx } from './tool-kit';
import { openDocumentByUuid, handle as projectHandle } from './project';
import { callMethod, currentDocument, DOC_TYPE_PCB, findDesignatorAttribute, finiteNumber, has, normalizePoints, ok, optionalArg, poll, polygonSource, requireArg, requireDocType, sleep, ToolError, withCommandGroup } from './tool-kit';

async function requirePcb(ctx: ToolCtx): Promise<any> {
	return await requireDocType(ctx.eda, DOC_TYPE_PCB, 'PCB');
}

/** 板框图元 ID（layer 11）：get_snapshot 暴露，delete_primitives / set_outline 可据此核对 */
async function outlineIds(eda: any): Promise<string[]> {
	try {
		const outlines = await eda.pcb_PrimitivePolyline.getAll('', 11);
		return (Array.isArray(outlines) ? outlines : []).map(pickId).filter(Boolean);
	}
	catch {
		return [];
	}
}

/** 某类图元数量；API 不可用时返回 null（不把“数不出来”当成 0） */
async function countPrimitiveIds(eda: any, path: string, method = 'getAllPrimitiveId'): Promise<number | null> {
	try {
		if (!has(eda, path, method)) {
			return null;
		}
		const ids = await (eda as any)[path][method]();
		return Array.isArray(ids) ? ids.length : null;
	}
	catch {
		return null;
	}
}

/** 布局 / 删除后重建覆铜，避免 DRC 出现大面积假违规 */
async function rebuildCopper(eda: any, warnings: string[]): Promise<boolean> {
	if (!has(eda, 'pcb_PrimitivePour', 'rebuildAllCopperRegions')) {
		warnings.push('this version lacks the copper-rebuild API — rebuild copper in EDA before running DRC, otherwise DRC floods with false violations');
		return false;
	}
	try {
		await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
		return true;
	}
	catch (error) {
		warnings.push(`copper rebuild failed: ${String((error as any)?.message || error)}; rebuild copper in EDA before running DRC`);
		return false;
	}
}

/** 板框点集：返回已激活 PCB 的板框源数组（空数组 = 没有板框） */
async function outlineSources(eda: any): Promise<any[]> {
	try {
		const outlines = await eda.pcb_PrimitivePolyline.getAll('', 11);
		const sources: any[] = [];
		for (const outline of Array.isArray(outlines) ? outlines : []) {
			try {
				const polygon = typeof outline.getState_Polygon === 'function' ? await outline.getState_Polygon() : outline.polygon;
				const source = polygon?.getSource ? polygon.getSource() : polygon?.source ?? polygon;
				if (Array.isArray(source)) {
					sources.push(source);
				}
			}
			catch { /* 单个板框读取失败不影响其它 */ }
		}
		return sources;
	}
	catch {
		return [];
	}
}

/** 板框 BBox（数值点集 [x0,y0,'L',…] / ['R',x,y,w,h,…] 混合格式的宽松解析） */
function outlineBounds(sources: any[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
	const numbers = (source: any[]): number[] => source.filter(item => typeof item === 'number') as number[];
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const source of sources) {
		const nums = numbers(source);
		for (let i = 0; i + 1 < nums.length; i += 2) {
			minX = Math.min(minX, nums[i]);
			maxX = Math.max(maxX, nums[i]);
			minY = Math.min(minY, nums[i + 1]);
			maxY = Math.max(maxY, nums[i + 1]);
		}
	}
	return Number.isFinite(minX) ? { minX, minY, maxX, maxY } : null;
}

/** designator → primitiveId 解析：缺失 / 重复直接报错（§4.8 delete / move） */
async function resolveComponents(eda: any): Promise<any[]> {
	const components = await eda.pcb_PrimitiveComponent.getAll();
	return Array.isArray(components) ? components : [];
}

function pickDesignator(component: any): string {
	try {
		const direct = component?.designator ?? component?.Designator;
		if (direct) {
			return String(direct);
		}
		if (typeof component?.getState_Designator === 'function') {
			return String(component.getState_Designator() ?? '');
		}
	}
	catch { /* ignore */ }
	return '';
}

function pickId(component: any): string {
	const direct = component?.primitiveId ?? component?.id ?? component?.uuid;
	if (direct) {
		return String(direct);
	}
	try {
		if (typeof component?.getState_PrimitiveId === 'function') {
			return String(component.getState_PrimitiveId() ?? '');
		}
	}
	catch { /* ignore */ }
	return '';
}

/** 图元对象 → 普通对象：收集 getState_*，并补 primitiveId / designator 小写别名（Agent 删除 / 移动时要据此指定目标） */
function plainComponent(component: any): Record<string, any> {
	const state: Record<string, any> = {};
	const proto = Object.getPrototypeOf(component) || {};
	for (const name of Object.getOwnPropertyNames(proto)) {
		if (!name.startsWith('getState_') || typeof component[name] !== 'function') {
			continue;
		}
		try {
			state[name.slice(9)] = component[name]();
		}
		catch { /* 状态读取失败的字段跳过，不影响其它字段 */ }
	}
	state.primitiveId = state.primitiveId ?? state.PrimitiveId ?? (pickId(component) || null);
	state.designator = state.designator ?? state.Designator ?? (pickDesignator(component) || null);
	return state;
}

async function resolveByDesignators(eda: any, designators: string[]): Promise<string[]> {
	const components = await resolveComponents(eda);
	const ids: string[] = [];
	for (const designator of designators) {
		const matched = components.filter(component => pickDesignator(component) === designator);
		if (matched.length === 0) {
			throw new ToolError('DESIGNATOR_NOT_FOUND', `designator ${designator} not found on the PCB (use eda_pcb get_snapshot to list designators)`);
		}
		if (matched.length > 1) {
			throw new ToolError('DESIGNATOR_AMBIGUOUS', `designator ${designator} occurs ${matched.length} times; specify by primitiveId`);
		}
		const id = pickId(matched[0]);
		if (!id) {
			throw new ToolError('DESIGNATOR_NOT_FOUND', `designator ${designator} has no primitiveId`);
		}
		ids.push(id);
	}
	return ids;
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args, host } = ctx;
	const action = String(args.action || '');
	switch (action) {
		case 'get_snapshot': {
			await requirePcb(ctx);
			const warnings: string[] = [];
			const components = (await resolveComponents(eda)).map(plainComponent);
			const outlines = await outlineSources(eda);
			const ids = await outlineIds(eda);
			const counts: Record<string, number> = {};
			for (const [label, path, method] of [['pours', 'pcb_PrimitivePour', 'getAllPrimitiveId'], ['fills', 'pcb_PrimitiveFill', 'getAllPrimitiveId'], ['tracks', 'pcb_PrimitiveLine', 'getAllPrimitiveId'], ['vias', 'pcb_PrimitiveVia', 'getAllPrimitiveId']] as const) {
				try {
					const ids = await (eda as any)[path][method]();
					counts[label] = Array.isArray(ids) ? ids.length : 0;
				}
				catch {
					warnings.push(`failed to count ${label} (this version may lack that primitive class)`);
				}
			}
			return ok(action, { components: components.slice(0, 200), componentTotal: components.length, outlines, outlineIds: ids, outlineCount: ids.length, counts }, warnings);
		}
		case 'set_outline': {
			await requirePcb(ctx);
			const lineWidth = optionalArg(args, 'lineWidth', 10);
			const replaceExisting = optionalArg(args, 'replaceExisting', false);
			let source: any[];
			if (args.shape === 'rect') {
				const rect = args.rect || {};
				const width = finiteNumber(rect.width, 'rect.width');
				const height = finiteNumber(rect.height, 'rect.height');
				if (width <= 0 || height <= 0) {
					throw new ToolError('INVALID_PARAM', 'rect.width / rect.height must be > 0');
				}
				// PCB 板框矩形 (x, y) 是左上角，板坐标 Y 向上，下边是 y - height（§4.8 坑点）
				const x = finiteNumber(rect.x, 'rect.x');
				const y = finiteNumber(rect.y, 'rect.y');
				const corner = finiteNumber(optionalArg(rect, 'cornerRadius', 0), 'rect.cornerRadius');
				source = ['R', x, y, width, height, 0, corner];
			}
			else {
				const points = normalizePoints(args.points, 'points', 3);
				source = polygonSource(points);
			}
			const existing = await eda.pcb_PrimitivePolyline.getAll('', 11);
			const existingIds: string[] = (Array.isArray(existing) ? existing : []).map(pickId).filter(Boolean);
			if (existingIds.length > 0 && !replaceExisting) {
				throw new ToolError('OUTLINE_EXISTS', 'a board outline already exists; pass replaceExisting: true to delete it and recreate');
			}
			const polygon = await callMethod(eda, 'pcb_MathPolygon', 'createPolygon', [source]);
			let partial = false;
			const warnings: string[] = [];
			const createNew = async () => {
				await callMethod(eda, 'pcb_PrimitivePolyline', 'create', ['', 11, polygon, lineWidth, false]);
			};
			if (existingIds.length > 0) {
				try {
					await withCommandGroup(eda, async () => {
						for (const id of existingIds) {
							await eda.pcb_PrimitivePolyline.delete(id);
						}
						await createNew();
					});
				}
				catch (error) {
					// v3.2 没有 commandGroup：按顺序执行，失败返回 partial
					partial = true;
					warnings.push(`error while replacing the old outline (v3.2 has no commandGroup; an intermediate state may remain): ${String((error as any)?.message || error)}`);
					try {
						for (const id of existingIds) {
							await eda.pcb_PrimitivePolyline.delete(id).catch(() => undefined);
						}
						await createNew();
					}
					catch (retryError) {
						throw new ToolError('OUTLINE_FAILED', `outline creation failed: ${String((retryError as any)?.message || retryError)}`);
					}
				}
			}
			else {
				try {
					await createNew();
				}
				catch (error) {
					throw new ToolError('OUTLINE_FAILED', `outline creation failed: ${String((error as any)?.message || error)} (verify the signature with eda_api({ className: 'PCB_PrimitivePolyline', methodName: 'create' }))`);
				}
			}
			// 板框外器件提示（不自动移动）
			const bounds = outlineBounds(await outlineSources(eda));
			let outside: string[] = [];
			if (bounds) {
				const components = await resolveComponents(eda);
				outside = components.map((component) => {
					let x = Number.NaN;
					let y = Number.NaN;
					try {
						if (typeof component?.getState_Location === 'function') {
							const loc = component.getState_Location();
							x = Number(loc?.x);
							y = Number(loc?.y);
						}
						else if (typeof component?.getState_X === 'function') {
							x = Number(component.getState_X());
							y = Number(component.getState_Y());
						}
					}
					catch { /* ignore */ }
					if (!Number.isFinite(x) || !Number.isFinite(y)) {
						return '';
					}
					return x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY ? pickDesignator(component) || pickId(component) : '';
				}).filter(Boolean);
				if (outside.length > 0) {
					warnings.push(`${outside.length} component(s) sit outside the board outline: ${outside.slice(0, 20).join(', ')}${outside.length > 20 ? ' …' : ''} (not moved automatically — use eda_pcb move_components)`);
				}
			}
			return ok(action, { created: true, replaced: existingIds.length > 0, deletedIds: existingIds, partial, polygonSource: source }, warnings);
		}
		case 'add_pour':
		case 'add_fill': {
			await requirePcb(ctx);
			const points = normalizePoints(args.points, 'points', 3);
			const polygon = await callMethod(eda, 'pcb_MathPolygon', 'createPolygon', [polygonSource(points)]);
			const warnings: string[] = [];
			if (action === 'add_pour') {
				const net = requireArg(args, 'net', action);
				const layer = finiteNumber(requireArg(args, 'layer', action), 'layer');
				const fillMethod = optionalArg(args, 'fillMethod', 'solid');
				const created = await callMethod(eda, 'pcb_PrimitivePour', 'create', [net, layer, polygon, fillMethod, optionalArg(args, 'preserveSilos', false), optionalArg(args, 'pourName', ''), optionalArg(args, 'priority', 0), optionalArg(args, 'lineWidth', 10)]);
				if (has(eda, 'pcb_PrimitivePour', 'rebuildAllCopperRegions')) {
					await eda.pcb_PrimitivePour.rebuildAllCopperRegions();
				}
				else {
					warnings.push('this version lacks the copper-rebuild API — rebuild copper in EDA before running DRC, otherwise DRC floods with false violations');
				}
				return ok(action, { created: true, net, layer, fillMethod, primitiveId: created?.primitiveId ?? created ?? null }, warnings);
			}
			const layer = finiteNumber(requireArg(args, 'layer', action), 'layer');
			const fillMode = optionalArg(args, 'fillMode', 'solid');
			const created = await callMethod(eda, 'pcb_PrimitiveFill', 'create', [layer, polygon, optionalArg(args, 'net', ''), fillMode, optionalArg(args, 'lineWidth', 10)]);
			return ok(action, { created: true, layer, fillMode, primitiveId: created?.primitiveId ?? created ?? null }, warnings);
		}
		case 'get_stackup': {
			await requirePcb(ctx);
			if (!has(eda, 'pcb_Layer', 'getStackup')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks pcb_Layer.getStackup (v4.1.93+)');
			}
			const stackup = await eda.pcb_Layer.getStackup();
			return ok(action, { stackup });
		}
		case 'set_layers': {
			await requirePcb(ctx);
			const count = finiteNumber(requireArg(args, 'count', action), 'count');
			if (!Number.isInteger(count) || count < 2 || count > 32 || count % 2 !== 0) {
				throw new ToolError('INVALID_PARAM', 'count must be an even number 2–32');
			}
			const warnings: string[] = [];
			await callMethod(eda, 'pcb_Layer', 'setTheNumberOfCopperLayers', [count]);
			// 等待工程就绪：v4.1.79+ waitForReady / getReadyState；更早版本固定延迟后回读
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				try {
					await eda.dmt_Project.waitForReady();
				}
				catch { /* 回读校验兜底 */ }
			}
			else {
				warnings.push('this EDA lacks dmt_Project.waitForReady; falling back to a 2s delay before reading back');
				await sleep(host, 2000);
			}
			const layers = await callMethod(eda, 'pcb_Layer', 'getAllLayers');
			const list = Array.isArray(layers) ? layers : [];
			const signal = list.filter(layer => layer?.type === 'SIGNAL' && Number(layer.layerStatus) === 1);
			return ok(action, { count, signalLayers: signal.length, layers: list }, warnings);
		}
		case 'set_stackup': {
			await requirePcb(ctx);
			// alpha 接口：运行时探测（4.1.128 类清单未见公开方法）
			if (!has(eda, 'pcb_Layer', 'overwriteCurrentPhysicalStackingConfiguration')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version exposes no public physical stackup setter (overwriteCurrentPhysicalStackingConfiguration is alpha and hidden on most builds); modifyLayer only changes name / type / color, not thickness or material');
			}
			const layers = Array.isArray(args.layers) ? args.layers : [];
			const backup = has(eda, 'pcb_Layer', 'getStackup') ? await eda.pcb_Layer.getStackup().catch(() => null) : null;
			await eda.pcb_Layer.overwriteCurrentPhysicalStackingConfiguration(layers);
			const verify = has(eda, 'pcb_Layer', 'getStackup') ? await eda.pcb_Layer.getStackup().catch(() => null) : null;
			return ok(action, { applied: layers.length, verify, backup });
		}
		case 'move_components': {
			await requirePcb(ctx);
			const items = Array.isArray(args.items) ? args.items : [];
			if (items.length === 0) {
				throw new ToolError('INVALID_PARAM', 'move_components requires an items array');
			}
			const allowOutsideBoard = optionalArg(args, 'allowOutsideBoard', false);
			const bounds = allowOutsideBoard ? null : outlineBounds(await outlineSources(eda));
			const warnings: string[] = [];
			const results: any[] = [];
			const apply = async () => {
				for (const item of items) {
					const designator = String(item.designator || '');
					const id = item.primitiveId ? String(item.primitiveId) : (await resolveByDesignators(eda, [designator]))[0];
					const patch: Record<string, any> = { x: finiteNumber(item.x, 'item.x'), y: finiteNumber(item.y, 'item.y') };
					if (item.rotation !== undefined) {
						patch.rotation = finiteNumber(item.rotation, 'item.rotation');
					}
					if (item.layer !== undefined) {
						patch.layer = finiteNumber(item.layer, 'item.layer');
					}
					await callMethod(eda, 'pcb_PrimitiveComponent', 'modify', [id, patch]);
					const verify = await eda.pcb_PrimitiveComponent.get(id);
					results.push({ id, designator, applied: patch });
					if (verify) {
						(results[results.length - 1] as any).verify = verify;
					}
				}
			};
			if (bounds && !allowOutsideBoard) {
				const targets = await resolveByDesignators(eda, items.map((item: any) => String(item.designator || '')).filter(Boolean));
				const components = await resolveComponents(eda);
				const offenders = components.filter((component) => {
					const id = pickId(component);
					return targets.includes(id);
				}).map((component) => {
					try {
						const id = pickId(component);
						const state = typeof component?.getState_Location === 'function' ? component.getState_Location() : null;
						const x = Number(state?.x ?? Number.NaN);
						const y = Number(state?.y ?? Number.NaN);
						if (!Number.isFinite(x) || !Number.isFinite(y)) {
							return '';
						}
						return x < bounds.minX || x > bounds.maxX || y < bounds.minY || y > bounds.maxY ? pickDesignator(component) || id : '';
					}
					catch {
						return '';
					}
				}).filter(Boolean);
				if (offenders.length > 0) {
					throw new ToolError('OUTSIDE_BOARD', `target coordinates are outside the board outline: ${offenders.join(', ')}; pass allowOutsideBoard: true to place outside anyway`);
				}
			}
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				// commandGroup 提交失败时尝试回退顺序执行（v3.2 / 提交接口差异）
				warnings.push(`commandGroup failed, falling back to sequential execution:${String((error as any)?.message || error)}`);
				results.length = 0;
				await apply();
				return { grouped: false, rolledBack: false, recoveredGroup: undefined };
			});
			const copperRebuilt = await rebuildCopper(eda, warnings);
			return ok(action, { moved: results.length, results, grouped: group.grouped, rolledBack: group.rolledBack, recoveredGroup: group.recoveredGroup ?? null, copperRebuilt }, warnings);
		}
		case 'route_tracks': {
			await requirePcb(ctx);
			const tracks = Array.isArray(args.tracks) ? args.tracks : [];
			if (tracks.length === 0) {
				throw new ToolError('INVALID_PARAM', 'route_tracks requires a tracks array');
			}
			const created: any[] = [];
			const warnings: string[] = [];
			const apply = async () => {
				for (const track of tracks) {
					const points = normalizePoints(track.points, 'track.points', 2);
					const layer = finiteNumber(requireArg(track, 'layer', 'route_tracks'), 'layer');
					const width = finiteNumber(track.width ?? 10, 'track.width');
					const polygon = await callMethod(eda, 'pcb_MathPolygon', 'createPolygon', [polygonSource(points)]);
					const result = await callMethod(eda, 'pcb_PrimitiveLine', 'create', [optionalArg(track, 'net', ''), layer, polygon, width]);
					created.push({ primitiveId: result?.primitiveId ?? result ?? null, net: track.net ?? null, layer, segments: points.length - 1 });
				}
			};
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				warnings.push(`commandGroup failed, falling back to sequential execution:${String((error as any)?.message || error)}`);
				created.length = 0;
				await apply();
				return { grouped: false, rolledBack: false };
			});
			return ok(action, { created, grouped: group.grouped }, warnings);
		}
		case 'start_auto_route': {
			await requirePcb(ctx);
			const routeStarted = Date.now();
			if (!has(eda, 'pcb_Document', 'startAutoRouting') || !has(eda, 'pcb_Document', 'getAutoJobStatus')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'pcb_Document.startAutoRouting / getAutoJobStatus not found via runtime probe (⚠️ in the version table — verify on the real client); on v3.2 route manually or upgrade');
			}
			const warnings: string[] = [];
			if (optionalArg(args, 'clearFirst', false)) {
				if (!has(eda, 'pcb_Document', 'clearRouting')) {
					warnings.push('this version lacks clearRouting; clearFirst ignored');
				}
				else {
					await eda.pcb_Document.clearRouting('all');
				}
			}
			const timeoutMs = optionalArg(args, 'timeoutMs', 540000);
			const baseProps: Record<string, any> = {};
			const existingPrimitiveMode = optionalArg(args, 'existingPrimitiveMode', undefined as any);
			if (existingPrimitiveMode !== undefined) {
				baseProps.existingPrimitiveMode = existingPrimitiveMode;
			}
			if (args.engineConfig && typeof args.engineConfig === 'object') {
				baseProps.engineConfig = args.engineConfig;
			}

			const runOnce = async (optimization: number) => {
				const started = await eda.pcb_Document.startAutoRouting({ ...baseProps, optimization });
				const jobId = started?.jobId ?? started?.id ?? (typeof started === 'string' ? started : null);
				if (!jobId) {
					return { jobId: null as string | null, status: started, phase: 'unknown', log: null as string | null, unroutedCount: null as number | null };
				}
				const status = await poll<any>(host, {
					timeoutMs,
					intervalMs: 1500,
					fn: async () => {
						const state = await eda.pcb_Document.getAutoJobStatus(jobId);
						const phase = String(state?.state ?? state?.status ?? state?.phase ?? '');
						if (['completed', 'failed', 'cancelled'].includes(phase)) {
							return { done: true, value: state };
						}
						return { done: false };
					},
				}).catch(async (error) => {
					// 超时预算耗尽：主动取消，避免留下后台作业
					try {
						if (has(eda, 'pcb_Document', 'cancelAutoJob')) {
							await eda.pcb_Document.cancelAutoJob(jobId);
						}
					}
					catch { /* ignore */ }
					throw error;
				});
				const phase = String(status?.state ?? status?.status ?? status?.phase ?? 'unknown');
				let log: string | null = null;
				try {
					if (has(eda, 'pcb_Document', 'getAutoJobLog')) {
						const rawLog = await eda.pcb_Document.getAutoJobLog(jobId);
						const text = typeof rawLog === 'string' ? rawLog : JSON.stringify(rawLog);
						log = text.length > 4000 ? `${text.slice(0, 4000)} …` : text;
					}
				}
				catch { /* ignore */ }
				const unrouted = Number(status?.unroutedCount ?? status?.progress?.unrouted ?? Number.NaN);
				return { jobId: String(jobId), status, phase, log, unroutedCount: Number.isFinite(unrouted) ? unrouted : null };
			};

			const beforeTracks = await countPrimitiveIds(eda, 'pcb_PrimitiveLine');
			const beforeVias = await countPrimitiveIds(eda, 'pcb_PrimitiveVia');
			const trackDelta = async () => {
				const after = await countPrimitiveIds(eda, 'pcb_PrimitiveLine');
				return beforeTracks !== null && after !== null ? Math.max(0, after - beforeTracks) : null;
			};

			let optimization = Number(optionalArg(args, 'optimization', 1));
			if (!Number.isFinite(optimization)) {
				optimization = 1;
			}
			let attempts = 1;
			let result = await runOnce(optimization);
			let trackCount = await trackDelta();
			// ULTRA_FAST（optimization ≠ 1）在部分版本会静默产出 0 条导线：自动降级重试一次
			if (result.phase === 'completed' && trackCount === 0 && optimization !== 1) {
				warnings.push(`optimization ${optimization} completed with 0 new tracks; retried with optimization 1`);
				optimization = 1;
				attempts += 1;
				result = await runOnce(1);
				trackCount = await trackDelta();
			}
			const afterVias = await countPrimitiveIds(eda, 'pcb_PrimitiveVia');
			const viaCount = beforeVias !== null && afterVias !== null ? Math.max(0, afterVias - beforeVias) : null;
			if (result.phase === 'completed' && trackCount === 0) {
				warnings.push(`AUTO_ROUTE_NO_TRACKS: auto-routing completed but created no tracks (engine optimization ${optimization}) — check the board outline, placement and netlist, then verify with eda_check get_unrouted / run_drc`);
			}
			if (result.jobId === null) {
				return ok(action, { started: true, completed: false, raw: result.status, engineUsed: optimization, attempts, trackCount, viaCount, unroutedCount: result.unroutedCount, durationMs: Date.now() - routeStarted, note: 'startAutoRouting returned no jobId; judge from the returned content — legacy-version behavior differs, see AGENT-SKILL' }, warnings);
			}
			return ok(action, {
				completed: result.phase === 'completed',
				jobId: result.jobId,
				phase: result.phase,
				engineUsed: optimization,
				attempts,
				trackCount,
				viaCount,
				unroutedCount: result.unroutedCount,
				durationMs: Date.now() - routeStarted,
				log: result.log,
			}, [...warnings, ...(result.phase !== 'completed' ? [`auto-routing finished with phase "${result.phase}"; uncommitted routing is discarded — query the unconnected count with eda_check get_unrouted`] : [])]);
		}
		case 'add_vias': {
			await requirePcb(ctx);
			const vias = Array.isArray(args.vias) ? args.vias : [];
			if (vias.length === 0) {
				throw new ToolError('INVALID_PARAM', 'add_vias requires a vias array');
			}
			const created: any[] = [];
			const apply = async () => {
				for (const via of vias) {
					const hole = finiteNumber(via.holeDiameter, 'holeDiameter');
					const diameter = finiteNumber(via.diameter, 'diameter');
					if (hole <= 0 || diameter <= hole) {
						throw new ToolError('INVALID_PARAM', `via ${via.net || ''} requires 0 < holeDiameter < diameter`);
					}
					const x = finiteNumber(via.x, 'via.x');
					const y = finiteNumber(via.y, 'via.y');
					const result = await callMethod(eda, 'pcb_PrimitiveVia', 'create', [optionalArg(via, 'net', ''), x, y, diameter, hole]);
					created.push({ primitiveId: result?.primitiveId ?? result ?? null, x, y });
				}
			};
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				throw new ToolError('VIA_FAILED', `via creation failed: ${String((error as any)?.message || error)} (verify the signature with eda_api({ className: 'PCB_PrimitiveVia', methodName: 'create' }))`);
			});
			return ok(action, { created, grouped: group.grouped });
		}
		case 'place_component': {
			// 放置库里的已有器件到 PCB（新建库条目用 eda_library create；移动已放置器件用 move）
			await requirePcb(ctx);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const deviceUuid = requireArg(args, 'deviceUuid', action);
			const layer = finiteNumber(requireArg(args, 'layer', action), 'layer');
			const x = finiteNumber(requireArg(args, 'x', action), 'x');
			const y = finiteNumber(requireArg(args, 'y', action), 'y');
			const result = await callMethod(eda, 'pcb_PrimitiveComponent', 'create', [{ libraryUuid, uuid: deviceUuid }, layer, x, y]);
			return ok(action, {
				placed: true,
				layer,
				x,
				y,
				primitiveId: result?.primitiveId ?? result ?? null,
				result: result ?? null,
			}, ['signature verified against eda_api({ className: \'PCB_PrimitiveComponent\', methodName: \'create\' }); footprint must exist in the library or import will fail later']);
		}
		case 'set_designator': {
			// PCB 位号文字的位置 / 旋转（位号值仍由原理图同步，不在 PCB 单独改名）
			await requirePcb(ctx);
			const items = Array.isArray(args.items) ? args.items : [];
			if (items.length === 0) {
				throw new ToolError('INVALID_PARAM', 'set_designator requires an items array ({ designator | primitiveId, x?, y?, rotation? })');
			}
			const warnings: string[] = [];
			const moved: any[] = [];
			const apply = async () => {
				for (const item of items) {
					const id = item.primitiveId ? String(item.primitiveId) : (await resolveByDesignators(eda, [String(item.designator || '')]))[0];
					const patch: Record<string, any> = {};
					if (item.x !== undefined) {
						patch.x = finiteNumber(item.x, 'item.x');
					}
					if (item.y !== undefined) {
						patch.y = finiteNumber(item.y, 'item.y');
					}
					if (item.rotation !== undefined) {
						patch.rotation = finiteNumber(item.rotation, 'item.rotation');
					}
					if (Object.keys(patch).length === 0) {
						throw new ToolError('INVALID_PARAM', 'each item needs at least one of x / y / rotation (PCB designator values are synced from the schematic — rename there)');
					}
					const attrId = await findDesignatorAttribute(eda, 'pcb_PrimitiveAttribute', id);
					await callMethod(eda, 'pcb_PrimitiveAttribute', 'modify', [attrId, patch]);
					moved.push({ componentId: id, attrId: String(attrId), applied: patch });
				}
			};
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				warnings.push(`commandGroup failed, falling back to sequential execution: ${String((error as any)?.message || error)}`);
				moved.length = 0;
				await apply();
				return { grouped: false, rolledBack: false };
			});
			return ok(action, { moved: moved.length, moves: moved, grouped: group.grouped }, [...warnings, 'designator text moved / rotated via the Designator attribute (pcb_PrimitiveAttribute.modify); designator VALUES stay synced from the schematic']);
		}
		case 'delete_primitives': {
			await requirePcb(ctx);
			const designators = Array.isArray(args.designators) ? args.designators.map(String) : [];
			const primitiveIds = Array.isArray(args.primitiveIds) ? args.primitiveIds.map(String) : [];
			if (designators.length === 0 && primitiveIds.length === 0) {
				throw new ToolError('INVALID_PARAM', 'delete_primitives requires designators or primitiveIds');
			}
			const warnings: string[] = [];
			const deleted: string[] = [];
			const componentIds = await resolveByDesignators(eda, designators);
			const apply = async () => {
				for (const id of componentIds) {
					await eda.pcb_PrimitiveComponent.delete(id);
					deleted.push(id);
				}
				for (const id of primitiveIds) {
					// 逐类尝试：走线 → 过孔 → 折线 → 器件
					const classes = ['pcb_PrimitiveLine', 'pcb_PrimitiveVia', 'pcb_PrimitivePolyline', 'pcb_PrimitiveComponent'];
					let removed = false;
					let lastError: any = null;
					for (const path of classes) {
						if (!has(eda, path, 'delete')) {
							continue;
						}
						try {
							await (eda as any)[path].delete(id);
							deleted.push(id);
							removed = true;
							break;
						}
						catch (error) {
							lastError = error;
						}
					}
					if (!removed) {
						warnings.push(`failed to delete primitive ${id}: ${String(lastError?.message || lastError)}`);
					}
				}
			};
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				warnings.push(`commandGroup failed, falling back to sequential execution:${String((error as any)?.message || error)}`);
				deleted.length = 0;
				await apply();
				return { grouped: false, rolledBack: false, recoveredGroup: undefined };
			});
			const copperRebuilt = await rebuildCopper(eda, warnings);
			return ok(action, { deleted, grouped: group.grouped, recoveredGroup: group.recoveredGroup ?? null, copperRebuilt }, warnings);
		}
		case 'import_changes': {
			const warnings: string[] = [];
			// 目标 PCB：当前激活，或按 args.pcbUuid / pcbName 打开并激活（§3.5 例外）
			const doc = await currentDocument(eda);
			if (!doc || Number(doc.documentType) !== DOC_TYPE_PCB) {
				const target = args.pcbUuid || args.pcbName;
				if (!target) {
					throw new ToolError('DOC_NOT_ACTIVE', 'no active PCB; pass pcbUuid / pcbName (opened automatically) or open it with eda_project open_page first');
				}
				const pages = await projectHandle({ ...ctx, args: { action: 'status' } });
				const allPages: any[] = (pages as any).pages || [];
				const matched = allPages.filter(page => page.type === 'pcb' && (page.uuid === target || page.name === target));
				if (matched.length === 0) {
					throw new ToolError('PAGE_NOT_FOUND', `PCB "${target}" not found; available: ${JSON.stringify(allPages.filter(page => page.type === 'pcb').map(page => page.name))}`);
				}
				await openDocumentByUuid(ctx, matched[0].uuid);
				warnings.push(`opened and activated PCB ${matched[0].name} automatically`);
			}
			const schematicUuid = args.schematicUuid ? String(args.schematicUuid) : null;
			// 没有关联 PCB 时按计划建 Board（schematicUuid 必须是原理图实体 UUID，不是图页 UUID）
			if (schematicUuid && optionalArg(args, 'createIfMissing', true)) {
				try {
					const boards = await eda.dmt_Board?.getAllBoardsInfo?.();
					if (!Array.isArray(boards) || boards.length === 0) {
						const boardName = await callMethod(eda, 'dmt_Board', 'createBoard', [schematicUuid]);
						warnings.push(`created Board: ${String(boardName ?? '(unnamed)')}`);
						if (has(eda, 'dmt_Project', 'waitForReady')) {
							try {
								await eda.dmt_Project.waitForReady();
							}
							catch { /* 回读确认兜底 */ }
						}
					}
				}
				catch (error) {
					warnings.push(`Board check / creation failed (importing anyway): ${String((error as any)?.message || error)}`);
				}
			}
			const force = optionalArg(args, 'force', true);
			const imported = await callMethod(eda, 'pcb_Document', 'importChanges', [schematicUuid, force]);
			if (!force) {
				return ok(action, { applied: false, pendingConfirmation: true, raw: imported, note: 'the import confirmation dialog appeared; do not treat it as applied — have the user confirm in EDA, or use force: true' }, warnings);
			}
			// 回读核对：位号集合 + 网表
			const components = await resolveComponents(eda);
			const designators = components.map(pickDesignator).filter(Boolean);
			const duplicateDesignators = [...new Set(designators.filter((designator, index) => designators.indexOf(designator) !== index))];
			if (duplicateDesignators.length > 0) {
				warnings.push(`${duplicateDesignators.length} designator(s) occur more than once on the PCB (likely ghost components not present in the schematic): ${duplicateDesignators.slice(0, 20).join(', ')} — delete them with eda_pcb delete_primitives (by primitiveId) and re-run import_changes`);
			}
			let netlist = null;
			try {
				if (has(eda, 'pcb_Net', 'getNetlist')) {
					netlist = await eda.pcb_Net.getNetlist();
				}
			}
			catch { /* ignore */ }
			warnings.push('importChanges returning true only means the call succeeded; verify the designators / netlist below, then run eda_check({ action: "run_drc", target: "pcb" })');
			return ok(action, {
				applied: imported === true || imported?.ok === true,
				raw: imported,
				componentCount: components.length,
				designators: designators.slice(0, 200),
				netlist: netlist === null ? null : (typeof netlist === 'string' && netlist.length > 20000 ? `${netlist.slice(0, 20000)} …` : netlist),
			}, warnings);
		}
		case 'commit_command_group': {
			await requirePcb(ctx);
			const groupId = String(requireArg(args, 'groupId', action));
			if (!has(eda, 'pcb_Document', 'commitCommandGroup')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks pcb_Document.commitCommandGroup (v4.1.93+)');
			}
			const committed = await eda.pcb_Document.commitCommandGroup(groupId);
			return ok(action, { groupId, committed: committed === true }, ['a command group left open by a failed batch blocks every later write; committing keeps the edits already made (rollbackCommandGroup would undo them) — write actions also auto-commit a lingering group when EDA reports the conflict']);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_pcb does not support action ${action} (get_snapshot / set_outline / add_pour / add_fill / get_stackup / set_layers / set_stackup / move_components / route_tracks / start_auto_route / add_vias / place_component / set_designator / delete_primitives / import_changes / commit_command_group)`);
	}
}
