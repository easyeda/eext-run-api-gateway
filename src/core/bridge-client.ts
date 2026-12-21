/**
 * 桥接服务 HTTP 客户端：统一走 eda.sys_ClientUrl.request（宿主级请求）。
 *
 * - sys_ClientUrl 没有 abort：超时后丢弃迟到响应，因此工具任务必须先 claim 才执行。
 * - 纯桥接不再需要会话事件流；只保留请求、下载、健康检查与配对。
 */
import type { Host } from './host';
import type { ApiError, Health } from './protocol';
import { i18nText } from './i18n';
import { REQUEST_TIMEOUT_MS, SERVICE } from './protocol';

export class BridgeError extends Error {
	readonly code: string;
	readonly status: number;

	constructor(code: string, message: string, status = 0) {
		super(message);
		this.name = 'BridgeError';
		this.code = code;
		this.status = status;
	}
}

export interface RequestOptions {
	method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
	body?: unknown;
	timeout?: number;
	headers?: Record<string, string>;
	idempotencyKey?: string;
}

const PERMISSION_RE = /外部交互|权限|拒绝|禁止|不允许|未授权|无权限|permission|external interaction|not allowed|denied|forbidden|not authorized|unauthorized|eacces|not enabled/i;

/** 桥接服务响应（HTTP Response 与 WebSocket RPC 结果的统一视图） */
interface BridgeResponse {
	ok: boolean;
	status: number;
	text: () => Promise<string>;
	json: () => Promise<any>;
}

function getWebSocketCtor(): typeof WebSocket | null {
	// 扩展入口在 with(sandbox) 作用域中执行，sandbox 的 globalThis 可能不是页面 window；
	// 先按作用域解析 WebSocket 标识符，再回退到 globalThis / window / self
	try {
		if (typeof WebSocket === 'function') {
			return WebSocket;
		}
	}
	catch { /* ignore */ }
	try {
		if (typeof window !== 'undefined' && typeof window.WebSocket === 'function') {
			return window.WebSocket;
		}
	}
	catch { /* ignore */ }
	try {
		const g = globalThis as any;
		const ctor = g.WebSocket || g.window?.WebSocket || g.self?.WebSocket;
		if (typeof ctor === 'function') {
			return ctor as typeof WebSocket;
		}
	}
	catch { /* ignore */ }
	try {
		// sandbox 可能用受限对象遮蔽 window / globalThis / WebSocket；通过 Function 取真实全局对象
		// eslint-disable-next-line no-new-func
		const realGlobal = new Function('return this')() as any;
		const ctor = realGlobal?.WebSocket || realGlobal?.window?.WebSocket;
		if (typeof ctor === 'function') {
			return ctor as typeof WebSocket;
		}
	}
	catch { /* ignore */ }
	return null;
}

function isLocalBridgeUrl(url: string): boolean {
	return /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(url);
}

interface WsRpcResult {
	status: number;
	headers: Record<string, string>;
	body: string;
}

class WsResponse implements BridgeResponse {
	readonly ok: boolean;
	readonly status: number;

	constructor(private readonly result: WsRpcResult) {
		this.status = Number(result.status) || 0;
		this.ok = this.status >= 200 && this.status < 300;
	}

	async text(): Promise<string> {
		return this.result.body;
	}

	async json(): Promise<any> {
		return JSON.parse(this.result.body || '{}');
	}
}

/**
 * 浏览器版回退通道：JLCONE 等内嵌 Chromium 会按 PNA 拦截公网页面到 127.0.0.1 的 fetch/XHR，
 * 但 WebSocket 仍可连接；这里把同样的 HTTP 路径封装成 WebSocket RPC。
 */
class WsConnection {
	private ws: WebSocket | null = null;
	private opening: Promise<void> | null = null;
	private pending = new Map<number, { resolve: (result: WsRpcResult) => void; reject: (error: Error) => void; timer: number }>();
	private nextId = 1;

	constructor(private readonly host: Host, private readonly url: string) {}

