/**
 * EDA 工具执行器：在扩展自己的 eda 运行时内执行 Agent 发来的工具任务。
 *
 * 单任务流程：claim → 执行 → 规范化结果 → 回传。
 * 桥接不做审批、不做风险分级；是否允许写操作由 Agent 客户端自己控制。
 * 已认领的任务桥接服务绝不重投；未认领的任务会回到队列，所以丢弃超时的长轮询响应不会丢任务。
 *
 * 语义工具（project / library / pcb / schematic / check / export / view / order）的逻辑在各自模块，
 * 这里的 dispatch 只做路由；底层通用工具（call / batch / script）仍在本文件执行。
 */
import type { BridgeClient } from './bridge-client';
import type { DocService } from './doc-service';
import type { Host } from './host';
import type { Task } from './protocol';
import { handle as checkHandle } from './check';
import { collectContext } from './context';
import { handle as exportHandle } from './export';
import { handle as libraryHandle } from './library';
import { handle as orderHandle } from './order';
import { handle as pcbHandle } from './pcb';
import { handle as projectHandle } from './project';
import { MAX_LIST_ITEMS, MAX_RESULT_BYTES } from './protocol';
import { handle as schematicHandle } from './schematic';
import { ToolError } from './tool-kit';
import { handle as viewHandle } from './view';

export interface ExecutorDeps {
	host: Host;
	client: BridgeClient;
	docs: DocService;
	/** 任务状态变化（只用于日志/诊断，不驱动 UI 审批） */
	onActivity?: (task: Task, patch: { status: string; error?: string }) => void;
}

export { ToolError };

/** 统一错误文案：EDA 接口常抛普通对象，直接 String(error) 会得到 "[object Object]" */
function describeError(error: any): string {
	if (error === undefined || error === null) {
		return 'unknown error';
	}
	if (typeof error === 'string') {
		return error;
	}
	if (typeof error === 'object') {
		const text = error.message ?? error.msg ?? error.error?.message ?? error.code;
		if (text !== undefined && text !== null && String(text)) {
			return String(text);
		}
		try {
			const json = JSON.stringify(error);
			if (json && json !== '{}') {
				return json;
			}
		}
		catch { /* 循环引用按 String 兜底 */ }
		return String(error);
	}
	return String(error);
}

/**
 * eda_script 报错信息：补上脚本内的行号。
 * AsyncFunction 生成的函数体从第 3 行开始，堆栈里的 <anonymous>:N:C 减 2 才是用户脚本的行号。
 */
function scriptErrorMessage(error: any): string {
	const message = String(error?.message || error);
	const stack = String(error?.stack || '');
	const frames: string[] = [];
	for (const line of stack.split('\n')) {
		const match = /<anonymous>:(\d+):(\d+)/.exec(line);
		if (!match) {
			continue;
		}
		const lineNumber = Number(match[1]) - 2;
		if (lineNumber > 0) {
			frames.push(`line ${lineNumber}:${match[2]}`);
		}
		if (frames.length >= 3) {
			break;
		}
	}
	return frames.length > 0 ? `${message} (script ${frames.join(' <- ')})` : message;
}

