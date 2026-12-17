/**
 * eda_library（§4.4）：库列表 / 搜索 / 绑定 / 复制 / 创建（骨架 + 几何双通道）/ 属性修改 / 渲染图。
 * 放置器件已迁至 eda_schematic / eda_pcb 的 place_component。
 *
 * v3.2 降级（§9.4）：batchSearchDevices（4.1.103+）回退 search；create / wizard / documentSource /
 * getRenderImage 均 beta，运行时探测，失败返回 UNSUPPORTED_IN_VERSION。
 */
import type { ToolCtx } from './tool-kit';
import { blobToBase64, callMethod, has, isDesktopEdition, isLegacyEditor, legacyBrowserUnstable, ok, optionalArg, rejectSystemLibrary, requireArg, settleWithin, sleep, ToolError, withTimeout } from './tool-kit';

/** 异常 → 可读文本：EDA 会抛出对象、字符串或 undefined，不能直接读 .message（浏览器版曾抛 `[object Object]`） */
function errorText(error: any): string {
	if (error === undefined || error === null) {
		return 'unknown error';
	}
	if (typeof error === 'string') {
		return error;
	}
	if (typeof error === 'object') {
		return String(error.message ?? error.msg ?? error.code ?? JSON.stringify(error));
	}
	return String(error);
}

/** 属性回读比较：键名忽略大小写 / 空格 / 下划线；布尔与 "yes" / "no" 这类字符串等价 */
function samePropertyValue(actual: any, expected: any): boolean {
	if (actual === expected) {
		return true;
	}
	if (actual === undefined || expected === undefined) {
		return false;
	}
	if (typeof actual === 'boolean' || typeof expected === 'boolean') {
		const bool = (value: any) => typeof value === 'boolean' ? value : /^(?:yes|true|1)$/i.test(String(value));
		return bool(actual) === bool(expected);
	}
	return String(actual) === String(expected);
}

function findProperty(obj: any, key: string): { found: boolean; value: any } {
	if (!obj || typeof obj !== 'object') {
		return { found: false, value: undefined };
	}
	if (key in obj) {
		return { found: true, value: obj[key] };
	}
	const target = key.trim().toLowerCase().replace(/[\s_-]+/g, '');
	for (const [k, v] of Object.entries(obj)) {
		if (k.trim().toLowerCase().replace(/[\s_-]+/g, '') === target) {
			return { found: true, value: v };
		}
	}
	return { found: false, value: undefined };
}

/** 从 3.0 (efoo) 文档源码里取文档 uuid：`{"type":"DOCHEAD",…}||{"docType":…,"uuid":…}` */
function documentSourceUuid(source: string): string | null {
	const text = String(source || '');
	const index = text.indexOf('||');
	const body = index >= 0 ? text.slice(index + 2) : text;
	try {
		const doc = JSON.parse(body);
		const id = doc?.uuid ?? doc?.UUID ?? doc?.docUuid ?? '';
		return id ? String(id) : null;
	}
	catch {
		return null;
	}
}

/** 收集 lib_LibrariesList 能报出的全部库 UUID：用于校验显式传入的 libraryUuid 是否真实存在 */
async function knownLibraryUuids(eda: any): Promise<string[]> {
	const out: string[] = [];
	const add = (value: any) => {
		if (value) {
			out.push(String(value).toLowerCase());
		}
	};
	for (const method of ['getSystemLibraryUuid', 'getPersonalLibraryUuid', 'getProjectLibraryUuid', 'getFavoriteLibraryUuid']) {
		try {
			add(await (eda.lib_LibrariesList as any)?.[method]?.());
		}
		catch { /* 该方法在当前版本不可用 */ }
	}
	try {
		const others = await eda.lib_LibrariesList?.getAllLibrariesList?.();
		for (const item of Array.isArray(others) ? others : []) {
			add(item?.uuid ?? item?.libraryUuid);
		}
	}
	catch { /* 该方法在当前版本不可用 */ }
	return out;
}

