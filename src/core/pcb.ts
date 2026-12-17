/**
 * eda_pcb（§4.8）：显式坐标布局 / 走线 / 覆铜 / 叠层 / 删除 / 导入变更；自动布线默认 optimization 1，0 导线自动降级重试。
 *
 * v3.2 降级（§9.8）：commandGroup / getStackup / wizard 类接口探测失败返回 UNSUPPORTED_IN_VERSION；
 * startAutoRouting 版本表标 ⚠️，运行时探测，不按版本号硬判断。
 */
import type { ToolCtx } from './tool-kit';
import { openDocumentByUuid, handle as projectHandle } from './project';
import { booleanArg, callMethod, currentDocument, DOC_TYPE_PCB, findDesignatorAttribute, finiteNumber, has, legacyBrowserUnstable, normalizePoints, ok, optionalArg, poll, polygonSource, rejectOnLegacyBrowser, requireArg, requireDocType, settleWithin, sleep, ToolError, withCommandGroup } from './tool-kit';

async function requirePcb(ctx: ToolCtx): Promise<any> {
	return await requireDocType(ctx.eda, DOC_TYPE_PCB, 'PCB');
}

/**
 * 板框图元（layer 11）：板框有两种画法——闭合折线（polyline）和板框层上的独立线条（line），
 * 两种都要识别。浏览器版 getAll('', 11) 会错误地返回空数组，必须取全量后按 getState_Layer 过滤。
 */
async function outlineItems(eda: any): Promise<Array<{ id: string; kind: 'polyline' | 'line'; item: any }>> {
	const items: Array<{ id: string; kind: 'polyline' | 'line'; item: any }> = [];
	const collect = async (path: string, kind: 'polyline' | 'line') => {
		if (!has(eda, path, 'getAll')) {
			return;
		}
		let list: any[] = [];
		try {
			list = await eda[path].getAll();
		}
		catch {
			return;
		}
		for (const item of Array.isArray(list) ? list : []) {
			let layer = Number.NaN;
			try {
				layer = Number(typeof item?.getState_Layer === 'function' ? item.getState_Layer() : item?.layer);
			}
			catch { /* 单个图元读不到层号时跳过 */ }
			if (layer !== 11) {
				continue;
			}
			const id = pickId(item);
			if (id) {
				items.push({ id, kind, item });
			}
		}
	};
	await collect('pcb_PrimitivePolyline', 'polyline');
	await collect('pcb_PrimitiveLine', 'line');
	return items;
}

/** 板框图元 ID（layer 11）：get_snapshot 暴露，delete_primitives / set_outline 可据此核对 */
async function outlineIds(eda: any): Promise<string[]> {
	return (await outlineItems(eda)).map(item => item.id);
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
	const sources: any[] = [];
	for (const { kind, item } of await outlineItems(eda)) {
		try {
			if (kind === 'polyline') {
				const polygon = typeof item.getState_Polygon === 'function' ? await item.getState_Polygon() : item.polygon;
				const source = polygon?.getSource ? polygon.getSource() : polygon?.source ?? polygon;
				if (Array.isArray(source)) {
					sources.push(source);
				}
			}
			else {
				// 独立线条：用起止点拼成同构的点集，供 outlineBounds 统一解析
				const startX = Number(typeof item.getState_StartX === 'function' ? item.getState_StartX() : item.startX);
				const startY = Number(typeof item.getState_StartY === 'function' ? item.getState_StartY() : item.startY);
				const endX = Number(typeof item.getState_EndX === 'function' ? item.getState_EndX() : item.endX);
				const endY = Number(typeof item.getState_EndY === 'function' ? item.getState_EndY() : item.endY);
				if ([startX, startY, endX, endY].every(Number.isFinite)) {
					sources.push([startX, startY, 'L', endX, endY]);
				}
			}
		}
		catch { /* 单个板框读取失败不影响其它 */ }
	}
	return sources;
}