function bytesToBase64(bytes: Uint8Array): string {
	let binary = '';
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

export function stringToBase64(text: string): string {
	return bytesToBase64(new TextEncoder().encode(text));
}

/** 把任意返回值规范化为可 JSON 序列化的结构（处理图元对象、File/Blob、循环引用、超长列表） */
export function toPlain(value: any, depth = 0, seen: WeakSet<object> = new WeakSet()): any {
	if (value === null || value === undefined) {
		return null;
	}
	const type = typeof value;
	if (type === 'string' || type === 'boolean') {
		return value;
	}
	if (type === 'number') {
		return Number.isFinite(value) ? value : String(value);
	}
	if (type === 'bigint') {
		return String(value);
	}
	if (type === 'function' || type === 'symbol') {
		return `[${type}]`;
	}
	if (value instanceof Date) {
		return value.toISOString();
	}
	if (value instanceof Error) {
		return { name: value.name, message: value.message };
	}
	if (typeof Blob !== 'undefined' && value instanceof Blob) {
		return { __blob: true, name: (value as File).name, size: value.size, type: value.type };
	}
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
		const bytes = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array((value as ArrayBufferView).buffer, (value as ArrayBufferView).byteOffset, (value as ArrayBufferView).byteLength);
		return { __binary: true, byteLength: bytes.length, preview: Array.from(bytes.subarray(0, 64)) };
	}
	if (depth > 8) {
		return '[MaxDepth]';
	}
	if (typeof value === 'object') {
		if (seen.has(value)) {
			return '[Circular]';
		}
		seen.add(value);
		try {
			if (Array.isArray(value)) {
				const items = value.slice(0, MAX_LIST_ITEMS).map(item => toPlain(item, depth + 1, seen));
				if (value.length > MAX_LIST_ITEMS) {
					items.push({ __truncatedItems: value.length - MAX_LIST_ITEMS, total: value.length });
				}
				return items;
			}
			if (value instanceof Map) {
				return toPlain([...value.entries()], depth + 1, seen);
			}
			if (value instanceof Set) {
				return toPlain([...value.values()], depth + 1, seen);
			}
			// 图元对象：收集 getState_*() 的返回值
			const stateMethods = Object.getOwnPropertyNames(Object.getPrototypeOf(value) || {}).filter(name => name.startsWith('getState_') && typeof value[name] === 'function');
			if (stateMethods.length) {
				const state: Record<string, any> = {};
				for (const name of stateMethods) {
					try {
						state[name.slice(9)] = toPlain(value[name](), depth + 1, seen);
					}
					catch (error) {
						state[name.slice(9)] = `[Error: ${String((error as any)?.message || error)}]`;
					}
				}
				return state;
			}
			const out: Record<string, any> = {};
			for (const key of Object.keys(value)) {
				let item: any;
				try {
					item = value[key];
				}
				catch {
					continue;
				}
				if (typeof item === 'function' || typeof item === 'symbol') {
					continue;
				}
				out[key] = toPlain(item, depth + 1, seen);
			}
			return out;
		}
		finally {
			seen.delete(value);
		}
	}
	return String(value);
}

export class EdaExecutor {
	constructor(private readonly deps: ExecutorDeps) {}

	private get eda(): any {
		return this.deps.host.eda;
	}

	private isClient(): boolean {
		try {
			return !!this.eda.sys_Environment?.isClient?.();
		}
		catch {
			return false;
		}
	}

	private activity(task: Task, status: string, error?: string): void {
		try {
			this.deps.onActivity?.(task, { status, error });
		}
		catch { /* ignore */ }
	}

	/** 处理一条工具任务（串行调用） */
	async handle(task: Task): Promise<void> {
		const { client } = this.deps;
		const started = Date.now();
		const finish = async (status: string, body: Record<string, any>) => {
			try {
				await client.request(`/v1/bridge/tasks/${task.id}/result`, { method: 'POST', body: { status, durationMs: Date.now() - started, ...body } });
			}
			catch (error) {
				this.deps.host.log('warn', `提交任务结果失败 ${task.id}`, String((error as any)?.message || error));
			}
		};
		const claim = async (): Promise<boolean> => {
			try {
				await client.request(`/v1/bridge/tasks/${task.id}/claim`, { method: 'POST', body: { phase: 'execute' } });
				return true;
			}
			catch (error) {
				if ((error as any)?.code === 'TASK_EXPIRED') {
					this.activity(task, 'expired', '任务已失效，未执行');
					return false;
				}
				throw error;
			}
		};

		this.activity(task, 'pending');
		try {
			if (!(await claim())) {
				return;
			}
			await client.request(`/v1/bridge/tasks/${task.id}/status`, { method: 'POST', body: { status: 'running' } }).catch(() => undefined);
			this.activity(task, 'running');
			try {
				const raw = await this.executeWithinDeadline(task);
				const plain = toPlain(raw);
				const json = JSON.stringify(plain);
				if (json.length > MAX_RESULT_BYTES) {
					const blob = await this.uploadBlob(json, `${task.name}-result.json`);
					const preview = json.slice(0, 8000);
					await finish('ok', { result: { __largeResult: true, path: blob.path, bytes: blob.bytes, preview, note: 'The result exceeded 256KB; the full JSON was written to path — read that file directly.' }, truncated: true, blobPath: blob.path });
				}
				else {
					await finish('ok', { result: plain });
				}
				this.activity(task, 'ok');
			}
			catch (error) {
				const message = describeError(error);
				const code = String((error as any)?.code || 'TOOL_ERROR');
				this.activity(task, 'error', message);
				await finish('error', { error: { code, message } });
			}
		}
		catch (error) {
			// 执行器自身出错（网络、桥接服务不可达等）：尽力回报，不重试
			this.deps.host.log('warn', `任务 ${task.id} 处理失败`, describeError(error));
			await finish('error', { error: { code: 'EXECUTOR_ERROR', message: describeError(error) } });
		}
	}