/** scope / libraryUuid → 归属库 UUID（§4.4.2） */
async function resolveLibrary(ctx: ToolCtx, scope: string, libraryUuid?: string): Promise<string> {
	const { eda } = ctx;
	// 空 UUID 不能当作「默认库」继续搜：3.2 私有部署常没有个人库，getPersonalLibraryUuid 返回空值，
	// 若继续走 search，接口会静默搜索系统库并返回系统库器件（伪成功）
	const requireUuid = (uuid: any, label: string, hint: string): string => {
		if (!uuid) {
			throw new ToolError('LIBRARY_UNAVAILABLE', `${label} is not available in this environment (${hint}); call eda_library list_libraries and pass scope: "library" + libraryUuid for a library that exists`);
		}
		return String(uuid);
	};
	switch (scope) {
		case 'system':
			return requireUuid(await callMethod(eda, 'lib_LibrariesList', 'getSystemLibraryUuid'), 'the system library', 'getSystemLibraryUuid returned nothing');
		case 'personal':
			return requireUuid(await callMethod(eda, 'lib_LibrariesList', 'getPersonalLibraryUuid'), 'the personal library', 'getPersonalLibraryUuid returned nothing — private deployments often expose only team libraries');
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
			const uuid = String(libraryUuid);
			// 显式 libraryUuid 先校验存在性：不存在的库在 3.2 上会静默搜系统库或返回空结果（伪成功）
			const known = await knownLibraryUuids(eda);
			if (known.length > 0 && !known.includes(uuid.toLowerCase())) {
				throw new ToolError('LIBRARY_UNAVAILABLE', `library ${uuid} is not reported by lib_LibrariesList (system / personal / project / favorite / all libraries) — it does not exist or is not visible to this account; call eda_library list_libraries and pass one of the returned uuids`);
			}
			return uuid;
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

/**
 * 料号：batchSearchDevices 的器件把料号放在 attributes['Supplier Part']（4.1.128 实测），
 * 旧结构可能在顶层 supplierId 或 otherProperty；逐一兜底。
 */
function pickSupplierId(item: any): any {
	return item?.supplierId
		?? item?.attributes?.['Supplier Part']
		?? item?.otherProperty?.['Supplier Part']
		?? item?.otherProperty?.supplierId
		?? item?.lcsc
		?? null;
}

/** 3D 模型：搜索结果通常只把 UUID / 标题放在 attributes['3D Model'] / attributes['3D Model Title'] */
function pickModel3D(item: any): Record<string, any> | null {
	if (item?.model3D && typeof item.model3D === 'object') {
		return item.model3D;
	}
	const uuid = item?.attributes?.['3D Model'] ?? null;
	if (!uuid) {
		return null;
	}
	return { uuid, name: item?.attributes?.['3D Model Title'] ?? null };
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
		? { uuid: value.uuid ?? null, name: value.displayTitle ?? value.name ?? value.title ?? null }
		: null);
	return {
		libraryUuid: item.libraryUuid ?? item.libUuid ?? null,
		uuid,
		name,
		description: item.description ?? null,
		supplierId: pickSupplierId(item),
		symbol: association(item.symbol),
		footprint: association(item.footprint),
		model3D: association(pickModel3D(item)),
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

/**
 * 单次器件搜索：batchSearchDevices（4.1.103+）优先，接口缺失或报错（全离线 / 私有部署）时回退 lib_Device.search。
 * 回退通道一次只返回一页且没有总数，此时 total 为 null —— 不拿页大小冒充总数。
 */
async function searchDevicesOnce(ctx: ToolCtx, scope: string, query: string, limit: number, libraryUuid: string | undefined, warnings: string[], options: { batch?: boolean } = {}): Promise<{ devices: Record<string, any>[]; total: number | null; count: number }> {
	const { eda } = ctx;
	if (options.batch !== false && has(eda, 'lib_Device', 'batchSearchDevices')) {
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
			return { devices: record.devices, total: record.total, count: record.count };
		}
		catch (error) {
			if (error instanceof ToolError) {
				throw error;
			}
			warnings.push(`batchSearchDevices failed, falling back to lib_Device.search: ${errorText(error)}`);
		}
	}
	const uuid = scope === 'all-user' ? await resolveLibrary(ctx, 'personal') : await resolveLibrary(ctx, scope, libraryUuid);
	if (scope === 'all-user') {
		warnings.push('this version has no usable batchSearchDevices; cannot search all non-system libraries at once — fell back to the resolved personal library');
	}
	// 系统库是 search 的默认库，传 undefined（文档语义），其余传解析出的库 UUID
	const libArg = scope === 'system' ? undefined : uuid;
	const raw = await callMethod(eda, 'lib_Device', 'search', [query, libArg, undefined, undefined, limit, 1]);
	const list = toResultList(raw);
	const devices = list.map(normalizeDevice).filter(Boolean) as Record<string, any>[];
	if (list.length > 0 && devices.length === 0) {
		throw new ToolError('RESULT_MAPPING_FAILED', `lib_Device.search returned ${list.length} record(s) but none carried a uuid or name; inspect the raw shape with eda_call before relying on this result`);
	}
	// 归属校验：部分版本会忽略 libraryUuid 直接搜系统库 —— 命中条目全部属于其它库时报错，不伪装成该库结果
	if (scope !== 'system' && devices.length > 0) {
		const owners = devices.map(device => (device.libraryUuid ? String(device.libraryUuid).toLowerCase() : '')).filter(Boolean);
		if (owners.length === devices.length && owners.every(owner => owner !== String(uuid).toLowerCase())) {
			throw new ToolError('SEARCH_SCOPE_MISMATCH', `lib_Device.search ignored the requested ${scope} library (${uuid}); every hit belongs to another library (${[...new Set(owners)].join(', ')}) — this version may not support searching that library directly; pick a libraryUuid from eda_library list_libraries or use scope: "system"`);
		}
	}
	warnings.push('the search API used here returns one page only and no total count: total is null and count is the page size — narrow the keyword, or page with limit / libraryUuid');
	return { devices: devices.slice(0, limit), total: null, count: devices.length };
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

			const result = await searchDevicesOnce(ctx, scope, query, limit, libraryUuid, warnings);
			if (result.devices.length === 0) {
				warnings.push('no hits: check the keyword spelling, or confirm the scope with eda_library list_libraries; system searches accept LCSC part numbers and fuzzy names');
			}
			return ok(action, { scope, query, total: result.total, count: result.count, devices: result.devices }, warnings);
		}
		case 'batch_search_devices': {
			const scope = String(optionalArg(args, 'scope', 'system'));
			const defaultLimit = clampLimit(optionalArg(args, 'limit', 10));
			const input: any[] = Array.isArray(args.queries) ? args.queries : args.query ? [args.query] : [];
			if (input.length === 0) {
				throw new ToolError('INVALID_PARAM', 'batch_search_devices requires queries (string[] or [{ wd, limit?, offset? }])');
			}
			const libraryUuid = args.libraryUuid ? String(args.libraryUuid) : undefined;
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
			let groups: Record<string, any>[] = [];
			let batchFailed = false;
			if (has(eda, 'lib_Device', 'batchSearchDevices')) {
				const uid = await batchUid(ctx, scope, libraryUuid);
				try {
					const raw = await eda.lib_Device.batchSearchDevices({ uid, queries });
					const rawGroups: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.results) ? raw.results : Array.isArray(raw?.groups) ? raw.groups : [];
					groups = rawGroups.map((group: any) => normalizeGroup(group, defaultLimit));
				}
				catch (error) {
					if (error instanceof ToolError) {
						throw error;
					}
					batchFailed = true;
					warnings.push(`batchSearchDevices is unavailable in this environment (${errorText(error)}); searched each keyword with the single-query path instead`);
				}
			}
			else {
				batchFailed = true;
				warnings.push('this version lacks lib_Device.batchSearchDevices (v4.1.103+); searched each keyword with the single-query path instead');
			}
			if (batchFailed) {
				// v3.2 / 全离线降级：逐词走单次搜索，失败的词单独记录，全部失败才抛错（不伪成功）
				let firstError: ToolError | null = null;
				groups = [];
				for (const query of queries) {
					try {
						const result = await searchDevicesOnce(ctx, scope, String(query.wd), Number(query.limit) || defaultLimit, libraryUuid, warnings, { batch: false });
						groups.push({ wd: query.wd, total: result.total, count: result.count, devices: result.devices });
					}
					catch (error) {
						if (error instanceof ToolError) {
							firstError = firstError || error;
							warnings.push(`${query.wd}: ${error.code} ${error.message}`);
							groups.push({ wd: query.wd, total: null, count: 0, devices: [], error: error.code });
							continue;
						}
						throw error;
					}
				}
				if (groups.length > 0 && groups.every((group: Record<string, any>) => group.error) && firstError) {
					throw firstError;
				}
			}
			const totals = groups.map((group: Record<string, any>) => group.total);
			const total = totals.length > 0 && totals.every((value: any) => typeof value === 'number') ? totals.reduce((sum: number, value: any) => sum + Number(value), 0) : null;
			if (groups.length === 0 || groups.every((group: Record<string, any>) => group.count === 0)) {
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
			// LIB_Device.modify(deviceUuid, libraryUuid, deviceName?, classification?, association?, description?, property?)
			// 分类保持不变必须传 []，关联参数在第 5 位（ILIB_DeviceModifyAssociation）
			const modified = await eda.lib_Device.modify(targetUuid, libraryUuid, undefined, [], {
				footprintUuid,
				footprint: { uuid: footprintUuid, libraryUuid: footprintLibraryUuid },
			});
			let verify: any = null;
			try {
				verify = await eda.lib_Device.get(targetUuid, libraryUuid);
			}
			catch { /* 回读失败按未生效处理 */ }
			const boundUuid = verify?.association?.footprint?.uuid ?? verify?.association?.footprintUuid ?? null;
			if (String(boundUuid ?? '') !== String(footprintUuid)) {
				throw new ToolError('BIND_FAILED', `footprint binding did not take effect (modify returned ${String(modified)}; readback footprint is ${boundUuid ? String(boundUuid) : 'empty'}); ensure the target and footprint live in writable libraries and retry`);
			}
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
			const warnings: string[] = [];
			let modified: any;
			if (target === 'device') {
				if (!has(eda, 'lib_Device', 'modify')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Device.modify');
				}
				modified = await eda.lib_Device.modify(targetUuid, libraryUuid, undefined, [], { model3D: { uuid: modelUuid, libraryUuid: modelLibraryUuid } });
				// ILIB_DeviceItem.association 不返回 model3D，无法用回读字段核验，只能检查返回值
				warnings.push('lib_Device.get does not expose model3D in its association readback; verify the model visually in the EDA library editor');
			}
			else if (target === 'footprint') {
				// 封装绑定 3D 模型是 v4+ 能力：modify 没有 model3D 参数时按 UNSUPPORTED_IN_VERSION 处理（§4.2.6）
				if (!has(eda, 'lib_Footprint', 'modify')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks lib_Footprint.modify (footprint model3D binding needs v4+)');
				}
				try {
					modified = await eda.lib_Footprint.modify(targetUuid, libraryUuid, undefined, undefined, undefined, undefined, { name: modelName, uuid: modelUuid, libraryUuid: modelLibraryUuid });
				}
				catch (error) {
					const message = String((error as any)?.message || error);
					throw new ToolError('BIND_MODEL3D_FAILED', `footprint model3D binding failed (lib_Footprint.modify parameter order varies by version — verify with eda_api({ className: 'LIB_Footprint', methodName: 'modify' })): ${message}`);
				}
			}
			else {
				throw new ToolError('INVALID_PARAM', 'target supports only device / footprint');
			}
			if (modified === false) {
				throw new ToolError('BIND_MODEL3D_FAILED', `model3D binding returned false (target ${target}); check that the target / model live in writable libraries and retry`);
			}
			let verify: any = null;
			try {
				verify = target === 'device' ? await eda.lib_Device.get(targetUuid, libraryUuid) : await eda.lib_Footprint.get(targetUuid, libraryUuid);
			}
			catch { /* ignore */ }
			if (target === 'footprint') {
				const boundUuid = verify?.model3D?.uuid ?? null;
				if (String(boundUuid ?? '') !== String(modelUuid)) {
					throw new ToolError('BIND_MODEL3D_FAILED', `footprint model3D binding did not take effect (readback model3D is ${boundUuid ? String(boundUuid) : 'empty'})`);
				}
			}
			return ok(action, { bound: true, target, targetUuid, modelUuid, verify }, warnings);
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
			// 浏览器版 lib_*.copy 会阻塞渲染进程并拖断扩展连接（4.1.128 两轮实测：响应丢失 / 副本不可确认），
			// 提前拦截，避免把用户正在编辑的工程一起拖下线
			if (!isDesktopEdition(eda) && !optionalArg(args, 'allowUnstable', false)) {
				throw new ToolError('UNSUPPORTED_IN_BROWSER', `${path}.copy blocks the browser-edition renderer and drops the bridge connection (verified on 4.1.128); copy in the desktop client, build the entry with create_* + get_source / update_source, or place the system-library device directly (copying is not required for placing). Pass allowUnstable: true to try it anyway`);
			}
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
			try {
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
			}
			catch (error) {
				if (error instanceof ToolError) {
					throw error;
				}
				// 4.1.128 实测 create 偶尔抛出裸字符串 "null"（库编辑器忙 / 重名）：补上下文便于诊断
				const detail = errorText(error);
				throw new ToolError('CREATE_FAILED', `${kind} creation threw: ${detail === 'null' ? '(the editor returned an empty error — usually the library editor was busy or the name already exists)' : detail}. Name "${name}" in library ${libraryUuid}; search the library first, then retry with a different name if needed`);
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
					let saved = false;
					try {
						if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
							// 限时等待：3.2 浏览器版该方法存在但可能永不 resolve
							if (!await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), 8000)) {
								warnings.push('waitForDocumentReady did not return within 8000ms; continuing with the wizard call and verifying by read-back');
							}
						}
						const generatedResult = await (eda as any)[geometryPath][wizardMethod](wizard);
						generated = generatedResult === true;
						if (!generated) {
							// false = 本次同步未完成（锁定图元 / 确认框推迟），不保证画布未被改动（§4.4.8）
							warnings.push('wizard returned false: generation was deferred (locked primitives / confirmation dialog) or params invalid; canvas state unknown — confirm with render / getGeometry and retry if needed');
						}
						// 关闭编辑页会丢弃未保存内容（closeDocument 文档明确要求先 save）；
						// 封装的文档源码又只在保存后可由 getDocumentSource 读出——不保存就会出现
						// 「几何在、get_source 读不到」的状态。封装编辑页用 pcb_Document.save，符号用 sch_Document.save。
						const savePath = kind === 'symbol' ? 'sch_Document' : 'pcb_Document';
						if (generated && has(eda, savePath, 'save')) {
							try {
								saved = (await (eda as any)[savePath].save()) === true;
							}
							catch { /* 保存失败在下面对比中提示 */ }
							if (!saved) {
								warnings.push(`the generated ${kind} document was not saved (${savePath}.save returned false); closing the editor tab may discard the geometry — reopen the entry, save it in EDA, then verify with get_source / render_entry`);
							}
						}
					}
					finally {
						try {
							await eda.dmt_EditorControl.closeDocument(tabId);
						}
						catch { /* ignore */ }
					}
					warnings.push('the wizard clears canvas primitives first (keyword attribute texts kept); units are millimetres');
					return ok(action, { kind, uuid, name, geometry: generated ? 'wizard' : 'wizard-failed', generated, saved }, warnings);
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
			if (kind !== 'symbol' && kind !== 'footprint') {
				throw new ToolError('INVALID_PARAM', 'kind supports only symbol / footprint (a device entry has no document source of its own)');
			}
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const path = kind === 'symbol' ? 'lib_Symbol' : 'lib_Footprint';
			const NOTE = '3.0 (efoo) source JSON; read the whole source back before rewriting, edit by explicit coordinates, never author from scratch; write back with update_source';
			if (action === 'get_source') {
				// 3.x 浏览器版：getDocumentSource 一进入就阻塞渲染线程（3.2.217 实测），先拦住，不发起调用
				if (legacyBrowserUnstable(eda) && has(eda, path, 'getDocumentSource')) {
					throw new ToolError('SOURCE_READ_FAILED', `${path}.getDocumentSource is disabled on EDA 3.x browser editions: the call blocks the renderer thread and drops the bridge connection (verified on 3.2.217), and browser calls cannot be aborted. Read the geometry with getGeometry / render_entry, or use the desktop client`);
				}
				// 优先类方法 getDocumentSource：不打开编辑器，浏览器版同样可用
				if (has(eda, path, 'getDocumentSource')) {
					const readSource = async (): Promise<any> => {
						try {
							// 限时读取：返回慢可以等，不能把整个任务循环无限挂住
							return await withTimeout(ctx.host, (eda as any)[path].getDocumentSource(uuid, libraryUuid), 8000, `${path}.getDocumentSource`);
						}
						catch (error) {
							if (error instanceof ToolError && error.code === 'TOOL_TIMEOUT') {
								throw new ToolError('SOURCE_READ_FAILED', `${path}.getDocumentSource did not return within 8000ms; the document source is unavailable on this build — read the geometry with getGeometry / render_entry instead`);
							}
							throw new ToolError('SOURCE_READ_FAILED', `${path}.getDocumentSource threw: ${errorText(error)}`);
						}
					};
					const isEmpty = (value: any) => value === undefined || value === null || value === '';
					let source = await readSource();
					let openedTab: any = null;
					if (isEmpty(source) && !isLegacyEditor(eda) && has(eda, path, 'openInEditor') && has(eda, 'dmt_EditorControl', 'closeDocument')) {
						// 未保存过的封装（例如旧版本 create_footprint + wizard 生成后直接关页）没有持久化文档源码，
						// 只有编辑页打开后才可读：打开 → 读取 → 关页，不写入任何内容。
						// 3.x 浏览器版打开编辑页会拖断桥接（3.2.217 实测），不尝试。
						try {
							openedTab = await (eda as any)[path].openInEditor(uuid, libraryUuid);
						}
						catch { /* 打开失败时按空值处理，下面给出错误 */ }
						if (openedTab) {
							try {
								if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
									await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(openedTab), 8000);
								}
								await sleep(ctx.host, 400);
								source = await readSource();
							}
							finally {
								try {
									await eda.dmt_EditorControl.closeDocument(openedTab);
								}
								catch { /* ignore */ }
							}
						}
					}
					if (isEmpty(source)) {
						if (isLegacyEditor(eda)) {
							throw new ToolError('SOURCE_READ_FAILED', `${path}.getDocumentSource returned nothing. In EDA 3.x browser editions opening the entry editor blocks the renderer and drops the bridge connection (verified on 3.2.217), so the editor fallback is disabled — read the geometry with getGeometry / render_entry, use the desktop client, or open the entry in EDA once and save it so its source is persisted`);
						}
						throw new ToolError('SOURCE_READ_FAILED', `${path}.getDocumentSource returned nothing, even after opening the entry's editor tab — check uuid / libraryUuid (a missing entry also returns undefined); an entry with no stored document source (wizard-generated footprint from an older build) must be opened and saved once in EDA`);
					}
					const text = typeof source === 'string' ? source : JSON.stringify(source);
					// 浏览器版对部分系统符号会静默返回「当前打开的文档」源码：按 DOCHEAD uuid 校验，避免伪成功
					const actualUuid = documentSourceUuid(text);
					if (actualUuid && actualUuid.toLowerCase() !== String(uuid).toLowerCase()) {
						throw new ToolError('SOURCE_MISMATCH', `${path}.getDocumentSource returned the source of another entry (requested ${uuid}, got ${actualUuid}) — the browser edition does this for some system entries; verify the entry in EDA, copy it to a project library first, or read the geometry with getGeometry / render_entry`);
					}
					if (openedTab) {
						return ok(action, { kind, uuid, libraryUuid, source: text, note: NOTE }, ['the entry had no stored document source; it was read from an opened editor tab — save it in EDA if you want the source persisted']);
					}
					return ok(action, { kind, uuid, libraryUuid, source: text, note: NOTE });
				}
				// 降级：桌面版打开编辑页后由 sys_FileManager 读取
				if (!has(eda, path, 'openInEditor') || !has(eda, 'sys_FileManager', 'getDocumentSource')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.getDocumentSource and the openInEditor + sys_FileManager fallback (the browser edition has no sys_FileManager); read the geometry with getGeometry / render_entry instead`);
				}
				let tabId: any;
				try {
					tabId = await (eda as any)[path].openInEditor(uuid, libraryUuid);
				}
				catch (error) {
					throw new ToolError('SOURCE_READ_FAILED', `${path}.openInEditor threw: ${errorText(error)}`);
				}
				if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
					await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), 8000);
				}
				let source: any;
				try {
					source = await eda.sys_FileManager.getDocumentSource();
				}
				catch (error) {
					throw new ToolError('SOURCE_READ_FAILED', `sys_FileManager.getDocumentSource threw: ${errorText(error)}`);
				}
				if (source === undefined || source === null || source === '') {
					throw new ToolError('SOURCE_READ_FAILED', 'sys_FileManager.getDocumentSource returned nothing; ensure the library editor tab finished loading');
				}
				const text = typeof source === 'string' ? source : JSON.stringify(source);
				const actualUuid = documentSourceUuid(text);
				if (actualUuid && actualUuid.toLowerCase() !== String(uuid).toLowerCase()) {
					throw new ToolError('SOURCE_MISMATCH', `the editor returned the source of another entry (requested ${uuid}, got ${actualUuid}); close other library editors and retry, or read the geometry with getGeometry / render_entry`);
				}
				return ok(action, { kind, uuid, libraryUuid, tabId, source: text, note: NOTE });
			}
			if (!has(eda, path, 'updateDocumentSource')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.updateDocumentSource; rewrite the geometry with create + wizard instead`);
			}
			const source = requireArg(args, 'source', action);
			// updateTime / version 这类修订号可能在尝试写入时被抬高，比较时剔除
			const submitted = String(source);
			const normalize = (text: string) => text
				.replace(/\s+/g, '')
				.replace(/"updateTime":\d+/g, '')
				.replace(/"version":"?\d+"?/g, '');
			// 写前先读：内容与已存内容完全一致时不做写入。4.1.128 实测接口对同样的 no-op
			// 有时返回 false、有时返回 true，只有写前比较才能确定性地区分「没改」和「改失败」
			// 3.x 浏览器版的 getDocumentSource 会阻塞渲染线程，读前比较和回读校验都只能跳过
			if (!legacyBrowserUnstable(eda) && has(eda, path, 'getDocumentSource')) {
				let beforeText = '';
				try {
					const before = await (eda as any)[path].getDocumentSource(uuid, libraryUuid);
					beforeText = typeof before === 'string' ? before : before ? JSON.stringify(before) : '';
				}
				catch { /* 读不到就照常写 */ }
				if (beforeText && normalize(beforeText) === normalize(submitted)) {
					return ok(action, { kind, uuid, libraryUuid, updated: false, unchanged: true, verified: true }, ['the submitted source is identical to the stored source; nothing was written (no-op)']);
				}
			}
			let updated: any;
			try {
				updated = await (eda as any)[path].updateDocumentSource(uuid, libraryUuid, submitted);
			}
			catch (error) {
				throw new ToolError('UPDATE_FAILED', `${path}.updateDocumentSource threw: ${errorText(error)}`);
			}
			// 不论接口返回什么都要回读比对：既有「返回 false 但内容已落库」，也有「返回 true 但内容没落库（伪成功）」
			// updateTime / version 这类修订号可能在尝试写入时被抬高，比较时剔除
			let currentText = '';
			let readbackOk = false;
			const readbackDisabled = legacyBrowserUnstable(eda);
			if (!readbackDisabled && has(eda, path, 'getDocumentSource')) {
				// 落盘可能异步，最多重读 3 次
				for (let attempt = 0; attempt < 3; attempt++) {
					await sleep(ctx.host, attempt === 0 ? 400 : 500);
					try {
						const current = await (eda as any)[path].getDocumentSource(uuid, libraryUuid);
						currentText = typeof current === 'string' ? current : current ? JSON.stringify(current) : '';
						readbackOk = true;
					}
					catch { /* 回读失败继续重试 */ }
					if (readbackOk && normalize(currentText) === normalize(submitted)) {
						break;
					}
				}
			}
			const applied = readbackOk && normalize(currentText) === normalize(submitted);
			if (applied) {
				if (updated !== true) {
					return ok(action, { kind, uuid, libraryUuid, updated: false, unchanged: true }, ['updateDocumentSource returned false but the stored source already equals the submitted source (nothing to write); no change was made']);
				}
				return ok(action, { kind, uuid, libraryUuid, updated: true, verified: true }, ['after writing back, confirm the geometry took effect with getGeometry / render_entry']);
			}
			if (!readbackOk) {
				// 没有回读能力时只能信返回值
				if (readbackDisabled) {
					if (updated !== true) {
						throw new ToolError('UPDATE_FAILED', `updateDocumentSource returned ${String(updated)}; the read-back check is disabled on EDA 3.x browser editions (getDocumentSource blocks the renderer), so the write cannot be verified — confirm with getGeometry / render_entry before retrying`);
					}
					return ok(action, { kind, uuid, libraryUuid, updated: true, verified: false }, ['getDocumentSource is disabled on EDA 3.x browser editions (it blocks the renderer), so the write could not be read back; confirm the geometry with getGeometry / render_entry']);
				}
				if (updated !== true) {
					throw new ToolError('UPDATE_FAILED', `updateDocumentSource returned ${String(updated)} and the source could not be read back to verify it; read it with get_source, confirm the 3.0 format, then retry`);
				}
				return ok(action, { kind, uuid, libraryUuid, updated: true, verified: false }, ['could not read the source back to verify the write; confirm the geometry took effect with get_source / getGeometry / render_entry']);
			}
			const head = (text: string) => (text ? text.slice(0, 160) : '(empty)');
			throw new ToolError('UPDATE_FAILED', `updateDocumentSource returned ${String(updated)} but the stored source did not become the submitted source (pseudo-success). Submitted starts with: ${head(submitted)}; stored starts with: ${head(currentText)} — read it back with get_source, confirm the 3.0 format, then retry`);
		}
		case 'modify_entry': {
			const kind = String(optionalArg(args, 'kind', 'device'));
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const systemUuid = has(eda, 'lib_LibrariesList', 'getSystemLibraryUuid') ? await eda.lib_LibrariesList.getSystemLibraryUuid().catch(() => null) : null;
			rejectSystemLibrary(libraryUuid, systemUuid);
			const path = kind === 'footprint' ? 'lib_Footprint' : kind === 'symbol' ? 'lib_Symbol' : kind === 'device' ? 'lib_Device' : '';
			if (!path) {
				throw new ToolError('INVALID_PARAM', 'kind supports only device / footprint / symbol');
			}
			if (!has(eda, path, 'modify')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.modify`);
			}
			// 各 modify 的位置参数不同，统一按文档签名组装；分类保持不变传 []
			let name = args.name === undefined ? undefined : String(args.name);
			let description = args.description === undefined ? undefined : (args.description === null ? null : String(args.description));
			const classification = Array.isArray(args.classification) ? args.classification : [];
			const submittedRaw = (args.otherProperty ?? args.property ?? args.parameters) as any;
			const submittedProps: Record<string, any> = submittedRaw && typeof submittedRaw === 'object' && !Array.isArray(submittedRaw) ? { ...submittedRaw } : {};
			if (args.abbreviation !== undefined) {
				// 符号缩写（位号前缀）属于扩展属性，合并进属性表而不是当成独立参数
				submittedProps.abbreviation = args.abbreviation;
			}
			// 设备 modify 的第 7 参数是结构化的 ILIB_DeviceModifyProperty：已知字段走顶层，
			// 其余键放进 property.otherProperty；Description 是独立字段，映射到 description。
			// 封装 / 符号的第 6 参数是自由键值表 Record，原样传。（4.1.128 实测：设备自由键平铺会被静默忽略）
			const KNOWN_DEVICE_PROPS: Record<string, string> = {
				addintobom: 'addIntoBom',
				addintopcb: 'addIntoPcb',
				designator: 'designator',
				manufacturer: 'manufacturer',
				manufacturerid: 'manufacturerId',
				net: 'net',
				supplier: 'supplier',
				supplierid: 'supplierId',
			};
			const propKey = (key: string) => key.trim().toLowerCase().replace(/[\s_-]+/g, '');
			const isDescriptionKey = (key: string) => ['description', '描述'].includes(propKey(key));
			const isNameKey = (key: string) => ['name', 'devicename', '名称'].includes(propKey(key));
			let property: Record<string, any> | undefined;
			const propertyChecks: Array<{ bag: 'property' | 'otherProperty'; key: string; value: any }> = [];
			if (kind === 'device') {
				const fields: Record<string, any> = {};
				const extra: Record<string, any> = {};
				for (const [key, value] of Object.entries(submittedProps)) {
					if (isDescriptionKey(key)) {
						if (description === undefined) {
							description = value === null ? null : String(value);
						}
						continue;
					}
					if (isNameKey(key)) {
						if (name === undefined && value !== null) {
							name = String(value);
						}
						continue;
					}
					const target = KNOWN_DEVICE_PROPS[propKey(key)];
					if (target) {
						fields[target] = value;
						propertyChecks.push({ bag: 'property', key: target, value });
					}
					else {
						extra[key] = value;
						propertyChecks.push({ bag: 'otherProperty', key, value });
					}
				}
				if (Object.keys(extra).length > 0) {
					fields.otherProperty = extra;
				}
				property = Object.keys(fields).length > 0 ? fields : undefined;
			}
			else {
				property = Object.keys(submittedProps).length > 0 ? submittedProps : undefined;
				for (const [key, value] of Object.entries(submittedProps)) {
					propertyChecks.push({ bag: 'otherProperty', key, value });
				}
			}
			const association = args.association as any;
			if (name === undefined && description === undefined && property === undefined && association === undefined && args.classification === undefined) {
				throw new ToolError('INVALID_PARAM', 'modify requires at least one field to change (name / description / classification / otherProperty / property / parameters / association)');
			}
			let modified: any;
			try {
				if (kind === 'device') {
					modified = await eda.lib_Device.modify(uuid, libraryUuid, name, classification, association, description, property);
				}
				else if (kind === 'footprint') {
					modified = await eda.lib_Footprint.modify(uuid, libraryUuid, name, classification, description, property);
				}
				else {
					modified = await eda.lib_Symbol.modify(uuid, libraryUuid, name, classification, description, property);
				}
			}
			catch (error) {
				throw new ToolError('MODIFY_FAILED', `${path}.modify threw: ${errorText(error)} (parameter order per eda_api({ className: '${path === 'lib_Device' ? 'LIB_Device' : path === 'lib_Footprint' ? 'LIB_Footprint' : 'LIB_Symbol'}', methodName: 'modify' }))`);
			}
			if (modified === false) {
				throw new ToolError('MODIFY_FAILED', `${path}.modify returned false — nothing was changed; check that the entry lives in a writable library`);
			}
			// 回读校验：名称 / 描述必须等于新值，否则按伪成功报错
			let verify: any = null;
			try {
				verify = await (eda as any)[path].get(uuid, libraryUuid);
			}
			catch { /* 回读失败按未生效处理 */ }
			const mismatches: string[] = [];
			if (name !== undefined && verify && String(verify.name ?? verify.footprintName ?? verify.symbolName ?? '') !== name) {
				mismatches.push(`name is still ${String(verify.name ?? verify.footprintName ?? verify.symbolName ?? '')}`);
			}
			if (description !== undefined && description !== null && verify && String(verify.description ?? '') !== description) {
				mismatches.push(`description is still ${String(verify.description ?? '')}`);
			}
			// 属性回读校验：设备把自由键平铺给 structured property 时会被静默忽略（4.1.128 实测）
			if (verify && propertyChecks.length > 0) {
				const deviceProps = kind === 'device' ? ((verify as any).property ?? null) : null;
				for (const item of propertyChecks) {
					const bag = kind === 'device'
						? (item.bag === 'otherProperty' ? deviceProps?.otherProperty : deviceProps)
						: (verify as any).otherProperty;
					const read = findProperty(bag, item.key);
					if (!read.found || !samePropertyValue(read.value, item.value)) {
						mismatches.push(`${item.key} is still ${read.found ? JSON.stringify(read.value) : '(absent)'} (expected ${JSON.stringify(item.value)})`);
					}
				}
			}
			if (!verify) {
				mismatches.push('could not read the entry back to verify');
			}
			if (mismatches.length > 0) {
				throw new ToolError('MODIFY_FAILED', `lib modify reported success but the change did not persist: ${mismatches.join('; ')}`);
			}
			return ok(action, { kind, uuid, applied: { name, description, classification: args.classification, property, association }, verify });
		}
		case 'render_entry': {
			const kind = String(optionalArg(args, 'kind', 'footprint'));
			if (kind !== 'symbol' && kind !== 'footprint' && kind !== 'device') {
				throw new ToolError('INVALID_PARAM', 'kind supports only symbol / footprint / device');
			}
			const uuid = requireArg(args, 'uuid', action);
			const libraryUuid = requireArg(args, 'libraryUuid', action);
			const desktop = isDesktopEdition(eda);
			let path = kind === 'symbol' ? 'lib_Symbol' : 'lib_Footprint';
			let renderUuid = uuid;
			let renderLibraryUuid = libraryUuid;
			let source: any = kind === 'symbol' ? { symbolUuid: uuid, libraryUuid } : { footprintUuid: uuid, libraryUuid };
			if (kind === 'device') {
				// 器件条目没有自己的渲染图：按 association 解析关联的符号 / 封装
				let device: any = null;
				try {
					device = await eda.lib_Device?.get?.(uuid, libraryUuid);
				}
				catch { /* 下面统一报错 */ }
				const association = device?.association ?? device?.Association ?? {};
				const refOf = (ref: any, fallbackUuid: any, fallbackLibrary: any) => {
					if (ref?.uuid) {
						return { uuid: String(ref.uuid), libraryUuid: String(ref.libraryUuid ?? fallbackLibrary ?? libraryUuid) };
					}
					return fallbackUuid ? { uuid: String(fallbackUuid), libraryUuid: String(fallbackLibrary ?? libraryUuid) } : null;
				};
				const symbolRef = refOf(association.symbol, association.symbolUuid, association.symbolLibraryUuid);
				const footprintRef = refOf(association.footprint, association.footprintUuid, association.footprintLibraryUuid);
				// 浏览器版符号渲染会阻塞渲染进程（§ export_pdf 同类）：降级画封装图
				const chosen = desktop ? (symbolRef ?? footprintRef) : (footprintRef ?? symbolRef);
				if (!chosen) {
					throw new ToolError('RENDER_FAILED', `device ${uuid} has no associated symbol / footprint to render; pass kind: symbol / footprint with that entry's own uuid`);
				}
				path = chosen === symbolRef ? 'lib_Symbol' : 'lib_Footprint';
				renderUuid = chosen.uuid;
				renderLibraryUuid = chosen.libraryUuid;
				source = path === 'lib_Symbol' ? { symbolUuid: renderUuid, libraryUuid: renderLibraryUuid } : { footprintUuid: renderUuid, libraryUuid: renderLibraryUuid };
			}
			// 浏览器版 lib_Symbol.getRenderImage 会阻塞渲染进程并拖断扩展连接：提前拦截
			if (path === 'lib_Symbol' && !desktop) {
				throw new ToolError('UNSUPPORTED_IN_BROWSER', 'lib_Symbol.getRenderImage blocks the browser-edition renderer and drops the bridge connection; use the desktop client, or place the device and use eda_view take_screenshot');
			}
			if (!has(eda, path, 'getRenderImage')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.getRenderImage; fall back to eda_schematic / eda_pcb place_component + eda_view take_screenshot`);
			}
			let blob: Blob;
			try {
				blob = await (eda as any)[path].getRenderImage(source);
			}
			catch (error) {
				// 符号渲染图的入参键名可能与封装不同，回退 uuid / libraryUuid 通用键
				try {
					blob = await (eda as any)[path].getRenderImage({ uuid: renderUuid, libraryUuid: renderLibraryUuid });
				}
				catch {
					throw new ToolError('RENDER_FAILED', `render image failed: ${String((error as any)?.message || error)} (params per eda_api({ className: '${path}', methodName: 'getRenderImage' }))`);
				}
			}
			if (!blob) {
				throw new ToolError('RENDER_FAILED', 'the render image came back empty');
			}
			const encoded = await blobToBase64(blob);
			const path2 = optionalArg(args, 'path', undefined as any);
			if (path2 && has(eda, 'sys_FileSystem', 'saveFileToFileSystem')) {
				const ext = encoded.mime.includes('png') ? 'png' : 'img';
				const fileName = String(optionalArg(args, 'fileName', `render-${renderUuid}.${ext}`));
				const file = blob instanceof File ? blob : new File([blob], fileName, { type: encoded.mime });
				const okResult = await eda.sys_FileSystem.saveFileToFileSystem(String(path2), file, fileName);
				if (!okResult) {
					throw new ToolError('SAVE_FAILED', `failed to write the render image: ${path2} (may already exist)`);
				}
				return ok(action, { kind, uuid, rendered: { kind: path === 'lib_Symbol' ? 'symbol' : 'footprint', uuid: renderUuid, libraryUuid: renderLibraryUuid }, saved: true, path: path2, fileName, bytes: encoded.size });
			}
			return ok(action, { kind, uuid, rendered: { kind: path === 'lib_Symbol' ? 'symbol' : 'footprint', uuid: renderUuid, libraryUuid: renderLibraryUuid }, saved: false, bytes: encoded.size, mime: encoded.mime, base64: encoded.base64, note: 'the render image is returned as base64 — write it with your own filesystem and inspect visually' });
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_library does not support action ${action} (list_libraries / search_devices / batch_search_devices / search_footprints / search_models3d / bind_footprint / bind_model3d / copy_entry / create_device / create_footprint / create_symbol / get_source / update_source / modify_entry / render_entry) — placing devices onto the canvas is eda_schematic / eda_pcb place_component`);
	}
}
