/**
 * eda_order（§4.14）：PCB / SMT / 元件 / Layout 下单。默认只返回 URL，不自动打开、不自动提交。
 *
 * - URL 接口 v4.1.115+（4.1.128 实测四个 URL 全在，beta）；
 *   原理图元件 / SMT 直接用 sch_ManufactureData 的 URL 接口（实测存在）。
 * - v4.1.115 之前没有 URL 接口：confirm: true 时走 place*Order（EDA 内弹窗，由用户完成，不打开网页），
 *   默认返回 UNSUPPORTED_IN_VERSION。
 * - layout 无原理图接口：当前是原理图时经 Board 关联找到 PCB 并激活（§3.5 例外）。
 * - 私有化部署：下单 URL 指向公有云，返回 warning 不静默。
 * - 3D 外壳下单已移除（不在本工具范围）。
 */
import type { ToolCtx } from './tool-kit';
import { openDocumentByUuid } from './project';
import { booleanArg, callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, rejectOnLegacyBrowser, requireDocType, ToolError } from './tool-kit';

const URL_MAP: Record<string, { pcb: string; sch?: string }> = {
	pcb: { pcb: 'getPcbOrderUrl' },
	smt: { pcb: 'getSmtComponentsOrderUrl', sch: 'getSmtComponentsOrderUrl' },
	components: { pcb: 'getComponentsOrderUrl', sch: 'getComponentsOrderUrl' },
	layout: { pcb: 'getLayoutOrderUrl' },
};

const PLACE_MAP: Record<string, { pcb: string; sch?: string }> = {
	pcb: { pcb: 'placePcbOrder' },
	smt: { pcb: 'placeSmtComponentsOrder', sch: 'placeSmtComponentsOrder' },
	components: { pcb: 'placeComponentsOrder', sch: 'placeComponentsOrder' },
};

