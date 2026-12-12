/**
 * 宿主抽象：核心逻辑不直接依赖 DOM 或某个具体的 eda 运行时。
 *
 * - 面板内（v1）：核心运行在 iframe 中，使用 iframe 自己的 `window.eda`（4.1.124 实测；若不存在则回退 `window.parent.eda`）。
 * - 入口（v2 后台常驻）：核心运行在扩展入口运行时，使用全局 `eda` 与 `sys_Timer`。
 */

export interface Host {
	readonly kind: 'iframe' | 'entry';
	readonly eda: any;
	now: () => number;
	setTimeout: (fn: () => void, ms: number) => number;
	clearTimeout: (id: number) => void;
	setInterval: (fn: () => void, ms: number) => number;
	clearInterval: (id: number) => void;
	storageGet: (key: string) => any;
	storageSet: (key: string, value: any) => Promise<boolean>;
	toast: (message: string, type?: 'info' | 'success' | 'warn' | 'error') => void;
	log: (level: 'debug' | 'info' | 'warn' | 'error', message: string, data?: unknown) => void;
	theme: () => Promise<'light' | 'dark'>;
	saveFile: (data: Blob | File, fileName: string) => Promise<void>;
}

const TOAST_TYPES: Record<string, string> = { info: 'info', success: 'success', warn: 'warn', error: 'error' };

function baseHost(eda: any, kind: Host['kind']): Omit<Host, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'> {
	return {
		kind,
		eda,
		now: () => Date.now(),
		storageGet: (key) => {
			try {
				return eda.sys_Storage.getExtensionUserConfig(key);
			}
			catch {
				return undefined;
			}
		},
		storageSet: async (key, value) => {
			try {
				return await eda.sys_Storage.setExtensionUserConfig(key, value);
			}
			catch {
				return false;
			}
		},
		toast: (message, type = 'info') => {
			try {
				eda.sys_Message.showToastMessage(message, TOAST_TYPES[type] || 'info');
			}
			catch { /* ignore */ }
		},
		log: (level, message, data) => {
			const line = `[easyeda-gateway] ${message}${data === undefined ? '' : ` ${JSON.stringify(data)}`}`;
			if (level === 'error') {
				console.error(line);
			}
			else if (level === 'warn') {
				console.warn(line);
			}
			else {
				console.log(line);
			}
		},
		theme: async () => {
			try {
				return (await eda.sys_Window.getCurrentTheme()) === 'dark' ? 'dark' : 'light';
			}
			catch {
				return 'light';
			}
		},
		saveFile: async (data, fileName) => {
			const file = data instanceof File ? data : new File([data], fileName);
			await eda.sys_FileSystem.saveFile(file, fileName);
		},
	};
}

/** 面板内宿主：iframe 自己的 eda + 原生定时器 */
export function createIframeHost(): Host {
	const scope = window as any;
	const eda = scope.eda || scope.parent?.eda;
	if (!eda) {
		throw new Error('未找到 eda 运行时：扩展可能未正确加载');
	}
	return {
		...baseHost(eda, 'iframe'),
		setTimeout: (fn, ms) => window.setTimeout(fn, ms),
		clearTimeout: id => window.clearTimeout(id),
		setInterval: (fn, ms) => window.setInterval(fn, ms),
		clearInterval: id => window.clearInterval(id),
	};
}

/** 入口宿主：全局 eda + sys_Timer（后台常驻模式）；没有 sys_Timer 时退回原生定时器 */
export function createEntryHost(runtime?: any): Host {
	// 新版 EDA 把扩展代码放在 with(sandbox) 中执行，eda 不一定挂在 globalThis 上；
	// 入口调用方应把当前作用域里的 eda 传进来。
	const eda = runtime || (globalThis as any).eda;
	if (!eda) {
		throw new Error('未找到 eda 运行时');
	}
	const wrap = (fn: () => void) => (...args: any[]) => (fn as any)(...args);
	const hasTimer = typeof eda.sys_Timer?.setTimeoutTimer === 'function';
	return {
		...baseHost(eda, 'entry'),
		setTimeout: (fn, ms) => {
			if (!hasTimer) {
				return globalThis.setTimeout(fn, ms) as unknown as number;
			}
			const id = `hub-timeout-${Date.now()}-${Math.random().toString(16).slice(2)}`;
			eda.sys_Timer.setTimeoutTimer(id, ms, wrap(fn));
			return id as unknown as number;
		},
		clearTimeout: (id) => {
			if (!hasTimer) {
				globalThis.clearTimeout(id);
				return;
			}
			eda.sys_Timer.clearTimeoutTimer(String(id));
		},
		setInterval: (fn, ms) => {
			if (!hasTimer) {
				return globalThis.setInterval(fn, ms) as unknown as number;
			}
			const id = `hub-interval-${Date.now()}-${Math.random().toString(16).slice(2)}`;
			eda.sys_Timer.setIntervalTimer(id, ms, wrap(fn));
			return id as unknown as number;
		},
		clearInterval: (id) => {
			if (!hasTimer) {
				globalThis.clearInterval(id);
				return;
			}
			eda.sys_Timer.clearIntervalTimer(String(id));
		},
	};
}

/** 极简事件发射器 */
export class Emitter {
	private handlers = new Map<string, Set<(payload: any) => void>>();

	on(type: string, handler: (payload: any) => void): () => void {
		if (!this.handlers.has(type)) {
			this.handlers.set(type, new Set());
		}
		this.handlers.get(type)!.add(handler);
		return () => this.handlers.get(type)?.delete(handler);
	}

	emit(type: string, payload?: any): void {
		for (const handler of this.handlers.get(type) || []) {
			try {
				handler(payload);
			}
			catch (error) {
				console.error('[easyeda-gateway] event handler failed', type, error);
			}
		}
	}
}
