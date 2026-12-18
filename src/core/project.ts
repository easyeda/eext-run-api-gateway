/**
 * eda_project（§4.2）：工程 / 图页查找、打开、保存、关闭、当前状态。
 *
 * v3.2 降级（§9.2）：就绪等待改轮询 / eda_context 确认；close 前落盘等待跳过并给 warning。
 */
import type { Host } from './host';
import type { ToolCtx } from './tool-kit';
import { callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, legacyBrowserUnstable, ok, optionalArg, poll, rejectOnLegacyBrowser, settleWithin, sleep, ToolError, withTimeout } from './tool-kit';

/** 就绪等待上限：3.2 浏览器版 waitForReady 存在但可能永不 resolve，必须有界 */
const READY_WAIT_MS = 8000;

/**
 * 在线模式判断：在线工程的存储与文件格式由云端决定，不支持选本地工程文件格式。
 * 浏览器版没有 isOnlineMode，按「非客户端」视为在线。
 */
function isOnlineMode(eda: any): boolean {
	try {
		if (typeof eda.sys_Environment?.isOnlineMode === 'function') {
			return !!eda.sys_Environment.isOnlineMode();
		}
		return !(typeof eda.sys_Environment?.isClient === 'function' && eda.sys_Environment.isClient());
	}
	catch {
		return false;
	}
}

/**
 * 工程属性缓存：浏览器版逐条 getProjectInfo 很慢，offset 翻页每次都要从头扫。
 * 短 TTL 缓存让同一会话里的第二页直接复用刚读过的条目，避免深分页反复扫全表拖垮心跳。
 */
const projectInfoCache = new Map<string, { at: number; info: any }>();
const PROJECT_CACHE_TTL = 120000;

async function cachedProjectInfo(eda: any, uuid: string): Promise<any> {
	const hit = projectInfoCache.get(uuid);
	if (hit && Date.now() - hit.at < PROJECT_CACHE_TTL) {
		return hit.info;
	}
	const info = await eda.dmt_Project.getProjectInfo(uuid);
	if (info) {
		if (projectInfoCache.size > 2000) {
			projectInfoCache.clear();
		}
		projectInfoCache.set(uuid, { at: Date.now(), info });
	}
	return info;
}

/** 按名称 / UUID 在团队里找工程；找不到返回 null */
async function findProject(ctx: ToolCtx, nameOrUuid: string): Promise<any> {
	const { eda } = ctx;
	const teams = await callMethod(eda, 'dmt_Team', 'getAllTeamsInfo');
	const wanted = String(nameOrUuid);
	for (const team of Array.isArray(teams) ? teams : []) {
		try {
			const uuids = await eda.dmt_Project.getAllProjectsUuid(team.uuid);
			for (const uuid of Array.isArray(uuids) ? uuids : []) {
				const info = await cachedProjectInfo(eda, uuid);
				if (info && (info.uuid === wanted || info.name === wanted || info.friendlyName === wanted)) {
					return { info: { ...info, team: team.name || team.uuid }, teamUuid: team.uuid };
				}
			}
		}
		catch { /* 单个团队失败不影响其它团队 */ }
	}
	return null;
}

/** 图页列表：原理图页 + PCB（status 用） */
async function listPages(eda: any, host?: Host): Promise<Array<{ type: string; name: string; uuid: string }>> {
	const pages: Array<{ type: string; name: string; uuid: string }> = [];
	for (const page of await safeList(() => eda.dmt_Schematic.getAllSchematicPagesInfo(), host)) {
		pages.push({ type: 'sch', name: String(page?.name || ''), uuid: String(page?.uuid || '') });
	}
	for (const pcb of await safeList(() => eda.dmt_Pcb.getAllPcbsInfo(), host)) {
		pages.push({ type: 'pcb', name: String(pcb?.name || ''), uuid: String(pcb?.uuid || '') });
	}
	return pages;
}

/** uuid → 可编辑文档（图页 / PCB）：图页或 PCB uuid 直接命中，原理图 uuid 取第一张图页 */
async function resolveDocumentTarget(eda: any, uuid: string, host?: Host): Promise<{ uuid: string; type: 'sch' | 'pcb' } | null> {
	const wanted = String(uuid);
	const direct = (await listPages(eda, host)).find(page => page.uuid === wanted);
	if (direct) {
		return { uuid: direct.uuid, type: direct.type === 'pcb' ? 'pcb' : 'sch' };
	}
	const schematics = await safeList(() => eda.dmt_Schematic?.getAllSchematicsInfo?.(), host);
	const schematic = schematics.find((item: any) => String(item?.uuid ?? '') === wanted);
	const pageUuid = Array.isArray(schematic?.page) ? schematic.page[0]?.uuid : null;
	if (pageUuid) {
		return { uuid: String(pageUuid), type: 'sch' };
	}
	return null;
}

