/**
 * 扩展入口：启动后台桥接运行时、顶部菜单、打开状态小窗 / 设置页。
 *
 * 任务执行在扩展入口常驻（BridgeRuntime），不依赖设置面板是否打开。
 */
import extensionConfig from '../extension.json' with { type: 'json' };
import { BridgeClient } from './core/bridge-client';
import { createEntryHost } from './core/host';
import { BridgeRuntime } from './core/runtime';

const PANEL_ID = 'edaAgentBridgePanel';
const SETTINGS_ID = 'edaAgentBridgeSettings';
const PERMISSION_ID = 'edaAgentBridgePermission';
const SETTINGS_TOPIC = 'easyeda-gateway.open-settings';
const KEY_ACTION = 'hub.action.openSettings';
const KEY_PANEL_TAB = 'hub.panel.tab';

let runtime: BridgeRuntime | null = null;
let settingsSubscribed = false;
let actionWatcherStarted = false;
let lastSettingsRequest = 0;
let lastActionAt = 0;
const windowKinds = new Map<string, 'panel' | 'settings'>();

/** 关闭所有面板后断开连接；再次点菜单时重新创建运行时 */
function stopRuntime(): void {
	try {
		runtime?.dispose();
	}
	catch { /* ignore */ }
	runtime = null;
}

function onWindowButton(id: string, button: 'close' | 'minimize' | 'maximize'): void {
	if (button !== 'close') {
		return;
	}
	const kind = windowKinds.get(id);
	if (!kind) {
		return;
	}
	windowKinds.delete(id);
	// 只有关闭桥接状态面板才断开；设置页关闭不影响连接
	if (kind !== 'panel') {
		return;
	}
	stopRuntime();
	try {
		eda.sys_Message.showToastMessage(text('AgentBridgeStopped'));
	}
	catch { /* ignore */ }
}

function actionValue(value: any): any {
	if (typeof value === 'string') {
		try {
			return JSON.parse(value);
		}
		catch {
			return value;
		}
	}
	return value;
}

function actionAt(value: any): number {
	const data = actionValue(value);
	if (data && typeof data === 'object') {
		return Number(data.at) || 0;
	}
	return Number(data) || 0;
}

function actionTab(value: any): string {
	const data = actionValue(value);
	return data && typeof data === 'object' && typeof data.tab === 'string' ? data.tab : 'conn';
}

function requestOpenSettings(tab?: string): void {
	const now = Date.now();
	if (now - lastSettingsRequest < 500) {
		return;
	}
	lastSettingsRequest = now;
	if (tab) {
		void eda.sys_Storage.setExtensionUserConfig(KEY_PANEL_TAB, tab);
	}
	void openSettings();
}

function subscribeSettings(): void {
	if (settingsSubscribed) {
		return;
	}
	try {
		eda.sys_MessageBus.subscribe(SETTINGS_TOPIC, (message: any) => requestOpenSettings(actionTab(message)));
	}
	catch { /* private bus unavailable */ }
	try {
		eda.sys_MessageBus.subscribePublic(SETTINGS_TOPIC, (message: any) => requestOpenSettings(actionTab(message)));
	}
	catch { /* public bus unavailable */ }
	settingsSubscribed = true;
}

/** 面板 iframe 不能可靠地调用 openIFrame，用扩展存储做一次动作信号 */
function startActionWatcher(): void {
	if (actionWatcherStarted) {
		return;
	}
	try {
		lastActionAt = actionAt(eda.sys_Storage.getExtensionUserConfig(KEY_ACTION));
		const tick = () => {
			try {
				const value = eda.sys_Storage.getExtensionUserConfig(KEY_ACTION);
				const at = actionAt(value);
				if (at > lastActionAt) {
					lastActionAt = at;
					requestOpenSettings(actionTab(value));
				}
			}
			catch { /* ignore */ }
		};
		if (typeof eda.sys_Timer?.setIntervalTimer === 'function') {
			eda.sys_Timer.setIntervalTimer('easyeda-gateway-actions', 700, tick);
		}
		else {
			globalThis.setInterval(tick, 700);
		}
		actionWatcherStarted = true;
	}
	catch { /* ignore */ }
}

function text(tag: string): string {
	try {
		return eda.sys_I18n.text(tag);
	}
	catch {
		return tag;
	}
}

function ensureRuntime(): BridgeRuntime | null {
	if (runtime) {
		return runtime;
	}
	try {
		runtime = new BridgeRuntime(createEntryHost(eda));
		runtime.start();
		return runtime;
	}
	catch (error) {
		console.error('[easyeda-gateway] runtime start failed', error);
		return null;
	}
}

/**
 * 启动完成时只注册菜单/设置消息，不自动连接；首次点菜单时再启动运行时。
 */
export function activate(status?: 'onStartupFinished', _arg?: string): void {
	if (status !== 'onStartupFinished') {
		return;
	}
	try {
		subscribeSettings();
		startActionWatcher();
	}
	catch (error) {
		console.error('[easyeda-gateway] activate failed', error);
	}
}

async function hasExternalPermission(instance: BridgeRuntime | null): Promise<boolean> {
	try {
		const client = instance?.client || new BridgeClient(createEntryHost(eda), 'permission-check', 'permission-check');
		return await client.probeExternalPermission();
	}
	catch {
		return true;
	}
}

