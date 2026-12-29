/**
 * 扩展入口后台运行时：连接本地桥接服务、心跳、任务长轮询、执行 Agent 发来的工具调用。
 *
 * 不显示任何 UI，也不做审批；设置面板只读取状态。
 */
import type { Host } from './host';
import type { ConnectionConfig, ConnectionState, ContextSnapshot, DocsInfo, Health, Task } from './protocol';
import { BridgeClient, BridgeError } from './bridge-client';
import { BUNDLED_API_INDEX } from './bundled-index';
import { browserHint, discover, randomId, sanitizeConnection } from './connection';
import { collectContext } from './context';
import { DocService } from './doc-service';
import { compareEdaVersions, KEY_DOCS_INDEX, parseStoredIndex, storedDocsInfo } from './docs-index';
import { EdaExecutor } from './executor';
import { i18nText } from './i18n';
import { DEFAULT_CONNECTION, HEARTBEAT_MS, LONG_POLL_TIMEOUT_MS, PROTOCOL, TASK_POLL_WAIT_MS } from './protocol';

const KEY = {
	setup: 'hub.setup.done',
	connection: 'hub.connection',
	token: 'hub.token',
};

const RETRY_MS = 3000;

export class BridgeRuntime {
	readonly client: BridgeClient;
	readonly docs: DocService;
	readonly executor: EdaExecutor;

	state: ConnectionState = 'disconnected';
	stateDetail = '';
	setupDone = false;
	config: ConnectionConfig = { ...DEFAULT_CONNECTION };
	health: Health | null = null;
	info: any = null;
	context: ContextSnapshot | null = null;
	docsInfo: DocsInfo | null = null;

	private running = false;
	private connected = false;
	private heartbeatTimer: number | null = null;
	private failures = 0;
	private epoch = 0;
	private docsBuilding = false;

	constructor(readonly host: Host) {
		this.client = new BridgeClient(host, randomId('runtime'), randomId('lease'));
		this.docs = new DocService(host);
		this.executor = new EdaExecutor({
			host,
			client: this.client,
			docs: this.docs,
			onActivity: (task, patch) => this.host.log('info', `任务 ${task.id} ${task.name} → ${patch.status}`, patch.error),
		});
		this.setupDone = !!host.storageGet(KEY.setup);
		this.config = { ...DEFAULT_CONNECTION, ...sanitizeConnection(host.storageGet(KEY.connection)) };
		this.client.token = host.storageGet(KEY.token) || '';
		this.state = this.client.token ? 'disconnected' : 'unconfigured';
	}

	private setState(state: ConnectionState, detail = ''): void {
		this.state = state;
		this.stateDetail = detail;
	}

	private sleep(ms: number): Promise<void> {
		return new Promise((resolve) => {
			this.host.setTimeout(resolve, ms);
		});
	}

	/** 启动后台循环；可重复调用 */
	start(): void {
		if (this.running) {
			return;
		}
		this.running = true;
		void this.autoUpdateDocsIndex();
		void this.loop().catch(error => this.host.log('error', '后台运行时退出', String((error as any)?.message || error)));
	}

	private async loop(): Promise<void> {
		while (this.running) {
			const token = this.host.storageGet(KEY.token) || '';
			if (token !== this.client.token) {
				this.client.token = token;
				this.connected = false;
				this.epoch++;
				this.stopHeartbeat();
			}
			if (!this.client.token) {
				const paired = await this.tryAutoPair();
				if (!paired) {
					await this.sleep(5000);
					continue;
				}
			}
			if (this.connected) {
				await this.sleep(1000);
				continue;
			}
			await this.runConnection();
			if (this.running) {
				await this.sleep(RETRY_MS);
			}
		}
	}

