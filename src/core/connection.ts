/**
 * 连接辅助：服务发现、连接配置校验、浏览器版提示。
 * runtime（扩展入口）与 control（设置面板）共用。
 */
import type { BridgeClient } from './bridge-client';
import type { Host } from './host';
import type { ConnectionConfig, Health } from './protocol';
import { i18nText } from './i18n';

/** 仅在非 lceda.cn 站点显示自定义域名。 */
export function customEdaOrigin(origin: string): string {
	try {
		const site = new URL(origin);
		if (/^https?:$/.test(site.protocol) && !/(?:^|\.)lceda\.cn$/i.test(site.hostname.replace(/\.$/, ''))) {
			return site.origin;
		}
	}
	catch { /* 无有效站点时保持隐藏 */ }
	return '';
}

export function randomId(prefix: string): string {
	return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}

export function sanitizeConnection(value: any): Partial<ConnectionConfig> {
	if (!value || typeof value !== 'object' || Array.isArray(value)) {
		return {};
	}
	const out: Partial<ConnectionConfig> = {};
	if (value.mode === 'auto' || value.mode === 'manual') {
		out.mode = value.mode;
	}
	if (typeof value.host === 'string' && value.host) {
		out.host = value.host;
	}
	if (Number.isFinite(Number(value.port))) {
		out.port = Number(value.port);
	}
	if (Array.isArray(value.portRange) && value.portRange.length === 2 && value.portRange.every((item: any) => Number.isFinite(Number(item)))) {
		out.portRange = [Number(value.portRange[0]), Number(value.portRange[1])];
	}
	if (Number.isFinite(Number(value.lastPort))) {
		out.lastPort = Number(value.lastPort);
	}
	return out;
}

export function scannedPorts(config: ConnectionConfig): string {
	if (config.mode === 'manual') {
		return `${config.host}:${config.port}`;
	}
	return `${config.host}:${config.portRange[0]}–${config.portRange[1]}`;
}

/** 扫描本地服务：手动地址 / 记忆端口优先，其余端口并行 */
export async function discover(client: BridgeClient, config: ConnectionConfig): Promise<{ base: string; port: number; health: Health } | null> {
	client.needsPermission = false;
	const candidates: string[] = [];
	if (config.mode === 'manual') {
		if (config.port) {
			candidates.push(`http://${config.host}:${config.port}`);
		}
	}
	else {
		const [low, high] = config.portRange;
		if (config.lastPort) {
			candidates.push(`http://${config.host}:${config.lastPort}`);
		}
		for (let port = low; port <= high; port++) {
			const base = `http://${config.host}:${port}`;
			if (!candidates.includes(base)) {
				candidates.push(base);
			}
		}
	}
	const check = async (base: string) => {
		const health = await client.health(base, 1500);
		return health ? { base, port: health.port, health } : null;
	};
	const first = candidates.length ? await check(candidates[0]) : null;
	if (first || client.needsPermission) {
		return first;
	}
	const rest = await Promise.all(candidates.slice(1).map(check));
	const found = rest.find(Boolean) || null;
	if (!found && !client.needsPermission) {
		await client.checkExternalPermission();
	}
	return found;
}

/** 是否运行在浏览器版（桌面客户端返回 false） */
export async function isBrowserRuntime(host: Host): Promise<boolean> {
	try {
		return !(await host.eda.sys_Environment.isClient());
	}
	catch {
		return false;
	}
}

/** 浏览器版的「本地网络访问」权限状态（Chrome / Edge 等；其他浏览器返回 unknown） */
export async function localNetworkState(): Promise<'granted' | 'prompt' | 'denied' | 'unknown'> {
	try {
		const nav = (globalThis as any).navigator;
		const status = await nav?.permissions?.query({ name: 'local-network-access' });
		const state = status?.state;
		return state === 'granted' || state === 'prompt' || state === 'denied' ? state : 'unknown';
	}
	catch {
		return 'unknown';
	}
}

/** 浏览器版连不上本机服务时的提示（桌面客户端返回空串） */
export async function browserHint(client: BridgeClient, host: Host): Promise<string> {
	if (client.needsPermission || !(await isBrowserRuntime(host))) {
		return '';
	}
	const state = await localNetworkState();
	return state === 'denied'
		? i18nText(host, 'BrowserLocalNetworkBlocked', 'This site is blocked from accessing the local network. Click the icon on the left of the address bar, open Permissions → Local network access, choose Allow, then retry.')
		: i18nText(host, 'BrowserLocalNetworkPrompt', 'Browser version: if the browser asks whether to allow local network access, click "Allow".');
}
