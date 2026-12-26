/**
 * 桥接协议：常量与类型（与 bridge/bridge.mjs 对应）。
 *
 * 这里只保留纯桥接需要的类型：连接、任务、上下文、导出、MCP 配置。
 * 会话、消息、Agent 配置、提示词、技能、快捷指令、权限策略都已移除。
 */

export const SERVICE = 'easyeda-gateway';
export const PROTOCOL = 1;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT_RANGE: [number, number] = [49800, 49809];
export const HEARTBEAT_MS = 10000;
export const TASK_POLL_WAIT_MS = 20000;
export const REQUEST_TIMEOUT_MS = 15000;
export const LONG_POLL_TIMEOUT_MS = 27000;
export const MAX_RESULT_BYTES = 256 * 1024;
export const MAX_LIST_ITEMS = 200;

export interface ApiError {
	code: string;
	message: string;
}

export interface Task {
	id: string;
	name: string;
	args: Record<string, any>;
	title: string;
	client?: string;
	timeoutMs: number;
	createdAt: number;
}

export interface Health {
	service: string;
	version: string;
	protocol: number;
	uptime: number;
	port: number;
	authRequired: boolean;
	paired: boolean;
	autoPair?: boolean;
}

export interface ConnectionConfig {
	mode: 'auto' | 'manual';
	host: string;
	port: number;
	portRange: [number, number];
	lastPort: number;
}

export const DEFAULT_CONNECTION: ConnectionConfig = {
	mode: 'auto',
	host: DEFAULT_HOST,
	port: 0,
	portRange: DEFAULT_PORT_RANGE,
	lastPort: 0,
};

export type ConnectionState = 'unconfigured' | 'disconnected' | 'detecting' | 'pairing' | 'connected' | 'reconnecting' | 'failed';

export interface ContextSnapshot {
	/** 当前 EDA 运行环境：桌面客户端或在线浏览器版 */
	runtime: 'desktop' | 'browser';
	eda: {
		version: string;
		isClient: boolean;
		/** 浏览器环境（含私有化部署的网页版） */
		isWeb: boolean;
		/** 私有化部署版本 */
		privateEdition: boolean;
		/** 发行版本：嘉立创 / 国际版 / 未知 */
		edition: 'jlc' | 'easyeda' | 'unknown';
		mode: string;
		theme?: string;
		/** 桌面客户端才有完整的系统级接口 */
		capabilities: {
			systemApi: boolean;
			saveFile: boolean;
		};
	};
	project: { uuid?: string; name?: string; friendlyName?: string } | null;
	document: { uuid?: string; name?: string; type?: string; category?: DocCategory } | null;
	page: { uuid?: string; name?: string } | null;
	selection: Array<{ id?: string; name?: string; type?: string; designator?: string; net?: string; pin?: string }>;
	/** 浏览器版等能力差异的补充说明 */
	note?: string;
	capturedAt: number;
}

/** 快捷指令/文档分组（仅用于上下文里的文档分类） */
export type DocCategory = 'home' | 'schematic' | 'pcb' | 'symbol' | 'footprint' | 'panel' | 'panel_library';

/** 最近一次工具调用（只用于设置页 / 诊断） */
export interface ActivityEntry {
	id: string;
	name: string;
	title: string;
	client: string;
	state: string;
	createdAt: number;
	finishedAt: number | null;
	durationMs: number | null;
	error: any;
}

/** 桥接服务返回的 MCP 接入信息 */
export interface McpConfig {
	url: string;
	token: string;
	stdio: {
		command: string;
		args: string[];
		cwd: string;
	};
	cli?: {
		command: string;
		script: string;
		cwd: string;
	};
}

export interface RuntimeStatus {
	service: string;
	version: string;
	protocol: number;
	port: number;
	uptime: number;
	consumer: {
		clientId: string;
		online: boolean;
		lastSeen: number;
		eda: any;
		project: { name?: string } | null;
		document: { name?: string } | null;
		page: { name?: string } | null;
	} | null;
	clients: Array<{ clientId: string; online: boolean; lastSeen: number; eda: any; project: string | null; page: string | null }>;
	/** 在线/有在途任务的窗口清单（多窗口指定操作时用） */
	windows?: WindowSummary[];
	tasks: { queued: number; dispatched: number; claimed: number; running: number; total: number };
}

export interface WindowSummary {
	clientId: string;
	online: boolean;
	consumer?: boolean;
	busy?: boolean;
	runtime?: string | null;
	edaVersion?: string | null;
	project?: { uuid: string | null; name: string | null } | null;
	document?: { uuid: string | null; name: string | null; type: string | null } | null;
	page?: { uuid: string | null; name: string | null } | null;
	lastSeen?: number;
}

export interface DocsInfo {
	/** 索引来源：内置（打包进扩展）/ 扩展数据库（用户点「更新 API 索引」生成）/ 本地服务已有 */
	source: 'bundled' | 'stored' | 'bridge';
	edaVersion: string;
	types: number;
	updatedAt: number;
	stale: boolean;
	uploaded: boolean;
}
