/**
 * eda_project（§4.2）：工程 / 图页查找、打开、保存、关闭、当前状态。
 *
 * v3.2 降级（§9.2）：就绪等待改轮询 / eda_context 确认；close 前落盘等待跳过并给 warning。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, poll, sleep, ToolError } from './tool-kit';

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

/** 按名称 / UUID 在团队里找工程；找不到返回 null */
async function findProject(ctx: ToolCtx, nameOrUuid: string): Promise<any> {
	const { eda } = ctx;
	const teams = await callMethod(eda, 'dmt_Team', 'getAllTeamsInfo');
	const wanted = String(nameOrUuid);
	for (const team of Array.isArray(teams) ? teams : []) {
		try {
			const uuids = await eda.dmt_Project.getAllProjectsUuid(team.uuid);
			for (const uuid of Array.isArray(uuids) ? uuids : []) {
				const info = await eda.dmt_Project.getProjectInfo(uuid);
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
async function listPages(eda: any): Promise<Array<{ type: string; name: string; uuid: string }>> {
	const pages: Array<{ type: string; name: string; uuid: string }> = [];
	try {
		for (const page of await eda.dmt_Schematic.getAllSchematicPagesInfo() || []) {
			pages.push({ type: 'sch', name: String(page.name || ''), uuid: String(page.uuid || '') });
		}
	}
	catch { /* ignore */ }
	try {
		for (const pcb of await eda.dmt_Pcb.getAllPcbsInfo() || []) {
			pages.push({ type: 'pcb', name: String(pcb.name || ''), uuid: String(pcb.uuid || '') });
		}
	}
	catch { /* ignore */ }
	return pages;
}

interface ProjectDocuments {
	boards: any[];
	schematics: any[];
	pcbs: any[];
	panels: any[];
	pages: any[];
}

async function safeList(read: () => any): Promise<any[]> {
	try {
		const value = await read();
		return Array.isArray(value) ? value : [];
	}
	catch {
		return [];
	}
}

/** 当前工程内的文档快照：板子 / 原理图 / PCB / 面板 / 图页 */
async function readProjectDocuments(eda: any): Promise<ProjectDocuments> {
	const [boards, schematics, pcbs, panels, pages] = await Promise.all([
		safeList(() => eda.dmt_Board?.getAllBoardsInfo?.()),
		safeList(() => eda.dmt_Schematic?.getAllSchematicsInfo?.()),
		safeList(() => eda.dmt_Pcb?.getAllPcbsInfo?.()),
		safeList(() => eda.dmt_Panel?.getAllPanelsInfo?.()),
		safeList(() => eda.dmt_Schematic?.getAllSchematicPagesInfo?.()),
	]);
	return { boards, schematics, pcbs, panels, pages };
}

function hasProjectDocuments(documents: ProjectDocuments): boolean {
	return documents.boards.length > 0 || documents.schematics.length > 0 || documents.pcbs.length > 0 || documents.panels.length > 0;
}

/** 工程树异步刷新：新建工程后等默认文档（板子 / 原理图 / PCB / 面板）出现 */
async function waitForProjectDocuments(ctx: ToolCtx, timeoutMs = 12000): Promise<ProjectDocuments> {
	let documents = await readProjectDocuments(ctx.eda);
	if (hasProjectDocuments(documents)) {
		return documents;
	}
	await poll(ctx.host, {
		timeoutMs,
		intervalMs: 500,
		fn: async () => {
			documents = await readProjectDocuments(ctx.eda);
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
			if (doc) {
				try {
					const info = await eda.dmt_Project.getCurrentProjectInfo();
					project = info ? { uuid: info.uuid, name: info.name, friendlyName: info.friendlyName, team: info.teamName || info.team || null } : null;
				}
				catch { /* 主页 / 空白页没有工程 */ }
			}
			const documents: any[] = [];
			if (doc) {
				documents.push({ type: Number(doc.documentType) === DOC_TYPE_PCB ? 'pcb' : Number(doc.documentType) === DOC_TYPE_SCHEMATIC_PAGE ? 'sch' : 'other', name: String(doc.name || doc.documentName || ''), uuid: String(doc.uuid || ''), tabId: doc.tabId ?? null, active: true });
				if (!documents[0].tabId) {
					warnings.push('The current EDA did not report a tabId for the active document; operations needing activateDocument should use the tabId returned by open_page');
				}
			}
			let board: any = null;
			try {
				const info = await eda.dmt_Board?.getCurrentBoardInfo?.();
				board = info ? { name: info.name || info.boardName || null, schematicUuid: info.schematicUuid ?? null, pcbUuid: info.pcbUuid ?? null, raw: info } : null;
			}
			catch { /* ignore */ }
			return ok(action, { project, documents, pages: await listPages(eda), board }, warnings);
		}
		case 'list_projects': {
			const scope = String(args.scope || 'current');
			const teams = await callMethod(eda, 'dmt_Team', 'getAllTeamsInfo');
			const projects: any[] = [];
			for (const team of Array.isArray(teams) ? teams : []) {
				if (scope !== 'all' && projects.length > 0) {
					break;
				}
				try {
					const uuids = await eda.dmt_Project.getAllProjectsUuid(team.uuid);
					for (const uuid of Array.isArray(uuids) ? uuids : []) {
						const info = await eda.dmt_Project.getProjectInfo(uuid);
						if (info) {
							projects.push({ uuid: info.uuid, name: info.name, friendlyName: info.friendlyName, team: team.name || team.uuid });
						}
					}
				}
				catch (error) {
					return ok(action, { projects }, [`failed to list projects for team ${team.name || team.uuid}: ${String((error as any)?.message || error)}`]);
				}
			}
			return ok(action, { projects });
		}
		case 'create_project': {
			if (!has(eda, 'dmt_Project', 'createProject')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks dmt_Project.createProject; create the project in the editor first, then use eda_project open_project');
			}
			const friendlyName = String(optionalArg(args, 'name', `Gateway-Test-${Date.now()}`));
			const projectName = args.projectName ? String(args.projectName) : undefined;
			const description = args.description ? String(args.description) : undefined;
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
			try {
				// (friendlyName, projectName?, teamUuid?, folderUuid?, description?, collaborationMode?, fileFormat?)
				uuid = await eda.dmt_Project.createProject(friendlyName, projectName, undefined, undefined, description, undefined, fileFormat);
			}
			catch (error) {
				throw new ToolError('PROJECT_CREATE_FAILED', `createProject failed: ${String((error as any)?.message || error)}`);
			}
			if (!uuid) {
				throw new ToolError('PROJECT_CREATE_FAILED', `createProject returned no uuid for "${friendlyName}" (name may already exist, or the client is offline / read-only)`);
			}
			// 工程树异步刷新：先 waitForReady，再回读确认
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				try {
					await eda.dmt_Project.waitForReady();
				}
				catch { /* 回读轮询兜底 */ }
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
					await callMethod(eda, 'dmt_Project', 'openProject', [uuid]);
					if (has(eda, 'dmt_Project', 'waitForReady')) {
						try {
							await eda.dmt_Project.waitForReady();
						}
						catch { /* 继续 */ }
					}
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
									try {
										await eda.dmt_Project.waitForReady();
									}
									catch { /* 继续 */ }
								}
								documents = await readProjectDocuments(eda);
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
						try {
							await eda.dmt_Project.waitForReady();
						}
						catch { /* 回读兜底 */ }
					}
					await sleep(ctx.host, 1000);
					documents = await readProjectDocuments(eda);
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
									try {
										await eda.dmt_Project.waitForReady();
									}
									catch { /* 继续 */ }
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
			const found = await findProject(ctx, nameOrUuid);
			if (!found) {
				const candidates = await handle({ ...ctx, args: { ...args, action: 'list', scope: 'all' } }).catch(() => ({ projects: [] }));
				throw new ToolError('PROJECT_NOT_FOUND', `project "${nameOrUuid}" not found; available: ${JSON.stringify((candidates as any).projects?.slice(0, 20)?.map((p: any) => p.name) || [])}`);
			}
			await callMethod(eda, 'dmt_Project', 'openProject', [found.info.uuid]);
			// 就绪等待：v4.1.79+ waitForReady / getReadyState；更早版本轮询工程信息
			if (has(eda, 'dmt_Project', 'waitForReady')) {
				try {
					await eda.dmt_Project.waitForReady();
				}
				catch { /* 等待失败不阻断，回读确认 */ }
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
			const pageName = String(optionalArg(args, 'page', args.name || ''));
			const pages = await listPages(eda);
			const matched = pageName ? pages.filter(page => page.name === pageName || page.uuid === pageName) : pages;
			if (matched.length === 0) {
				throw new ToolError('PAGE_NOT_FOUND', `page "${pageName || '(unspecified)'}" not found; available pages: ${JSON.stringify(pages.map(page => `${page.type}:${page.name}`))}`);
			}
			if (matched.length > 1) {
				throw new ToolError('AMBIGUOUS_PAGE', `duplicate page names; specify by uuid: ${JSON.stringify(matched)}`);
			}
			const page = matched[0];
			const tabId = await callMethod(eda, 'dmt_EditorControl', 'openDocument', [page.uuid]);
			if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
				try {
					await eda.dmt_EditorControl.waitForDocumentReady(tabId);
				}
				catch {
					return ok(action, { ...page, tabId, ready: false, warnings: ['waitForDocumentReady timed out; confirm the active document via eda_context / eda_project status before operating'] });
				}
			}
			return ok(action, { ...page, tabId, ready: true });
		}
		case 'save_document': {
			const doc = await currentDocument(eda);
			const docType = doc ? Number(doc.documentType) : Number.NaN;
			if (docType === DOC_TYPE_SCHEMATIC_PAGE) {
				await callMethod(eda, 'sch_Document', 'save');
				return ok(action, { saved: true, target: 'schematic' });
			}
			if (docType === DOC_TYPE_PCB) {
				await callMethod(eda, 'pcb_Document', 'save');
				return ok(action, { saved: true, target: 'pcb' });
			}
			throw new ToolError('DOC_NOT_ACTIVE', 'no active schematic / PCB document; open the document to save with eda_project open_page first');
		}
		case 'close_document': {
			const warnings: string[] = [];
			// 落盘等待：v4.1.106+ waitForPersistReady（云端工程返回 notApplicable 视为成功）；v3.2 跳过
			if (has(eda, 'sch_SourceDocument', 'waitForPersistReady')) {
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
			const doc = await currentDocument(eda);
			const tabId = doc?.tabId ?? null;
			if (tabId) {
				await callMethod(eda, 'dmt_EditorControl', 'closeDocument', [tabId]);
				return ok(action, { closed: true, tabId }, warnings);
			}
			warnings.push('could not resolve a tabId from the active document; only the persist wait ran — use the tabId returned by open_page to close tabs');
			return ok(action, { closed: false, persistedOnly: true }, warnings);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_project does not support action ${action} (get_status / list_projects / create_project / open_project / open_page / save_document / close_document)`);
	}
}

/** open_page 的便捷复用：给 pcb / schematic 的 import_changes 自动激活目标文档 */
export async function openDocumentByUuid(ctx: ToolCtx, uuid: string): Promise<any> {
	const tabId = await callMethod(ctx.eda, 'dmt_EditorControl', 'openDocument', [uuid]);
	if (has(ctx.eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
		try {
			await ctx.eda.dmt_EditorControl.waitForDocumentReady(tabId);
		}
		catch {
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
