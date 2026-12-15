/**
 * eda_check（§4.10）：网表 / 原理图 DRC / PCB DRC / 未布线。保持只读（§6 annotations 约定）：
 * 不在工具内部重建覆铜，只在 warning 里提示（pour / start_auto_route 内部已自动重建）。
 *
 * v3.2 降级（§9.10）：waitForAllDocsConsistent（4.1.118+）改读结果重试；checkDetailed（4.1.93+）回退 check；
 * unrouted 的 getRatlines 探测失败返回 UNSUPPORTED_IN_VERSION。
 */
import type { ToolCtx } from './tool-kit';
import { callMethod, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, requireDocType, ToolError } from './tool-kit';

const COPPER_HINT = 'after move / delete / clearRouting copper must be rebuilt or DRC floods with false violations; eda_pcb add_pour / move_components / delete_primitives rebuild automatically — rebuild manually after hand-written edits before checking';

/** 把 DRC 返回值规范化为 { fatal, error, warn, violations }；不同版本结构不同，宽松计数 */
function summarizeDrc(raw: any, strict: boolean): Record<string, any> {
	const items: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.errors) ? raw.errors : Array.isArray(raw?.result) ? raw.result : raw ? [raw] : [];
	const violations = items.slice(0, 200).map((item: any) => {
		if (item && typeof item === 'object') {
			const type = String(item.type ?? item.level ?? item.severity ?? 'unknown');
			return {
				type,
				code: item.code ?? item.rule ?? null,
				message: String(item.message ?? item.description ?? item.text ?? JSON.stringify(item)).slice(0, 500),
				primitiveIds: Array.isArray(item.primitiveIds) ? item.primitiveIds.slice(0, 20) : item.primitiveId ? [item.primitiveId] : [],
			};
		}
		return { type: 'unknown', code: null, message: String(item).slice(0, 500), primitiveIds: [] };
	});
	const count = (names: string[]) => violations.filter(item => names.includes(item.type)).length;
	const fatal = count(['fatalError', 'fatal']);
	const errors = count(['error']);
	const warns = count(['warn', 'warning']);
	return {
		passed: strict ? fatal + errors + warns === 0 : fatal + errors === 0,
		errorCount: fatal + errors,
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
			const result: Record<string, any> = { ok: true, action, warnings, format, netlist: typeof netlist === 'string' && netlist.length > 60000 ? `${netlist.slice(0, 60000)} …(truncated; export the full text with eda_export export_netlist)` : netlist };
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
				const warnings: string[] = [COPPER_HINT];
				if (has(eda, 'pcb_Drc', 'checkDetailed')) {
					try {
						const raw = await eda.pcb_Drc.checkDetailed({ includeGroups: optionalArg(args, 'includeGroups', true) });
						return { ok: true, action, target, warnings, ...summarizeDrc(raw, strict) };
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
				return { ok: true, action, target, warnings, ...summarizeDrc(raw, strict) };
			}
			throw new ToolError('INVALID_PARAM', 'target supports only schematic / pcb');
		}
		case 'get_unrouted': {
			await requireDocType(eda, DOC_TYPE_PCB, 'PCB');
			if (!has(eda, 'pcb_Document', 'getRatlines')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks pcb_Document.getRatlines; cannot read ratlines / unconnected nets');
			}
			const warnings: string[] = [];
			try {
				const running = await eda.pcb_Document.getCalculatingRatlineStatus?.();
				const isRunning = running === true || running?.running === true || running?.state === 'running';
				if (!isRunning && has(eda, 'pcb_Document', 'startCalculatingRatline')) {
					await eda.pcb_Document.startCalculatingRatline();
					warnings.push('ratline calculation just started and results may be incomplete; retry once shortly for a reliable count');
				}
			}
			catch { /* 飞线计算接口缺失时直接读飞线 */ }
			const ratlines = await eda.pcb_Document.getRatlines();
			const list = Array.isArray(ratlines) ? ratlines : Array.isArray(ratlines?.items) ? ratlines.items : ratlines ? [ratlines] : [];
			return ok(action, {
				unroutedCount: list.length,
				unrouted: list.slice(0, 100),
			}, warnings);
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_check does not support action ${action} (get_netlist / run_drc / get_unrouted)`);
	}
}
