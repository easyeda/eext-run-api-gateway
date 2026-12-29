/**
 * 设置面板的控制客户端：配对、连接状态、MCP 配置、活动、导出、日志、诊断、索引。
 *
 * 不消费任务（任务由扩展入口的 BridgeRuntime 执行），所以面板关闭不影响 Agent。
 */
import type { DocType } from './doc-service';
import type { Host } from './host';
import type { ActivityEntry, ConnectionConfig, ConnectionState, ContextSnapshot, DocsInfo, Health, McpConfig, RuntimeStatus } from './protocol';
import JSZip from 'jszip';
import { SERVICE_ZIP } from './assets';
import { BridgeClient, BridgeError } from './bridge-client';
import { BUNDLED_API_INDEX } from './bundled-index';
import { browserHint, discover, randomId, sanitizeConnection } from './connection';
import { collectContext } from './context';
import { DocService } from './doc-service';
import { KEY_DOCS_INDEX, parseStoredIndex, storedDocsInfo } from './docs-index';
import { i18nText } from './i18n';
import { DEFAULT_CONNECTION, PROTOCOL } from './protocol';

const KEY = {
	setup: 'hub.setup.done',
	connection: 'hub.connection',
	token: 'hub.token',
};

export class BridgeControl {
	readonly client: BridgeClient;
	readonly docs: DocService;

	state: ConnectionState = 'disconnected';
	stateDetail = '';
	setupDone = false;
	config: ConnectionConfig = { ...DEFAULT_CONNECTION };
	health: Health | null = null;
	info: any = null;
	status: RuntimeStatus | null = null;
	context: ContextSnapshot | null = null;
	docsInfo: DocsInfo | null = null;
	docsProgress: { done: number; total: number } | null = null;

	constructor(readonly host: Host) {
		this.client = new BridgeClient(host, randomId('panel'), randomId('lease'));
		this.docs = new DocService(host);
		this.setupDone = !!host.storageGet(KEY.setup);
		this.config = { ...DEFAULT_CONNECTION, ...sanitizeConnection(host.storageGet(KEY.connection)) };
		this.client.token = host.storageGet(KEY.token) || '';
		this.state = this.setupDone ? 'disconnected' : 'unconfigured';
	}

	scannedPorts(): string {
		if (this.config.mode === 'manual') {
			return `${this.config.host}:${this.config.port}`;
		}
		return `${this.config.host}:${this.config.portRange[0]}–${this.config.portRange[1]}`;
	}

	async completeSetup(): Promise<void> {
		this.setupDone = true;
		await this.host.storageSet(KEY.setup, true);
		if (this.state === 'unconfigured') {
			this.state = 'disconnected';
		}
	}

	async saveConnectionConfig(patch: Partial<ConnectionConfig>): Promise<void> {
		this.config = { ...this.config, ...patch };
		await this.host.storageSet(KEY.connection, this.config);
	}