	/** 服务默认开启 autoPair：没配对过时直接换取令牌 */
	private async tryAutoPair(): Promise<boolean> {
		this.config = { ...DEFAULT_CONNECTION, ...sanitizeConnection(this.host.storageGet(KEY.connection)) };
		const found = await discover(this.client, this.config);
		if (!found) {
			this.setState('disconnected', this.client.needsPermission
				? i18nText(this.host, 'ExternalInteractionEnableHint', 'Enable External Interaction in Extension Manager and retry.')
				: i18nText(this.host, 'NoLocalService', 'Local service not found'));
			return false;
		}
		this.client.base = found.base;
		this.health = found.health;
		if (!found.health.autoPair) {
			this.setState('pairing', i18nText(this.host, 'EnterPairingCodeInSettings', 'Enter the pairing code in Settings'));
			return false;
		}
		try {
			const data = await this.client.pair('', {
				name: 'easyeda-gateway',
				clientId: this.client.clientId,
				edaVersion: this.host.eda.sys_Environment?.getEditorCurrentVersion?.() || '',
			});
			await this.host.storageSet(KEY.token, data.token);
			return true;
		}
		catch {
			this.setState('pairing', i18nText(this.host, 'EnterPairingCodeInSettings', 'Enter the pairing code in Settings'));
			return false;
		}
	}

	private async runConnection(): Promise<void> {
		this.config = { ...DEFAULT_CONNECTION, ...sanitizeConnection(this.host.storageGet(KEY.connection)) };
		this.setState('detecting', i18nText(this.host, 'ScanningLocalService', 'Scanning for the local service…'));
		const found = await discover(this.client, this.config);
		if (!found) {
			const hint = await browserHint(this.client, this.host);
			const detail = this.client.needsPermission
				? i18nText(this.host, 'ExternalInteractionDisabled', 'External Interaction is not enabled for this extension')
				: hint || i18nText(this.host, 'NoLocalService', 'Local service not found');
			this.setState('failed', detail);
			return;
		}
		this.client.base = found.base;
		this.health = found.health;
		if (found.port !== this.config.lastPort) {
			this.config.lastPort = found.port;
			await this.host.storageSet(KEY.connection, this.config);
		}
		try {
			const info = await this.client.request('/v1/bridge/info');
			if (info.protocol !== PROTOCOL) {
				throw new BridgeError('VERSION_MISMATCH', i18nText(this.host, 'ProtocolIncompatibleRuntime', `Incompatible protocol (service \${1}, extension \${2}). Export and start the service package again.`, info.protocol, PROTOCOL));
			}
			this.info = info;
			await this.heartbeat();
		}
		catch (error) {
			const code = (error as BridgeError).code;
			if (code === 'UNAUTHORIZED') {
				this.client.token = '';
				await this.host.storageSet(KEY.token, '');
				this.setState('pairing', i18nText(this.host, 'TokenInvalidPairAgain', 'Token expired. Please pair again.'));
				return;
			}
			this.setState('failed', String((error as any)?.message || error));
			return;
		}
		this.connected = true;
		this.failures = 0;
		this.setState('connected', `${this.info?.name || 'Run API Gateway'} v${this.info?.version || ''}`);
		const epoch = ++this.epoch;
		this.startHeartbeat(epoch);
		void this.syncDocs().catch(error => this.host.log('warn', '同步 API 索引失败', String((error as any)?.message || error)));
		await this.taskLoop(epoch);
	}

	private startHeartbeat(epoch: number): void {
		this.stopHeartbeat();
		this.heartbeatTimer = this.host.setInterval(() => {
			if (epoch !== this.epoch) {
				return;
			}
			void this.heartbeat().catch(error => this.onLoopFailure('heartbeat', error, epoch));
		}, HEARTBEAT_MS);
	}

