/**
 * eda_project（§4.2）：工程 / 图页查找、打开、保存、关闭、当前状态。
 *
 * v3.2 降级（§9.2）：就绪等待改轮询 / eda_context 确认；close 前落盘等待跳过并给 warning。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, poll, sleep, ToolError } from './tool-kit';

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
			throw new ToolError('UNKNOWN_ACTION', `eda_project does not support action ${action} (get_status / list_projects / open_project / open_page / save_document / close_document)`);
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
