/**
 * eda_schematic（§4.9）：显式坐标移动 / 画导线 / 网络标签 / 电源地 / 图页尺寸 / 位号 / 删除 / 导入变更。
 *
 * v3.2 降级（§9.9）：add_net_label（v4+）探测失败返回 UNSUPPORTED_IN_VERSION；其余画布 API v3.2 基线可用。
 * 新建器件不在本工具（eda_library place）。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, currentDocument, DOC_TYPE_SCHEMATIC_PAGE, findDesignatorAttribute, finiteNumber, has, legacyBrowserUnstable, normalizePoints, ok, optionalArg, rejectOnLegacyBrowser, requireArg, requireDocType, settleWithin, sleep, ToolError, withTimeout } from './tool-kit';

async function requireSch(ctx: ToolCtx): Promise<any> {
	return await requireDocType(ctx.eda, DOC_TYPE_SCHEMATIC_PAGE, 'schematic page');
}

/** 异常 → 可读文本（EDA 会抛对象 / 字符串） */
function errorText(error: any): string {
	if (error === undefined || error === null) {
		return 'unknown error';
	}
	if (typeof error === 'string') {
		return error;
	}
	return String(error?.message ?? error?.msg ?? error?.code ?? JSON.stringify(error));
}

/**
 * Source 接口的三段定位（projectId / schematicName / pageName）：源数据接口没有「当前图页」隐式上下文。
 * 优先用入参覆盖，其次按活动图页反查所属原理图。
 */
async function resolveSourceContext(ctx: ToolCtx, args: any): Promise<{ projectId: string; schematicName: string; pageName: string }> {
	const { eda } = ctx;
	const doc = await currentDocument(eda);
	const pageUuid = String(args.pageUuid || doc?.uuid || '');
	if (!pageUuid) {
		throw new ToolError('DOC_NOT_ACTIVE', 'no active schematic page; open the target page with eda_project open_page, or pass pageUuid / schematicName / pageName');
	}
	let projectId = args.projectId ? String(args.projectId) : String(doc?.parentProjectUuid ?? '');
	if (!projectId) {
		try {
			const info = await eda.dmt_Project.getCurrentProjectInfo();
			projectId = String(info?.uuid ?? '');
		}
		catch { /* 下面统一报错 */ }
	}
	const pages = await (async () => {
		try {
			const list = await eda.dmt_Schematic.getAllSchematicPagesInfo();
			return Array.isArray(list) ? list : [];
		}
		catch {
			return [];
		}
	})();
	let page = pages.find((item: any) => String(item?.uuid ?? '') === pageUuid) ?? null;
	if (!page && has(eda, 'dmt_Schematic', 'getSchematicPageInfo')) {
		try {
			page = await eda.dmt_Schematic.getSchematicPageInfo(pageUuid);
		}
		catch { /* 下面统一报错 */ }
	}
	let schematicName = args.schematicName ? String(args.schematicName) : '';
	const pageName = args.pageName ? String(args.pageName) : String(page?.name ?? '');
	if (!schematicName && page?.parentSchematicUuid && has(eda, 'dmt_Schematic', 'getSchematicInfo')) {
		try {
			const info = await eda.dmt_Schematic.getSchematicInfo(page.parentSchematicUuid);
			schematicName = String(info?.name ?? '');
		}
		catch { /* 下面统一报错 */ }
	}
	if (!projectId || !schematicName || !pageName) {
		throw new ToolError('SOURCE_CONTEXT_UNAVAILABLE', `could not resolve projectId / schematicName / pageName for page ${pageUuid}; pass them explicitly (projectId, schematicName, pageName all required by the Source API)`);
	}
	return { projectId, schematicName, pageName };
}

async function components(eda: any): Promise<any[]> {
	const list = await eda.sch_PrimitiveComponent.getAll();
	return Array.isArray(list) ? list : [];
}

/** 真实器件：带位号。电源标志 / 端口在浏览器版也会出现在 getAll() 里，但 designator 为空 */
function realComponents(list: any[]): any[] {
	return list.filter(item => !!pickField(item, 'designator', 'Designator'));
}

/** Protel2 网表的网络数（每个网络是一个以 "(" 单独成行的块）；读取失败返回 -1 */
async function countNets(eda: any): Promise<number> {
	try {
		const text = await eda.sch_Netlist.getNetlist('Protel2');
		if (typeof text !== 'string') {
			return -1;
		}
		return text.split(/\r?\n/).filter(line => line.trim() === '(').length;
	}
	catch {
		return -1;
	}
}