interface ProjectDocuments {
	boards: any[];
	schematics: any[];
	pcbs: any[];
	panels: any[];
	pages: any[];
}

/** 板子条目 → 扁平摘要；IDMT_BoardItem 的关联是嵌套的 schematic / pcb（introspection 返回 null 时不报错） */
function mapBoard(info: any): Record<string, any> | null {
	if (!info || typeof info !== 'object') {
		return null;
	}
	const schematic = info.schematic && typeof info.schematic === 'object' ? info.schematic : null;
	const pcb = info.pcb && typeof info.pcb === 'object' ? info.pcb : null;
	const pages = Array.isArray(schematic?.page) ? schematic.page : [];
	return {
		name: info.name ?? info.boardName ?? null,
		schematicUuid: schematic?.uuid ?? info.schematicUuid ?? null,
		pcbUuid: pcb?.uuid ?? info.pcbUuid ?? null,
		pageUuid: pages[0]?.uuid ?? null,
		parentProjectUuid: info.parentProjectUuid ?? null,
	};
}

/** 当前活动文档属于哪块板（getCurrentBoardInfo 返回 null 时反推） */
function boardOwningDocument(board: any, doc: any): boolean {
	const uuid = String(doc?.uuid ?? '');
	if (!uuid) {
		return false;
	}
	if (String(board?.schematic?.uuid ?? '') === uuid || String(board?.pcb?.uuid ?? '') === uuid) {
		return true;
	}
	return Array.isArray(board?.schematic?.page) && board.schematic.page.some((page: any) => String(page?.uuid ?? '') === uuid);
}

async function safeList(read: () => any, host?: Host, timeoutMs = READY_WAIT_MS): Promise<any[]> {
	try {
		const value = host ? await withTimeout(host, read(), timeoutMs, 'document list API') : await read();
		return Array.isArray(value) ? value : [];
	}
	catch {
		return [];
	}
}

/** 当前工程内的文档快照：板子 / 原理图 / PCB / 面板 / 图页 */
async function readProjectDocuments(eda: any, host?: Host): Promise<ProjectDocuments> {
	const [boards, schematics, pcbs, panels, pages] = await Promise.all([
		safeList(() => eda.dmt_Board?.getAllBoardsInfo?.(), host),
		safeList(() => eda.dmt_Schematic?.getAllSchematicsInfo?.(), host),
		safeList(() => eda.dmt_Pcb?.getAllPcbsInfo?.(), host),
		safeList(() => eda.dmt_Panel?.getAllPanelsInfo?.(), host),
		safeList(() => eda.dmt_Schematic?.getAllSchematicPagesInfo?.(), host),
	]);
	return { boards, schematics, pcbs, panels, pages };
}

function hasProjectDocuments(documents: ProjectDocuments): boolean {
	return documents.boards.length > 0 || documents.schematics.length > 0 || documents.pcbs.length > 0 || documents.panels.length > 0;
}

/** 工程树异步刷新：新建工程后等默认文档（板子 / 原理图 / PCB / 面板）出现 */
async function waitForProjectDocuments(ctx: ToolCtx, timeoutMs = 12000): Promise<ProjectDocuments> {
	let documents = await readProjectDocuments(ctx.eda, ctx.host);
	if (hasProjectDocuments(documents)) {
		return documents;
	}
	await poll(ctx.host, {
		timeoutMs,
		intervalMs: 500,
		fn: async () => {
			documents = await readProjectDocuments(ctx.eda, ctx.host);
			return hasProjectDocuments(documents) ? { done: true, value: documents } : { done: false };
		},
	}).catch(() => null);
	return documents;
}

/** 从文档列表里取一块可用的 Board（板子 → 原理图 / PCB / 图页） */
function resolveBoard(documents: ProjectDocuments): Record<string, any> | null {
	const board = documents.boards[0] ?? null;
	if (board) {
		const schematic = board.schematic && typeof board.schematic === 'object'
			? board.schematic
			: documents.schematics.find((item: any) => item.parentBoardName === board.name) ?? null;
		const pcb = board.pcb && typeof board.pcb === 'object'
			? board.pcb
			: documents.pcbs.find((item: any) => item.parentBoardName === board.name) ?? null;
		const pages = Array.isArray(schematic?.page) && schematic.page.length > 0
			? schematic.page
			: documents.pages.filter((item: any) => item.parentSchematicUuid === schematic?.uuid);
		return {
			name: board.name ?? null,
			schematicUuid: schematic?.uuid ?? null,
			pcbUuid: pcb?.uuid ?? null,
			pageUuid: pages[0]?.uuid ?? null,
		};
	}
	// 没有 Board 条目时退化为第一对原理图 / PCB（仍不重复创建）
	const schematic = documents.schematics[0] ?? null;
	const pcb = documents.pcbs[0] ?? null;
	if (!schematic && !pcb) {
		return null;
	}
	const pages = Array.isArray(schematic?.page) && schematic.page.length > 0
		? schematic.page
		: documents.pages.filter((item: any) => item.parentSchematicUuid === schematic?.uuid);
	return {
		name: null,
		schematicUuid: schematic?.uuid ?? null,
		pcbUuid: pcb?.uuid ?? null,
		pageUuid: pages[0]?.uuid ?? null,
	};
}

