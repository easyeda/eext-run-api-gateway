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

export class BridgeClient {
	base = '';
	token = '';
	needsPermission = false;

	constructor(private readonly host: Host, readonly clientId: string, readonly leaseId: string) {}

	private raw(url: string, method: string, data?: string, headers: Record<string, string> = {}): Promise<Response> {
		return this.host.eda.sys_ClientUrl.request(url, method, data, { headers });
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
		let res: Response;
		try {
			res = await this.withTimeout(this.raw(this.base + path, options.method || 'GET', data, headers), options.timeout ?? REQUEST_TIMEOUT_MS);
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

	/** 下载二进制文件（返回原始 Response） */
	download(path: string): Promise<Response> {
		const headers: Record<string, string> = { 'X-Client-Id': this.clientId };
		if (this.token) {
			headers.Authorization = `Bearer ${this.token}`;
		}
		return this.raw(this.base + path, 'GET', undefined, headers);
	}

	/** 免令牌健康检查；不是本服务或不可达时返回 null */
	async health(base: string, timeout = 1500): Promise<Health | null> {
		try {
			const res = await this.withTimeout(this.raw(`${base}/v1/health`, 'GET'), timeout);
			if (!res.ok) {
				return null;
			}
			const json = await res.json();
			return json?.ok && json.data?.service === SERVICE ? json.data as Health : null;
		}
		catch (error) {
			this.wrap(error);
			return null;
		}
	}

	async pair(code: string, clientInfo: Record<string, unknown>): Promise<{ token: string; bridgeId: string; name: string }> {
		this.token = '';
		const data = await this.request('/v1/pair', { method: 'POST', body: { code, clientInfo } });
		this.token = data.token;
		return data;
	}
}
