/**
 * eda_check（§4.10）：网表 / 原理图 DRC / PCB DRC / 未布线。保持只读（§6 annotations 约定）：
 * 不在工具内部重建覆铜，只在 warning 里提示（pour / start_auto_route 内部已自动重建）。
 *
 * v3.2 降级（§9.10）：waitForAllDocsConsistent（4.1.118+）改读结果重试；checkDetailed（4.1.93+）回退 check；
 * unrouted 的 getRatlines 探测失败返回 UNSUPPORTED_IN_VERSION。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, rejectOnLegacyBrowser, requireDocType, sleep, ToolError } from './tool-kit';

const COPPER_HINT = 'after move / delete / clearRouting copper must be rebuilt or DRC floods with false violations; eda_pcb add_pour / move_components / delete_primitives rebuild automatically — rebuild manually after hand-written edits before checking';

/**
 * 把 DRC 返回值规范化为 { fatal, error, warn, violations }；不同版本结构不同，宽松计数。
 * PCB 的 pcb_Drc.checkDetailed 返回 IPCB_DrcResult：{ state, totalCount, failedItems, violations[] }，
 * 必须按 state / totalCount 判定，不能把整个对象当成一条违规。
 */
function summarizeDrc(raw: any, strict: boolean): Record<string, any> {
	if (raw && typeof raw === 'object' && !Array.isArray(raw) && Array.isArray(raw.violations)) {
		const items: any[] = raw.violations;
		const totalCount = Number.isFinite(Number(raw.totalCount)) ? Number(raw.totalCount) : items.length;
		const failedItems = Number.isFinite(Number(raw.failedItems)) ? Number(raw.failedItems) : 0;
		const state = String(raw.state ?? 'unknown');
		const violations = items.slice(0, 200).map((item: any) => {
			const position = item?.position && Number.isFinite(Number(item.position.x)) && Number.isFinite(Number(item.position.y))
				? { x: Number(item.position.x), y: Number(item.position.y) }
				: null;
			return {
				type: String(item?.errorType ?? item?.level ?? item?.severity ?? 'error'),
				code: item?.ruleName ?? item?.code ?? null,
				message: String(item?.explanation ?? item?.message ?? item?.description ?? JSON.stringify(item)).slice(0, 500),
				primitiveIds: [item?.obj1, item?.obj2].filter((value: any) => value !== undefined && value !== null && value !== '').map(String).slice(0, 20),
				position,
				layerIds: Array.isArray(item?.layerIds) ? item.layerIds.slice(0, 32) : null,
				minDistance: Number.isFinite(Number(item?.minDistance)) ? Number(item.minDistance) : null,
				clearance: Number.isFinite(Number(item?.clearance)) ? Number(item.clearance) : null,
				globalIndex: item?.globalIndex ?? null,
			};
		});
		// PCB DRC 的违规都按 error 计；failedItems > 0 表示结果不完整，绝不能算通过
		const incomplete = failedItems > 0 || state === 'incomplete' || state === 'checking' || state === 'notChecked';
		return {
			passed: state === 'passed' && totalCount === 0 && failedItems === 0,
			errorCount: totalCount,
			warningCount: 0,
			total: totalCount,
			state,
			failedItems,
			incomplete,
			violations,
			...(Array.isArray(raw.groups) ? { groups: raw.groups } : {}),
		};
	}
	const items: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.errors) ? raw.errors : Array.isArray(raw?.result) ? raw.result : raw ? [raw] : [];
	const violations = items.slice(0, 200).map((item: any) => {
		if (item && typeof item === 'object') {
			// 旧版/分组结果里一条记录的严重级别可能在 type / level / severity / state 上（实测有 state:"failed"）
			const type = String(item.type ?? item.level ?? item.severity ?? item.state ?? 'unknown');
			return {
				type,
				code: item.code ?? item.rule ?? item.ruleName ?? null,
				message: String(item.message ?? item.explanation ?? item.description ?? item.text ?? JSON.stringify(item)).slice(0, 500),
				primitiveIds: Array.isArray(item.primitiveIds) ? item.primitiveIds.slice(0, 20) : item.primitiveId ? [item.primitiveId] : [],
			};
		}
		return { type: 'unknown', code: null, message: String(item).slice(0, 500), primitiveIds: [] };
	});
	// 除 warn / warning 外一律按 error 计：不能因为等级是 "failed" / 未知就把违规算通过（伪通过）
	const isWarn = (type: string) => type === 'warn' || type === 'warning';
	const warns = violations.filter(item => isWarn(item.type)).length;
	const errorCount = items.length - warns;
	return {
		passed: strict ? items.length === 0 : errorCount === 0,
		errorCount,
		warningCount: warns,
		total: items.length,
		violations,
	};
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args } = ctx;
	const action = String(args.action || '');
	switch (action) {
		case 'get_netlist': {
			await requireDocType(eda, DOC_TYPE_SCHEMATIC_PAGE, 'schematic page');
			const format = optionalArg(args, 'format', 'Protel2');
			const netlist = await callMethod(eda, 'sch_Netlist', 'getNetlist', [format]);
			const warnings: string[] = [];
			const netlistText = typeof netlist === 'string' ? netlist : '';
			// 空网表不能只看 trim()：Protel2 恒带 "PROTEL NETLIST 2.0" 头，其他格式也有版本 / 单位等注释行；
			// 去掉空行、注释行（* / ;）与只有格式名 / 标题的头部行后，再判断是否真有网络内容
			const bodyLines = netlistText
				.split(/\r?\n/)
				.map(line => line.trim())
				.filter(line => line && !/^[*;]/.test(line) && !/^[\w .-]*NETLIST[\w .-]*$/i.test(line));
			const empty = bodyLines.length === 0;
			const result: Record<string, any> = { ok: true, action, warnings, format, empty, netlist: netlistText.length > 60000 ? `${netlistText.slice(0, 60000)} …(truncated; export the full text with eda_export export_netlist)` : netlist };
			if (empty) {
				warnings.push('the netlist is empty: only the format header came back, so no pin is connected to a net yet; place / wire the schematic before trusting downstream checks');
			}
			const expect = args.expect;
			if (Array.isArray(expect) && expect.length > 0) {
				// 网表格式随版本变化，不在工具侧做脆弱的文本解析；返回原文让 Agent 自行核对
				warnings.push('comparing expect requires parsing netlist text whose format varies by version; the raw netlist is returned — verify pin→net yourself or export it with eda_export export_netlist for offline comparison');
				result.expect = expect;
				result.match = null;
			}
			return result;
		}
		case 'run_drc': {
			const target = String(optionalArg(args, 'target', 'pcb'));
			const strict = optionalArg(args, 'strict', false);
			if (target === 'schematic') {
				await requireDocType(eda, DOC_TYPE_SCHEMATIC_PAGE, 'schematic page');
				// 3.2.217 浏览器版实测：sch_Drc.check 一进入就阻塞渲染线程，consumer 消失，结果永远拿不到
				rejectOnLegacyBrowser(eda, 'sch_Drc.check', 'Run the schematic DRC in the desktop client; eda_check get_netlist and eda_schematic get_snapshot still work here.');
				const warnings: string[] = [];
				// 等待屏障：v4.1.118+ 且仅原理图激活时可用；PCB 激活时返回 ok:false, timeout:false（不可用不是超时）
				if (has(eda, 'sch_Document', 'waitForAllDocsConsistent')) {
					try {
						await eda.sch_Document.waitForAllDocsConsistent();
					}
					catch {
						warnings.push('waitForAllDocsConsistent failed (data may still be refreshing); the DRC result may lag');
					}
				}
				else {
					warnings.push('this version lacks waitForAllDocsConsistent (v4.1.118+); running the check directly — retry once if results lag');
				}
				const raw = await callMethod(eda, 'sch_Drc', 'check', [strict, false, true]);
				return { ok: true, action, target, warnings, ...summarizeDrc(raw, strict) };
			}
			if (target === 'pcb') {
				await requireDocType(eda, DOC_TYPE_PCB, 'PCB');
				// 同一画布 / 层接口族在 3.x 浏览器版会挂起（3.2.217 实测 get_stackup / sch_Drc 均如此），DRC 不再尝试
				rejectOnLegacyBrowser(eda, 'pcb_Drc.check', 'Run the PCB DRC in the desktop client; eda_pcb get_snapshot still works here.');
				const warnings: string[] = [COPPER_HINT];
				if (has(eda, 'pcb_Drc', 'checkDetailed')) {
					try {
						const raw = await eda.pcb_Drc.checkDetailed({ includeGroups: optionalArg(args, 'includeGroups', true) });
						const summary = summarizeDrc(raw, strict);
						if (summary.incomplete) {
							warnings.push(`PCB DRC result is incomplete (state ${summary.state}, failedItems ${summary.failedItems}); it is NOT a pass — fix the failing rules and re-run`);
						}
						return { ok: true, action, target, warnings, ...summary };
					}
					catch (error) {
						const message = String((error as any)?.message || error);
						if (/INCOMPLETE_RESULT/i.test(message) || (error as any)?.code === 'INCOMPLETE_RESULT') {
							throw new ToolError('CHECK_INCOMPLETE', `PCB DRC result incomplete (INCOMPLETE_RESULT) — cannot count as passing: ${message}`);
						}
						warnings.push(`checkDetailed failed, falling back to pcb_Drc.check: ${message}`);
					}
				}
				else {
					warnings.push('this version lacks pcb_Drc.checkDetailed (v4.1.93+); falling back to pcb_Drc.check and normalizing');
				}
				const raw = await callMethod(eda, 'pcb_Drc', 'check', [strict, false, true]);
				const summary = summarizeDrc(raw, strict);
				if (summary.incomplete) {
					warnings.push(`PCB DRC result is incomplete (state ${summary.state}, failedItems ${summary.failedItems}); it is NOT a pass — fix the failing rules and re-run`);
				}
				return { ok: true, action, target, warnings, ...summary };
			}
			throw new ToolError('INVALID_PARAM', 'target supports only schematic / pcb');
		}
		case 'get_unrouted': {
			// 3.2.217 浏览器版实测：getCalculatingRatlineStatus / startCalculatingRatline / getRatlines 阻塞渲染线程（r7/r8 挂死约 5 分钟），调用前拒绝
			rejectOnLegacyBrowser(eda, 'pcb_Document.getRatlines', 'Check unconnected nets in the desktop client, or inspect eda_pcb get_snapshot counts on 3.x browser editions.');
			await requireDocType(eda, DOC_TYPE_PCB, 'PCB');
			if (!has(eda, 'pcb_Document', 'getRatlines')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks pcb_Document.getRatlines; cannot read ratlines / unconnected nets');
			}
			const warnings: string[] = [];
			let started = false;
			try {
				// 状态是 active / inactive（飞线计算功能是否启用），不是「正在计算」
				const status = await eda.pcb_Document.getCalculatingRatlineStatus?.();
				const state = typeof status === 'string' ? status : status?.state;
				if (state !== 'active' && has(eda, 'pcb_Document', 'startCalculatingRatline')) {
					await eda.pcb_Document.startCalculatingRatline();
					started = true;
					await sleep(ctx.host, 500);
				}
			}
			catch { /* 老版本没有状态接口，直接读飞线 */ }
			// v4.1.93+ 返回分页结构 { items, nextCursor, hasMore, total }；更早版本返回数组
			const items: any[] = [];
			let total: number | null = null;
			let cursor = '';
			for (let page = 0; page < 20; page++) {
				let result: any;
				try {
					result = await eda.pcb_Document.getRatlines(cursor ? { cursor, limit: 500 } : { limit: 500 });
				}
				catch {
					result = await eda.pcb_Document.getRatlines();
				}
				if (Array.isArray(result)) {
					items.push(...result);
					break;
				}
				const pageItems = Array.isArray(result?.items) ? result.items : [];
				items.push(...pageItems);
				if (typeof result?.total === 'number') {
					total = result.total;
				}
				if (!result?.hasMore || !result?.nextCursor) {
					break;
				}
				cursor = String(result.nextCursor);
			}
			const count = total ?? items.length;
			return ok(action, {
				unroutedCount: count,
				unrouted: items.slice(0, 100),
				truncated: count > 100,
			}, [...warnings, ...(started ? ['ratline calculation had been inactive and was just started; if the count looks stale, re-run get_unrouted once after the canvas settles'] : [])]);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_check does not support action ${action} (get_netlist / run_drc / get_unrouted)`);
	}
}
