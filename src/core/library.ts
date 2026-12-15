/**
 * eda_library（§4.4）：库列表 / 搜索 / 绑定 / 复制 / 创建（骨架 + 几何双通道）/ 属性修改 / 渲染图。
 * 放置器件已迁至 eda_schematic / eda_pcb 的 place_component。
 *
 * v3.2 降级（§9.4）：batchSearchDevices（4.1.103+）回退 search；create / wizard / documentSource /
 * getRenderImage 均 beta，运行时探测，失败返回 UNSUPPORTED_IN_VERSION。
 */
import type { ToolCtx } from './tool-kit';
import { blobToBase64, callMethod, has, ok, optionalArg, rejectSystemLibrary, requireArg, ToolError } from './tool-kit';

/** scope / libraryUuid → 归属库 UUID（§4.4.2） */
async function resolveLibrary(ctx: ToolCtx, scope: string, libraryUuid?: string): Promise<string> {
	const { eda } = ctx;
	switch (scope) {
		case 'system':
			return await callMethod(eda, 'lib_LibrariesList', 'getSystemLibraryUuid');
		case 'personal':
			return await callMethod(eda, 'lib_LibrariesList', 'getPersonalLibraryUuid');
		case 'project': {
			const uuid = await eda.lib_LibrariesList?.getProjectLibraryUuid?.();
			if (!uuid) {
				throw new ToolError('PROJECT_LIBRARY_UNAVAILABLE', 'no project is open so the project library is unavailable; run eda_project open first, or use personal / library scope');
			}
			return String(uuid);
		}
		case 'library': {
			if (!libraryUuid) {
				throw new ToolError('INVALID_PARAM', 'scope: "library" requires libraryUuid (list usable libraries with eda_library list_libraries)');
			}
			return String(libraryUuid);
		}
		default:
			throw new ToolError('INVALID_PARAM', `scope supports only system / personal / project / library / all-user; got: ${scope}`);
	}
}

/** batchSearchDevices 的 uid 映射（§4.4.2）：lcsc=系统库、mine=个人库、user=全部非系统库、其余为 owner UUID */
async function batchUid(ctx: ToolCtx, scope: string, libraryUuid?: string): Promise<string> {
	switch (scope) {
		case 'system':
			return 'lcsc';
		case 'personal':
			return 'mine';
		case 'all-user':
			return 'user';
		default:
			return await resolveLibrary(ctx, scope, libraryUuid);
	}
}

/** 料号：顶层 supplierId 已废弃，新版本放在 otherProperty['Supplier Part'] */
function pickSupplierId(item: any): any {
	return item?.supplierId ?? item?.otherProperty?.['Supplier Part'] ?? item?.otherProperty?.supplierId ?? item?.lcsc ?? null;
}

/** 单个搜索结果 → 扁平器件摘要；没有 uuid / name 的幽灵条目返回 null（宁可空数组，也不伪成功） */
function normalizeDevice(item: any): Record<string, any> | null {
	if (!item || typeof item !== 'object') {
		return null;
	}
	const uuid = item.uuid ?? item.deviceUuid ?? null;
	const name = item.name ?? item.deviceName ?? item.displayTitle ?? item.title ?? null;
	if (!uuid && !name) {
		return null;
	}
	const association = (value: any) => (value && typeof value === 'object'
		? { uuid: value.uuid ?? null, name: value.displayTitle ?? value.name ?? null }
		: null);
	return {
		libraryUuid: item.libraryUuid ?? item.libUuid ?? null,
		uuid,
		name,
		description: item.description ?? null,
		supplierId: pickSupplierId(item),
		symbol: association(item.symbol),
		footprint: association(item.footprint),
		model3D: association(item.model3D),
	};
}

/** 把各种返回形态（数组 / {devices|items|results} / 单个对象）统一成数组；空对象当作空结果 */
function toResultList(raw: any): any[] {
	if (Array.isArray(raw)) {
		return raw;
	}
	if (raw && typeof raw === 'object') {
		for (const key of ['devices', 'items', 'results', 'data']) {
			if (Array.isArray((raw as any)[key])) {
				return (raw as any)[key];
			}
		}
		return Object.keys(raw).length > 0 ? [raw] : [];
	}
	return [];
}

