/**
 * eda_export（§4.11）：EDA 产出的文件统一落盘。预设 bom / gerber / pick_place / step / pdf / netlist
 * + `call` 通用兜底（原 eda_save_file）。
 *
 * - 桌面版：有 path 用 sys_FileSystem.saveFileToFileSystem 直写（不覆盖，overwrite:true 先删）；
 *   无 path 弹系统保存对话框。
 * - 浏览器版：没有 sys_FileSystem，返回 base64（超 256KB 由执行器走 blobs 文件），Agent 自己写盘。
 * - 接口映射（§9.11，4.1.128 实测）：step = get3DFile；sch pdf = getExportDocumentFile。
 */
import type { ToolCtx } from './tool-kit';
import { blobToBase64, callMethod, currentDocument, DOC_TYPE_PCB, DOC_TYPE_SCHEMATIC_PAGE, has, ok, optionalArg, ToolError } from './tool-kit';

interface ExportMapping {
	pcb: { path: string; method: string; args: (args: Record<string, any>) => any[] } | null;
	sch: { path: string; method: string; args: (args: Record<string, any>) => any[] } | null;
}

const PRESETS: Record<string, ExportMapping> = {
	bom: {
		pcb: { path: 'pcb_ManufactureData', method: 'getBomFile', args: args => [undefined, optionalArg(args, 'format', 'csv')] },
		sch: { path: 'sch_ManufactureData', method: 'getBomFile', args: args => [undefined, optionalArg(args, 'format', 'csv')] },
	},
	gerber: {
		pcb: { path: 'pcb_ManufactureData', method: 'getGerberFile', args: () => [] },
		sch: null,
	},
	pick_place: {
		pcb: { path: 'pcb_ManufactureData', method: 'getPickAndPlaceFile', args: args => [undefined, optionalArg(args, 'format', 'csv'), 'mm'] },
		sch: null,
	},
	step: {
		pcb: { path: 'pcb_ManufactureData', method: 'get3DFile', args: () => [] },
		sch: null,
	},
	pdf: {
		pcb: { path: 'pcb_ManufactureData', method: 'getPdfFile', args: () => [] },
		sch: { path: 'sch_ManufactureData', method: 'getExportDocumentFile', args: () => [] },
	},
	netlist: {
		pcb: { path: 'pcb_ManufactureData', method: 'getNetlistFile', args: args => [optionalArg(args, 'format', 'Protel2')] },
		sch: { path: 'sch_ManufactureData', method: 'getNetlistFile', args: args => [optionalArg(args, 'format', 'Protel2')] },
	},
};

/** 统一落盘：桌面直写 / 弹对话框；浏览器返回 base64（>256KB 由执行器走 blobs） */
async function saveRaw(ctx: ToolCtx, raw: any, fileName: string, path: string, overwrite: boolean): Promise<Record<string, any>> {
	const { eda, host } = ctx;
	let file: File;
	let mime = 'application/octet-stream';
	if (typeof Blob !== 'undefined' && raw instanceof Blob) {
		mime = raw.type || mime;
		file = raw instanceof File ? raw : new File([raw], fileName);
	}
	else if (typeof raw === 'string') {
		mime = 'text/plain;charset=utf-8';
		file = new File([raw], fileName, { type: mime });
	}
	else if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
		file = new File([raw as BlobPart], fileName);
	}
	else {
		throw new ToolError('NO_FILE', 'the API returned no file (expected File / Blob / string / byte array)');
	}
	if (!file.name && fileName) {
		file = new File([file], fileName, { type: file.type });
	}
	const isClient = !!eda.sys_Environment?.isClient?.();
	if (!isClient) {
		const encoded = await blobToBase64(file);
		return { saved: false, browser: true, fileName: file.name || fileName, bytes: encoded.size, mime: encoded.mime, base64: encoded.base64, note: 'browser edition has no sys_FileSystem: the base64 is returned — write it with your own filesystem (results over 256KB go to a blobs file; parse the JSON and decode the base64)' };
	}
	const target = typeof path === 'string' ? path.trim() : '';
	if (target) {
		if (!has(eda, 'sys_FileSystem', 'saveFileToFileSystem')) {
			throw new ToolError('UNSUPPORTED_IN_BROWSER', 'this editor lacks sys_FileSystem.saveFileToFileSystem; cannot write into the workspace directly');
		}
		if (overwrite && has(eda, 'sys_FileSystem', 'deleteFileInFileSystem')) {
			try {
				await eda.sys_FileSystem.deleteFileInFileSystem(target);
			}
			catch { /* 文件不存在时忽略 */ }
		}
		const okResult = await eda.sys_FileSystem.saveFileToFileSystem(target, file, file.name || fileName);
		if (!okResult) {
			throw new ToolError('SAVE_FAILED', `failed to write ${target} (the file may already exist; pass overwrite: true to delete first, or use another path)`);
		}
		return { saved: true, path: target, fileName: file.name || fileName, bytes: file.size };
	}
	if (!has(eda, 'sys_FileSystem', 'saveFile')) {
		throw new ToolError('UNSUPPORTED_IN_BROWSER', 'this editor lacks sys_FileSystem.saveFile; cannot open the save dialog — pass path to write into the workspace directly');
	}
	await host.saveFile(file, file.name || fileName);
	return { saved: true, dialog: true, fileName: file.name || fileName, bytes: file.size };
}