	/** 检测服务；有令牌就直接连上，没有就进入配对 */
	async connect(): Promise<boolean> {
		if (this.state === 'detecting' || this.state === 'connected') {
			return this.state === 'connected';
		}
		this.state = 'detecting';
		this.stateDetail = i18nText(this.host, 'ScanningLocalService', 'Scanning for the local service…');
		const found = await discover(this.client, this.config);
		if (!found) {
			this.health = null;
			this.client.base = '';
			const hint = await browserHint(this.client, this.host);
			this.state = 'failed';
			this.stateDetail = this.client.needsPermission
				? i18nText(this.host, 'ExternalInteractionDisabled', 'External Interaction is not enabled for this extension')
				: hint || i18nText(this.host, 'NoLocalAgentService', 'No local agent service found');
			return false;
		}
		this.client.base = found.base;
		this.health = found.health;
		if (found.port !== this.config.lastPort) {
			await this.saveConnectionConfig({ lastPort: found.port });
		}
		if (this.client.token) {
			try {
				await this.checkProtocol();
				const status = await this.refreshStatus();
				if (!status) {
					return false;
				}
				this.state = 'connected';
				this.stateDetail = `${found.health.version} · ${found.health.port}`;
				return true;
			}
			catch (error) {
				if ((error as BridgeError).code !== 'UNAUTHORIZED') {
					this.state = 'failed';
					this.stateDetail = String((error as any)?.message || error);
					return false;
				}
				this.client.token = '';
				await this.host.storageSet(KEY.token, '');
			}
		}
		// 服务默认开启 autoPair：不输入配对码也能直接接入
		if (found.health.autoPair) {
			try {
				const data = await this.client.pair('', {
					name: 'easyeda-gateway',
					clientId: this.client.clientId,
					edaVersion: this.host.eda.sys_Environment.getEditorCurrentVersion(),
				});
				await this.host.storageSet(KEY.token, data.token);
				await this.checkProtocol();
				const status = await this.refreshStatus();
				if (status) {
					this.state = 'connected';
					this.stateDetail = `${found.health.version} · ${found.health.port}`;
					return true;
				}
			}
			catch { /* fall back to code pairing */ }
		}
		this.state = 'pairing';
		this.stateDetail = i18nText(this.host, 'EnterPairingCode', 'Enter the 6-digit pairing code shown in the service window');
		return false;
	}

	private async checkProtocol(): Promise<void> {
		const info = await this.client.request('/v1/bridge/info');
		if (info.protocol !== PROTOCOL) {
			throw new BridgeError('VERSION_MISMATCH', i18nText(this.host, 'ProtocolIncompatible', `Incompatible protocol (service \${1}, settings \${2}). Export and start the service package again.`, info.protocol, PROTOCOL));
		}
		this.info = info;
	}

	async pair(code: string): Promise<void> {
		if (this.state === 'connected') {
			return;
		}
		if (!this.client.base || this.state !== 'pairing') {
			const connected = await this.connect();
			if (!this.client.base) {
				const scanned = this.scannedPorts();
				throw new Error(this.client.needsPermission
					? i18nText(this.host, 'ExternalInteractionEnableHint', 'External Interaction is not enabled. Open Extension Manager, enable it for Run API Gateway, and retry.')
					: i18nText(this.host, 'NoLocalServiceScanned', `Local service not found (scanned \${1}). Start the service window first.`, scanned));
			}
			if (connected) {
				return;
			}
		}
		const data = await this.client.pair(code, {
			name: 'easyeda-gateway',
			clientId: this.client.clientId,
			edaVersion: this.host.eda.sys_Environment.getEditorCurrentVersion(),
		});
		await this.host.storageSet(KEY.token, data.token);
		await this.checkProtocol();
		const status = await this.refreshStatus();
		if (!status) {
			throw new Error(this.stateDetail || i18nText(this.host, 'PairReadStatusFailed', 'Failed to read the service status after pairing'));
		}
		this.state = 'connected';
		this.stateDetail = `${this.health?.version || ''} · ${this.health?.port || ''}`;
	}

	async unpair(): Promise<void> {
		this.client.token = '';
		await this.host.storageSet(KEY.token, '');
		this.state = 'disconnected';
		this.stateDetail = i18nText(this.host, 'Unpaired', 'Unpaired');
	}

	async refreshStatus(): Promise<RuntimeStatus | null> {
		if (!this.client.token || !this.client.base) {
			return null;
		}
		try {
			this.status = await this.client.request<RuntimeStatus>('/v1/status');
			this.state = 'connected';
			return this.status;
		}
		catch (error) {
			if ((error as BridgeError).code === 'UNAUTHORIZED') {
				this.client.token = '';
				await this.host.storageSet(KEY.token, '');
				this.state = 'pairing';
				this.stateDetail = i18nText(this.host, 'TokenInvalidPairAgain', 'Token expired. Please pair again.');
			}
			else {
				this.state = 'disconnected';
				this.stateDetail = String((error as any)?.message || error);
			}
			return null;
		}
	}