function summarizeDocuments(documents: ProjectDocuments): Record<string, any> {
	return {
		boards: documents.boards.map((board: any) => ({ name: board.name ?? null, schematicUuid: board.schematic?.uuid ?? null, pcbUuid: board.pcb?.uuid ?? null })),
		schematics: documents.schematics.map((item: any) => ({ name: item.name ?? null, uuid: item.uuid ?? null, pageCount: Array.isArray(item.page) ? item.page.length : null, parentBoardName: item.parentBoardName ?? null })),
		pcbs: documents.pcbs.map((item: any) => ({ name: item.name ?? null, uuid: item.uuid ?? null, parentBoardName: item.parentBoardName ?? null })),
		panels: documents.panels.map((item: any) => ({ name: item.name ?? null, uuid: item.uuid ?? null })),
		pages: documents.pages.map((item: any) => ({ name: item.name ?? null, uuid: item.uuid ?? null, parentSchematicUuid: item.parentSchematicUuid ?? null })),
	};
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args } = ctx;
	const action = String(args.action || 'status');
	switch (action) {
		case 'get_status': {
			const doc = await currentDocument(eda);
			const warnings: string[] = [];
			let project: any = null;
			let projectInfo: any = null;
			// 不依赖活动文档：3.2 浏览器版刚打开工程时可能还没有活动文档，但 getCurrentProjectInfo 可读；
			// 主页 / 空白页调用它会抛错，按无工程处理
			try {
				projectInfo = await withTimeout(ctx.host, eda.dmt_Project.getCurrentProjectInfo(), READY_WAIT_MS, 'dmt_Project.getCurrentProjectInfo');
			}
			catch { /* 主页 / 空白页没有工程 */ }
			// 浏览器版 dmt_Project.getCurrentProjectInfo 可能返回 null：用活动文档的 parentProjectUuid 回读
			if (!projectInfo && doc?.parentProjectUuid) {
				try {
					projectInfo = await withTimeout(ctx.host, eda.dmt_Project.getProjectInfo(String(doc.parentProjectUuid)), READY_WAIT_MS, 'dmt_Project.getProjectInfo');
				}
				catch { /* ignore */ }
			}
			if (projectInfo) {
				project = {
					uuid: projectInfo.uuid ?? null,
					name: projectInfo.name ?? null,
					friendlyName: projectInfo.friendlyName ?? null,
					team: projectInfo.teamName || projectInfo.team || projectInfo.teamUuid || null,
				};
			}
			else if (doc) {
				warnings.push('the current project info is not readable yet (the browser edition can lag behind the document tree); retry get_status shortly');
			}
			const documents: any[] = [];
			if (doc) {
				documents.push({ type: Number(doc.documentType) === DOC_TYPE_PCB ? 'pcb' : Number(doc.documentType) === DOC_TYPE_SCHEMATIC_PAGE ? 'sch' : 'other', name: String(doc.name || doc.documentName || ''), uuid: String(doc.uuid || ''), tabId: doc.tabId ?? null, active: true });
				if (!documents[0].tabId) {
					warnings.push('The current EDA did not report a tabId for the active document; operations needing activateDocument should use the tabId returned by open_page');
				}
			}
			let board: any = null;
			if (doc) {
				try {
					board = mapBoard(await withTimeout(ctx.host, eda.dmt_Board?.getCurrentBoardInfo?.(), READY_WAIT_MS, 'dmt_Board.getCurrentBoardInfo'));
				}
				catch { /* ignore */ }
			}
			let projectDocuments: ProjectDocuments | null = null;
			if (!board && (doc || project)) {
				// getCurrentBoardInfo 返回 null / 没有活动文档：从工程文档列表里找板子
				projectDocuments = await readProjectDocuments(eda, ctx.host);
				const owning = doc
					? (projectDocuments.boards.find(item => boardOwningDocument(item, doc)) ?? (projectDocuments.boards.length === 1 ? projectDocuments.boards[0] : null))
					: (projectDocuments.boards[0] ?? null);
				board = mapBoard(owning);
				if (!board && doc) {
					warnings.push('the current board could not be resolved; open the schematic page / PCB and retry get_status');
				}
			}
			if (!doc && project) {
				// 工程已打开但没有活动文档：documents 用工程文档列表补全，绝不返回空数组 + 无警告
				if (!projectDocuments) {
					projectDocuments = await readProjectDocuments(eda, ctx.host);
				}
				for (const page of projectDocuments.pages) {
					documents.push({ type: 'sch', name: String(page?.name || ''), uuid: String(page?.uuid || ''), tabId: null, active: false });
				}
				for (const pcb of projectDocuments.pcbs) {
					documents.push({ type: 'pcb', name: String(pcb?.name || ''), uuid: String(pcb?.uuid || ''), tabId: null, active: false });
				}
				if (documents.length === 0) {
					warnings.push('the project is open but no active document is reported and no documents are listed yet (the project tree may still be refreshing); retry get_status shortly, or open a page with open_page');
				}
				else {
					warnings.push('no active document is reported; documents lists the project files with active:false — open one with eda_project open_page before editing');
				}
			}
			else if (!doc && !project) {
				warnings.push('no active project or document was reported; open a project first (list_projects / open_project)');
			}
			return ok(action, { project, documents, pages: await listPages(eda, ctx.host), board }, warnings);
		}
		case 'list_projects': {
			const scope = String(args.scope || 'current');
			const warnings: string[] = [];
			const requested = Math.max(1, Number(optionalArg(args, 'limit', 200)) || 200);
			// 浏览器版逐个 getProjectInfo 很慢：一次读几百个工程会拖垮心跳 / 任务回传（实测 400 掉线），
			// 单次上限 200，更多用 offset 分页
			const limit = Math.min(200, requested);
			const offset = Math.max(0, Number(optionalArg(args, 'offset', 0)) || 0);
			if (requested > limit) {
				warnings.push(`limit was capped at ${limit} projects per call (reading several hundred entries in one pass can drop the bridge connection); page through the rest with offset`);
			}
			const teams = await callMethod(eda, 'dmt_Team', 'getAllTeamsInfo');
			// 只按 uuid 列表定位本页窗口，再读本页工程的属性：
			// 逐条读 offset 之前的工程（449 个要 60–90 秒）会长时间占住渲染器，桥接判定运行时离线并丢掉任务
			const teamLists: Array<{ name: string; uuids: string[] }> = [];
			for (const team of Array.isArray(teams) ? teams : []) {
				try {
					const uuids = await eda.dmt_Project.getAllProjectsUuid(team.uuid) || [];
					if (Array.isArray(uuids) && uuids.length > 0) {
						teamLists.push({ name: team.name || team.uuid, uuids: uuids.map((uuid: any) => String(uuid)) });
					}
				}
				catch (error) {
					// 单个团队读取失败不再中断整个列表
					warnings.push(`failed to list projects for team ${team.name || team.uuid}: ${String((error as any)?.message || error)}`);
				}
			}
			// scope=current 只看第一个有工程的团队；scope=all 跨团队连续分页
			const usable = scope === 'all' ? teamLists : teamLists.slice(0, 1);
			const entries: Array<{ uuid: string; team: string }> = [];
			for (const list of usable) {
				for (const uuid of list.uuids) {
					entries.push({ uuid, team: list.name });
				}
			}
			const page = entries.slice(offset, offset + limit);
			const projects: any[] = [];
			// 时间预算远低于桥接的离线判定（约 30s）：超时就带 nextOffset 提前返回，绝不把连接拖断
			const startedAt = Date.now();
			const budgetMs = 15000;
			let truncated = false;
			for (const item of page) {
				if (Date.now() - startedAt > budgetMs) {
					truncated = true;
					break;
				}
				if (projects.length > 0 && projects.length % 10 === 0) {
					await sleep(ctx.host, 20);
				}
				try {
					const info = await cachedProjectInfo(eda, item.uuid);
					projects.push({ uuid: info?.uuid ?? item.uuid, name: info?.name ?? null, friendlyName: info?.friendlyName ?? null, team: item.team });
				}
				catch (error) {
					warnings.push(`could not read project ${item.uuid}: ${String((error as any)?.message || error)}`);
				}
			}
			// offset 按「位置」推进：读失败的条目也占一个位置，避免翻页错位 / 重复
			const consumed = offset + (truncated ? projects.length : page.length);
			const hasMore = consumed < entries.length;
			if (truncated) {
				warnings.push(`stopped after ${budgetMs}ms with ${projects.length} of ${page.length} projects read (each getProjectInfo blocks the browser renderer; a long batch drops the bridge connection); call again with offset ${consumed}`);
			}
			return ok(action, { projects, total: entries.length, offset, limit, hasMore, ...(hasMore ? { nextOffset: consumed } : {}) }, warnings);
		}
		case 'create_project': {
			if (!has(eda, 'dmt_Project', 'createProject')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks dmt_Project.createProject; create the project in the editor first, then use eda_project open_project');
			}
			const friendlyName = String(optionalArg(args, 'name', `Gateway-Test-${Date.now()}`));
			const projectName = args.projectName ? String(args.projectName) : undefined;
			const description = args.description ? String(args.description) : undefined;
			// 3.2+ 私有部署可能没有个人工程空间：createProject 文档要求此时必须显式指定 teamUuid
			const teamUuid = args.teamUuid ? String(args.teamUuid) : undefined;
			const warnings: string[] = [];
			let fileFormat = args.fileFormat ? String(args.fileFormat) : undefined;
			if (fileFormat) {
				if (fileFormat !== 'eprj3' && fileFormat !== 'eprj2') {
					throw new ToolError('INVALID_PARAM', 'fileFormat supports only eprj3 / eprj2 (enum values, not member names)');
				}
				// 在线模式（含浏览器版）工程存在云端，不支持选择本地工程文件格式
				if (isOnlineMode(eda)) {
					warnings.push(`online mode stores projects in the cloud and does not support choosing a project file format; fileFormat "${fileFormat}" is ignored`);
					fileFormat = undefined;
				}
			}
			let uuid: any;
			const createOnce = async (team?: string) => await withTimeout(ctx.host, eda.dmt_Project.createProject(friendlyName, projectName, team, undefined, description, undefined, fileFormat), 60000, 'dmt_Project.createProject');
			try {
				// (friendlyName, projectName?, teamUuid?, folderUuid?, description?, collaborationMode?, fileFormat?)
				// 3.2 文档：teamUuid 不指定时默认为个人；不存在个人工程的环境下必须指定团队 UUID
				uuid = await createOnce(teamUuid);
			}
			catch (error) {
				if (error instanceof ToolError && error.code === 'TOOL_TIMEOUT') {
					throw new ToolError('PROJECT_CREATE_TIMEOUT', `createProject did not return within 60s (it may still be creating the project on the server — check list_projects / get_status before retrying, do not blindly create it again)`);
				}
				throw new ToolError('PROJECT_CREATE_FAILED', `createProject failed: ${String((error as any)?.message || error)}`);
			}
			let teamHint = '';
			let teams: any[] | null = null;
			const loadTeams = async (): Promise<any[]> => {
				if (!teams) {
					try {
						const list = await callMethod(eda, 'dmt_Team', 'getAllTeamsInfo');
						teams = Array.isArray(list) ? list : [];
					}
					catch {
						teams = [];
					}
				}
				return teams;
			};
			if (!uuid && teamUuid) {
				// 3.2.217 浏览器版实测：显式传个人团队 uuid 时 createProject 返回空，省略 teamUuid 反而成功；
				// 仅当请求的团队确为个人团队（identity === 0 / Personal）时自动重试一次，其它团队不擅自换团队
				const list = await loadTeams();
				const requested = list.find((team: any) => String(team?.uuid ?? '') === teamUuid);
				const isPersonal = !!requested && (Number(requested.identity) === 0 || /^personal$/i.test(String(requested.name || '')));
				if (isPersonal) {
					try {
						const retry = await withTimeout(ctx.host, eda.dmt_Project.createProject(friendlyName, projectName, undefined, undefined, description, undefined, fileFormat), 45000, 'dmt_Project.createProject');
						if (retry) {
							uuid = retry;
							warnings.push(`createProject with the personal teamUuid ${teamUuid} returned no uuid on this editor; retried without teamUuid and the project was created in the default personal team`);
						}
					}
					catch (error) {
						if (error instanceof ToolError && error.code === 'TOOL_TIMEOUT') {
							throw new ToolError('PROJECT_CREATE_TIMEOUT', `createProject did not return within 45s on the retry without teamUuid (check list_projects / get_status before retrying, do not blindly create it again)`);
						}
						/* 重试失败时走下面的统一提示 */
					}
				}
			}
			if (!uuid) {
				const list = await loadTeams();
				const teamList = list.slice(0, 8).map((team: any) => `${team?.name || '(unnamed)'} ${team?.uuid}`).filter(Boolean);
				if (teamList.length > 0) {
					teamHint = teamUuid
						? ` createProject with teamUuid ${teamUuid} returned no uuid on this editor; pass another teamUuid from the available teams, or omit teamUuid to use the default personal team: ${teamList.join('; ')}`
						: ` This deployment may have no personal project space (private deployments often only expose team libraries); pass teamUuid to create the project inside a team — available teams: ${teamList.join('; ')}`;
				}
				throw new ToolError('PROJECT_CREATE_FAILED', `createProject returned no uuid for "${friendlyName}" (name may already exist, or the client is offline / read-only).${teamHint}`);
			}
			// 工程树异步刷新：先 waitForReady（有界），再回读确认
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				const ready = await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
				if (!ready) {
					warnings.push(`dmt_Project.waitForReady did not return within ${READY_WAIT_MS}ms; read the project back by polling instead`);
				}
			}
			let info: any = null;
			await poll(ctx.host, {
				timeoutMs: 15000,
				intervalMs: 500,
				fn: async () => {
					try {
						const current = await eda.dmt_Project.getProjectInfo(uuid);
						if (current) {
							info = current;
							return { done: true, value: current };
						}
					}
					catch { /* 树还没刷新 */ }
					return { done: false };
				},
			}).catch(() => null);
			if (!info) {
				warnings.push('project created but not readable yet (the project tree is still refreshing); retry get_status / list_projects shortly');
			}
			// 切到新工程：createProject 不保证自动激活
			try {
				const current = await eda.dmt_Project.getCurrentProjectInfo();
				if (current?.uuid !== uuid) {
					await withTimeout(ctx.host, callMethod(eda, 'dmt_Project', 'openProject', [uuid]), 30000, 'dmt_Project.openProject');
					await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
					await sleep(ctx.host, 800);
				}
			}
			catch (error) {
				warnings.push(`created project but failed to open it: ${String((error as any)?.message || error)}`);
			}
			// 新建工程可能自带文档（在线 / 浏览器版默认带板子 + 原理图 + PCB + 面板）：
			// 先读文档列表，已有就复用，避免重复建板子 / 原理图 / PCB
			let documents = await waitForProjectDocuments(ctx);
			let board: Record<string, any> | null = null;
			let createdBoard = false;
			if (optionalArg(args, 'withBoard', true)) {
				const hasBoardDocs = documents.boards.length > 0 || documents.schematics.length > 0 || documents.pcbs.length > 0;
				if (hasBoardDocs) {
					const existing = resolveBoard(documents);
					if (existing) {
						board = existing;
						if (existing.schematicUuid && !existing.pageUuid && has(eda, 'dmt_Schematic', 'createSchematicPage')) {
							try {
								const pageUuid = await eda.dmt_Schematic.createSchematicPage(existing.schematicUuid);
								if (pageUuid) {
									board.pageUuid = pageUuid;
								}
								if (has(eda, 'dmt_Project', 'waitForReady')) {
									await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
								}
								documents = await readProjectDocuments(eda, ctx.host);
							}
							catch (error) {
								warnings.push(`could not create a schematic page for the existing schematic: ${String((error as any)?.message || error)}`);
							}
						}
						if (!existing.schematicUuid || !existing.pcbUuid) {
							warnings.push(`the new project already contained documents, but board "${existing.name ?? '(unnamed)'}" is incomplete (schematic / PCB not resolved); reused what was found instead of creating another board`);
						}
					}
				}
				else if (!has(eda, 'dmt_Board', 'createBoard')) {
					warnings.push('this version lacks dmt_Board.createBoard; the project has no schematic / PCB yet — create documents in the editor first');
				}
				else {
					const boardName = await eda.dmt_Board.createBoard();
					if (!boardName) {
						throw new ToolError('BOARD_CREATE_FAILED', 'createBoard returned no board name; the project was created but has no schematic / PCB');
					}
					createdBoard = true;
					if (has(eda, 'dmt_Project', 'waitForReady')) {
						await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
					}
					await sleep(ctx.host, 1000);
					documents = await readProjectDocuments(eda, ctx.host);
					let schematicUuid: string | null = null;
					let pcbUuid: string | null = null;
					let pageUuid: string | null = null;
					try {
						const schematics = await eda.dmt_Schematic.getAllSchematicsInfo();
						schematicUuid = (Array.isArray(schematics) ? schematics : []).find((item: any) => item.parentBoardName === boardName)?.uuid ?? null;
					}
					catch { /* 回读失败给 warning */ }
					try {
						const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
						pcbUuid = (Array.isArray(pcbs) ? pcbs : []).find((item: any) => item.parentBoardName === boardName)?.uuid ?? null;
					}
					catch { /* 同上 */ }
					if (schematicUuid) {
						try {
							const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
							pageUuid = (Array.isArray(pages) ? pages : []).find((page: any) => page.parentSchematicUuid === schematicUuid)?.uuid ?? null;
						}
						catch { /* 同上 */ }
						// 板子自带的原理图没有图页时补一个，保证后续画图有落点
						if (!pageUuid && has(eda, 'dmt_Schematic', 'createSchematicPage')) {
							try {
								pageUuid = await eda.dmt_Schematic.createSchematicPage(schematicUuid) ?? null;
								if (has(eda, 'dmt_Project', 'waitForReady')) {
									await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
								}
							}
							catch (error) {
								warnings.push(`could not create a schematic page for the new board: ${String((error as any)?.message || error)}`);
							}
						}
					}
					board = { name: boardName, schematicUuid, pcbUuid, pageUuid };
					if (!schematicUuid || !pcbUuid) {
						warnings.push(`board "${boardName}" was created but its documents could not be resolved (the project tree is still refreshing); retry get_status shortly`);
					}
				}
			}
			return ok(action, {
				created: true,
				project: { uuid, name: info?.name ?? projectName ?? null, friendlyName: info?.friendlyName ?? friendlyName, team: info?.teamName ?? null },
				board,
				createdBoard,
				documents: summarizeDocuments(documents),
			}, warnings);
		}
		case 'open_project': {
			const nameOrUuid = String(optionalArg(args, 'uuid', args.name));
			if (!nameOrUuid) {
				throw new ToolError('INVALID_PARAM', 'open_project requires a project name or uuid');
			}
			let found: any = null;
			// uuid 快路径：直接 getProjectInfo，避免遍历所有团队（浏览器版扫描团队容易拖断连接）
			if (/^[\da-f]{16,32}$/i.test(nameOrUuid)) {
				try {
					const info = await eda.dmt_Project.getProjectInfo(nameOrUuid);
					if (info) {
						found = { info: { ...info, team: info.teamName || info.team || info.teamUuid || null }, teamUuid: info.teamUuid };
					}
				}
				catch { /* 回退全量查找 */ }
			}
			if (!found) {
				found = await findProject(ctx, nameOrUuid);
			}
			if (!found) {
				const candidates = await handle({ ...ctx, args: { ...args, action: 'list', scope: 'all' } }).catch(() => ({ projects: [] }));
				throw new ToolError('PROJECT_NOT_FOUND', `project "${nameOrUuid}" not found; available: ${JSON.stringify((candidates as any).projects?.slice(0, 20)?.map((p: any) => p.name) || [])}`);
			}
			await callMethod(eda, 'dmt_Project', 'openProject', [found.info.uuid]);
			// 就绪等待：v4.1.79+ waitForReady / getReadyState；更早版本轮询工程信息
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				await settleWithin(ctx.host, () => eda.dmt_Project.waitForReady(), READY_WAIT_MS);
			}
			await poll(ctx.host, {
				timeoutMs: 30000,
				intervalMs: 500,
				fn: async () => {
					try {
						const info = await eda.dmt_Project.getCurrentProjectInfo();
						return info?.uuid === found.info.uuid ? { done: true, value: info } : { done: false };
					}
					catch {
						return { done: false };
					}
				},
			}).catch(() => null);
			return ok(action, { opened: true, project: { uuid: found.info.uuid, name: found.info.name, team: found.info.team } });
		}
		case 'open_page': {
			// uuid 优先：多页同名工程里按名字会 AMBIGUOUS_PAGE，schema 明确支持 uuid
			const requestedUuid = args.uuid ? String(args.uuid) : '';
			const pageName = String(optionalArg(args, 'page', args.name || ''));
			const pages = await listPages(eda, ctx.host);
			const matched = requestedUuid
				? pages.filter(page => String(page.uuid ?? '').toLowerCase() === requestedUuid.toLowerCase())
				: pageName ? pages.filter(page => page.name === pageName || page.uuid === pageName) : pages;
			if (matched.length === 0) {
				throw new ToolError('PAGE_NOT_FOUND', `${requestedUuid ? `page uuid "${requestedUuid}"` : `page "${pageName || '(unspecified)'}"`} not found; available pages: ${JSON.stringify(pages.map(page => `${page.type}:${page.name}:${page.uuid}`))}`);
			}
			if (matched.length > 1) {
				throw new ToolError('AMBIGUOUS_PAGE', `duplicate page names; specify by uuid: ${JSON.stringify(matched)}`);
			}
			const page = matched[0];
			const tabId = await withTimeout(ctx.host, callMethod(eda, 'dmt_EditorControl', 'openDocument', [page.uuid]), 30000, 'dmt_EditorControl.openDocument');
			if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
				// 3.2 浏览器版 waitForDocumentReady 可能永不 resolve（页已激活但 Promise 不返回）：限时等待，超时返回 ready:false
				const ready = await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), READY_WAIT_MS);
				if (!ready) {
					return ok(action, { ...page, tabId, ready: false, warnings: [`waitForDocumentReady did not return within ${READY_WAIT_MS}ms (known to hang on EDA 3.x browser editions); the open request was sent — confirm the active document via eda_context / eda_project get_status before operating`] });
				}
			}
			return ok(action, { ...page, tabId, ready: true });
		}
		case 'save_document': {
			const requested = args.uuid ? String(args.uuid) : null;
			if (requested) {
				const target = await resolveDocumentTarget(eda, requested, ctx.host);
				if (!target) {
					throw new ToolError('DOCUMENT_NOT_FOUND', `document ${requested} not found in the current project; list pages with eda_project get_status`);
				}
				// 保存作用于激活文档：先打开并激活目标文档，再按类型保存
				const tabId = await openDocumentByUuid(ctx, target.uuid);
				if (target.type === 'pcb') {
					await callMethod(eda, 'pcb_Document', 'save');
				}
				else {
					await callMethod(eda, 'sch_Document', 'save');
				}
				return ok(action, { saved: true, target: target.type === 'pcb' ? 'pcb' : 'schematic', uuid: target.uuid, requested, tabId, activated: true });
			}
			const doc = await currentDocument(eda);
			const docType = doc ? Number(doc.documentType) : Number.NaN;
			if (docType === DOC_TYPE_SCHEMATIC_PAGE) {
				await callMethod(eda, 'sch_Document', 'save');
				return ok(action, { saved: true, target: 'schematic', uuid: doc?.uuid ?? null });
			}
			if (docType === DOC_TYPE_PCB) {
				await callMethod(eda, 'pcb_Document', 'save');
				return ok(action, { saved: true, target: 'pcb', uuid: doc?.uuid ?? null });
			}
			throw new ToolError('DOC_NOT_ACTIVE', 'no active schematic / PCB document; pass uuid to save a specific document, or open it with eda_project open_page first');
		}
		case 'close_document': {
			// 3.2.217 浏览器版实测：dmt_EditorControl.closeDocument 挂起 31s+ 并拖断 consumer（waitForPersistReady 已禁用仍如此）
			rejectOnLegacyBrowser(ctx.eda, 'dmt_EditorControl.closeDocument', 'Close the document tab in the EDA UI instead; the runtime stays connected and other tools keep working.');
			const warnings: string[] = [];
			// 落盘等待：v4.1.106+ waitForPersistReady（云端工程返回 notApplicable 视为成功）；v3.2 跳过
			// 3.x 浏览器版调用 Source 系接口会阻塞渲染线程（3.2.217 实测），即使索引里有该方法也不调用
			if (legacyBrowserUnstable(eda) && has(eda, 'sch_SourceDocument', 'waitForPersistReady')) {
				warnings.push('waitForPersistReady is disabled on EDA 3.x browser editions (Source APIs block the renderer thread and drop the bridge); closing without the persist wait');
			}
			else if (has(eda, 'sch_SourceDocument', 'waitForPersistReady')) {
				try {
					const project = await eda.dmt_Project?.getCurrentProjectInfo?.();
					const result = project?.uuid ? await eda.sch_SourceDocument.waitForPersistReady({ projectId: project.uuid, timeoutMs: 30000 }) : null;
					if (result && result.notApplicable) {
						warnings.push('cloud project needs no local persist wait (notApplicable)');
					}
				}
				catch (error) {
					warnings.push(`persist wait failed (closing anyway): ${String((error as any)?.message || error)}`);
				}
			}
			else {
				warnings.push('this EDA lacks waitForPersistReady (v4.1.106+); skipping the persist wait');
			}
			const requested = args.uuid ? String(args.uuid) : null;
			if (requested) {
				// 指定 uuid：解析成图页 / PCB，打开拿到 tabId 再关闭（关闭作用于标签页，不是激活文档）
				const target = await resolveDocumentTarget(eda, requested, ctx.host);
				const uuid = target?.uuid ?? requested;
				let tabId: any = null;
				try {
					tabId = await withTimeout(ctx.host, callMethod(eda, 'dmt_EditorControl', 'openDocument', [uuid]), 30000, 'dmt_EditorControl.openDocument');
				}
				catch (error) {
					warnings.push(`could not open ${uuid} to resolve its tabId: ${String((error as any)?.message || error)}`);
				}
				if (tabId) {
					if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
						await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), READY_WAIT_MS);
					}
					await callMethod(eda, 'dmt_EditorControl', 'closeDocument', [tabId]);
					return ok(action, { closed: true, tabId, uuid, requested }, warnings);
				}
				warnings.push(`could not resolve a tabId for ${uuid}; nothing was closed`);
				return ok(action, { closed: false, uuid, requested }, warnings);
			}
			const doc = await currentDocument(eda);
			const tabId = doc?.tabId ?? null;
			if (tabId) {
				await callMethod(eda, 'dmt_EditorControl', 'closeDocument', [tabId]);
				return ok(action, { closed: true, tabId, uuid: doc?.uuid ?? null }, warnings);
			}
			warnings.push('could not resolve a tabId from the active document; only the persist wait ran — pass uuid, or use the tabId returned by open_page to close tabs');
			return ok(action, { closed: false, persistedOnly: true }, warnings);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_project does not support action ${action} (get_status / list_projects / create_project / open_project / open_page / save_document / close_document)`);
	}
}

/** open_page 的便捷复用：给 pcb / schematic 的 import_changes 自动激活目标文档 */
export async function openDocumentByUuid(ctx: ToolCtx, uuid: string): Promise<any> {
	const tabId = await withTimeout(ctx.host, callMethod(ctx.eda, 'dmt_EditorControl', 'openDocument', [uuid]), 30000, 'dmt_EditorControl.openDocument');
	if (has(ctx.eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
		// 限时等待：3.2 浏览器版该方法可能永不 resolve
		const ready = await settleWithin(ctx.host, () => ctx.eda.dmt_EditorControl.waitForDocumentReady(tabId), READY_WAIT_MS);
		if (!ready) {
			await sleep(ctx.host, 1000);
		}
	}
	if (has(ctx.eda, 'dmt_EditorControl', 'activateDocument')) {
		try {
			await ctx.eda.dmt_EditorControl.activateDocument(tabId);
		}
		catch { /* ignore */ }
	}
	return tabId;
}