function exportFileName(action: string, args: Record<string, any>): string {
	const ext: Record<string, string> = { bom: 'csv', gerber: 'zip', pick_place: 'csv', step: 'step', pdf: 'pdf', netlist: 'net' };
	return String(args.fileName || `export-${action}-${Date.now()}.${ext[action] || 'bin'}`);
}

export async function handle(ctx: ToolCtx): Promise<Record<string, any>> {
	const { args } = ctx;
	const action = String(args.action || '');
	if (action === 'save_file') {
		// 通用兜底（原 eda_save_file）：任意返回文件的接口按 path 落盘
		const className = String(args.className || '');
		const method = String(args.method || '');
		if (!className || !method) {
			throw new ToolError('INVALID_PARAM', 'call requires className / method');
		}
		const raw = await callMethod(ctx.eda, className, method, Array.isArray(args.args) ? args.args : []);
		const saved = await saveRaw(ctx, raw, String(optionalArg(args, 'fileName', `${method}-${Date.now()}.bin`)), String(optionalArg(args, 'path', '')), optionalArg(args, 'overwrite', false));
		return ok(action, { ...saved, className, method });
	}
	const preset = PRESETS[action.replace(/^export_/, '')];
	if (!preset) {
		throw new ToolError('UNKNOWN_ACTION', `eda_export does not support action ${action} (export_bom / export_gerber / export_pick_place / export_step / export_pdf / export_netlist / save_file)`);
	}
	const doc = await currentDocument(ctx.eda);
	const docType = doc ? Number(doc.documentType) : Number.NaN;
	const mapping = docType === DOC_TYPE_PCB ? preset.pcb : docType === DOC_TYPE_SCHEMATIC_PAGE ? preset.sch : null;
	if (!mapping) {
		// 没有激活文档，或该导出在当前文档类型下没有接口：按类型给明确错误
		if (docType === DOC_TYPE_PCB) {
			throw new ToolError('DOC_TYPE_MISMATCH', `exporting ${action} has no PCB interface; the active document is a PCB`);
		}
		if (docType === DOC_TYPE_SCHEMATIC_PAGE) {
			throw new ToolError('DOC_TYPE_MISMATCH', `exporting ${action} requires an active PCB; the active document is a schematic`);
		}
		throw new ToolError('DOC_NOT_ACTIVE', `exporting ${action} requires an open, active schematic / PCB (gerber / pick_place / step are PCB-only)`);
	}
	const raw = await callMethod(ctx.eda, mapping.path, mapping.method, mapping.args(args));
	const saved = await saveRaw(ctx, raw, exportFileName(action.replace(/^export_/, ''), args), String(optionalArg(args, 'path', '')), optionalArg(args, 'overwrite', false));
	const warnings: string[] = [];
	if (action === 'bom' || action === 'pick_place') {
		warnings.push('BOM / pick-and-place files are UTF-16 LE + TSV (with BOM); parsing as UTF-8 / comma-separated produces garbage');
	}
	if (action === 'gerber') {
		warnings.push('Gerber returns the one-click zip (mm, 4:5, layers in use + drill layers)');
	}
	return ok(action, { ...saved, source: mapping.path }, warnings);
}
