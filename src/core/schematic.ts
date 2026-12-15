/**
 * eda_schematic（§4.9）：显式坐标移动 / 画导线 / 网络标签 / 电源地 / 图页尺寸 / 位号 / 删除 / 导入变更。
 *
 * v3.2 降级（§9.9）：add_net_label（v4+）探测失败返回 UNSUPPORTED_IN_VERSION；其余画布 API v3.2 基线可用。
 * 新建器件不在本工具（eda_library place）。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, currentDocument, DOC_TYPE_SCHEMATIC_PAGE, findDesignatorAttribute, finiteNumber, has, normalizePoints, ok, optionalArg, requireArg, requireDocType, ToolError } from './tool-kit';

async function requireSch(ctx: ToolCtx): Promise<any> {
	return await requireDocType(ctx.eda, DOC_TYPE_SCHEMATIC_PAGE, 'schematic page');
}

async function components(eda: any): Promise<any[]> {
	const list = await eda.sch_PrimitiveComponent.getAll();
	return Array.isArray(list) ? list : [];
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
			// 引脚逐器件读取（§4.9：一次只读一个器件，避免大结果）
			for (const component of all.slice(0, 200)) {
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
			if (all.length > 200) {
				warnings.push(`more than 200 components; returning the first 200 of ${all.length}`);
			}
			return ok(action, { components: items, wireCount }, warnings);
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
			for (const wire of wires) {
				const points = normalizePoints(wire.points, 'wire.points', 2);
				// 原理图导线只能水平 / 垂直（§4.9）
				for (let i = 1; i < points.length; i++) {
					if (points[i][0] !== points[i - 1][0] && points[i][1] !== points[i - 1][1]) {
						throw new ToolError('INVALID_PARAM', `wire segment ${i - 1}-${i} is diagonal; schematic wires must be horizontal or vertical`);
					}
				}
				const net = optionalArg(wire, 'net', '');
				const result = await callMethod(eda, 'sch_PrimitiveWire', 'create', [points, net]);
				created.push({ primitiveId: result?.primitiveId ?? result ?? null, net: net || null });
			}
			return ok(action, { created }, ['written wires are not verified connections: endpoints must land on pins; verify per-pin with eda_check({ action: "get_netlist" })']);
		}
		case 'add_net_label': {
			await requireSch(ctx);
			if (!has(eda, 'sch_PrimitiveAttribute', 'createNetLabel')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks sch_PrimitiveAttribute.createNetLabel (v4+); use add_net_flag (Power / Ground) on v3.2');
			}
			const x = finiteNumber(requireArg(args, 'x', action), 'x');
			const y = finiteNumber(requireArg(args, 'y', action), 'y');
			const net = requireArg(args, 'net', action);
			const result = await eda.sch_PrimitiveAttribute.createNetLabel(x, y, net);
			return ok(action, { created: true, primitiveId: result?.primitiveId ?? result ?? null, net });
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
			const result = await callMethod(eda, 'dmt_Schematic', 'modifySchematicPageTitleBlock', [undefined, { Size: { showTitle: false, showValue: true, value: size } }]);
			return ok(action, { size, applied: result !== false, raw: result ?? null }, ['after resizing, check for out-of-page components with eda_view zoom_to_all + take_screenshot']);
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
			for (const move of moves) {
				const attrId = await findDesignatorAttribute(eda, 'sch_PrimitiveAttribute', move.id);
				await callMethod(eda, 'sch_PrimitiveAttribute', 'modify', [attrId, move.patch]);
				moved.push({ componentId: move.id, attrId: String(attrId), applied: move.patch });
			}
			return ok(action, {
				updated: results.length,
				moved: moved.length,
				results,
				moves: moved,
			}, [
				...(plans.length > 0 ? ['PCB designators are synced from the schematic: apply eda_pcb import_changes after editing; never edit PCB designators alone'] : []),
				...(moved.length > 0 ? ['designator text moved / rotated via the Designator attribute (sch_PrimitiveAttribute.modify); read back with get to confirm'] : []),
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
			// v4.1.83+ Source add 优先；更早版本 / 探测失败回退画布 create（§9.9）
			if (has(eda, 'sch_SourcePrimitiveComponent', 'add')) {
				try {
					const result = await eda.sch_SourcePrimitiveComponent.add({
						libraryUuid,
						deviceUuid,
						x,
						y,
						...(rotation !== undefined ? { rotation } : {}),
						...(args.projectId ? { projectId: args.projectId } : {}),
						...(args.schematicName ? { schematicName: args.schematicName } : {}),
						...(args.pageName ? { pageName: args.pageName } : {}),
					});
					if (result && result.ok === false) {
						throw new ToolError('PLACE_FAILED', `Source add failed: ${String(result.error?.message || JSON.stringify(result.error))}`);
					}
					return ok(action, { placed: true, via: 'source', x, y, primitiveId: result?.value?.primitiveId ?? result?.primitiveId ?? null, result: result?.value ?? result ?? null }, warnings);
				}
				catch (error) {
					if (error instanceof ToolError) {
						throw error;
					}
					warnings.push(`Source add failed, falling back to canvas create: ${String((error as any)?.message || error)}`);
				}
			}
			if (!has(eda, 'sch_PrimitiveComponent', 'create')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version has neither sch_SourcePrimitiveComponent.add (v4.1.83+) nor sch_PrimitiveComponent.create');
			}
			const result = await callMethod(eda, 'sch_PrimitiveComponent', 'create', [{ libraryUuid, deviceUuid }, x, y]);
			return ok(action, { placed: true, via: 'canvas', x, y, primitiveId: result?.primitiveId ?? null, result: result ?? null }, warnings);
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
					try {
						await eda.dmt_EditorControl.waitForDocumentReady(tabId);
					}
					catch { /* 回读确认兜底 */ }
				}
			}
			const force = optionalArg(args, 'force', true);
			const imported = await callMethod(eda, 'sch_Document', 'importChanges', [force]);
			if (!force) {
				return ok(action, { applied: false, pendingConfirmation: true, raw: imported, note: 'the import confirmation dialog appeared; do not treat it as applied — have the user confirm in EDA, or use force: true' });
			}
			const all = await components(eda);
			return ok(action, {
				applied: imported === true || imported?.ok === true,
				raw: imported,
				componentCount: all.length,
			}, ['after importing, verify connections with eda_check({ action: "get_netlist" })']);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_schematic does not support action ${action} (get_snapshot / place_component / move_components / add_wires / add_net_label / add_net_flag / set_page_size / set_designator / delete_primitives / import_changes)`);
	}
}