async function countWires(eda: any): Promise<number> {
	try {
		const ids = await eda.sch_PrimitiveWire.getAllPrimitiveId();
		return Array.isArray(ids) ? ids.length : -1;
	}
	catch {
		return -1;
	}
}

function pickField(item: any, ...names: string[]): string {
	for (const name of names) {
		try {
			const direct = item?.[name];
			if (direct !== undefined && direct !== null && direct !== '') {
				return String(direct);
			}
			const getter = `getState_${name.charAt(0).toUpperCase()}${name.slice(1)}`;
			if (typeof item?.[getter] === 'function') {
				const value = item[getter]();
				if (value !== undefined && value !== null && value !== '') {
					return String(value);
				}
			}
		}
		catch { /* ignore */ }
	}
	return '';
}

function pickId(item: any): string {
	return String(item?.primitiveId ?? item?.id ?? item?.uuid ?? '');
}

/** 读取属性图元回读坐标（3.x 与 4.x 都提供 getState_X / getState_Y / getState_Rotation） */
function readAttrNumber(attr: any, key: 'x' | 'y' | 'rotation'): number {
	try {
		const cap = key.charAt(0).toUpperCase() + key.slice(1);
		const getter = attr?.[`getState_${cap}`];
		const raw = typeof getter === 'function' ? getter.call(attr) : attr?.[key];
		if (raw === undefined || raw === null || raw === '') {
			return Number.NaN;
		}
		const value = Number(raw);
		return Number.isFinite(value) ? value : Number.NaN;
	}
	catch {
		return Number.NaN;
	}
}