/** 批量搜索分组 → 每个词一条记录（devices 已扁平化） */
function normalizeGroup(group: any, limit: number): Record<string, any> {
	const rawDevices = Array.isArray(group?.devices) ? group.devices : [];
	const devices = rawDevices.map(normalizeDevice).filter(Boolean) as Record<string, any>[];
	return {
		wd: group?.wd ?? null,
		total: Number.isFinite(Number(group?.total)) ? Number(group.total) : devices.length,
		count: devices.length,
		devices: devices.slice(0, limit),
	};
}

function clampLimit(value: any, fallback = 10): number {
	return Math.min(Math.max(Number(value) || fallback, 1), 50);
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args } = ctx;
	const action = String(args.action || '');
	switch (action) {
		case 'list_libraries': {
			const warnings: string[] = [];
			const list: any[] = [];
			const push = async (label: string, type: string, method: string) => {
				try {
					const uuid = await (eda.lib_LibrariesList as any)[method]();
					if (uuid) {
						list.push({ name: label, type, uuid: String(uuid), isSystem: type === 'system' });
					}
				}
				catch {
					warnings.push(`${label} (${method}) unavailable; this version may lack that API`);
				}
			};
			await push('系统库', 'system', 'getSystemLibraryUuid');
			await push('个人库', 'personal', 'getPersonalLibraryUuid');
			await push('工程库', 'project', 'getProjectLibraryUuid');
			await push('收藏库', 'favorite', 'getFavoriteLibraryUuid');
			try {
				const others = await eda.lib_LibrariesList?.getAllLibrariesList?.();
				for (const item of Array.isArray(others) ? others : []) {
					list.push({ name: String(item.name ?? item.libraryName ?? '其他库'), type: item.isSystem ? 'system' : 'user', uuid: String(item.uuid ?? item.libraryUuid ?? ''), isSystem: !!item.isSystem });
				}
			}
			catch {
				warnings.push('getAllLibrariesList unavailable: team / other private libraries cannot be listed (that API excludes system / personal / project / favorite libraries)');
			}
			return ok(action, { libraries: list }, warnings);
		}
		case 'search_devices': {
			const scope = String(optionalArg(args, 'scope', 'system'));
			const limit = clampLimit(optionalArg(args, 'limit', 10));
			const lcsc = args.lcsc ? String(args.lcsc) : null;
			const query = args.query ? String(args.query) : '';
			const libraryUuid = args.libraryUuid ? String(args.libraryUuid) : undefined;
			const warnings: string[] = [];

			// 按立创 C 编号精确查询（仅系统库）
			if (lcsc) {
				if (scope !== 'system') {
					throw new ToolError('INVALID_PARAM', 'lcsc is only valid with scope: "system" (non-system libraries have no LCSC part numbers; never filter by C-number)');
				}
				let raw: any;
				let usedFallback = false;
				if (has(eda, 'lib_Device', 'getByLcscIds')) {
					try {
						raw = await eda.lib_Device.getByLcscIds(lcsc);
					}
					catch (error) {
						warnings.push(`getByLcscIds failed: ${String((error as any)?.message || error)}`);
					}
				}
				if (raw === undefined || raw === null) {
					if (!has(eda, 'lib_Device', 'searchByProperties')) {
						throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks getByLcscIds / searchByProperties; cannot fetch by LCSC number');
					}
					raw = await eda.lib_Device.searchByProperties({ supplierId: lcsc });
					usedFallback = true;
				}
				const list = toResultList(raw);
				const devices = list.map(normalizeDevice).filter(Boolean) as Record<string, any>[];
				if (list.length > 0 && devices.length === 0) {
					throw new ToolError('RESULT_MAPPING_FAILED', `the library returned ${list.length} record(s) but none carried a uuid or name; inspect the raw shape with eda_call (className LIB_Device) before relying on this result`);
				}
				if (usedFallback) {
					warnings.push('getByLcscIds was unavailable or failed; used searchByProperties({ supplierId }) instead (returns the same fields)');
				}
				return ok(action, { scope, query: lcsc, total: devices.length, count: devices.length, devices: devices.slice(0, limit) }, warnings);
			}

			if (!query) {
				throw new ToolError('INVALID_PARAM', 'search requires query (or lcsc under scope: "system")');
			}

			// 首选 batchSearchDevices（4.1.103+）：返回按搜索词分组，器件在 group.devices 里
			if (has(eda, 'lib_Device', 'batchSearchDevices')) {
				const uid = await batchUid(ctx, scope, libraryUuid);
				try {
					const raw = await eda.lib_Device.batchSearchDevices({ uid, queries: [{ wd: query, limit }] });
					const groups = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : Array.isArray(raw?.groups) ? raw.groups : [];
					const group = groups[0];
					const rawDevices: any[] = Array.isArray(group?.devices) ? group.devices : [];
					const devices = rawDevices.map(normalizeDevice).filter(Boolean) as Record<string, any>[];
					if (rawDevices.length > 0 && devices.length === 0) {
						throw new ToolError('RESULT_MAPPING_FAILED', `batchSearchDevices returned ${rawDevices.length} record(s) but none carried a uuid / name / displayTitle; the result shape may have changed — inspect it with eda_call (className LIB_Device, methodName batchSearchDevices) before retrying`);
					}
					const record = normalizeGroup(group, limit);
					if (devices.length === 0) {
						warnings.push('no hits: check the keyword spelling, or confirm the scope with eda_library list_libraries; system searches accept LCSC part numbers and fuzzy names');
					}
					return ok(action, { scope, query, total: record.total, count: record.count, devices: record.devices }, warnings);
				}
				catch (error) {
					if (error instanceof ToolError) {
						throw error;
					}
					// 全离线 / 冷启动 / 后端不可用：降级到 search
					warnings.push(`batchSearchDevices failed, falling back to lib_Device.search: ${String((error as any)?.message || error)}`);
				}
			}

			// v3.2 / 离线降级：search(key, libraryUuid, classification, symbolType, itemsOfPage, page)
			const uuid = scope === 'all-user' ? await resolveLibrary(ctx, 'personal') : await resolveLibrary(ctx, scope, libraryUuid);
			if (scope === 'all-user') {
				warnings.push('this version lacks batchSearchDevices; cannot search all non-system libraries at once — fell back to the resolved personal library');
			}
			// 系统库是 search 的默认库，传 undefined（文档语义），其余传解析出的库 UUID
			const libArg = scope === 'system' ? undefined : uuid;
			const raw = await callMethod(eda, 'lib_Device', 'search', [query, libArg, undefined, undefined, limit, 1]);
			const list = toResultList(raw);
			const devices = list.map(normalizeDevice).filter(Boolean) as Record<string, any>[];
			if (list.length > 0 && devices.length === 0) {
				throw new ToolError('RESULT_MAPPING_FAILED', `lib_Device.search returned ${list.length} record(s) but none carried a uuid or name; inspect the raw shape with eda_call before relying on this result`);
			}
			return ok(action, { scope, query, total: devices.length, count: devices.length, devices: devices.slice(0, limit) }, [...warnings, ...devices.length === 0 ? ['no hits: non-system libraries may not match this keyword; try another keyword or confirm ownership with eda_library list_libraries'] : []]);
		}
		case 'batch_search_devices': {
			const scope = String(optionalArg(args, 'scope', 'system'));
			const defaultLimit = clampLimit(optionalArg(args, 'limit', 10));
			const input: any[] = Array.isArray(args.queries) ? args.queries : args.query ? [args.query] : [];
			if (input.length === 0) {
				throw new ToolError('INVALID_PARAM', 'batch_search_devices requires queries (string[] or [{ wd, limit?, offset? }])');
			}
			if (!has(eda, 'lib_Device', 'batchSearchDevices')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Device.batchSearchDevices (v4.1.103+); call search_devices once per keyword instead');
			}
			const libraryUuid = args.libraryUuid ? String(args.libraryUuid) : undefined;
			const uid = await batchUid(ctx, scope, libraryUuid);
			const queries = input.slice(0, 100).map((item: any) => {
				if (typeof item === 'string') {
					return { wd: item, limit: defaultLimit };
				}
				const wd = String(item?.wd ?? item?.query ?? '').trim();
				if (!wd) {
					throw new ToolError('INVALID_PARAM', 'each queries entry needs wd (a non-empty search keyword)');
				}
				const entry: Record<string, any> = { wd, limit: clampLimit(item?.limit ?? defaultLimit) };
				if (item?.offset !== undefined) {
					entry.offset = Math.max(0, Number(item.offset) || 0);
				}
				return entry;
			});
			const warnings: string[] = [];
			let raw: any;
			try {
				raw = await eda.lib_Device.batchSearchDevices({ uid, queries });
			}
			catch (error) {
				throw new ToolError('SEARCH_FAILED', `batchSearchDevices failed: ${String((error as any)?.message || error)} (a full-offline client has no system library; search a personal library instead, or retry once the library list is ready)`);
			}
			const rawGroups: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : Array.isArray(raw?.groups) ? raw.groups : [];
			const groups = rawGroups.map((group: any) => normalizeGroup(group, defaultLimit));
			const total = groups.reduce((sum: number, group: Record<string, any>) => sum + (Number(group.total) || 0), 0);
			if (groups.length === 0) {
				warnings.push('no hits for any keyword: check spelling, or confirm the scope with eda_library list_libraries');
			}
			return ok(action, { scope, queries: queries.map((query: Record<string, any>) => query.wd), total, count: groups.reduce((sum: number, group: Record<string, any>) => sum + group.count, 0), groups }, warnings);
		}
		case 'search_footprints':
		case 'search_models3d': {
			const scope = String(optionalArg(args, 'scope', 'system'));
			const limit = Math.min(Math.max(Number(optionalArg(args, 'limit', 10)) || 10, 1), 50);
			const query = requireArg(args, 'query', action);
			const libraryUuid = args.libraryUuid ? String(args.libraryUuid) : undefined;
			const path = action === 'search_footprints' ? 'lib_Footprint' : 'lib_3DModel';
			const uuid = await resolveLibrary(ctx, scope === 'all-user' ? 'personal' : scope, libraryUuid);
			const warnings: string[] = [];
			if (!has(eda, path, 'search')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.search; cannot search ${action === 'search_footprints' ? 'footprints' : '3D models'}`);
			}
			const raw = await callMethod(eda, path, 'search', [query, uuid, undefined, limit, 1]);
			const items = (Array.isArray(raw) ? raw : []).map((item: any) => ({
				libraryUuid: item?.libraryUuid ?? null,
				uuid: item?.uuid ?? null,
				name: item?.name ?? null,
				description: item?.description ?? null,
			}));
			if (scope === 'all-user') {
				warnings.push('this version lacks the batch API; all-user fell back to searching the resolved library');
			}
			return ok(action, { scope, items: items.slice(0, limit) }, warnings);
		}
		case 'bind_footprint': {
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const targetUuid = requireArg(args, 'targetUuid', action);
			const footprintUuid = requireArg(args, 'footprintUuid', action);
			const footprintLibraryUuid = requireArg(args, 'footprintLibraryUuid', action);
			const systemUuid = has(eda, 'lib_LibrariesList', 'getSystemLibraryUuid') ? await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => null) : null;
			rejectSystemLibrary(libraryUuid, systemUuid);
			if (!has(eda, 'lib_Device', 'modify')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Device.modify; cannot bind footprints');
			}
			// 参数顺序随版本变化（§4.2.4）：失败信息会带 EDA 原始报错，按 eda_api({ className: 'LIB_Device', methodName: 'modify' }) 核对
			await eda.lib_Device.modify(targetUuid, libraryUuid, undefined, { association: { footprintUuid, footprint: { uuid: footprintUuid, libraryUuid: footprintLibraryUuid } } });
			let verify = null;
			try {
				verify = await eda.lib_Device.get(targetUuid);
			}
			catch { /* ignore */ }
			return ok(action, { bound: true, targetUuid, footprintUuid, verify });
		}
		case 'bind_model3d': {
			const target = String(optionalArg(args, 'target', 'device'));
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const targetUuid = requireArg(args, 'targetUuid', action);
			const modelUuid = requireArg(args, 'modelUuid', action);
			const modelLibraryUuid = requireArg(args, 'modelLibraryUuid', action);
			const modelName = optionalArg(args, 'modelName', undefined as any);
			const systemUuid = has(eda, 'lib_LibrariesList', 'getSystemLibraryUuid') ? await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => null) : null;
			rejectSystemLibrary(libraryUuid, systemUuid);
			if (target === 'device') {
				if (!has(eda, 'lib_Device', 'modify')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Device.modify');
				}
				await eda.lib_Device.modify(targetUuid, libraryUuid, undefined, { association: { model3D: { uuid: modelUuid, libraryUuid: modelLibraryUuid } } });
			}
			else if (target === 'footprint') {
				// 封装绑定 3D 模型是 v4+ 能力：modify 没有 model3D 参数时按 UNSUPPORTED_IN_VERSION 处理（§4.2.6）
				if (!has(eda, 'lib_Footprint', 'modify')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Footprint.modify (footprint model3D binding needs v4+)');
				}
				try {
					await eda.lib_Footprint.modify(targetUuid, libraryUuid, undefined, undefined, undefined, undefined, { name: modelName, uuid: modelUuid, libraryUuid: modelLibraryUuid });
				}
				catch (error) {
					const message = String((error as any)?.message || error);
					throw new ToolError('BIND_MODEL3D_FAILED', `footprint model3D binding failed (lib_Footprint.modify parameter order varies by version — verify with eda_api({ className: 'LIB_Footprint', methodName: 'modify' })): ${message}`);
				}
			}
			else {
				throw new ToolError('INVALID_PARAM', 'target supports only device / footprint');
			}
			let verify = null;
			try {
				verify = target === 'device' ? await eda.lib_Device.get(targetUuid) : await eda.lib_Footprint.get(targetUuid);
			}
			catch { /* ignore */ }
			return ok(action, { bound: true, target, targetUuid, modelUuid, verify });
		}
		case 'copy_entry': {
			const kind = String(optionalArg(args, 'kind', 'device'));
			const sourceUuid = requireArg(args, 'sourceUuid', action);
			const sourceLibraryUuid = requireArg(args, 'sourceLibraryUuid', action);
			const targetLibraryUuid = String(requireArg(args, 'targetLibraryUuid', action));
			const newName = requireArg(args, 'newName', action);
			const resolved = targetLibraryUuid === 'project'
				? await resolveLibrary(ctx, 'project')
				: targetLibraryUuid;
			const path = kind === 'footprint' ? 'lib_Footprint' : kind === 'symbol' ? 'lib_Symbol' : 'lib_Device';
			if (!has(eda, path, 'copy')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.copy`);
			}
			const newUuid = await callMethod(eda, path, 'copy', [sourceUuid, sourceLibraryUuid, resolved, [], newName]);
			if (!newUuid) {
				throw new ToolError('COPY_FAILED', `${path}.copy returned no new UUID: the target library may already contain "${newName}"; retry with a different newName`);
			}
			return ok(action, { kind, sourceUuid, sourceLibraryUuid, targetLibraryUuid: resolved, newName, newUuid: String(newUuid), note: 'operate on the copy afterwards; never modify the system library directly' });
		}
		case 'create_device':
		case 'create_footprint':
		case 'create_symbol': {
			const kind = action === 'create_device' ? 'device' : action === 'create_footprint' ? 'footprint' : 'symbol';
			const libraryUuid = String(requireArg(args, 'libraryUuid', action));
			const name = requireArg(args, 'name', action);
			const systemUuid = has(eda, 'lib_LibrariesList', 'getSystemLibraryUuid') ? await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => null) : null;
			rejectSystemLibrary(libraryUuid, systemUuid);
			const warnings: string[] = [];
			let uuid: any = null;
			if (kind === 'device') {
				if (!has(eda, 'lib_Device', 'create')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Device.create (verified present on 4.1.128, beta)');
				}
				uuid = await eda.lib_Device.create(libraryUuid, name, Array.isArray(args.classification) ? args.classification : [], args.association ?? undefined, args.description ?? undefined, args.property ?? undefined);
			}
			else if (kind === 'footprint') {
				if (!has(eda, 'lib_Footprint', 'create')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Footprint.create (verified present on 4.1.128, beta)');
				}
				uuid = await eda.lib_Footprint.create(libraryUuid, name, Array.isArray(args.classification) ? args.classification : [], args.description ?? undefined, args.otherProperty ?? undefined, args.model3D ?? undefined);
			}
			else if (kind === 'symbol') {
				if (!has(eda, 'lib_Symbol', 'create')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Symbol.create');
				}
				uuid = await eda.lib_Symbol.create(libraryUuid, name, Array.isArray(args.classification) ? args.classification : []);
			}
			else {
				throw new ToolError('INVALID_PARAM', 'kind supports only device / footprint / symbol');
			}
			if (!uuid) {
				throw new ToolError('CREATE_FAILED', `${kind} creation failed: the target library may already contain "${name}"`);
			}
			uuid = String(uuid);

			// 几何通道 A：向导参数化生成（v4.1.109+；会先清空画布图元，只用于新建条目）
			const wizard = args.wizard && typeof args.wizard === 'object' ? args.wizard : null;
			if (wizard) {
				const geometryPath = kind === 'symbol' ? 'lib_Symbol' : 'lib_Footprint';
				const wizardMethod = kind === 'symbol' ? 'generateSymbolByWizard' : 'generateFootprintByWizard';
				if (!has(eda, geometryPath, wizardMethod)) {
					warnings.push(`this version lacks ${geometryPath}.${wizardMethod} (v4.1.109+); skeleton created but geometry not generated`);
				}
				else if (!has(eda, geometryPath, 'openInEditor') || !has(eda, 'dmt_EditorControl', 'closeDocument')) {
					warnings.push('this version lacks openInEditor / closeDocument; cannot activate the editor page, geometry not generated');
				}
				else {
					const tabId = await (eda as any)[geometryPath].openInEditor(uuid, libraryUuid);
					let generated = false;
					try {
						if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
							try {
								await eda.dmt_EditorControl.waitForDocumentReady(tabId);
							}
							catch { /* 编辑页就绪探测失败继续尝试 */ }
						}
						const generatedResult = await (eda as any)[geometryPath][wizardMethod](wizard);
						generated = generatedResult === true;
						if (!generated) {
							// false = 本次同步未完成（锁定图元 / 确认框推迟），不保证画布未被改动（§4.4.8）
							warnings.push('wizard returned false: generation was deferred (locked primitives / confirmation dialog) or params invalid; canvas state unknown — confirm with render / getGeometry and retry if needed');
						}
					}
					finally {
						try {
							await eda.dmt_EditorControl.closeDocument(tabId);
						}
						catch { /* ignore */ }
					}
					warnings.push('the wizard clears canvas primitives first (keyword attribute texts kept); units are millimetres');
					return ok(action, { kind, uuid, name, geometry: generated ? 'wizard' : 'wizard-failed', generated }, warnings);
				}
			}

			// 几何通道 B：文档源码（get_source / update_source 动作驱动，见下）
			if (args.pins || args.pads || args.outline || args.silk) {
				warnings.push('explicit geometry detected (pins / pads / outline / silk): document-source format varies by version — read the skeleton source with get_source first, rewrite by explicit coordinates, then write back with update_source (never author from scratch)');
			}
			return ok(action, { kind, uuid, name, geometry: 'none' }, [...warnings, 'skeleton created; generate standard-package geometry via create + wizard params, or rewrite the document source with get_source / update_source']);
		}
		case 'get_source':
		case 'update_source': {
			const kind = String(optionalArg(args, 'kind', 'footprint'));
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const path = kind === 'symbol' ? 'lib_Symbol' : 'lib_Footprint';
			const editMethod = 'openInEditor';
			if (!has(eda, path, editMethod) || !has(eda, path, 'updateDocumentSource')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.openInEditor / updateDocumentSource (beta)`);
			}
			const tabId = await (eda as any)[path][editMethod](uuid, libraryUuid);
			try {
				if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
					try {
						await eda.dmt_EditorControl.waitForDocumentReady(tabId);
					}
					catch { /* 继续读取，失败由 getDocumentSource 暴露 */ }
				}
				if (action === 'get_source') {
					if (!has(eda, 'sys_FileManager', 'getDocumentSource')) {
						throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks sys_FileManager.getDocumentSource; cannot read the open document source');
					}
					const source = await eda.sys_FileManager.getDocumentSource();
					return ok(action, { kind, uuid, libraryUuid, tabId, source: typeof source === 'string' ? source : JSON.stringify(source), note: 'the source format varies by version: read the whole source back before rewriting, edit by explicit coordinates, never author from scratch; write back with update_source and close the page' });
				}
				const source = requireArg(args, 'source', action);
				const updated = await (eda as any)[path].updateDocumentSource(uuid, libraryUuid, String(source));
				return ok(action, { kind, uuid, libraryUuid, updated: updated === true, tabId }, ['after writing back, confirm the geometry took effect with getGeometry / render before closing the page']);
			}
			finally {
				try {
					if (action === 'update_source' && has(eda, 'dmt_EditorControl', 'closeDocument')) {
						await eda.dmt_EditorControl.closeDocument(tabId);
					}
				}
				catch { /* get_source 保留编辑页供 update_source 续用？不——update_source 自开自关；get_source 返回 tabId 由调用方决定 */ }
			}
		}
		case 'modify_entry': {
			const kind = String(optionalArg(args, 'kind', 'device'));
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const systemUuid = has(eda, 'lib_LibrariesList', 'getSystemLibraryUuid') ? await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => null) : null;
			rejectSystemLibrary(libraryUuid, systemUuid);
			const patch: Record<string, any> = {};
			for (const key of ['name', 'description', 'abbreviation', 'parameters', 'property', 'association', 'classification'] as const) {
				if (args[key] !== undefined) {
					patch[key] = args[key];
				}
			}
			if (Object.keys(patch).length === 0) {
				throw new ToolError('INVALID_PARAM', 'modify requires at least one field to change (name / description / abbreviation / parameters / property / association)');
			}
			const path = kind === 'footprint' ? 'lib_Footprint' : kind === 'symbol' ? 'lib_Symbol' : 'lib_Device';
			if (!has(eda, path, 'modify')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.modify`);
			}
			await (eda as any)[path].modify(uuid, libraryUuid, undefined, patch);
			let verify = null;
			try {
				verify = await (eda as any)[path].get(uuid);
			}
			catch { /* ignore */ }
			return ok(action, { kind, uuid, applied: patch, verify, note: 'attribute keys follow the actual structure returned by get; parameter order varies by version — on failure verify with eda_api' });
		}
		case 'render_entry': {
			const kind = String(optionalArg(args, 'kind', 'footprint'));
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const path = kind === 'symbol' ? 'lib_Symbol' : 'lib_Footprint';
			if (!has(eda, path, 'getRenderImage')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.getRenderImage; fall back to eda_schematic / eda_pcb place_component + eda_view take_screenshot`);
			}
			const source = kind === 'symbol' ? { symbolUuid: uuid, libraryUuid } : { footprintUuid: uuid, libraryUuid };
			let blob: Blob;
			try {
				blob = await (eda as any)[path].getRenderImage(source);
			}
			catch (error) {
				// 符号渲染图的入参键名可能与封装不同，回退 uuid / libraryUuid 通用键
				try {
					blob = await (eda as any)[path].getRenderImage({ uuid, libraryUuid });
				}
				catch {
					throw new ToolError('RENDER_FAILED', `render image failed: ${String((error as any)?.message || error)} (params per eda_api({ className: 'LIB_Footprint', methodName: 'getRenderImage' }))`);
				}
			}
			if (!blob) {
				throw new ToolError('RENDER_FAILED', 'the render image came back empty');
			}
			const encoded = await blobToBase64(blob);
			const path2 = optionalArg(args, 'path', undefined as any);
			if (path2 && has(eda, 'sys_FileSystem', 'saveFileToFileSystem')) {
				const ext = encoded.mime.includes('png') ? 'png' : 'img';
				const fileName = String(optionalArg(args, 'fileName', `render-${uuid}.${ext}`));
				const file = blob instanceof File ? blob : new File([blob], fileName, { type: encoded.mime });
				const okResult = await eda.sys_FileSystem.saveFileToFileSystem(String(path2), file, fileName);
				if (!okResult) {
					throw new ToolError('SAVE_FAILED', `failed to write the render image: ${path2} (may already exist)`);
				}
				return ok(action, { kind, uuid, saved: true, path: path2, fileName, bytes: encoded.size });
			}
			return ok(action, { kind, uuid, saved: false, bytes: encoded.size, mime: encoded.mime, base64: encoded.base64, note: 'the render image is returned as base64 — write it with your own filesystem and inspect visually' });
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_library does not support action ${action} (list_libraries / search_devices / batch_search_devices / search_footprints / search_models3d / bind_footprint / bind_model3d / copy_entry / create_device / create_footprint / create_symbol / get_source / update_source / modify_entry / render_entry) — placing devices onto the canvas is eda_schematic / eda_pcb place_component`);
	}
}