	async refreshContext(): Promise<ContextSnapshot> {
		this.context = await collectContext(this.host.eda);
		return this.context;
	}

	async fetchMcpConfig(): Promise<McpConfig> {
		return await this.client.request<McpConfig>('/v1/mcp/config');
	}

	async fetchActivity(limit = 50): Promise<ActivityEntry[]> {
		const data = await this.client.request<{ activity: ActivityEntry[] }>(`/v1/activity?limit=${limit}`);
		return data.activity || [];
	}

	async loadLogs(tail = 200): Promise<string[]> {
		const data = await this.client.request<{ lines: string[] }>(`/v1/logs?tail=${tail}`);
		return data.lines || [];
	}

	async runDiagnostics(): Promise<Array<{ id: string; name: string; ok: boolean; detail: string }>> {
		const checks: Array<{ id: string; name: string; ok: boolean; detail: string }> = [];
		const version = this.host.eda.sys_Environment.getEditorCurrentVersion();
		const isClient = !!this.host.eda.sys_Environment.isClient?.();
		checks.push({ id: 'eda', name: 'EDA 版本', ok: true, detail: `${version} · ${isClient ? '客户端' : '浏览器'}` });
		checks.push({ id: 'help', name: 'sys_Help 文档接口', ok: this.docs.available, detail: this.docs.available ? '可用' : '当前版本不可用，Agent 将无法查询 API 文档' });
		checks.push({ id: 'system', name: '系统接口', ok: isClient, detail: isClient ? '桌面客户端可用' : '浏览器版不可用（sys_* 等）' });
		if (this.client.token && this.client.base) {
			try {
				const remote = await this.client.request<{ checks: any[] }>('/v1/diagnostics/run', { method: 'POST' });
				for (const check of remote.checks || []) {
					checks.push(check);
				}
			}
			catch (error) {
				checks.push({ id: 'bridge', name: '桥接服务自检', ok: false, detail: String((error as any)?.message || error) });
			}
		}
		else {
			checks.push({ id: 'bridge', name: '桥接服务', ok: false, detail: '尚未连接' });
		}
		return checks;
	}