async function resolveByDesignators(eda: any, designators: string[]): Promise<string[]> {
	const all = await components(eda);
	const ids: string[] = [];
	for (const designator of designators) {
		const matched = all.filter(item => pickField(item, 'designator', 'Designator') === designator);
		if (matched.length === 0) {
			throw new ToolError('DESIGNATOR_NOT_FOUND', `designator ${designator} not found on the schematic (use eda_schematic get_snapshot to list designators)`);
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
	const { eda, args } = ctx;
	const action = String(args.action || '');
	switch (action) {
		case 'get_snapshot': {
			await requireSch(ctx);
			const includePins = optionalArg(args, 'includePins', true);
			const all = await components(eda);
			const warnings: string[] = [];
			const items: any[] = [];
			// 电源标志 / 端口没有位号，不能当器件返回（否则消费方会当成缺位号器件）
			const others = all.filter(component => !pickField(component, 'designator', 'Designator'));
			const parts = realComponents(all);
			// 引脚逐器件读取（§4.9：一次只读一个器件，避免大结果）
			for (const component of parts.slice(0, 200)) {
				const entry: Record<string, any> = {
					primitiveId: pickId(component),
					designator: pickField(component, 'designator', 'Designator') || null,
					x: pickField(component, 'x') || null,
					y: pickField(component, 'y') || null,
					rotation: pickField(component, 'rotation') || null,
					mirror: pickField(component, 'mirror') || null,
				};
				if (includePins) {
					const id = entry.primitiveId;
					if (id && has(eda, 'sch_PrimitiveComponent', 'getAllPinsByPrimitiveId')) {
						try {
							const pins = await eda.sch_PrimitiveComponent.getAllPinsByPrimitiveId(id);
							entry.pins = (Array.isArray(pins) ? pins : []).slice(0, 64).map((pin: any) => ({
								pinNumber: pickField(pin, 'pinNumber') || null,
								pinName: pickField(pin, 'pinName') || null,
								x: pickField(pin, 'x') || null,
								y: pickField(pin, 'y') || null,
							}));
						}
						catch {
							warnings.push(`failed to read pins for ${entry.designator || id}`);
						}
					}
				}
				items.push(entry);
			}
			let wireCount = 0;
			try {
				const wireIds = await eda.sch_PrimitiveWire.getAllPrimitiveId();
				wireCount = Array.isArray(wireIds) ? wireIds.length : 0;
			}
			catch { /* ignore */ }
			if (parts.length > 200) {
				warnings.push(`more than 200 components; returning the first 200 of ${parts.length}`);
			}
			if (others.length > 0) {
				warnings.push(`${others.length} non-component primitives (power flags / ports, no designator) are excluded from components and listed under otherPrimitives`);
			}
			return ok(action, {
				components: items,
				otherPrimitives: others.slice(0, 200).map((item: any) => ({ primitiveId: pickId(item) || null })),
				otherCount: others.length,
				wireCount,
			}, warnings);
		}
		case 'move_components': {
			await requireSch(ctx);
			const items = Array.isArray(args.items) ? args.items : [];
			if (items.length === 0) {
				throw new ToolError('INVALID_PARAM', 'move_components requires an items array');
			}
			const results: any[] = [];
			for (const item of items) {
				const id = item.primitiveId ? String(item.primitiveId) : (await resolveByDesignators(eda, [String(item.designator || '')]))[0];
				const patch: Record<string, any> = { x: finiteNumber(item.x, 'item.x'), y: finiteNumber(item.y, 'item.y') };
				if (item.rotation !== undefined) {
					patch.rotation = finiteNumber(item.rotation, 'item.rotation');
				}
				if (item.mirror !== undefined) {
					patch.mirror = !!item.mirror;
				}
				await callMethod(eda, 'sch_PrimitiveComponent', 'modify', [id, patch]);
				const verify = await eda.sch_PrimitiveComponent.get(id);
				results.push({ id, applied: patch, verify: verify ?? null });
			}
			return ok(action, { moved: results.length, results });
		}
		case 'add_wires': {
			await requireSch(ctx);
			const wires = Array.isArray(args.wires) ? args.wires : [];
			if (wires.length === 0) {
				throw new ToolError('INVALID_PARAM', 'add_wires requires a wires array');
			}
			const created: any[] = [];
			const warnings: string[] = [];
			// Source 通道（v4.1.83+）写工程源数据，不依赖画布；浏览器版画布 create 只返回伪对象。
			// 3.x 浏览器版的 Source 写通道会阻塞渲染线程（3.2.217 实测），必须在调用前绕开，不能靠超时护栏
			const unstable = legacyBrowserUnstable(eda);
			// 3.2.217 浏览器版实测：画布通道单次写入 17 段会阻塞渲染器并导致扩展掉线约 50s（结果未知且部分落盘），
			// 6 段稳定、2 段/批多次调用稳定；限制单次 4 段，超出在写入前拒绝，避免掉线
			const legacyBatchLimit = 4;
			if (unstable && wires.length > legacyBatchLimit) {
				throw new ToolError('INVALID_PARAM', `add_wires on EDA 3.x browser editions writes through the canvas renderer (sch_PrimitiveWire.create): a single call with more than ${legacyBatchLimit} wires can block the renderer and drop the bridge connection (17 wires disconnected for ~50s on 3.2.217 and left a partial write). Split the wires into batches of at most ${legacyBatchLimit} and call add_wires repeatedly (e.g. 17 wires -> 5 calls); after a drop, read eda_schematic get_snapshot before resuming`);
			}
			const useSource = !unstable && has(eda, 'sch_SourcePrimitiveWire', 'add');
			if (unstable && has(eda, 'sch_SourcePrimitiveWire', 'add')) {
				warnings.push('the Source wire channel is disabled on EDA 3.x browser editions (it blocks the renderer thread and drops the bridge); falling back to sch_PrimitiveWire.create');
			}
			const sourceContext = useSource ? await resolveSourceContext(ctx, args) : null;
			for (const wire of wires) {
				const points = normalizePoints(wire.points, 'wire.points', 2);
				// 原理图导线只能水平 / 垂直（§4.9）
				for (let i = 1; i < points.length; i++) {
					if (points[i][0] !== points[i - 1][0] && points[i][1] !== points[i - 1][1]) {
						throw new ToolError('INVALID_PARAM', `wire segment ${i - 1}-${i} is diagonal; schematic wires must be horizontal or vertical`);
					}
				}
				const net = optionalArg(wire, 'net', '');
				if (useSource && sourceContext) {
					const result = await eda.sch_SourcePrimitiveWire.add({
						projectId: sourceContext.projectId,
						schematicName: sourceContext.schematicName,
						pageName: sourceContext.pageName,
						line: points,
						...(net ? { net } : {}),
					});
					if (result && result.ok === false) {
						throw new ToolError('WIRE_FAILED', `Source wire add failed: ${result.error?.code ?? ''} ${result.error?.message ?? ''}`.trim());
					}
					const resultNet = String(result?.value?.net ?? '');
					created.push({ primitiveId: result?.value?.primitiveId ?? result?.primitiveId ?? null, net: resultNet || null, via: 'source' });
					// Source 写入不吸附：端点没落在引脚端点上时 net 为空，网表也不会变化 —— 必须明确告知
					if (!resultNet) {
						warnings.push(`wire #${created.length} did not join a net (Source API does not snap): both endpoints must exactly match pin endpoints — read pin coordinates with eda_schematic get_snapshot (includePins: true) and retry; an unconnected wire will not appear in eda_check get_netlist`);
					}
					continue;
				}
				if (!has(eda, 'sch_PrimitiveWire', 'create')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version has neither sch_SourcePrimitiveWire.add (v4.1.83+) nor sch_PrimitiveWire.create; cannot draw wires');
				}
				// 画布降级：create 在浏览器版返回伪对象，按导线数量回读判定是否真的写入
				const countWires = async (): Promise<number> => {
					try {
						const ids = await withTimeout(ctx.host, eda.sch_PrimitiveWire.getAllPrimitiveId(), 5000, 'sch_PrimitiveWire.getAllPrimitiveId');
						return Array.isArray(ids) ? ids.length : 0;
					}
					catch {
						return -1;
					}
				};
				const before = await countWires();
				// 3.x 浏览器版的 create 要求内层数组是完整线段 [x1,y1,x2,y2]；点对数组 [[x,y],…] 会直接抛 create failed!
				const line = unstable
					? points.slice(1).map((point, index) => [points[index][0], points[index][1], point[0], point[1]])
					: points;
				const result = await withTimeout(ctx.host, eda.sch_PrimitiveWire.create(line, net), 15000, 'sch_PrimitiveWire.create');
				if (unstable) {
					// 画布写入异步生效，回读会滞后一拍
					await sleep(ctx.host, 500);
				}
				const after = await countWires();
				const countUnchanged = before >= 0 && after >= 0 && after <= before;
				if (countUnchanged && !unstable) {
					throw new ToolError('WIRE_FAILED', 'sch_PrimitiveWire.create returned without adding any wire (the browser edition canvas API returns a pseudo object); use the desktop client or upgrade to a version with sch_SourcePrimitiveWire.add (v4.1.83+)');
				}
				if (countUnchanged) {
					// 3.2 实测：同网络的导线会并入已有 primitive，图元计数不变并不代表没写入（网表已新增引脚）
					warnings.push(`wire #${created.length + 1}: the wire primitive count did not increase — EDA merges segments into an existing wire of the same net, or the write did not happen; confirm this connection with eda_check get_netlist before relying on it`);
				}
				created.push({ primitiveId: result?.primitiveId ?? result ?? null, net: net || null, via: 'canvas', verified: !countUnchanged });
			}
			return ok(action, { created, via: useSource ? 'source' : 'canvas' }, [...warnings, 'written wires are not verified connections: endpoints must land on pins; verify per-pin with eda_check({ action: "get_netlist" })']);
		}
		case 'add_net_label': {
			await requireSch(ctx);
			// 3.2.217 实测：createNetLabel 存在但 Promise 永不 resolve（白等 119s 直到 TOOL_TIMEOUT）
			rejectOnLegacyBrowser(eda, 'sch_PrimitiveAttribute.createNetLabel', 'Use add_net_flag (Power / Ground) on 3.x browser editions, or place net labels in the desktop client.');
			if (!has(eda, 'sch_PrimitiveAttribute', 'createNetLabel')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks sch_PrimitiveAttribute.createNetLabel (v4+); use add_net_flag (Power / Ground) on v3.2');
			}
			const x = finiteNumber(requireArg(args, 'x', action), 'x');
			const y = finiteNumber(requireArg(args, 'y', action), 'y');
			const net = requireArg(args, 'net', action);
			const result = await eda.sch_PrimitiveAttribute.createNetLabel(x, y, net);
			// Source 放置不吸附：标签只有落在导线 / 引脚端点上才会并入网络，连续快速创建时还可能滞后刷新
			await sleep(ctx.host, 150);
			return ok(action, { created: true, primitiveId: result?.primitiveId ?? result ?? null, net, x, y }, [
				`the label is placed at (${x}, ${y}) without snapping: it names a net only when it touches a wire or pin endpoint; confirm with eda_check get_netlist (a label in empty space does not create the net)`,
			]);
		}
		case 'add_net_flag': {
			await requireSch(ctx);
			const flagType = String(requireArg(args, 'flagType', action));
			const allowed = ['Power', 'Ground', 'AnalogGround', 'ProtectGround'];
			if (!allowed.includes(flagType)) {
				throw new ToolError('INVALID_PARAM', `flagType supports only ${allowed.join(' / ')}`);
			}
			const x = finiteNumber(requireArg(args, 'x', action), 'x');
			const y = finiteNumber(requireArg(args, 'y', action), 'y');
			const net = requireArg(args, 'net', action);
			const result = await callMethod(eda, 'sch_PrimitiveComponent', 'createNetFlag', [flagType, net, x, y]);
			return ok(action, { created: true, primitiveId: result?.primitiveId ?? result ?? null, flagType, net });
		}
		case 'set_page_size': {
			await requireSch(ctx);
			const size = String(requireArg(args, 'size', action)).toUpperCase();
			const allowed = ['A3', 'A4'];
			if (!allowed.includes(size)) {
				throw new ToolError('INVALID_PARAM', `size supports only ${allowed.join(' / ')} (other values are validated by the current EDA)`);
			}
			// Size 是写入专用 key，回读明细表不会返回（§4.9）
			// 图页明细表定义未就绪时 EDA 抛 DOCUMENT_NOT_READY；短暂重试后仍失败要给出可读原因
			let lastError: any = null;
			for (let attempt = 0; attempt < 3; attempt++) {
				try {
					const result = await callMethod(eda, 'dmt_Schematic', 'modifySchematicPageTitleBlock', [undefined, { Size: { showTitle: false, showValue: true, value: size } }]);
					return ok(action, { size, applied: result !== false, raw: result ?? null }, ['after resizing, check for out-of-page components with eda_view zoom_to_all + take_screenshot']);
				}
				catch (error) {
					lastError = error;
					if (!/NOT_READY|未就绪/i.test(errorText(error))) {
						throw new ToolError('PAGE_SIZE_FAILED', `modifySchematicPageTitleBlock failed: ${errorText(error)}`);
					}
					await sleep(ctx.host, 600);
				}
			}
			// 实测：API 新建的图页（createSchematicPage）titleBlockData 永远是空对象，重试不会就绪
			let keys = -1;
			try {
				const page = await eda.dmt_Schematic?.getSchematicPageInfo?.(String((await currentDocument(eda))?.uuid ?? ''));
				keys = page?.titleBlockData ? Object.keys(page.titleBlockData).length : -1;
			}
			catch { /* 只用于错误说明 */ }
			throw new ToolError('PAGE_TITLE_BLOCK_NOT_READY', `the current page has no title-block definition${keys >= 0 ? ` (titleBlockData has ${keys} keys)` : ''}, so the page size cannot be written: ${errorText(lastError)}. Pages created through createSchematicPage stay without a title block; open the page and set the size in the editor's page settings, copy an existing page (dmt_Schematic.copySchematicPage) or create the schematic with dmt_Schematic.createSchematic, whose built-in page carries the title block`);
		}
		case 'set_designator': {
			await requireSch(ctx);
			const items = Array.isArray(args.items) ? args.items : [];
			if (items.length === 0) {
				throw new ToolError('INVALID_PARAM', 'set_designator requires an items array ({ from | primitiveId, to?, x?, y?, rotation? })');
			}
			// 先全部解析 + 唯一性校验，再统一写入；任一冲突整体不写（§4.9）
			// to 改位号值；x / y / rotation 移动 / 旋转位号文字（属性图元，Key === 'Designator'）
			const all = await components(eda);
			const usedIds = new Set(all.map(pickId));
			const plans: Array<{ id: string; to: string }> = [];
			const moves: Array<{ id: string; patch: Record<string, any> }> = [];
			for (const item of items) {
				let id = item.primitiveId ? String(item.primitiveId) : '';
				if (!id) {
					id = (await resolveByDesignators(eda, [String(item.from || '')]))[0];
				}
				if (!usedIds.has(id)) {
					throw new ToolError('DESIGNATOR_NOT_FOUND', `primitiveId ${id} is not on the current schematic`);
				}
				const to = String(item.to || '');
				const hasMove = item.x !== undefined || item.y !== undefined || item.rotation !== undefined;
				if (to) {
					plans.push({ id, to });
				}
				if (hasMove) {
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
					moves.push({ id, patch });
				}
				if (!to && !hasMove) {
					throw new ToolError('INVALID_PARAM', 'each item needs `to` (rename) and/or x / y / rotation (designator text position / rotation)');
				}
			}
			const remaining = new Map<string, string>();
			for (const component of all) {
				const id = pickId(component);
				if (plans.some(plan => plan.id === id)) {
					continue;
				}
				remaining.set(id, pickField(component, 'designator', 'Designator'));
			}
			for (const plan of plans) {
				for (const [, existing] of remaining) {
					if (existing && existing === plan.to) {
						throw new ToolError('DESIGNATOR_CONFLICT', `designator ${plan.to} is already taken by another component; nothing was written`);
					}
				}
			}
			const results: any[] = [];
			for (const plan of plans) {
				await callMethod(eda, 'sch_PrimitiveComponent', 'modify', [plan.id, { designator: plan.to }]);
				const verify = await eda.sch_PrimitiveComponent.get(plan.id);
				results.push({ id: plan.id, to: plan.to, verify: verify ?? null });
			}
			const moved: any[] = [];
			const moveWarnings: string[] = [];
			for (const move of moves) {
				const attrId = await findDesignatorAttribute(eda, 'sch_PrimitiveAttribute', move.id);
				const applied: Record<string, any> = { ...move.patch };
				await callMethod(eda, 'sch_PrimitiveAttribute', 'modify', [attrId, applied]);
				const readBack = async (): Promise<{ x: number; y: number; rotation: number } | null> => {
					try {
						const attr = await eda.sch_PrimitiveAttribute.get(attrId);
						return { x: readAttrNumber(attr, 'x'), y: readAttrNumber(attr, 'y'), rotation: readAttrNumber(attr, 'rotation') };
					}
					catch {
						return null;
					}
				};
				let actual = await readBack();
				let signFlipped = false;
				// 3.2.217 浏览器版实测：modify 的 y 入参与 get 回读的 y 符号相反（4.1.128 桌面版一致）；
				// 按回读自动纠正一次，保证两个版本的文字都落在请求坐标
				if (actual && applied.y !== undefined && Number.isFinite(actual.y) && Math.abs(actual.y - applied.y) > 1e-6 && Math.abs(actual.y + applied.y) <= 1e-6) {
					applied.y = -applied.y;
					await callMethod(eda, 'sch_PrimitiveAttribute', 'modify', [attrId, applied]);
					actual = await readBack();
					signFlipped = true;
				}
				const coordOk = (want: any, got: number) => want === undefined || (Number.isFinite(got) && Math.abs(got - want) <= 1e-6);
				// 校验目标是「请求坐标」而不是实际写入的入参（3.x 自动取反后入参与回读符号相反）
				const verified = !!actual && coordOk(move.patch.x, actual.x) && coordOk(move.patch.y, actual.y);
				if (signFlipped) {
					moveWarnings.push(`designator text of ${move.id}: sch_PrimitiveAttribute.modify uses the opposite sign for y on this editor (verified on EDA 3.x browser editions); applied y=${applied.y} so the text lands at the requested y`);
				}
				if (actual && !verified) {
					moveWarnings.push(`designator text of ${move.id}: readback (${actual.x}, ${actual.y}) differs from the requested (${move.patch.x ?? actual.x}, ${move.patch.y ?? actual.y})`);
				}
				moved.push({ componentId: move.id, attrId: String(attrId), applied, ...(actual ? { verify: actual } : {}), verified, ...(signFlipped ? { ySignFlipped: true } : {}) });
			}
			return ok(action, {
				updated: results.length,
				moved: moved.length,
				results,
				moves: moved,
			}, [
				...(plans.length > 0 ? ['PCB designators are synced from the schematic: apply eda_pcb import_changes after editing; never edit PCB designators alone'] : []),
				...(moved.length > 0 ? ['designator text moved / rotated via the Designator attribute (sch_PrimitiveAttribute.modify); verify with the returned verify coordinates'] : []),
				...moveWarnings,
			]);
		}
		case 'place_component': {
			// 放置库里的已有器件到原理图（新建库条目用 eda_library create；移动已放置器件用 move）
			await requireSch(ctx);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const deviceUuid = requireArg(args, 'deviceUuid', action);
			const x = finiteNumber(requireArg(args, 'x', action), 'x');
			const y = finiteNumber(requireArg(args, 'y', action), 'y');
			const rotation = optionalArg(args, 'rotation', undefined as any);
			const warnings: string[] = [];
			// Source add 按 libraryUuid + name 放置，画布 create 需要完整器件条目：先解析一次
			let device: any = null;
			try {
				device = await eda.lib_Device?.get?.(deviceUuid, libraryUuid);
			}
			catch (error) {
				warnings.push(`could not read the device entry ${deviceUuid}: ${errorText(error)}`);
			}
			const deviceName = String(args.name ?? device?.name ?? '');
			// v4.1.83+ Source add 优先；更早版本 / 探测失败回退画布 create（§9.9）
			// 3.x 浏览器版的 Source add 会阻塞渲染线程（3.2.217 实测），直接走画布通道
			const unstable = legacyBrowserUnstable(eda);
			if (unstable && has(eda, 'sch_SourcePrimitiveComponent', 'add')) {
				warnings.push('the Source placement channel is disabled on EDA 3.x browser editions (it blocks the renderer thread and drops the bridge); using sch_PrimitiveComponent.create');
			}
			if (!unstable && has(eda, 'sch_SourcePrimitiveComponent', 'add')) {
				try {
					const sourceContext = await resolveSourceContext(ctx, args);
					if (!deviceName) {
						throw new ToolError('PLACE_FAILED', `could not resolve the device name for ${deviceUuid} (Source add places by libraryUuid + name); pass name explicitly, or use a version with the canvas create fallback`);
					}
					const result = await eda.sch_SourcePrimitiveComponent.add({
						projectId: sourceContext.projectId,
						schematicName: sourceContext.schematicName,
						pageName: sourceContext.pageName,
						libraryUuid,
						name: deviceName,
						x,
						y,
						...(rotation !== undefined ? { rotation } : {}),
						...(args.subPartName ? { subPartName: String(args.subPartName) } : {}),
						...(args.designator ? { designator: String(args.designator) } : {}),
						...(args.mirror !== undefined ? { mirror: !!args.mirror } : {}),
					});
					if (result && result.ok === false) {
						throw new ToolError('PLACE_FAILED', `Source add failed: ${String(result.error?.message || JSON.stringify(result.error))}`);
					}
					return ok(action, { placed: true, via: 'source', x, y, name: deviceName, primitiveId: result?.value?.primitiveId ?? result?.primitiveId ?? null, result: result?.value ?? result ?? null }, warnings);
				}
				catch (error) {
					// Source 通道失败（参数 / 目标页 / 器件解析）时继续走画布降级，不再直接 rethrow
					warnings.push(`Source add failed, falling back to canvas create: ${errorText(error)}`);
				}
			}
			if (!has(eda, 'sch_PrimitiveComponent', 'create')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version has neither sch_SourcePrimitiveComponent.add (v4.1.83+) nor sch_PrimitiveComponent.create');
			}
			const component = device ?? { libraryUuid, uuid: deviceUuid };
			if (unstable) {
				// 3.2.217 实测 create(device, x, y) 可用（画布路径仅此三个参数）；旋转 / 镜像在浏览器版不应用
				if (rotation !== undefined || args.mirror !== undefined) {
					warnings.push('rotation / mirror are not applied on EDA 3.x browser editions (the canvas create path takes the device and its position only); adjust them in the EDA UI');
				}
				const countComponents = async (): Promise<number> => {
					try {
						const ids = await withTimeout(ctx.host, eda.sch_PrimitiveComponent.getAllPrimitiveId(), 5000, 'sch_PrimitiveComponent.getAllPrimitiveId');
						return Array.isArray(ids) ? ids.length : 0;
					}
					catch {
						return -1;
					}
				};
				const before = await countComponents();
				const created = await withTimeout(ctx.host, eda.sch_PrimitiveComponent.create(component, x, y), 15000, 'sch_PrimitiveComponent.create');
				await sleep(ctx.host, 400);
				const after = await countComponents();
				if (before >= 0 && after >= 0 && after <= before) {
					throw new ToolError('PLACE_FAILED', 'sch_PrimitiveComponent.create returned but the component count did not increase; verify the page with eda_schematic get_snapshot — the device may lack a symbol in its library');
				}
				const primitiveId = created?.getState_PrimitiveId?.() ?? created?.primitiveId ?? null;
				return ok(action, { placed: true, via: 'canvas', x, y, name: deviceName || null, primitiveId, result: created ?? null }, warnings);
			}
			const result = await callMethod(eda, 'sch_PrimitiveComponent', 'create', [component, x, y, args.subPartName, rotation, args.mirror]);
			const primitiveId = result?.getState_PrimitiveId?.() ?? result?.primitiveId ?? null;
			if (!primitiveId) {
				throw new ToolError('PLACE_FAILED', 'sch_PrimitiveComponent.create returned without a primitiveId; the canvas may have rejected the device (libraries must contain the device and its symbol)');
			}
			return ok(action, { placed: true, via: 'canvas', x, y, name: deviceName || null, primitiveId, result: result ?? null }, warnings);
		}
		case 'delete_primitives': {
			await requireSch(ctx);
			const designators = Array.isArray(args.designators) ? args.designators.map(String) : [];
			const primitiveIds = Array.isArray(args.primitiveIds) ? args.primitiveIds.map(String) : [];
			if (designators.length === 0 && primitiveIds.length === 0) {
				throw new ToolError('INVALID_PARAM', 'delete_primitives requires designators or primitiveIds');
			}
			const deleted: string[] = [];
			const warnings: string[] = [];
			for (const id of await resolveByDesignators(eda, designators)) {
				await callMethod(eda, 'sch_PrimitiveComponent', 'delete', [id]);
				deleted.push(id);
			}
			for (const id of primitiveIds) {
				let removed = false;
				let lastError: any = null;
				for (const [path, method] of [['sch_PrimitiveComponent', 'delete'], ['sch_PrimitiveWire', 'delete'], ['sch_PrimitiveAttribute', 'delete']] as const) {
					if (!has(eda, path, method)) {
						continue;
					}
					try {
						await (eda as any)[path][method](id);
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
			return ok(action, { deleted }, [...warnings, 'after deleting components / wires, verify connections with eda_check({ action: "get_netlist" })']);
		}
		case 'import_changes': {
			// 3.2.217 浏览器版实测：sch_Document.importChanges 弹出确认框后 Promise 一直不返回（force 被忽略），
			// 任务挂到超时并可能拖断运行时；调用前拒绝，指向可用的 PCB 侧导入
			rejectOnLegacyBrowser(eda, 'sch_Document.importChanges', 'Schematic-side import (PCB → schematic) blocks on EDA 3.x browser editions — use eda_pcb import_changes to push schematic changes to the PCB (it shows the confirmation dialog and returns pendingConfirmation), or run the schematic import in the desktop client.');
			// 方向固定 PCB → 原理图（§4.9）
			const doc = await currentDocument(eda);
			if (!doc || Number(doc.documentType) !== DOC_TYPE_SCHEMATIC_PAGE) {
				const target = args.pageUuid || args.pageName;
				if (!target) {
					throw new ToolError('DOC_NOT_ACTIVE', 'no active schematic page; pass pageUuid / pageName or open the target schematic with eda_project open_page first');
				}
				const pages = await (async () => {
					try {
						const list = await eda.dmt_Schematic.getAllSchematicPagesInfo();
						return Array.isArray(list) ? list : [];
					}
					catch {
						return [];
					}
				})();
				const matched = pages.filter((page: any) => page.uuid === target || page.name === target);
				if (matched.length === 0) {
					throw new ToolError('PAGE_NOT_FOUND', `schematic page "${target}" not found; available: ${JSON.stringify(pages.map((page: any) => page.name))}`);
				}
				const tabId = await callMethod(eda, 'dmt_EditorControl', 'openDocument', [matched[0].uuid]);
				if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
					await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), 8000);
				}
			}
			const force = optionalArg(args, 'force', true);
			// 导入前记录网络 / 导线，导入后对比：sch_Document.importChanges 是 PCB→原理图 的「全量导入」，
			// 浏览器版会重建设计并丢掉 Source 通道写入、PCB 里没有对应变更的导线 / 标签
			const netsBefore = await countNets(eda);
			const wiresBefore = await countWires(eda);
			const imported = await callMethod(eda, 'sch_Document', 'importChanges', [force]);
			if (!force) {
				return ok(action, { applied: false, pendingConfirmation: true, raw: imported, note: 'the import confirmation dialog appeared; do not treat it as applied — have the user confirm in EDA, or use force: true' });
			}
			// 等原理图内部数据一致后再回读（v4.1.118+ 且原理图激活时可用）
			if (has(eda, 'sch_Document', 'waitForAllDocsConsistent')) {
				try {
					await eda.sch_Document.waitForAllDocsConsistent();
				}
				catch { /* 回读兜底 */ }
			}
			const warnings = ['sch_Document.importChanges imports PCB→schematic (从 PCB 导入变更) and replaces schematic-side content; to push schematic changes to the PCB use eda_pcb import_changes instead'];
			const parts = realComponents(await components(eda));
			const netsAfter = await countNets(eda);
			const wiresAfter = await countWires(eda);
			if (wiresBefore >= 0 && wiresAfter >= 0 && wiresAfter < wiresBefore) {
				warnings.push(`the import removed ${wiresBefore - wiresAfter} wire(s) (${wiresBefore} -> ${wiresAfter}): schematic wiring not present in the PCB was replaced — verify with eda_check get_netlist and redraw what is missing`);
			}
			if (netsBefore > 0 && netsAfter >= 0 && netsAfter < netsBefore) {
				warnings.push(`netlist shrank from ${netsBefore} to ${netsAfter} net(s): the schematic lost connections; verify with eda_check get_netlist before continuing`);
			}
			return ok(action, {
				applied: imported === true || imported?.ok === true,
				raw: imported,
				componentCount: parts.length,
				netsBefore,
				netsAfter,
				wiresBefore,
				wiresAfter,
			}, warnings);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_schematic does not support action ${action} (get_snapshot / place_component / move_components / add_wires / add_net_label / add_net_flag / set_page_size / set_designator / delete_primitives / import_changes)`);
	}
}
