/**
 * eda_view（§4.13）：2D / 3D 截图、缩放。截图 API 均 beta，运行时探测；
 * 3D 预览需 v4.1.112+；浏览器版截图返回 base64（sys_FileSystem 不可用）。
 */
import type { ToolCtx } from './tool-kit';
import { blobToBase64, currentDocument, DOC_TYPE_PCB, has, ok, optionalArg, sleep, ToolError } from './tool-kit';

const MIME_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg' };

/** 截图落盘：桌面按 path 直写，浏览器返回 base64（复用 export 的约定） */
async function saveImage(ctx: ToolCtx, blob: Blob, action: string, tabId: any): Promise<Record<string, any>> {
	const { eda, host } = ctx;
	const ext = MIME_EXT[blob.type] || 'png';
	const fileName = String(optionalArg(ctx.args, 'fileName', `take_screenshot-${Date.now()}.${ext}`));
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
			throw new ToolError('SAVE_FAILED', `failed to write the take_screenshot: ${path} (may already exist; pass overwrite: true)`);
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
		note: 'the take_screenshot is returned as base64 (browser edition or no path given) — write it with your own filesystem; over 256KB the result goes to a blobs file, parse the JSON and decode',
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
					try {
						await eda.dmt_EditorControl.waitForDocumentReady(tabId);
					}
					catch {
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
			const result = tabId ? await eda.dmt_EditorControl.zoomToRegion(tabId, ...region as [number, number, number, number]) : await eda.dmt_EditorControl.zoomToRegion(...region as [number, number, number, number]);
			return ok(action, { zoomed: true, region, raw: result ?? null, tabId });
		}
		default:
			throw new ToolError('UNKNOWN_ACTION', `eda_view does not support action ${action} (take_screenshot / take_screenshot_3d / zoom_to_all / zoom_to_region / zoom_to_selected)`);
	}
}