	private ensureOpen(timeout: number): Promise<void> {
		if (this.ws && this.ws.readyState === 1) {
			return Promise.resolve();
		}
		if (this.opening) {
			return this.opening;
		}
		this.opening = new Promise<void>((resolve, reject) => {
			const Ctor = getWebSocketCtor();
			if (!Ctor) {
				this.opening = null;
				reject(new BridgeError('NETWORK', 'WebSocket is not available in this runtime'));
				return;
			}
			let ws: WebSocket;
			try {
				ws = new Ctor(this.url);
			}
			catch (error) {
				this.opening = null;
				reject(new BridgeError('NETWORK', String((error as any)?.message || error)));
				return;
			}
			let settled = false;
			let timer = 0;
			const failOpen = (message: string) => {
				if (settled) {
					return;
				}
				settled = true;
				this.host.clearTimeout(timer);
				this.opening = null;
				reject(new BridgeError('NETWORK', message));
			};
			timer = this.host.setTimeout(() => {
				failOpen(`WebSocket connection to ${this.url} timed out`);
				try {
					ws.close();
				}
				catch { /* ignore */ }
			}, Math.max(500, timeout));
			ws.onopen = () => {
				if (settled) {
					return;
				}
				settled = true;
				this.host.clearTimeout(timer);
				this.opening = null;
				this.ws = ws;
				resolve();
			};
			ws.onerror = () => {
				failOpen(`WebSocket connection to ${this.url} failed`);
			};
			ws.onclose = () => {
				failOpen(`WebSocket connection to ${this.url} closed`);
				if (this.ws === ws) {
					this.ws = null;
				}
				for (const [, entry] of this.pending) {
					this.host.clearTimeout(entry.timer);
					entry.reject(new BridgeError('NETWORK', 'WebSocket connection closed'));
				}
				this.pending.clear();
			};
			ws.onmessage = (event: MessageEvent) => {
				let message: any;
				try {
					message = JSON.parse(typeof event.data === 'string' ? event.data : '');
				}
				catch {
					return;
				}
				const id = Number(message?.id);
				const entry = this.pending.get(id);
				if (!entry) {
					return;
				}
				this.pending.delete(id);
				this.host.clearTimeout(entry.timer);
				entry.resolve({
					status: Number(message.status) || 200,
					headers: message.headers && typeof message.headers === 'object' ? message.headers : {},
					body: typeof message.body === 'string' ? message.body : '',
				});
			};
		});
		return this.opening;
	}

	async call(method: string, path: string, body: string | undefined, headers: Record<string, string>, timeout: number): Promise<WsRpcResult> {
		await this.ensureOpen(Math.min(timeout, 5000));
		const ws = this.ws;
		if (!ws || ws.readyState !== 1) {
			throw new BridgeError('NETWORK', 'WebSocket is not open');
		}
		const id = this.nextId++;
		return await new Promise<WsRpcResult>((resolve, reject) => {
			const timer = this.host.setTimeout(() => {
				this.pending.delete(id);
				reject(new BridgeError('TIMEOUT', `WebSocket request timed out after ${timeout} ms`));
			}, timeout);
			this.pending.set(id, { resolve, reject, timer });
			try {
				ws.send(JSON.stringify({ id, method, path, headers, body }));
			}
			catch (error) {
				this.host.clearTimeout(timer);
				this.pending.delete(id);
				reject(new BridgeError('NETWORK', String((error as any)?.message || error)));
			}
		});
	}

	close(): void {
		const ws = this.ws;
		this.ws = null;
		this.opening = null;
		try {
			ws?.close();
		}
		catch { /* ignore */ }
		for (const [, entry] of this.pending) {
			this.host.clearTimeout(entry.timer);
			entry.reject(new BridgeError('NETWORK', 'WebSocket connection closed'));
		}
		this.pending.clear();
	}
}

export class BridgeClient {
	base = '';
	token = '';
	needsPermission = false;
	private wsBase = '';
	private ws: WsConnection | null = null;

	constructor(private readonly host: Host, readonly clientId: string, readonly leaseId: string) {}

	private raw(url: string, method: string, data?: string, headers: Record<string, string> = {}): Promise<Response> {
		return this.host.eda.sys_ClientUrl.request(url, method, data, { headers });
	}

	private async httpResponse(url: string, method: string, data?: string, headers: Record<string, string> = {}): Promise<BridgeResponse> {
		const res = await this.raw(url, method, data, headers);
		return {
			ok: !!res.ok,
			status: Number(res.status) || 0,
			text: async () => await res.text(),
			json: async () => await res.json(),
		};
	}

	private resetWs(): void {
		this.ws?.close();
		this.ws = null;
		this.wsBase = '';
	}

