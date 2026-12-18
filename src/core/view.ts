/**
 * eda_view（§4.13）：2D / 3D 截图、缩放。截图 API 均 beta，运行时探测；
 * 3D 预览需 v4.1.112+；浏览器版截图返回 base64（sys_FileSystem 不可用）。
 */
import type { ToolCtx } from './tool-kit';
import { openDocumentByUuid } from './project';
import { blobToBase64, callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, rejectOnLegacyBrowser, settleWithin, sleep, ToolError } from './tool-kit';

const MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/svg+xml': 'svg' };

/** 截图落盘：桌面按 path 直写，浏览器返回 base64（复用 export 的约定） */
async function saveImage(ctx: ToolCtx, blob: Blob, action: string, tabId: any, fallbackExt = 'png'): Promise<Record<string, any>> {
	const { eda, host } = ctx;
	const ext = MIME_EXT[blob.type] || fallbackExt;
	const fileName = String(optionalArg(ctx.args, 'fileName', `${action}-${Date.now()}.${ext}`));
	const path = String(optionalArg(ctx.args, 'path', ''));
	const isClient = !!eda.sys_Environment?.isClient?.();
	if (isClient && path && has(eda, 'sys_FileSystem', 'saveFileToFileSystem')) {
		const file = blob instanceof File ? blob : new File([blob], fileName);
		if (optionalArg(ctx.args, 'overwrite', false) && has(eda, 'sys_FileSystem', 'deleteFileInFileSystem')) {
			try {
				await eda.sys_FileSystem.deleteFileInFileSystem(path);
			}
			catch { /* ignore */ }
		}
		const okResult = await eda.sys_FileSystem.saveFileToFileSystem(path, file, fileName);
		if (!okResult) {
			throw new ToolError('SAVE_FAILED', `failed to write the image: ${path} (may already exist; pass overwrite: true)`);
		}
		return { saved: true, path, fileName, bytes: blob.size };
	}
	if (isClient && !path && has(eda, 'sys_FileSystem', 'saveFile')) {
		const file = blob instanceof File ? blob : new File([blob], fileName);
		await host.saveFile(file, fileName);
		return { saved: true, dialog: true, fileName, bytes: blob.size };
	}
	const encoded = await blobToBase64(blob);
	return {
		saved: false,
		browser: !isClient,
		fileName,
		bytes: encoded.size,
		mime: encoded.mime,
		base64: encoded.base64,
		tabId: tabId ?? null,
		note: 'the image is returned as base64 (browser edition or no path given) — write it with your own filesystem; over 256KB the result goes to a blobs file, parse the JSON and decode',
	};
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { eda, args, host } = ctx;
	const action = String(args.action || '');
	const warnings: string[] = [];
	switch (action) {
		case 'take_screenshot':
		case 'take_screenshot_3d': {
			if (!has(eda, 'dmt_EditorControl', 'getCurrentRenderedAreaImage')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks dmt_EditorControl.getCurrentRenderedAreaImage; take_screenshots unavailable');
			}
			let tabId = args.tabId ?? null;
			if (action === 'take_screenshot_3d') {
				// 3.2.217 浏览器版实测：openPcb3DPreview / 3D 预览会把 runtime 打挂（TASK_UNKNOWN，之后不再认领任务），调用前拒绝
				rejectOnLegacyBrowser(eda, 'dmt_EditorControl.openPcb3DPreview', 'Use take_screenshot (2D) on 3.x browser editions, or capture 3D in the desktop client.');
				// 3D 预览：目标必须是 PCB；tabId 省略时取当前激活 PCB
				if (!tabId) {
					const doc = await currentDocument(eda);
					if (!doc || Number(doc.documentType) !== DOC_TYPE_PCB) {
						throw new ToolError('DOC_TYPE_MISMATCH', 'take_screenshot_3d needs a target PCB: pass tabId or activate the target PCB first');
					}
					tabId = doc.tabId ?? null;
				}
				if (!has(eda, 'dmt_EditorControl', 'openPcb3DPreview')) {
					throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks dmt_EditorControl.openPcb3DPreview (v4.1.112+)');
				}
				tabId = await eda.dmt_EditorControl.openPcb3DPreview(tabId ?? undefined);
				if (!tabId) {
					throw new ToolError('PREVIEW_FAILED', 'openPcb3DPreview returned no preview tabId');
				}
				if (has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
					if (!await settleWithin(host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), 8000)) {
						warnings.push('waitForDocumentReady timed out; 3D model asset loading is outside its scope — retrying capture');
					}
				}
			}
			// 截图重试：不要固定长 sleep，模型资源加载晚于 ready（§4.13）
			let blob: Blob | null = null;
			for (let attempt = 0; attempt < 5; attempt++) {
				const shot = tabId ? await eda.dmt_EditorControl.getCurrentRenderedAreaImage(tabId) : await eda.dmt_EditorControl.getCurrentRenderedAreaImage();
				if (shot && (typeof Blob === 'undefined' || !(shot instanceof Blob) || shot.size > 0)) {
					blob = shot as Blob;
					break;
				}
				await sleep(host, 600);
			}
			const keepPreview = optionalArg(args, 'keepPreview', false);
			if (action === 'take_screenshot_3d' && !keepPreview && tabId && has(eda, 'dmt_EditorControl', 'closeDocument')) {
				try {
					await eda.dmt_EditorControl.closeDocument(tabId);
					warnings.push('3D 预览页已关闭（keepPreview: false）；预览页只读，修改请回 openDocument 的可编辑 PCB');
				}
				catch { /* 关闭失败不阻断 */ }
			}
			if (!blob) {
				throw new ToolError('PREVIEW_CAPTURE_FAILED', 'capture still empty after retries: the API may not support this document, or the 3D model has not finished loading (retry later)');
			}
			const saved = await saveImage(ctx, blob, action, tabId);
			return ok(action, { ...saved, previewType: action === 'take_screenshot_3d' ? '3d' : '2d', previewTabId: action === 'take_screenshot_3d' ? tabId : null }, warnings);
		}
		case 'render_page': {
			// 3.2.217 浏览器版实测：sch_Document.renderRegion 会把 runtime 打挂（TASK_UNKNOWN，之后不再认领任务），调用前拒绝
			rejectOnLegacyBrowser(eda, 'sch_Document.renderRegion', 'Render the schematic page in the desktop client, or use take_screenshot (2D) on 3.x browser editions.');
			// 原理图渲染图：sch_Document.renderRegion（Source 信封，v4.1.83+；要求工程已在前端打开，图页不必激活）
			if (!has(eda, 'sch_Document', 'renderRegion')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks sch_Document.renderRegion (v4.1.83+)');
			}
			const projectInfo = await eda.dmt_Project?.getCurrentProjectInfo?.();
			if (!projectInfo?.uuid) {
				throw new ToolError('PROJECT_NOT_FOUND', 'no project is open in the editor; open one with eda_project open_project');
			}
			// 目标图页：page 名称 / UUID；缺省取当前激活的原理图页
			let pageArg = args.page ? String(args.page) : '';
			if (!pageArg) {
				const doc = await currentDocument(eda);
				if (doc && Number(doc.documentType) === DOC_TYPE_SCHEMATIC_PAGE && (doc.uuid || doc.name)) {
					pageArg = String(doc.uuid || doc.name);
				}
				else {
					throw new ToolError('DOC_NOT_ACTIVE', 'render_page needs a target schematic page: pass page (name / UUID) or activate the page first');
				}
			}
			const pages = await eda.dmt_Schematic.getAllSchematicPagesInfo();
			const allPages = Array.isArray(pages) ? pages : [];
			const matched = allPages.filter((page: any) => page.uuid === pageArg || page.name === pageArg);
			if (matched.length === 0) {
				throw new ToolError('PAGE_NOT_FOUND', `page "${pageArg}" not found; available pages: ${JSON.stringify(allPages.map((page: any) => page.name))}`);
			}
			if (matched.length > 1) {
				throw new ToolError('AMBIGUOUS_PAGE', `duplicate page names; specify by uuid: ${JSON.stringify(matched.map((page: any) => ({ uuid: page.uuid, name: page.name })))}`);
			}
			const pageItem = matched[0];
			let schematicName: string | null = pageItem.parentSchematicName ?? null;
			if (!schematicName && pageItem.parentSchematicUuid && has(eda, 'dmt_Schematic', 'getSchematicInfo')) {
				const schInfo = await eda.dmt_Schematic.getSchematicInfo(pageItem.parentSchematicUuid);
				schematicName = schInfo?.name ?? null;
			}
			if (!schematicName) {
				throw new ToolError('PAGE_NOT_FOUND', `parent schematic of page "${pageItem.name}" is not resolvable`);
			}
			// 4.1.128 实测：sch_PrimitiveComponent.getAll / renderRegion 都作用于「已打开的图页」，
			// 目标页不是激活文档时直接报 DOCUMENT_NOT_ACTIVE；先打开目标页再渲染
			try {
				const active = await currentDocument(eda);
				if (String(active?.uuid || '') !== String(pageItem.uuid) && has(eda, 'dmt_EditorControl', 'openDocument')) {
					await openDocumentByUuid(ctx, pageItem.uuid);
					await sleep(ctx.host, 500);
					warnings.push(`opened "${pageItem.name}" before rendering (the renderer reads the active page)`);
				}
			}
			catch (error) {
				warnings.push(`could not activate the target page before rendering: ${String((error as any)?.message || error)}`);
			}
			// 区域：显式 x1/y1/x2/y2，否则按器件坐标自动拟合（+100 边距，单位 10mil；空页回退 A4 整页）
			const A4 = { minX: 0, minY: 0, maxX: 1170, maxY: 825 };
			let region: { minX: number; minY: number; maxX: number; maxY: number };
			const coords = [args.x1, args.y1, args.x2, args.y2].map(Number);
			if (coords.every(value => Number.isFinite(value))) {
				region = {
					minX: Math.min(coords[0], coords[2]),
					minY: Math.min(coords[1], coords[3]),
					maxX: Math.max(coords[0], coords[2]),
					maxY: Math.max(coords[1], coords[3]),
				};
			}
			else if (coords.some(value => Number.isFinite(value))) {
				throw new ToolError('INVALID_PARAM', 'render_page region requires all of x1 / y1 / x2 / y2');
			}
			else {
				const components = await eda.sch_PrimitiveComponent.getAll();
				const items = Array.isArray(components) ? components : [];
				const xs: number[] = [];
				const ys: number[] = [];
				for (const comp of items) {
					const x = Number(typeof comp?.getState_X === 'function' ? comp.getState_X() : comp?.x);
					const y = Number(typeof comp?.getState_Y === 'function' ? comp.getState_Y() : comp?.y);
					if (Number.isFinite(x) && Number.isFinite(y)) {
						xs.push(x);
						ys.push(y);
					}
				}
				region = xs.length > 0
					? { minX: Math.min(...xs) - 100, minY: Math.min(...ys) - 100, maxX: Math.max(...xs) + 100, maxY: Math.max(...ys) + 100 }
					: A4;
				warnings.push('region omitted: auto-fitted to the component bounding box (+100 margin, 10mil units); pass x1 / y1 / x2 / y2 for an exact area');
			}
			const format = args.format === 'svg' ? 'svg' : 'png';
			const widthValue = Number(args.width);
			const width = Number.isFinite(widthValue) && widthValue > 0 ? widthValue : undefined;
			const renderArgs = {
				projectId: projectInfo.uuid,
				schematicName,
				pageName: pageItem.name,
				region,
				width,
				format,
			};
			let rendered = await eda.sch_Document.renderRegion(renderArgs);
			if (!rendered || rendered.ok !== true) {
				// 实测 renderRegion 仍要求目标图页在编辑器里打开：接到 NOT_ACTIVE 类错误时自动打开并重试一次
				const code = String(rendered?.error?.code || '');
				const message = String(rendered?.error?.message || '');
				if (/DOCUMENT_NOT_ACTIVE|DOC_NOT_ACTIVE|DOCUMENT_NOT_OPEN|NOT_OPEN/i.test(`${code} ${message}`) && has(eda, 'dmt_EditorControl', 'openDocument')) {
					warnings.push(`renderRegion needs the page open in the editor (${code || 'not active'}); opened "${pageItem.name}" and retried once`);
					const tabId = await callMethod(eda, 'dmt_EditorControl', 'openDocument', [pageItem.uuid]);
					if (tabId && has(eda, 'dmt_EditorControl', 'waitForDocumentReady')) {
						if (!await settleWithin(ctx.host, () => eda.dmt_EditorControl.waitForDocumentReady(tabId), 8000)) {
							await sleep(ctx.host, 1000);
						}
					}
					rendered = await eda.sch_Document.renderRegion(renderArgs);
				}
			}
			if (!rendered || rendered.ok !== true) {
				const code = String(rendered?.error?.code || 'RENDER_FAILED');
				const message = String(rendered?.error?.message || 'renderRegion returned no file');
				throw new ToolError(code, `${message} (the project must be open in the editor)`);
			}
			const file = rendered.value;
			if (!file || (typeof Blob !== 'undefined' && file instanceof Blob && file.size === 0)) {
				throw new ToolError('RENDER_FAILED', 'renderRegion returned an empty file');
			}
			const saved = await saveImage(ctx, file, action, null, format === 'svg' ? 'svg' : 'png');
			return ok(action, { ...saved, previewType: 'render', format, region, page: pageItem.name, schematicName }, warnings);
		}
		case 'zoom_to_all':
		case 'zoom_to_selected': {
			const method = action === 'zoom_to_all' ? 'zoomToAllPrimitives' : 'zoomToSelectedPrimitives';
			if (!has(eda, 'dmt_EditorControl', method)) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks dmt_EditorControl.${method}`);
			}
			const tabId = args.tabId ?? null;
			const result = tabId ? await (eda.dmt_EditorControl as any)[method](tabId) : await (eda.dmt_EditorControl as any)[method]();
			return ok(action, { zoomed: true, raw: result ?? null, tabId });
		}
		case 'zoom_to_region': {
			if (!has(eda, 'dmt_EditorControl', 'zoomToRegion')) {
				throw new ToolError('UNSUPPORTED_IN_VERSION', 'this version lacks dmt_EditorControl.zoomToRegion');
			}
			const tabId = args.tabId ?? null;
			const region = [args.x1, args.y1, args.x2, args.y2].map(Number);
			if (region.some(value => !Number.isFinite(value))) {
				throw new ToolError('INVALID_PARAM', 'zoom_to_region requires finite x1 / y1 / x2 / y2');
			}
			// dmt_EditorControl.zoomToRegion(left, right, top, bottom, tabId?)：tabId 在最后；
			// 3.2.217 与 4.1.128 的 API 文档与运行时函数实现一致（extensionApi.DMT_EditorControl.zoomToRegion {left,right,top,bottom,tabId}）。
			// 归一化坐标顺序：PCB 画布 Y 轴向上，top 必须取较大 Y、bottom 取较小 Y（3.2.217 实测 top<bottom 时调用返回 true 但不生效）；
			// 原理图两种 Y 顺序都生效，统一按 left<right / top>bottom 传入
			const [x1, y1, x2, y2] = region as [number, number, number, number];
			const left = Math.min(x1, x2);
			const right = Math.max(x1, x2);
			const top = Math.max(y1, y2);
			const bottom = Math.min(y1, y2);
			const result = tabId
				? await eda.dmt_EditorControl.zoomToRegion(left, right, top, bottom, tabId)
				: await eda.dmt_EditorControl.zoomToRegion(left, right, top, bottom);
			return ok(action, { zoomed: true, region, applied: { left, right, top, bottom }, raw: result ?? null, tabId });
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_view does not support action ${action} (take_screenshot / take_screenshot_3d / render_page / zoom_to_all / zoom_to_region / zoom_to_selected)`);
	}
}