async function openPermissionHelp(): Promise<boolean> {
	try {
		const opened = await eda.sys_IFrame.openIFrame('/iframe/permission.html', 440, 520, PERMISSION_ID, {
			title: text('AgentBridgePermission'),
			maximizeButton: false,
			minimizeButton: true,
		});
		if (opened) {
			return true;
		}
	}
	catch { /* fallback below */ }
	try {
		eda.sys_Dialog.showInformationMessage(text('AgentBridgePermissionDetail'), text('AgentBridgePermission'));
		return false;
	}
	catch { /* fallback below */ }
	try {
		eda.sys_MessageBox.showConfirmationMessage(
			text('AgentBridgePermissionDetail'),
			text('AgentBridgePermission'),
			text('OpenSettings'),
			text('Later'),
			(mainButtonClicked) => {
				if (mainButtonClicked) {
					void openSettingsPage();
				}
			},
		);
	}
	catch { /* ignore */ }
	return false;
}

/**
 * 打开桥接入口：未配对时直接打开带引导的设置页；已配对时打开状态小窗。
 */
export async function openPanel(intent?: string): Promise<boolean> {
	if (intent === 'settings') {
		return openSettings();
	}
	subscribeSettings();
	startActionWatcher();
	if (!(await hasExternalPermission(runtime))) {
		return openPermissionHelp();
	}
	const instance = ensureRuntime();
	if (!instance?.client.token) {
		// 第一次使用：不要只给一个「未连接」状态，直接打开带步骤的引导页
		try {
			await eda.sys_Storage.setExtensionUserConfig(KEY_PANEL_TAB, 'conn');
		}
		catch { /* ignore */ }
		return openSettingsPage();
	}
	const ok = await eda.sys_IFrame.openIFrame('/iframe/index.html', 240, 56, PANEL_ID, {
		title: text('AgentBridgeStatusTitle'),
		maximizeButton: false,
		minimizeButton: true,
		minimizeStyle: 'constricted',
		buttonCallbackFn: button => onWindowButton(PANEL_ID, button),
		onBeforeCloseCallFn: () => {
			onWindowButton(PANEL_ID, 'close');
			return true;
		},
	});
	if (ok) {
		windowKinds.set(PANEL_ID, 'panel');
	}
	return ok;
}

/** 打开设置页（配对、MCP 配置、诊断） */
export async function openSettings(): Promise<boolean> {
	subscribeSettings();
	startActionWatcher();
	if (!(await hasExternalPermission(runtime))) {
		return openPermissionHelp();
	}
	void ensureRuntime();
	return await openSettingsPage();
}

async function closePermissionHelp(): Promise<void> {
	try {
		await eda.sys_IFrame.closeIFrame(PERMISSION_ID);
	}
	catch { /* permission window is not open or already closed */ }
}

async function openSettingsPage(): Promise<boolean> {
	// 权限已开启后打开设置时，顺手关掉仍在显示的权限提示窗口
	await closePermissionHelp();
	subscribeSettings();
	startActionWatcher();
	const ok = await eda.sys_IFrame.openIFrame('/iframe/settings.html', 440, 640, SETTINGS_ID, {
		title: text('AgentBridgeSettings'),
		maximizeButton: true,
		minimizeButton: true,
		minimizeStyle: 'constricted',
		buttonCallbackFn: button => onWindowButton(SETTINGS_ID, button),
		onBeforeCloseCallFn: () => {
			onWindowButton(SETTINGS_ID, 'close');
			return true;
		},
	});
	if (ok) {
		windowKinds.set(SETTINGS_ID, 'settings');
		return true;
	}
	// 有些 EDA 版本不允许同时开两个 iframe：复用主窗口并换成设置页
	const reused = await eda.sys_IFrame.openIFrame('/iframe/settings.html', 440, 640, PANEL_ID, {
		title: text('AgentBridgeSettings'),
		maximizeButton: true,
		minimizeButton: true,
		minimizeStyle: 'constricted',
		buttonCallbackFn: button => onWindowButton(PANEL_ID, button),
		onBeforeCloseCallFn: () => {
			onWindowButton(PANEL_ID, 'close');
			return true;
		},
	});
	if (reused) {
		windowKinds.set(PANEL_ID, 'settings');
	}
	return reused;
}

export function about(): void {
	eda.sys_Dialog.showInformationMessage(
		eda.sys_I18n.text('EasyEDA extension SDK v', undefined, undefined, extensionConfig.version),
		eda.sys_I18n.text('About'),
	);
}

/** 自检：供 CLI `invoke` 或其它扩展调用 */
export function selftest(): Record<string, unknown> {
	const instance = ensureRuntime();
	return {
		version: extensionConfig.version,
		eda: eda.sys_Environment.getEditorCurrentVersion(),
		isClient: eda.sys_Environment.isClient(),
		hasHelp: typeof eda.sys_Help?.help === 'function',
		hasStorage: typeof eda.sys_Storage?.getExtensionUserConfig === 'function',
		hasToken: !!instance?.client.token,
		runtime: instance?.getStatus() || null,
	};
}

export function deactivate(): void {
	windowKinds.clear();
	stopRuntime();
}