	/**
	 * 执行上限护栏：比桥接的任务超时早 2 秒收手。
	 * 任务循环是串行 await 的，EDA 某个接口一旦永不 resolve（3.2 浏览器版的 waitForDocumentReady 等），
	 * 整个长轮询就会停摆、后续所有调用 EDA_NOT_CONNECTED；到这里主动放弃并回报 TOOL_TIMEOUT，循环继续。
	 */
	private async executeWithinDeadline(task: Task): Promise<any> {
		const declared = Number(task.timeoutMs);
		const budgetMs = Math.max(5000, (Number.isFinite(declared) && declared > 0 ? declared : 120000) - 2000);
		const work = this.execute(task);
		work.catch(() => undefined);
		let timer: any = null;
		try {
			return await Promise.race([
				work,
				new Promise<never>((_, reject) => {
					timer = this.deps.host.setTimeout(() => reject(new ToolError('TOOL_TIMEOUT', `task did not return within ${budgetMs}ms: an EDA API call is likely hanging (on EDA 3.x browser editions readiness APIs such as waitForDocumentReady / waitForReady are known never to resolve). The task was abandoned so later tool calls can proceed; check the editor state (eda_context / eda_project get_status) before retrying writes`)), budgetMs);
				}),
			]);
		}
		finally {
			if (timer !== null) {
				this.deps.host.clearTimeout(timer);
			}
		}
	}

	private async uploadBlob(json: string, name: string): Promise<{ handle: string; path: string; bytes: number }> {
		return await this.deps.client.request<{ handle: string; path: string; bytes: number }>('/v1/blobs', { method: 'POST', body: { name, mime: 'application/json', data: stringToBase64(json) }, timeout: 30000 });
	}

	private async execute(task: Task): Promise<any> {
		const args = task.args || {};
		const ctx = { eda: this.eda, host: this.deps.host, args };
		switch (task.name) {
			case 'eda_context': {
				// §4.1 收窄：只返回环境与画布选中；工程 / 文档 / 图页 / Board 归 eda_project status
				const get_snapshot = await collectContext(this.eda);
				const note: string[] = [];
				if (get_snapshot.runtime === 'browser') {
					note.push('Browser edition: desktop system APIs (sys_*) are unavailable.');
				}
				if (get_snapshot.note) {
					note.push(get_snapshot.note);
				}
				return {
					runtime: get_snapshot.runtime,
					eda: get_snapshot.eda,
					selection: get_snapshot.selection,
					note: note.join(' '),
					capturedAt: get_snapshot.capturedAt,
				};
			}
			case 'eda_api': {
				const namespace = args.namespace || 'eda';
				if (!args.className) {
					return this.deps.docs.namespaceOverview(namespace);
				}
				if (!args.methodName) {
					return this.deps.docs.classInfo(args.className, namespace);
				}
				return this.deps.docs.methodInfo(args.className, args.methodName, namespace);
			}
			case 'eda_project':
				return projectHandle(ctx);
			case 'eda_library':
				return libraryHandle(ctx);
			case 'eda_pcb':
				return pcbHandle(ctx);
			case 'eda_schematic':
				return schematicHandle(ctx);
			case 'eda_check':
				return checkHandle(ctx);
			case 'eda_export':
				return exportHandle(ctx);
			case 'eda_view':
				return viewHandle(ctx);
			case 'eda_order':
				return orderHandle(ctx);
			case 'eda_call':
				return this.call(args.className, args.method, Array.isArray(args.args) ? args.args : []);
			case 'eda_script': {
				const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
				const fn = new AsyncFunction('eda', String(args.code || ''));
				try {
					return await fn(this.eda);
				}
				catch (error) {
					if (error instanceof ToolError) {
						throw error;
					}
					throw new ToolError('SCRIPT_ERROR', scriptErrorMessage(error));
				}
			}
			default:
				throw new ToolError('UNKNOWN_TOOL', `unknown tool: ${task.name} (eda_save_file merged into eda_export; eda_api_search merged into eda_api({ query }))`);
		}
	}