	private normalizeSite(site: string): string {
		try {
			const input = site.trim();
			const url = new URL(input.includes('://') ? input : `https://${input}`);
			if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash || url.hostname.includes('*')) {
				throw new Error('invalid origin');
			}
			return url.origin;
		}
		catch {
			throw new Error(i18nText(this.host, 'CustomSiteInvalid', 'Enter an exact EDA site such as https://eda.example.com without a path or wildcard.'));
		}
	}

	getTrustedSite(current: string): string {
		return current ? String(this.host.storageGet(`hub.trustedSite.${current}`) || '') : '';
	}

	async setTrustedSite(current: string, value: string): Promise<string> {
		const site = value.trim() ? this.normalizeSite(value) : '';
		if (!await this.host.storageSet(`hub.trustedSite.${current}`, site)) {
			throw new Error(i18nText(this.host, 'SiteSaveFailed', 'Could not save the address. Please retry.'));
		}
		return site;
	}

	/** 导出完整服务包 zip（用户自选保存路径；包内含启动脚本） */
	async exportServicePackage(site = ''): Promise<void> {
		let bytes = SERVICE_ZIP;
		if (site.trim()) {
			const origin = this.normalizeSite(site);
			const zip = await JSZip.loadAsync(SERVICE_ZIP);
			const config = JSON.parse(await zip.file('config.json')!.async('string'));
			config.edaOrigin = origin;
			zip.file('config.json', JSON.stringify(config, null, 2));
			bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' });
		}
		await this.host.saveFile(new File([bytes as unknown as BlobPart], 'easyeda-gateway.zip', { type: 'application/zip' }), 'easyeda-gateway.zip');
	}

	/* ------------------------------ 文档索引 ------------------------------ */

	private async uploadDocsIndex(index: { edaVersion: string; types: DocType[] }): Promise<void> {
		await this.client.request('/v1/docs/get_snapshot', { method: 'PUT', body: { edaVersion: index.edaVersion, types: index.types }, timeout: 30000 });
	}

	async loadDocsInfo(): Promise<DocsInfo | null> {
		const current = String(this.host.eda.sys_Environment?.getEditorCurrentVersion?.() || '');
		const stored = parseStoredIndex(this.host.storageGet(KEY_DOCS_INDEX));
		let remote: { edaVersion: string; createdAt: number; types: number } | null = null;
		if (this.state === 'connected' && this.client.token) {
			try {
				remote = (await this.client.request<{ get_snapshot: { edaVersion: string; createdAt: number; types: number } | null }>('/v1/docs/get_snapshot')).get_snapshot;
			}
			catch { /* ignore */ }
		}
		if (stored && stored.edaVersion === current) {
			this.docsInfo = storedDocsInfo(stored, current, !!remote && remote.edaVersion === current && remote.types === stored.types.length);
			return this.docsInfo;
		}
		if (remote && remote.edaVersion === current) {
			this.docsInfo = { source: 'bridge', edaVersion: remote.edaVersion, types: remote.types, updatedAt: remote.createdAt, stale: false, uploaded: true };
			return this.docsInfo;
		}
		if (stored) {
			this.docsInfo = storedDocsInfo(stored, current);
			return this.docsInfo;
		}
		this.docsInfo = {
			source: 'bundled',
			edaVersion: BUNDLED_API_INDEX.edaVersion,
			types: BUNDLED_API_INDEX.types.length,
			updatedAt: BUNDLED_API_INDEX.generatedAt ? Date.parse(BUNDLED_API_INDEX.generatedAt) : 0,
			stale: !!current && BUNDLED_API_INDEX.edaVersion !== current,
			uploaded: !!remote,
		};
		return this.docsInfo;
	}

	/** 用户点「更新 API 索引」：读取当前编辑器的 sys_Help 生成索引 → 存入扩展数据库 */
	async updateDocsIndex(): Promise<DocsInfo> {
		if (!this.docs.available) {
			throw new Error(i18nText(this.host, 'IndexUnsupported', 'This editor version does not support sys_Help, so the API index cannot be generated'));
		}
		this.docsProgress = { done: 0, total: 0 };
		try {
			const index = await this.docs.buildIndex((done, total) => {
				this.docsProgress = { done, total };
			});
			const payload = { edaVersion: index.edaVersion, updatedAt: Date.now(), types: index.types };
			const saved = await this.host.storageSet(KEY_DOCS_INDEX, JSON.stringify(payload));
			if (!saved) {
				throw new Error(i18nText(this.host, 'StorageWriteFailed', 'Failed to write to the extension database'));
			}
			let uploaded = false;
			if (this.state === 'connected') {
				try {
					await this.uploadDocsIndex(payload);
					uploaded = true;
				}
				catch (error) {
					this.host.log('warn', '上传 API 索引失败，连接本地服务后会重试', String((error as any)?.message || error));
				}
			}
			this.docsInfo = storedDocsInfo(payload, String(this.host.eda.sys_Environment?.getEditorCurrentVersion?.() || ''), uploaded);
			return this.docsInfo;
		}
		finally {
			this.docsProgress = null;
		}
	}

	async selfTest(): Promise<Record<string, unknown>> {
		return {
			state: this.state,
			stateDetail: this.stateDetail,
			base: this.client.base,
			hasToken: !!this.client.token,
			needsPermission: this.client.needsPermission,
			help: this.docs.available,
			eda: this.host.eda.sys_Environment.getEditorCurrentVersion(),
			host: this.host.kind,
			status: this.status,
		};
	}
}