	private async wsResponse(url: string, method: string, data: string | undefined, headers: Record<string, string>, timeout: number): Promise<BridgeResponse> {
		// 不依赖 URL 构造器（sandbox 里可能不可用）：直接拆出 base 与 path
		const match = /^(https?:\/\/[^/]+)(\/.*)?$/i.exec(url);
		const base = match ? match[1] : url.replace(/\/$/, '');
		const path = match && match[2] ? match[2] : '/';
		if (!this.ws || this.wsBase !== base) {
			this.ws?.close();
			this.ws = new WsConnection(this.host, `${base.replace(/^http/i, 'ws')}/ws`);
			this.wsBase = base;
		}
		const result = await this.ws.call(method, path, data, headers, timeout);
		return new WsResponse(result);
	}

	private canUseWs(url: string): boolean {
		return !!getWebSocketCtor() && isLocalBridgeUrl(url);
	}

	private async send(url: string, method: string, data: string | undefined, headers: Record<string, string>, timeout: number): Promise<BridgeResponse> {
		if (this.wsBase && url.startsWith(this.wsBase)) {
			try {
				return await this.wsResponse(url, method, data, headers, timeout);
			}
			catch {
				// WebSocket 断开（桥接重启等）：重建一次连接
				this.resetWs();
				return await this.wsResponse(url, method, data, headers, timeout);
			}
		}
		try {
			const res = await this.withTimeout(this.httpResponse(url, method, data, headers), timeout);
			if (res.status === 0 && this.canUseWs(url)) {
				try {
					return await this.wsResponse(url, method, data, headers, timeout);
				}
				catch {
					this.resetWs();
				}
			}
			return res;
		}
		catch (error) {
			if (!this.canUseWs(url)) {
				throw error;
			}
			// HTTP 不通（浏览器本地网络被 PNA/CORS 拦截等）时改用 WebSocket RPC
			try {
				return await this.wsResponse(url, method, data, headers, timeout);
			}
			catch {
				this.resetWs();
				throw error;
			}
		}
	}

	private async withTimeout<T>(promise: Promise<T>, timeout: number): Promise<T> {
		let timer = 0;
		try {
			return await Promise.race([
				promise,
				new Promise<never>((_, reject) => {
					timer = this.host.setTimeout(() => reject(new BridgeError('TIMEOUT', i18nText(this.host, 'RequestTimeout', `Request timed out after \${1} ms`, timeout))), timeout);
				}),
			]);
		}
		finally {
			this.host.clearTimeout(timer);
		}
	}

	private wrap(error: unknown): BridgeError {
		if (error instanceof BridgeError) {
			return error;
		}
		const message = String((error as any)?.message || error);
		const code = String((error as any)?.code || (error as any)?.name || '');
		if (PERMISSION_RE.test(`${message} ${code}`)) {
			this.needsPermission = true;
			return new BridgeError('PERMISSION_DENIED', i18nText(this.host, 'ExternalInteractionEnableHint', 'External Interaction is not enabled. Open Extension Manager, enable it for Run API Gateway, and retry.'));
		}
		return new BridgeError('NETWORK', message);
	}

	/** 探测「外部交互」权限：请求一个 EDA 自己的 HTTP 地址，只有权限错误才算未开启 */
	async probeExternalPermission(timeout = 2500): Promise<boolean> {
		this.needsPermission = false;
		let request: any = null;
		try {
			request = this.host.eda.sys_ClientUrl?.request;
		}
		catch {
			// 宿主接口不可用
		}
		if (typeof request !== 'function') {
			let desktop = false;
			try {
				desktop = typeof this.host.eda.sys_FileSystem?.saveFile === 'function'
					|| typeof this.host.eda.sys_Window?.open === 'function'
					|| (typeof this.host.eda.sys_Environment?.isClient === 'function' && this.host.eda.sys_Environment.isClient());
			}
			catch {
				// ignore
			}
			if (!desktop) {
				return true;
			}
			this.needsPermission = true;
			console.warn('[easyeda-gateway] sys_ClientUrl unavailable: external interaction is likely disabled');
			return false;
		}
		const origin = (() => {
			try {
				const value = String((globalThis as any).location?.origin || '');
				return /^https?:\/\//i.test(value) ? value.replace(/\/$/, '') : '';
			}
			catch {
				return '';
			}
		})();
		let url = origin ? `${origin}/` : '';
		const sameOrigin = !!url;
		if (!url) {
			try {
				url = this.host.eda.sys_Environment?.isJLCEDAProEdition?.()
					? 'https://pro.lceda.cn/'
					: 'https://easyeda.com/';
			}
			catch {
				url = 'https://pro.lceda.cn/';
			}
		}
		console.log('[easyeda-gateway] probing external interaction permission:', url);
		try {
			await this.withTimeout(this.raw(url, 'GET'), timeout);
			console.log('[easyeda-gateway] external interaction permission: allowed');
			return true;
		}
		catch (error) {
			const wrapped = this.wrap(error);
			console.warn('[easyeda-gateway] external interaction probe failed:', wrapped.code, wrapped.message);
			if (wrapped.code === 'PERMISSION_DENIED') {
				return false;
			}
			// 同源请求失败通常就是权限被拦；跨源时 CORS / 离线不误判
			return !sameOrigin;
		}
	}