async function privateEdition(ctx: ToolCtx): Promise<boolean> {
	try {
		return !!(await ctx.eda.sys_Environment?.isProPrivateEdition?.());
	}
	catch {
		return false;
	}
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args } = ctx;
	const action = String(args.action || '');
	const orderType = action.replace(/^order_/, '');
	const mapping = URL_MAP[orderType];
	if (!mapping) {
		throw new ToolError('UNKNOWN_ACTION', `eda_order does not support action ${action} (order_pcb / order_smt / order_components / order_layout)`);
	}
	const warnings: string[] = [];
	// 参数校验必须在任何 EDA 调用之前：3.2 浏览器版的 URL 接口会挂起，先校验才能让 open:"yes" 这类负例返回 INVALID_PARAM 而不是掉线
	const open = booleanArg(args, 'open', false);
	const confirm = booleanArg(args, 'confirm', false);
	// 下单是外部动作：第 1–3 条前置是文档约定（AGENT-SKILL / SERVER_INSTRUCTIONS），工具侧只保证不自动打开
	if (await privateEdition(ctx)) {
		warnings.push('private deployment (privateEdition: true): the order URL points to the JLC public-cloud order page and may not match the private environment — confirm before ordering');
	}

	// 选择 ManufactureData 侧：layout 强制走 PCB；原理图的元件 / SMT 用 sch 侧
	let side: 'pcb' | 'sch' | null = null;
	if (orderType === 'layout') {
		side = 'pcb';
	}
	else {
		const doc = await currentDocument(eda);
		const docType = doc ? Number(doc.documentType) : Number.NaN;
		if (docType === DOC_TYPE_SCHEMATIC_PAGE && mapping.sch) {
			side = 'sch';
		}
		else if (docType === DOC_TYPE_PCB) {
			side = 'pcb';
		}
		else if (mapping.sch) {
			// 没有激活原理图 / PCB：默认按 PCB 侧（需要激活 PCB）
			side = 'pcb';
		}
		else {
			throw new ToolError('DOC_NOT_ACTIVE', `ordering ${action} requires an active PCB (or schematic when the action has a schematic interface); open one with eda_project open_page first`);
		}
	}

	// layout + 当前是原理图：经 Board 关联找到 PCB 并自动激活（§3.5 例外）
	if (orderType === 'layout') {
		const doc = await currentDocument(eda);
		if (!doc || Number(doc.documentType) !== DOC_TYPE_PCB) {
			let pcbName: string | null = null;
			try {
				const board = await eda.dmt_Board?.getCurrentBoardInfo?.();
				pcbName = board?.pcbName || board?.pcb?.name || null;
				if (!pcbName && board?.name) {
					// Board 名常与 PCB 同名；用 getAllPcbsInfo 名称匹配
					const pcbs = await eda.dmt_Pcb?.getAllPcbsInfo?.();
					const matched = (Array.isArray(pcbs) ? pcbs : []).find((item: any) => item.name === board.name);
					pcbName = matched?.name ?? pcbName;
				}
			}
			catch { /* ignore */ }
			if (!pcbName) {
				throw new ToolError('ORDER_NOT_ELIGIBLE', 'the current document is a schematic and no associated PCB was found (create a Board first — eda_pcb import_changes creates it); switch to the PCB before ordering layout');
			}
			const pcbs = await eda.dmt_Pcb.getAllPcbsInfo();
			const matched = (Array.isArray(pcbs) ? pcbs : []).find((item: any) => item.name === pcbName);
			if (!matched) {
				throw new ToolError('ORDER_NOT_ELIGIBLE', `the Board-associated PCB "${pcbName}" is not in the current project`);
			}
			await openDocumentByUuid(ctx, matched.uuid);
			warnings.push(`opened and activated the Board-associated PCB "${pcbName}" automatically`);
		}
		await requireDocType(eda, DOC_TYPE_PCB, 'PCB');
	}

	const path = side === 'sch' ? 'sch_ManufactureData' : 'pcb_ManufactureData';
	const method = mapping[side]!;
	if (!has(eda, path, method)) {
		// 旧版回退：place*Order 在 EDA 内打开下单弹窗（不打开网页），必须显式 confirm
		const place = PLACE_MAP[orderType];
		const placeMethod = place ? (side === 'sch' ? place.sch : place.pcb) : null;
		if (!placeMethod || !has(eda, path, placeMethod)) {
			throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.${method} (v4.1.115+); no ${placeMethod || 'place*Order'} fallback either — order from the EDA menu or upgrade`);
		}
		if (!confirm) {
			throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks the order URL APIs (v4.1.115+); the legacy ${placeMethod} only opens the in-EDA order dialog (no web page, no URL). To let the user finish in the dialog, pass confirm: true`);
		}
		await callMethod(eda, path, placeMethod, [false, true]);
		// 弹窗打开即返回：不声称下单成功，最终提交由用户在 EDA 内完成
		return ok(action, { dialog: true, opened: true, url: null, eligible: null }, [
			`opened the in-EDA order dialog (${placeMethod}); the URL APIs are unavailable on this version`,
			'the user finishes the order in the EDA dialog — never claim the order was placed',
			...warnings,
		]);
	}
	// 3.2.217 浏览器版实测：pcb_ManufactureData.getPcbOrderUrl 挂起并拖断 consumer，URL 接口不可用
	rejectOnLegacyBrowser(eda, `${path}.${method}`, 'The order URL APIs cannot run on this build — open the order page from the EDA menu or use the desktop client.');
	const url = await callMethod(eda, path, method);
	if (!url || typeof url !== 'string') {
		// 检查不通过：ok:true + eligible:false（§3.3，不是执行失败）
		return ok(action, { eligible: false, url: null, opened: false }, ['the order check failed or conditions unmet (e.g. no BOM / DRC not passing); run eda_check and eda_export first', ...warnings]);
	}
	let opened = false;
	if (open) {
		if (!has(eda, 'sys_Window', 'open')) {
			// 浏览器版 / 旧版没有 sys_Window.open：按约定报错，URL 放进 message 让用户自行打开
			throw new ToolError('UNSUPPORTED_IN_BROWSER', `no sys_Window.open in this environment; the order page cannot be opened automatically. Order URL — open it yourself: ${url}`);
		}
		await eda.sys_Window.open(url);
		opened = true;
	}
	return ok(action, { eligible: true, url, opened, side }, warnings);
}
