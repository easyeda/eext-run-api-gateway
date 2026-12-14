/**
 * EDA 工具执行器：在扩展自己的 eda 运行时内执行 Agent 发来的工具任务。
 *
 * 单任务流程：claim → 执行 → 规范化结果 → 回传。
 * 桥接不做审批、不做风险分级；是否允许写操作由 Agent 客户端自己控制。
 * 已认领的任务桥接服务绝不重投；未认领的任务会回到队列，所以丢弃超时的长轮询响应不会丢任务。
 */
import type { BridgeClient } from './bridge-client';
import type { DocService } from './doc-service';
import type { Host } from './host';
import type { Task } from './protocol';
import { collectContext } from './context';
import { MAX_LIST_ITEMS, MAX_RESULT_BYTES } from './protocol';

export interface ExecutorDeps {
	host: Host;
	client: BridgeClient;
	docs: DocService;
	/** 任务状态变化（只用于日志/诊断，不驱动 UI 审批） */
	onActivity?: (task: Task, patch: { status: string; error?: string }) => void;
}

/** 带错误码的执行错误：MCP 会把 code 一起返回给 Agent */
export class ToolError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'ToolError';
		this.code = code;
	}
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

/** 把接口返回值变成可保存的文件：File / Blob 原样，字符串按文本，字节数组按二进制；其他类型说明接口没返回文件 */
function toSaveFile(raw: any, fileName: string | undefined, method: string): { file: File; name: string; bytes: number } {
	if (typeof Blob !== 'undefined' && raw instanceof Blob) {
		const own = raw instanceof File ? raw.name : '';
		const name = fileName || own || `${method}.bin`;
		const file = own === name ? raw as File : new File([raw], name);
		return { file, name, bytes: file.size };
	}
	if (typeof raw === 'string') {
		const name = fileName || `${method}.txt`;
		const file = new File([raw], name, { type: 'text/plain;charset=utf-8' });
		return { file, name, bytes: file.size };
	}
	if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
		const name = fileName || `${method}.bin`;
		const file = new File([raw as BlobPart], name);
		return { file, name, bytes: file.size };
	}
	throw new ToolError('NO_FILE', '该接口没有返回文件（需要 File / Blob / 字符串 / 字节数组）');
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
				const raw = await this.execute(task);
				const plain = toPlain(raw);
				const json = JSON.stringify(plain);
				if (json.length > MAX_RESULT_BYTES) {
					const blob = await this.uploadBlob(json, `${task.name}-result.json`);
					const preview = json.slice(0, 8000);
					await finish('ok', { result: { __largeResult: true, path: blob.path, bytes: blob.bytes, preview, note: '结果超过 256KB，完整 JSON 已写入 path，直接读取该文件。' }, truncated: true, blobPath: blob.path });
				}
				else {
					await finish('ok', { result: plain });
				}
				this.activity(task, 'ok');
			}
			catch (error) {
				const message = String((error as any)?.message || error);
				const code = String((error as any)?.code || 'TOOL_ERROR');
				this.activity(task, 'error', message);
				await finish('error', { error: { code, message } });
			}
		}
		catch (error) {
			// 执行器自身出错（网络、桥接服务不可达等）：尽力回报，不重试
			this.deps.host.log('warn', `任务 ${task.id} 处理失败`, String((error as any)?.message || error));
			await finish('error', { error: { code: 'EXECUTOR_ERROR', message: String((error as any)?.message || error) } });
		}
	}

	private async uploadBlob(json: string, name: string): Promise<{ handle: string; path: string; bytes: number }> {
		return await this.deps.client.request<{ handle: string; path: string; bytes: number }>('/v1/blobs', { method: 'POST', body: { name, mime: 'application/json', data: stringToBase64(json) }, timeout: 30000 });
	}

	private async execute(task: Task): Promise<any> {
		const args = task.args || {};
		switch (task.name) {
			case 'eda_context': {
				const context = await collectContext(this.eda);
				if (context.runtime === 'browser') {
					context.note = 'Browser edition: desktop system APIs (sys_*) are unavailable; to save an EDA-generated file, use eda_script to return base64 and write it with the agent\'s own filesystem.';
				}
				return context;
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
			case 'eda_call':
				return this.call(args.className, args.method, Array.isArray(args.args) ? args.args : []);
			case 'eda_batch': {
				const calls = Array.isArray(args.calls) ? args.calls : [];
				const stopOnError = args.stopOnError !== false;
				const results: any[] = [];
				for (let index = 0; index < calls.length; index++) {
					const call = calls[index];
					try {
						results.push({ index, ok: true, value: toPlain(await this.call(call.className, call.method, Array.isArray(call.args) ? call.args : [])) });
					}
					catch (error) {
						results.push({ index, ok: false, error: String((error as any)?.message || error) });
						if (stopOnError) {
							break;
						}
					}
				}
				return { results, executed: results.length, total: calls.length };
			}
			case 'eda_script': {
				const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
				const fn = new AsyncFunction('eda', String(args.code || ''));
				return await fn(this.eda);
			}
			case 'eda_save_file': {
				if (!this.isClient()) {
					throw new ToolError('UNSUPPORTED_IN_BROWSER', '在线浏览器版没有桌面文件系统接口；请用 eda_script 返回 base64，由 Agent 自己写盘。');
				}
				const raw = await this.call(args.className, args.method, Array.isArray(args.args) ? args.args : []);
				const saved = toSaveFile(raw, args.fileName, args.method);
				const target = typeof args.path === 'string' ? args.path.trim() : '';
				if (target) {
					if (typeof this.eda.sys_FileSystem?.saveFileToFileSystem !== 'function') {
						throw new ToolError('UNSUPPORTED_IN_BROWSER', '当前编辑器没有 sys_FileSystem.saveFileToFileSystem，无法直接写入工作区');
					}
					const ok = await this.eda.sys_FileSystem.saveFileToFileSystem(target, saved.file, saved.name);
					if (!ok) {
						throw new ToolError('SAVE_FAILED', `写入文件失败：${target}（文件可能已存在或无权限）`);
					}
					return { saved: true, path: target, fileName: saved.name, bytes: saved.bytes };
				}
				if (typeof this.eda.sys_FileSystem?.saveFile !== 'function') {
					throw new ToolError('UNSUPPORTED_IN_BROWSER', '当前编辑器没有 sys_FileSystem.saveFile，无法弹出保存对话框；请传 path 直接写入工作区。');
				}
				await this.deps.host.saveFile(saved.file, saved.name);
				return { saved: true, fileName: saved.name, bytes: saved.bytes };
			}
			default:
				throw new ToolError('UNKNOWN_TOOL', `未知工具：${task.name}`);
		}
	}

	private async call(className: string, method: string, args: any[]): Promise<any> {
		const { docs } = this.deps;
		const property = await docs.resolveClass(String(className || ''));
		if (!property) {
			if (!this.isClient() && /^sys_/i.test(String(className || ''))) {
				throw new ToolError('API_UNAVAILABLE_IN_BROWSER', `系统接口 ${className} 仅在桌面客户端可用；当前运行在浏览器版（eda.isClient=false）。`);
			}
			throw new ToolError('CLASS_NOT_FOUND', `eda 上不存在类 ${className}（可用 eda_api_search 检索类型名）`);
		}
		const target = this.eda[property];
		const fn = target?.[method];
		if (typeof fn !== 'function') {
			if (!this.isClient() && /^sys_/i.test(String(className || ''))) {
				throw new ToolError('API_UNAVAILABLE_IN_BROWSER', `系统接口 ${className}.${method} 仅在桌面客户端可用；当前运行在浏览器版（eda.isClient=false）。`);
			}
			throw new ToolError('METHOD_NOT_FOUND', `${property} 上不存在方法 ${method}（可用 eda_api({ className }) 查看方法列表）`);
		}
		// 基本参数校验：以 sys_Help 的必填参数为准（文档不可用时跳过）
		const typeName = Object.keys(docs.classToProperty).find(key => docs.classToProperty[key] === property) || (/^[A-Z]+_/.test(String(className)) ? String(className) : '');
		if (typeName) {
			const required = await docs.requiredParams(typeName, method);
			if (required && args.length < required.required) {
				throw new ToolError('BAD_ARGS', `参数不足：${property}.${method} 需要至少 ${required.required} 个参数（${required.names.join(', ')}），实际 ${args.length} 个`);
			}
		}
		return await fn.apply(target, args);
	}
}
