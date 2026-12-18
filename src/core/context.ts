/**
 * 上下文采集：EDA 版本/模式、当前工程、文档、图页、选中对象。
 * 每项独立容错：任一接口不可用或无打开文档时返回 null / 空数组。
 */
import type { ContextSnapshot, DocCategory } from './protocol';

async function attempt<T>(fn: () => Promise<T> | T, fallback: T): Promise<T> {
	try {
		const value = await fn();
		return value === undefined ? fallback : value;
	}
	catch {
		return fallback;
	}
}

/** EDMT_EditorDocumentType（4.1.126）：[类型名, 快捷指令分组] */
const DOC_TYPES: Record<number, [string, DocCategory]> = {
	[-1]: ['home', 'home'],
	0: ['blank', 'home'],
	5: ['project', 'home'],
	1: ['schematic_page', 'schematic'],
	8: ['simulation_schematic_ngspice', 'schematic'],
	9: ['simulation_schematic_similide', 'schematic'],
	3: ['pcb', 'pcb'],
	12: ['pcb_2d_preview', 'pcb'],
	15: ['pcb_3d_preview', 'pcb'],
	2: ['symbol', 'symbol'],
	7: ['simulation_symbol_ngspice', 'symbol'],
	17: ['symbol_cbb', 'symbol'],
	18: ['symbol_net_flag', 'symbol'],
	19: ['symbol_net_port', 'symbol'],
	20: ['symbol_drawing', 'symbol'],
	21: ['symbol_non_electrical', 'symbol'],
	22: ['symbol_short_circuit_flag', 'symbol'],
	25: ['symbol_off_page_connector_flag', 'symbol'],
	32: ['simulation_symbol_similide', 'symbol'],
	4: ['footprint', 'footprint'],
	26: ['panel', 'panel'],
	27: ['panel_3d_preview', 'panel'],
	29: ['panel_library', 'panel_library'],
};

function mode(eda: any): string {
	try {
		if (eda.sys_Environment.isOnlineMode()) {
			return 'online';
		}
		if (eda.sys_Environment.isHalfOfflineMode()) {
			return 'half_offline';
		}
		if (eda.sys_Environment.isOfflineMode()) {
			return 'offline';
		}
	}
	catch { /* ignore */ }
	return 'unknown';
}

function describePrimitive(item: any): { id?: string; name?: string; type?: string; designator?: string; net?: string; pin?: string } {
	const state: Record<string, any> = {};
	if (item && typeof item === 'object') {
		// 自有属性（4.1.124 实测：primitiveId / primitiveType / designator / name / net …）
		for (const key of Object.keys(item)) {
			let value: any;
			try {
				value = item[key];
			}
			catch {
				continue;
			}
			if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
				state[key] = value;
			}
		}
		// 原型上的 getState_*（部分图元只提供方法）
		let proto = Object.getPrototypeOf(item);
		while (proto && proto !== Object.prototype) {
			for (const key of Object.getOwnPropertyNames(proto)) {
				if (key.startsWith('getState_') && typeof item[key] === 'function') {
					try {
						const value = item[key]();
						if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
							state[key.slice(9)] = value;
						}
					}
					catch { /* ignore */ }
				}
			}
			proto = Object.getPrototypeOf(proto);
		}
	}
	// 键名不区分大小写（designator / Designator 都能取到）
	const pick = (...names: string[]): string | undefined => {
		for (const name of names) {
			for (const [key, value] of Object.entries(state)) {
				if (key.toLowerCase() === name && value !== undefined && value !== null && value !== '') {
					return String(value);
				}
			}
		}
		return undefined;
	};
	const designator = pick('designator');
	const name = pick('name', 'title', 'text');
	return {
		id: pick('primitiveid', 'id', 'uuid', 'uniqueid'),
		name: name && !name.startsWith('=') ? name : undefined,
		type: pick('primitivetype', 'type', 'componenttype'),
		designator,
		net: pick('net'),
		pin: pick('pinnumber', 'pinname', 'pin'),
	};
}

function capabilities(eda: any, isClient: boolean): ContextSnapshot['eda']['capabilities'] {
	let saveFile = false;
	try {
		saveFile = typeof eda.sys_FileSystem?.saveFile === 'function';
	}
	catch { /* ignore */ }
	return {
		// 浏览器版没有桌面客户端的系统级接口；saveFile 以实际探测为准
		systemApi: !!isClient,
		saveFile: !!isClient && saveFile,
	};
}

export async function collectContext(eda: any): Promise<ContextSnapshot> {
	const version = await attempt(() => eda.sys_Environment.getEditorCurrentVersion(), '');
	const isClient = await attempt(() => eda.sys_Environment.isClient(), false);
	const isWeb = await attempt(() => eda.sys_Environment.isWeb(), !isClient);
	const privateEdition = await attempt(() => eda.sys_Environment.isProPrivateEdition(), false);
	const isJlc = await attempt(() => eda.sys_Environment.isJLCEDAProEdition(), false);
	const isInternational = await attempt(() => eda.sys_Environment.isEasyEDAProEdition(), false);
	const edition = isJlc ? 'jlc' : isInternational ? 'easyeda' : 'unknown';
	const document = await attempt(() => eda.dmt_SelectControl.getCurrentDocumentInfo(), null as any);
	const docType = document ? Number(document.documentType) : Number.NaN;
	// 主页 / 空白页没有打开工程，调用 getCurrentProjectInfo 会抛 “Get an illegal project!”（attempt 吞掉）
	// 3.2 浏览器版没有活动文档时也能读到当前工程，不能只看活动文档；再用文档的 parentProjectUuid 回读兜底
	let project: any = null;
	if (docType !== -1 && docType !== 0) {
		project = await attempt(() => eda.dmt_Project.getCurrentProjectInfo(), null as any);
	}
	if (!project && document?.parentProjectUuid) {
		project = await attempt(() => eda.dmt_Project.getProjectInfo(String(document.parentProjectUuid)), null as any);
	}
	let page: any = null;
	let documentName = '';
	if (docType === 1) {
		page = await attempt(() => eda.dmt_Schematic.getCurrentSchematicPageInfo(), null as any);
		documentName = page?.name || '';
	}
	else if (docType === 3) {
		const pcb = await attempt(() => eda.dmt_Pcb.getCurrentPcbInfo(), null as any);
		documentName = pcb?.name || '';
	}
	let selection: any[] = [];
	if (docType === 1) {
		selection = await attempt(() => eda.sch_SelectControl.getAllSelectedPrimitives(), []);
	}
	else if (docType === 3) {
		selection = await attempt(() => eda.pcb_SelectControl.getAllSelectedPrimitives(), []);
	}
	const docInfo = DOC_TYPES[docType];
	return {
		runtime: isClient ? 'desktop' : 'browser',
		eda: { version, isClient, isWeb, privateEdition, edition, mode: mode(eda), capabilities: capabilities(eda, isClient) },
		project: project ? { uuid: project.uuid, name: project.name, friendlyName: project.friendlyName } : null,
		// 没有打开文档（主页 / 空白页）时按「主页」分组
		document: document ? { uuid: document.uuid, name: documentName, type: docInfo ? docInfo[0] : 'unknown', category: docInfo ? docInfo[1] : 'home' } : null,
		page: page ? { uuid: page.uuid, name: page.name } : null,
		selection: (Array.isArray(selection) ? selection : []).slice(0, 100).map(describePrimitive),
		capturedAt: Date.now(),
	};
}