	private async isDocumentedClass(className: string): Promise<boolean> {
		// 没有 API 文档（sys_Help 不可用）时无法区分「不存在」与「仅桌面端」，维持旧的浏览器能力差异归类
		if (!this.deps.docs.available) {
			return true;
		}
		try {
			const info = await this.deps.docs.classInfo(className);
			return !!info && !info.error;
		}
		catch {
			return false;
		}
	}

	private async isDocumentedMethod(className: string, property: string, method: string): Promise<boolean> {
		if (!this.deps.docs.available) {
			return true;
		}
		// 文档名可能是大写前缀（SYS_Environment）；先试传入名，再按运行时属性名推断
		const candidates = [className];
		const guessed = property.replace(/^([a-z]+)_/, (_all, prefix: string) => `${prefix.toUpperCase()}_`);
		if (guessed !== className) {
			candidates.push(guessed);
		}
		for (const name of candidates) {
			try {
				const info = await this.deps.docs.methodInfo(name, method);
				if (info && !info.error) {
					return true;
				}
			}
			catch { /* 尝试下一个候选名 */ }
		}
		return false;
	}

	private async call(className: string, method: string, args: any[]): Promise<any> {
		const { docs } = this.deps;
		const classNameText = String(className || '');
		const isSys = /^sys_/i.test(classNameText);
		const property = await docs.resolveClass(classNameText);
		if (!property) {
			// 浏览器版：文档里确实存在的 sys_* 类才是桌面端专属能力；不存在的类仍按 CLASS_NOT_FOUND 返回
			if (!this.isClient() && isSys && await this.isDocumentedClass(classNameText)) {
				throw new ToolError('API_UNAVAILABLE_IN_BROWSER', `system API ${className} is desktop-only; running in the browser edition (eda.isClient=false).`);
			}
			throw new ToolError('CLASS_NOT_FOUND', `class ${className} does not exist on eda (search type names with eda_api({ query }))`);
		}
		const target = this.eda[property];
		const fn = target?.[method];
		if (typeof fn !== 'function') {
			// 同理：文档里存在的方法才是浏览器版缺失的桌面端能力；不存在的方法返回 METHOD_NOT_FOUND
			if (!this.isClient() && isSys && await this.isDocumentedMethod(classNameText, property, method)) {
				throw new ToolError('API_UNAVAILABLE_IN_BROWSER', `system API ${className}.${method} is desktop-only; running in the browser edition (eda.isClient=false).`);
			}
			throw new ToolError('METHOD_NOT_FOUND', `method ${method} does not exist on ${property} (list methods with eda_api({ className }))`);
		}
		// 基本参数校验：以 sys_Help 的必填参数为准（文档不可用时跳过）
		const typeName = Object.keys(docs.classToProperty).find(key => docs.classToProperty[key] === property) || (/^[A-Z]+_/.test(String(className)) ? String(className) : '');
		if (typeName) {
			const required = await docs.requiredParams(typeName, method);
			if (required && args.length < required.required) {
				throw new ToolError('BAD_ARGS', `insufficient args: ${property}.${method} needs at least ${required.required} parameters (${required.names.join(', ')}), got ${args.length}`);
			}
		}
		try {
			return await fn.apply(target, args);
		}
		catch (error) {
			// 3.2 浏览器版部分 sys_* 方法存在但一调用就抛「非半、全离线客户端环境无法调用本接口」：
			// 统一归为浏览器能力差异，避免被当成普通 TOOL_ERROR；保留 EDA 原始消息
			if (!this.isClient() && /^sys_/i.test(String(className || '')) && !(error instanceof ToolError)) {
				throw new ToolError('API_UNAVAILABLE_IN_BROWSER', `system API ${property}.${method} is unavailable in the browser edition: ${describeError(error)}`);
			}
			throw error;
		}
	}
}