	private stopHeartbeat(): void {
		if (this.heartbeatTimer !== null) {
			this.host.clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	private async heartbeat(): Promise<void> {
		this.context = await collectContext(this.host.eda);
		await this.client.request('/v1/bridge/heartbeat', {
			method: 'POST',
			body: { clientId: this.client.clientId, leaseId: this.client.leaseId, eda: this.context.eda, context: this.context },
		});
	}

	private async taskLoop(epoch: number): Promise<void> {
		while (this.running && this.connected && epoch === this.epoch) {
			try {
				const data = await this.client.request<{ tasks: Task[] }>(`/v1/bridge/tasks?wait=${TASK_POLL_WAIT_MS}&leaseId=${encodeURIComponent(this.client.leaseId)}`, { timeout: LONG_POLL_TIMEOUT_MS });
				for (const task of data.tasks || []) {
					if (!this.running || epoch !== this.epoch) {
						break;
					}
					await this.executor.handle(task);
				}
				this.failures = 0;
			}
			catch (error) {
				await this.onLoopFailure('tasks', error, epoch);
				return;
			}
		}
	}

	private async onLoopFailure(loop: string, error: unknown, epoch: number): Promise<void> {
		if (!this.running || epoch !== this.epoch) {
			return;
		}
		this.connected = false;
		this.epoch++;
		this.stopHeartbeat();
		const code = (error as BridgeError).code || 'UNKNOWN';
		this.host.log('warn', `${loop} 失败`, String((error as any)?.message || error));
		if (code === 'UNAUTHORIZED') {
			this.client.token = '';
			await this.host.storageSet(KEY.token, '');
			this.setState('pairing', i18nText(this.host, 'TokenInvalidPairAgain', 'Token expired. Please pair again.'));
			return;
		}
		if (code === 'CLIENT_BUSY' || code === 'PERMISSION_DENIED') {
			this.setState('failed', code === 'CLIENT_BUSY'
				? i18nText(this.host, 'ClientBusy', 'Another host is consuming tasks')
				: i18nText(this.host, 'ExternalInteractionDisabled', 'External Interaction is not enabled for this extension'));
			return;
		}
		this.failures++;
		this.setState('reconnecting', i18nText(this.host, 'ReconnectAttempt', `Connection lost. Reconnecting (attempt \${1})`, this.failures));
		await this.sleep(Math.min(30000, 1000 * 2 ** Math.min(this.failures, 5)) + Math.random() * 500);
	}

	/**
	 * 启动时检查 API 索引版本：与当前 EDA 版本不一致时（包括 EDA 降级），
	 * 在后台用当前编辑器的 sys_Help 重建索引，不保留比当前 EDA 更新的索引。
	 */
	private async autoUpdateDocsIndex(): Promise<void> {
		if (this.docsBuilding || !this.docs.available) {
			return;
		}
		const current = String(this.host.eda.sys_Environment?.getEditorCurrentVersion?.() || '');
		if (!current) {
			return;
		}
		const stored = parseStoredIndex(this.host.storageGet(KEY_DOCS_INDEX));
		const baseline = stored?.edaVersion || BUNDLED_API_INDEX.edaVersion;
		if (!baseline || compareEdaVersions(current, baseline) === 0) {
			return;
		}
		this.docsBuilding = true;
		try {
			this.host.log('info', `EDA ${current} 与 API 索引 ${baseline} 不一致，开始自动更新索引`);
			const index = await this.docs.buildIndex();
			const payload = {
				edaVersion: index.edaVersion || current,
				updatedAt: Date.now(),
				types: index.types,
			};
			if (!(await this.host.storageSet(KEY_DOCS_INDEX, JSON.stringify(payload)))) {
				this.host.log('warn', '自动更新 API 索引失败：写入扩展数据库失败');
				return;
			}
			this.docsInfo = storedDocsInfo(payload, current);
			this.host.log('info', `API 索引已更新到 EDA ${payload.edaVersion}（${payload.types.length} 个类型）`);
			if (this.connected) {
				try {
					await this.client.request('/v1/docs/get_snapshot', {
						method: 'PUT',
						body: { edaVersion: payload.edaVersion, types: payload.types },
						timeout: 30000,
					});
					this.docsInfo = storedDocsInfo(payload, current, true);
				}
				catch (error) {
					this.host.log('warn', '上传自动更新的 API 索引失败，连接后会重试', String((error as any)?.message || error));
				}
			}
		}
		catch (error) {
			this.host.log('warn', '自动更新 API 索引失败，继续使用现有索引', String((error as any)?.message || error));
		}
		finally {
			this.docsBuilding = false;
			if (this.connected) {
				void this.syncDocs().catch(error => this.host.log('warn', '同步 API 索引失败', String((error as any)?.message || error)));
			}
		}
	}

	/** 已连接时同步索引：用户生成的 > 服务上版本一致的快照 > 打包内置 */
	private async syncDocs(): Promise<void> {
		if (this.docsBuilding || !this.connected) {
			return;
		}
		this.docsBuilding = true;
		try {
			const current = String(this.host.eda.sys_Environment?.getEditorCurrentVersion?.() || '');
			const stored = parseStoredIndex(this.host.storageGet(KEY_DOCS_INDEX));
			const remote = (await this.client.request<{ get_snapshot: { edaVersion: string; createdAt: number; types: number } | null }>('/v1/docs/get_snapshot')).get_snapshot;
			const upload = async (index: { edaVersion: string; types: any[] }) => {
				await this.client.request('/v1/docs/get_snapshot', { method: 'PUT', body: { edaVersion: index.edaVersion, types: index.types }, timeout: 30000 });
			};
			if (stored && stored.edaVersion === current) {
				if (!remote || remote.edaVersion !== stored.edaVersion || remote.types !== stored.types.length || remote.createdAt < stored.updatedAt) {
					await upload(stored);
				}
				this.docsInfo = storedDocsInfo(stored, current);
				return;
			}
			if (remote && remote.edaVersion === current) {
				this.docsInfo = { source: 'bridge', edaVersion: remote.edaVersion, types: remote.types, updatedAt: remote.createdAt, stale: false, uploaded: true };
				return;
			}
			if (stored) {
				if (compareEdaVersions(stored.edaVersion, current) <= 0) {
					await upload(stored);
					this.docsInfo = storedDocsInfo(stored, current);
					return;
				}
				// 不保留 / 不使用比当前 EDA 更新的索引，等待 autoUpdateDocsIndex 重建
				this.host.log('warn', `已保存 API 索引 ${stored.edaVersion} 高于当前 EDA ${current}，不使用`);
			}
			const bundledCompatible = !current || compareEdaVersions(BUNDLED_API_INDEX.edaVersion, current) <= 0;
			if (bundledCompatible && (!remote || remote.edaVersion !== BUNDLED_API_INDEX.edaVersion || remote.types !== BUNDLED_API_INDEX.types.length)) {
				await upload(BUNDLED_API_INDEX);
			}
			this.docsInfo = {
				source: 'bundled',
				edaVersion: BUNDLED_API_INDEX.edaVersion,
				types: BUNDLED_API_INDEX.types.length,
				updatedAt: BUNDLED_API_INDEX.generatedAt ? Date.parse(BUNDLED_API_INDEX.generatedAt) : 0,
				stale: !!current && compareEdaVersions(BUNDLED_API_INDEX.edaVersion, current) !== 0,
				uploaded: bundledCompatible,
			};
		}
		finally {
			this.docsBuilding = false;
		}
	}

	/** 供入口自检 / 设置面板读取 */
	getStatus(): Record<string, unknown> {
		return {
			state: this.state,
			stateDetail: this.stateDetail,
			base: this.client.base,
			hasToken: !!this.client.token,
			protocol: PROTOCOL,
			connected: this.connected,
			health: this.health,
			info: this.info,
			context: this.context,
			docsInfo: this.docsInfo,
		};
	}

	dispose(): void {
		this.running = false;
		this.connected = false;
		this.epoch++;
		this.stopHeartbeat();
		// 通知桥接本窗口已断开（关闭状态面板 / 销毁运行时），避免 20–30s 的幽灵窗口；失败也不影响关闭
		if (this.client.base && this.client.token) {
			void this.client.request('/v1/bridge/disconnect', {
				method: 'POST',
				body: { clientId: this.client.clientId },
				timeout: 1500,
			}).catch(() => {});
		}
	}
}