/** 板框 BBox（数值点集 [x0,y0,'L',…] / ['R',x,y,w,h,…] 混合格式的宽松解析） */
function outlineBounds(sources: any[]): { minX: number; minY: number; maxX: number; maxY: number } | null {
	const numbers = (source: any[]): number[] => source.filter(item => typeof item === 'number') as number[];
	let minX = Number.POSITIVE_INFINITY;
	let minY = Number.POSITIVE_INFINITY;
	let maxX = Number.NEGATIVE_INFINITY;
	let maxY = Number.NEGATIVE_INFINITY;
	for (const source of sources) {
		// 矩形板框：['R', x, y, width, height, …]，x/y 是左上角，Y 向上，下边是 y - height
		if (Array.isArray(source) && source[0] === 'R' && source.length >= 5) {
			const x = Number(source[1]);
			const y = Number(source[2]);
			const width = Number(source[3]);
			const height = Number(source[4]);
			if ([x, y, width, height].every(Number.isFinite)) {
				minX = Math.min(minX, x, x + width);
				maxX = Math.max(maxX, x, x + width);
				minY = Math.min(minY, y - height, y);
				maxY = Math.max(maxY, y - height, y);
			}
			continue;
		}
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

const DELETABLE_PATHS = [
	'pcb_PrimitiveComponent',
	'pcb_PrimitiveLine',
	'pcb_PrimitiveVia',
	'pcb_PrimitivePolyline',
	'pcb_PrimitivePour',
	'pcb_PrimitiveFill',
] as const;

/**
 * primitiveId → 所属图元类。delete 接口对不属于自己的 id 往往不报错（以前的盲试会假成功），
 * 所以先枚举各类 getAll() 建立索引，再据此删除。
 */
async function primitiveOwners(eda: any): Promise<Array<{ id: string; path: string }>> {
	const owners: Array<{ id: string; path: string }> = [];
	for (const path of DELETABLE_PATHS) {
		if (!has(eda, path, 'getAll')) {
			continue;
		}
		let list: any[] = [];
		try {
			list = await (eda as any)[path].getAll();
		}
		catch {
			continue;
		}
		for (const item of Array.isArray(list) ? list : []) {
			const id = pickId(item);
			if (id) {
				owners.push({ id, path });
			}
		}
	}
	return owners;
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args, host } = ctx;
	const action = String(args.action || '');
	switch (action) {
		case 'get_snapshot': {
			const activeDoc = await requirePcb(ctx);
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
			if (components.length === 0 && ids.length === 0 && Object.values(counts).every(count => count === 0)) {
				// 3.2 实测：PCB 打开但不是当前显示的标签页时，快照会静默返回全空，容易被误判为「PCB 被清空」
				warnings.push(`the PCB canvas reported no components, no outline and no tracks. Make sure the PCB tab is actually the active document in EDA — on the 3.2 browser edition get_snapshot can return an empty canvas when the PCB is open but not shown; activate it with eda_project open_page and re-run before concluding the PCB was cleared`);
			}
			return ok(action, { components: components.slice(0, 200), componentTotal: components.length, outlines, outlineIds: ids, outlineCount: ids.length, counts, activeDocument: { uuid: activeDoc?.uuid ?? null, name: activeDoc?.name ?? '', type: Number(activeDoc?.documentType ?? 0) } }, warnings);
		}
		case 'set_outline': {
			await requirePcb(ctx);
			const lineWidth = optionalArg(args, 'lineWidth', 10);
			const replaceExisting = booleanArg(args, 'replaceExisting', false);
			let source: any[];
			let points: Array<[number, number]>;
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
				points = [[x, y], [x + width, y], [x + width, y - height], [x, y - height]];
			}
			else {
				points = normalizePoints(args.points, 'points', 3);
				source = polygonSource(points);
			}
			const existing = await outlineItems(eda);
			const existingIds = existing.map(item => item.id);
			if (existingIds.length > 0 && !replaceExisting) {
				throw new ToolError('OUTLINE_EXISTS', 'a board outline already exists (polyline or independent line on layer 11); pass replaceExisting: true to delete it and recreate');
			}
			if (existingIds.length > 0 && replaceExisting && legacyBrowserUnstable(eda)) {
				// 3.2.217 浏览器版实测：pcb_PrimitivePolyline.delete 挂起约 10 分钟，随后 consumer 消失；删除在浏览器版无法中止
				throw new ToolError('UNSUPPORTED_IN_BROWSER', 'replacing an existing board outline is disabled on EDA 3.x browser editions: deleting the old layer-11 primitives blocks the renderer thread (verified on 3.2.217, ~10 min hang) and cannot be aborted. Delete the old outline in the EDA UI (or use the desktop client), then call set_outline again with replaceExisting: false');
			}
			const polygon = await callMethod(eda, 'pcb_MathPolygon', 'createPolygon', [source]);
			let partial = false;
			let createdAs: 'polyline' | 'lines' = 'polyline';
			const warnings: string[] = [];
			const removeExisting = async () => {
				for (const item of existing) {
					if (item.kind === 'polyline') {
						await eda.pcb_PrimitivePolyline.delete(item.id);
					}
					else {
						await eda.pcb_PrimitiveLine.delete(item.id);
					}
				}
			};
			const createNew = async () => {
				const beforeIds = await outlineIds(eda);
				try {
					await callMethod(eda, 'pcb_PrimitivePolyline', 'create', ['', 11, polygon, lineWidth, false]);
					// 浏览器版可能返回伪对象：按 layer-11 图元是否新增判定，未新增时改走独立线条
					await sleep(host, 200);
					const afterIds = await outlineIds(eda);
					if (!afterIds.some(id => !beforeIds.includes(id))) {
						throw new Error('polyline creation added no layer-11 primitive on readback (pseudo object)');
					}
					createdAs = 'polyline';
				}
				catch (error) {
					// 部分运行时（浏览器版）折线源 API 不完整：退化为板框层独立线条逐段绘制，
					// 两种画法都是合法板框（rect 的圆角在降级时按直角处理）。
					if (!has(eda, 'pcb_PrimitiveLine', 'create')) {
						throw error;
					}
					warnings.push(`polyline creation failed (${String((error as any)?.message || error)}); fell back to independent lines on layer 11`);
					const closed = points.length > 2 && points[0][0] === points[points.length - 1][0] && points[0][1] === points[points.length - 1][1];
					const ring: Array<[number, number]> = closed ? points : [...points, points[0]];
					for (let i = 1; i < ring.length; i++) {
						const [x1, y1] = ring[i - 1];
						const [x2, y2] = ring[i];
						if (x1 === x2 && y1 === y2) {
							continue;
						}
						await callMethod(eda, 'pcb_PrimitiveLine', 'create', ['', 11, x1, y1, x2, y2, lineWidth, false]);
					}
					createdAs = 'lines';
				}
			};
			if (existingIds.length > 0) {
				try {
					await withCommandGroup(eda, async () => {
						await removeExisting();
						await createNew();
					});
				}
				catch (error) {
					// v3.2 没有 commandGroup：按顺序执行，失败返回 partial
					partial = true;
					warnings.push(`error while replacing the old outline (v3.2 has no commandGroup; an intermediate state may remain): ${String((error as any)?.message || error)}`);
					try {
						await removeExisting();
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
			// 回读校验：不在板上留下假成功（make sure a layer-11 primitive now exists）
			await sleep(host, 300);
			const afterIds = await outlineIds(eda);
			const newIds = afterIds.filter(id => !existingIds.includes(id));
			if (afterIds.length === 0 || (existingIds.length > 0 && newIds.length === 0)) {
				throw new ToolError('OUTLINE_FAILED', `outline creation reported success but no board-outline primitive (layer 11) was found on readback (created via ${createdAs}); the runtime may lack a working PCB polygon API — create the outline in the EDA UI`);
			}
			if (existingIds.some(id => afterIds.includes(id))) {
				warnings.push('some replaced board-outline primitives are still present after deletion; delete them with eda_pcb delete_primitives (by primitiveId)');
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
			return ok(action, { created: true, createdAs, replaced: existingIds.length > 0, deletedIds: existingIds, outlineIds: afterIds, partial, polygonSource: source }, warnings);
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
			// 3.2.217 浏览器版实测：pcb_Layer.getStackup 只读调用也会挂起约 9 分钟并拖断 consumer
			rejectOnLegacyBrowser(eda, 'pcb_Layer.getStackup', 'Read / edit the layer stackup in the desktop client; eda_pcb get_snapshot still works here.');
			if (!has(eda, 'pcb_Layer', 'getStackup')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks pcb_Layer.getStackup (v4.1.93+)');
			}
			const stackup = await eda.pcb_Layer.getStackup();
			return ok(action, { stackup });
		}
		case 'set_layers': {
			await requirePcb(ctx);
			// 与 get_stackup 同族层接口，3.x 浏览器版会挂起
			rejectOnLegacyBrowser(eda, 'pcb_Layer.setTheNumberOfCopperLayers', 'Change the layer count in the desktop client; eda_pcb get_snapshot still works here.');
			const count = finiteNumber(requireArg(args, 'count', action), 'count');
			if (!Number.isInteger(count) || count < 2 || count > 32 || count % 2 !== 0) {
				throw new ToolError('INVALID_PARAM', 'count must be an even number 2–32');
			}
			const warnings: string[] = [];
			await callMethod(eda, 'pcb_Layer', 'setTheNumberOfCopperLayers', [count]);
			// 等待工程就绪：v4.1.79+ waitForReady / getReadyState；更早版本固定延迟后回读
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				if (!await settleWithin(host, () => eda.dmt_Project.waitForReady(), 8000)) {
					warnings.push('dmt_Project.waitForReady did not return within 8000ms; reading the layers back now — verify with get_stackup / get_snapshot');
				}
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
			// 与 get_stackup 同族层接口，3.x 浏览器版会挂起
			rejectOnLegacyBrowser(eda, 'pcb_Layer.overwriteCurrentPhysicalStackingConfiguration', 'Change the stackup in the desktop client; eda_pcb get_snapshot still works here.');
			// alpha 接口：运行时探测（4.1.128 类清单未见公开方法）
			if (!has(eda, 'pcb_Layer', 'overwriteCurrentPhysicalStackingConfiguration')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version exposes no public physical stackup setter (overwriteCurrentPhysicalStackingConfiguration is alpha and hidden on most builds); modifyLayer only changes name / type / color, not thickness or material');
			}
			const layers = Array.isArray(args.layers) ? args.layers : [];
			if (layers.length === 0) {
				throw new ToolError('INVALID_PARAM', 'set_stackup requires a non-empty layers array (each physical-layer entry carries name / type / thickness / material per eda_api); a bare thickness / boardThickness parameter cannot be applied — read get_stackup first, change the matching entries, then submit the whole array');
			}
			const backup = has(eda, 'pcb_Layer', 'getStackup') ? await eda.pcb_Layer.getStackup().catch(() => null) : null;
			await eda.pcb_Layer.overwriteCurrentPhysicalStackingConfiguration(layers);
			const verify = has(eda, 'pcb_Layer', 'getStackup') ? await eda.pcb_Layer.getStackup().catch(() => null) : null;
			const warnings: string[] = [];
			if (verify && backup && JSON.stringify(verify) === JSON.stringify(backup)) {
				warnings.push('the stackup read back identical to the previous one — the write may not have been applied; inspect it with get_stackup before trusting it');
			}
			if (!verify) {
				warnings.push('could not read the stackup back to verify the write');
			}
			return ok(action, { applied: layers.length, verify, backup }, warnings);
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
					const net = String(optionalArg(track, 'net', ''));
					const primitiveIds: string[] = [];
					// pcb_PrimitiveLine.create(net, layer, startX, startY, endX, endY, width, lock)：逐段创建
					for (let i = 1; i < points.length; i++) {
						const [x1, y1] = points[i - 1];
						const [x2, y2] = points[i];
						if (x1 === x2 && y1 === y2) {
							continue;
						}
						const line = await callMethod(eda, 'pcb_PrimitiveLine', 'create', [net, layer, x1, y1, x2, y2, width, false]);
						const id = String(line?.getState_PrimitiveId?.() ?? line?.primitiveId ?? line ?? '');
						if (id) {
							primitiveIds.push(id);
						}
					}
					created.push({ primitiveIds, primitiveId: primitiveIds[0] ?? null, net: net || null, layer, segments: primitiveIds.length });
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
			if (booleanArg(args, 'clearFirst', false)) {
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
					// pcb_PrimitiveVia.create(net, x, y, holeDiameter, diameter, …)：孔径在前、外径在后
					const result = await callMethod(eda, 'pcb_PrimitiveVia', 'create', [optionalArg(via, 'net', ''), x, y, hole, diameter]);
					const id = String(result?.getState_PrimitiveId?.() ?? result?.primitiveId ?? result ?? '');
					created.push({ primitiveId: id || null, x, y, holeDiameter: hole, diameter });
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
			const notFound: string[] = [];
			const componentIds = await resolveByDesignators(eda, designators);
			const requested = [...new Set([...componentIds, ...primitiveIds])];
			const apply = async () => {
				const owners = await primitiveOwners(eda);
				const ownerByIndex = new Map<string, string>();
				for (const owner of owners) {
					if (!ownerByIndex.has(owner.id)) {
						ownerByIndex.set(owner.id, owner.path);
					}
				}
				for (const id of requested) {
					const ownerPath = ownerByIndex.get(id);
					if (!ownerPath) {
						notFound.push(id);
						continue;
					}
					if (!has(eda, ownerPath, 'delete')) {
						warnings.push(`cannot delete primitive ${id}: this version lacks ${ownerPath}.delete`);
						continue;
					}
					await (eda as any)[ownerPath].delete(id);
				}
				// 回读校验：delete 不报错不代表真的删掉了（部分接口对未知 id 静默通过）
				const remaining = new Set((await primitiveOwners(eda)).map(owner => owner.id));
				for (const id of requested) {
					if (notFound.includes(id)) {
						continue;
					}
					if (remaining.has(id)) {
						warnings.push(`primitive ${id} is still present after delete; it may be locked or owned by another document state`);
					}
					else {
						deleted.push(id);
					}
				}
				if (notFound.length > 0) {
					warnings.push(`primitive id(s) not found on the PCB: ${notFound.slice(0, 20).join(', ')}${notFound.length > 20 ? ' …' : ''} (read current ids with eda_pcb get_snapshot)`);
				}
			};
			const group = await withCommandGroup(eda, apply).catch(async (error) => {
				warnings.push(`commandGroup failed, falling back to sequential execution:${String((error as any)?.message || error)}`);
				deleted.length = 0;
				notFound.length = 0;
				await apply();
				return { grouped: false, rolledBack: false, recoveredGroup: undefined };
			});
			const copperRebuilt = await rebuildCopper(eda, warnings);
			return ok(action, { deleted, notFound, grouped: group.grouped, recoveredGroup: group.recoveredGroup ?? null, copperRebuilt }, warnings);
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
				const pages = await projectHandle({ ...ctx, args: { action: 'get_status' } });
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
							await settleWithin(host, () => eda.dmt_Project.waitForReady(), 8000);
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
			// 回读核对：位号集合 + 网表；importChanges 之后画布可能异步刷新，先轮询再判定
			let components = await resolveComponents(eda);
			for (let attempt = 0; attempt < 8 && components.length === 0; attempt++) {
				await sleep(host, 300);
				components = await resolveComponents(eda);
			}
			if (components.length === 0) {
				// 伪成功防护：importChanges 返回 true 但 PCB 仍为空（3.2 浏览器版实测：画布写入不进 Source，
				// 导入器看到空原理图）。不能报 applied:true，否则 Agent 会以为已同步继续布局。
				throw new ToolError('IMPORT_EMPTY', `pcb_Document.importChanges reported ${String(imported)} but the PCB still has no components after readback. On EDA 3.x browser editions the schematic content created through canvas APIs (sch_PrimitiveComponent.create / sch_PrimitiveWire.create) lives only on the canvas and the importer, which reads project Source data, sees an empty schematic. Verify the schematic with eda_schematic get_snapshot (count the components on every page); if it is not empty, the import cannot see it in this environment — use the desktop client to transfer the design. Nothing was changed on the PCB, so a retry is safe once the cause is fixed`);
			}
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