	/** 带令牌的 JSON 请求；失败抛 BridgeError */
	async request<T = any>(path: string, options: RequestOptions = {}): Promise<T> {
		const headers: Record<string, string> = { 'X-Client-Id': this.clientId, ...(options.headers || {}) };
		if (this.token) {
			headers.Authorization = `Bearer ${this.token}`;
		}
		if (options.idempotencyKey) {
			headers['Idempotency-Key'] = options.idempotencyKey;
		}
		let data: string | undefined;
		if (options.body !== undefined) {
			headers['Content-Type'] = 'application/json';
			data = JSON.stringify(options.body);
		}
		let res: BridgeResponse;
		try {
			res = await this.send(this.base + path, options.method || 'GET', data, headers, options.timeout ?? REQUEST_TIMEOUT_MS);
		}
		catch (error) {
			throw this.wrap(error);
		}
		const text = await res.text();
		let json: any;
		try {
			json = text ? JSON.parse(text) : {};
		}
		catch {
			throw new BridgeError('BAD_RESPONSE', i18nText(this.host, 'InvalidResponse', `Response is not JSON (HTTP \${1}, \${2}\${3})`, res.status, this.base, path), res.status);
		}
		if (!res.ok || json.ok === false) {
			const error: ApiError = json.error || { code: `HTTP_${res.status}`, message: `HTTP ${res.status}` };
			throw new BridgeError(error.code, error.message, res.status);
		}
		return json.data as T;
	}

	private async tryWsHealth(url: string, timeout: number, parse: (json: any) => Health | null): Promise<Health | null> {
		if (!this.canUseWs(url)) {
			console.error('[easyeda-gateway] health WS fallback unavailable', `wsCtor=${!!getWebSocketCtor()}`, `isLocal=${isLocalBridgeUrl(url)}`);
			return null;
		}
		try {
			const res = await this.wsResponse(url, 'GET', undefined, {}, timeout);
			if (!res.ok) {
				console.error('[easyeda-gateway] health WS status', res.status);
				this.resetWs();
				return null;
			}
			const health = parse(await res.json());
			if (!health) {
				console.error('[easyeda-gateway] health WS returned non-gateway payload');
				this.resetWs();
			}
			return health;
		}
		catch (error) {
			console.error('[easyeda-gateway] health WS failed', String((error as any)?.message || error));
			this.resetWs();
			return null;
		}
	}

	/** 免令牌健康检查；不是本服务或不可达时返回 null */
	async health(base: string, timeout = 1500): Promise<Health | null> {
		const url = `${base}/v1/health`;
		const parse = (json: any): Health | null => json?.ok && json.data?.service === SERVICE ? json.data as Health : null;
		if (this.wsBase === base) {
			const viaWs = await this.tryWsHealth(url, timeout, parse);
			if (viaWs) {
				return viaWs;
			}
		}
		try {
			const res = await this.withTimeout(this.httpResponse(url, 'GET'), timeout);
			if (res.ok) {
				const health = parse(await res.json());
				if (health) {
					return health;
				}
			}
			else {
				console.error('[easyeda-gateway] health HTTP status', res.status);
			}
		}
		catch (error) {
			const wrapped = this.wrap(error);
			console.error('[easyeda-gateway] health HTTP failed, trying WebSocket:', wrapped.code, wrapped.message);
		}
		return await this.tryWsHealth(url, timeout, parse);
	}

	async pair(code: string, clientInfo: Record<string, unknown>): Promise<{ token: string; bridgeId: string; name: string }> {
		this.token = '';
		const data = await this.request('/v1/pair', { method: 'POST', body: { code, clientInfo } });
		this.token = data.token;
		return data;
	}
}
