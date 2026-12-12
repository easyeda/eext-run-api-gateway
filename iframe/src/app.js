/**
 * 设置面板视图（无框架 IIFE）。
 *
 * 主窗口：一行状态 + 信息 / 设置图标。
 * 设置窗口：连接、MCP 接入配置、诊断。
 * 不包含聊天、会话、审批或权限模式。
 *
 * 依赖：icons.js（ICONS）、core 打包出的全局 AgentBridgeCore。
 * 界面文案根据 EDA 当前语言在中文 / 英文之间切换。
 */
(function () {
	const C = window.AgentBridgeCore;
	if (!C) {
		return;
	}

	const VIEW = window.__BRIDGE_VIEW__
		|| new URLSearchParams(location.search).get('view')
		|| (location.pathname.endsWith('/settings.html') ? 'settings' : '')
		|| 'main';
	const isSettings = VIEW === 'settings';
	const isPermission = VIEW === 'permission';
	const SETTINGS_ID = 'edaAgentBridgeSettings';
	const PERMISSION_ID = 'edaAgentBridgePermission';

	const TEXT = {
		zh: {
			statusConnected: '已连接',
			statusDetecting: '检测中',
			statusUnpaired: '未配对 · 点此配对',
			statusReconnecting: '重连中',
			statusDisconnected: '未连接',
			infoService: '服务地址：{1}',
			infoProject: '工程：{1}',
			infoPage: '图页：{1}',
			infoEda: 'EDA：{1}（{2}）',
			infoClient: '桌面客户端',
			infoBrowser: '在线浏览器版',
			infoSystem: '系统接口：{1}',
			infoAvailable: '可用',
			infoUnavailable: '不可用',
			infoTitle: 'Run API Gateway 信息',
			infoOpen: '连接信息',
			infoFailed: '无法打开信息窗口，详情已写入控制台',
			infoCopyHint: '点击「复制给 Agent」可以复制接入提示词。',
			pairTitle: 'Run API Gateway 配对',
			pairDialogBefore: '输入服务窗口显示的 6 位配对码',
			pairDialogAfter: '',
			close: '关闭',
			openSettings: '打开设置',
			later: '稍后',
			disconnectedTitle: 'Run API Gateway',
			disconnectedHelp: '未检测到本地服务。\n\n1. 在「连接」里导出服务包，解压到长期保留的目录\n2. 打开「接入 Agent」→「让 Agent 自己安装」，把提示词发给 AI\n3. Agent 会自动复制服务、安装技能、启动服务并写入 MCP 配置\n\n只有 Agent 启动失败时，才运行解压目录里的 start-gateway.bat。默认 autoPair=true，不需要配对码。\n如果服务已启动仍连不上，请确认扩展已开启「允许外部交互」权限。',
			settingsTitle: 'Run API Gateway 设置',
			settingsSubtitle: '只做桥接，不托管 Agent',
			settingsTip: '设置',
			refreshStatus: '刷新状态',
			copied: '已复制',
			copyFailed: '复制失败，请手动选择文本',
			tabConn: '连接',
			tabMcp: '接入 Agent',
			tabDiag: '诊断',
			tabLogs: '日志',
			tabInfo: '信息',
			permissionTitle: '需要开启外部交互权限',
			permissionIntro: 'Run API Gateway 需要「允许外部交互」权限才能连接本地服务。',
			permissionStep1: '在“顶部菜单 - 高级 - 扩展管理器”，打开 EDA 的 扩展管理器',
			permissionStep2: '在“已安装”中找到 Run API Gateway，选中后，右侧的“配置” Tab 中勾选「允许外部交互」开关',
			permissionStep3: '回到这里，点「重新检测」',
			permissionRecheck: '重新检测',
			permissionOk: '权限已开启，可以继续了',
			permissionNotYet: '还没有检测到权限，请按步骤开启后再试',
			permissionOpenSettings: '打开设置',
			runInfo: '运行信息',
			runProject: '工程',
			runPage: '图页',
			runEda: 'EDA 版本',
			runMode: '模式',
			runSystem: '系统接口',
			connStatus: '连接状态',
			connState: '状态',
			connService: '服务地址',
			connNotFound: '未检测到（扫描 {1}）',
			connProtocol: '协议',
			connPair: '配对',
			connPairHint: '先启动本地服务，然后把服务窗口里显示的 6 位配对码填进来。',
			connPairPlaceholder: '6 位配对码',
			connPairBtn: '配对',
			connRedetect: '重新检测',
			connExport: '导出服务包',
			connUnpair: '解除配对',
			connNote: '本地服务只监听 127.0.0.1；默认 autoPair=true，不需要配对码。',
			notConnectedTitle: '未检测到本地服务',
			helpStep1: '在「连接」里点「导出服务包」，解压一个目录。',
			helpStep2: '打开「接入 Agent」→「让 Agent 自己安装」，把提示词发给 AI',
			helpStep3: 'Agent 会自动复制服务、安装 easyeda-gateway 技能、启动服务并写入 MCP 配置',
			helpStep4: '只有 Agent 启动失败时，才运行目录里的 start-gateway.bat；默认不需要配对码。',
			mcpNotConnected: '还没有连接到本地服务。可以先用上面的提示词让 Agent 自己安装；接通后这里显示就绪状态，可展开查看 MCP 配置。',
			mcpReadyTitle: '桥接已就绪',
			mcpReadyDesc: '扩展已连接本地服务，Agent 可以直接调用 eda_context 等工具。',
			mcpShowConfig: '查看 MCP 配置',
			mcpPkgDirPlaceholder: '例如 D:\\tools\\easyeda-gateway',
			mcpPkgDirHint: '填入解压后的目录，复制提示词给 Agent；它会按目录里的 AGENT-SETUP.md 完成安装。',
			mcpLoading: '正在读取 MCP 配置…',
			mcpSelfInstall: '让 Agent 自己安装',
			mcpCopyAgent: '复制给 Agent',
			mcpHttp: 'HTTP MCP',
			mcpAddress: '地址',
			mcpToken: '令牌',
			mcpCopyUrl: '复制地址',
			mcpCopyToken: '复制令牌',
			mcpShowToken: '显示令牌',
			mcpHideToken: '隐藏令牌',
			mcpHttpConfig: '通用 HTTP 配置',
			copy: '复制',
			mcpStdio: 'stdio 转发',
			mcpStdioNote: '只支持 stdio 的客户端（如 Claude Desktop）用这个。找不到运行中的服务时，会自动在后台拉起一个。',
			agentPrompt: '请阅读 "{1}/AGENT-SETUP.md"，并按里面的步骤把 Run API Gateway 接入你自己。',
			diagEnv: '环境',
			diagRun: '运行自检',
			diagRunHint: '点「运行自检」查看',
			diagIndex: 'API 索引',
			diagUpdate: '更新索引',
			diagSource: '来源',
			diagEdaVersion: 'EDA 版本',
			diagTypes: '类型数',
			diagState: '状态',
			diagStale: '与当前编辑器版本不一致',
			diagCurrent: '与当前编辑器一致',
			diagBuilding: '正在生成索引：{1}/{2}',
			diagRefresh: '刷新',
			diagLogs: '日志',
			diagLoadLogs: '点击刷新加载日志',
			sourceBundled: '内置',
			sourceStored: '扩展数据库',
			sourceBridge: '本地服务',
			checkEda: 'EDA 版本',
			checkHelp: 'sys_Help 文档接口',
			checkSystem: '系统接口',
			checkBridge: '桥接服务',
			checkNode: 'Node.js',
			checkPort: '监听端口',
			checkDocs: 'API 索引快照',
			pairSuccess: '配对成功',
			enterCode: '请输入 6 位配对码',
			enterServiceCode: '请输入服务窗口显示的配对码',
			unpairConfirm: '解除配对后需要重新输入配对码。',
			unpairTitle: '解除配对',
			unpairBtn: '解除',
			cancel: '取消',
			noConfirm: '当前环境无法弹出确认框，请稍后重试',
			unpaired: '已解除配对',
			zipSaved: '服务包已保存',
			openSettingsFailed: '打开设置失败：{1}。请用顶部菜单 Run API Gateway → 设置... 打开。',
			indexUpdated: 'API 索引已更新',
		},
		en: {
			statusConnected: 'Connected',
			statusDetecting: 'Detecting',
			statusUnpaired: 'Not paired · Click to pair',
			statusReconnecting: 'Reconnecting',
			statusDisconnected: 'Disconnected',
			infoService: 'Service: {1}',
			infoProject: 'Project: {1}',
			infoPage: 'Page: {1}',
			infoEda: 'EDA: {1} ({2})',
			infoClient: 'desktop client',
			infoBrowser: 'browser edition',
			infoSystem: 'System APIs: {1}',
			infoAvailable: 'available',
			infoUnavailable: 'unavailable',
			infoTitle: 'Run API Gateway info',
			infoOpen: 'Connection info',
			infoFailed: 'Could not open the info dialog; details were written to the console',
			infoCopyHint: 'Click "Copy for agent" to copy the setup prompt.',
			pairTitle: 'Run API Gateway pairing',
			pairDialogBefore: 'Enter the 6-digit pairing code shown in the service window',
			pairDialogAfter: '',
			close: 'Close',
			openSettings: 'Open settings',
			later: 'Later',
			disconnectedTitle: 'Run API Gateway',
			disconnectedHelp: 'Local service not found.\n\n1. Export the service package under "Connection" and extract it into a permanent folder\n2. Open "Connect an agent" -> "Let the agent install itself" and send the prompt to your AI\n3. The agent copies the service, installs the skill, starts it, and writes the MCP config\n\nRun start-gateway.bat from the extracted folder only if the agent cannot start it. autoPair=true by default, so no pairing code is needed.\nIf the service is running but EDA cannot connect, enable External Interaction for this extension.',
			settingsTitle: 'Run API Gateway Settings',
			settingsSubtitle: 'Bridge only, no agent hosting',
			settingsTip: 'Settings',
			refreshStatus: 'Refresh status',
			copied: 'Copied',
			copyFailed: 'Copy failed; select the text manually',
			tabConn: 'Connection',
			tabMcp: 'Agent',
			tabDiag: 'Diagnostics',
			tabLogs: 'Logs',
			tabInfo: 'Info',
			permissionTitle: 'External Interaction permission required',
			permissionIntro: 'Run API Gateway needs the External Interaction permission to connect to the local service.',
			permissionStep1: 'In EDA, open "Top Menu - Advanced - Extension Manager".',
			permissionStep2: 'In "Installed", select Run API Gateway, then check "Allow External Interaction" in the "Config" tab on the right.',
			permissionStep3: 'Come back here and click Re-check',
			permissionRecheck: 'Re-check',
			permissionOk: 'Permission enabled. You can continue.',
			permissionNotYet: 'Permission not detected yet. Enable it and try again.',
			permissionOpenSettings: 'Open Settings',
			runInfo: 'Runtime info',
			runProject: 'Project',
			runPage: 'Page',
			runEda: 'EDA version',
			runMode: 'Mode',
			runSystem: 'System APIs',
			connStatus: 'Connection status',
			connState: 'Status',
			connService: 'Service address',
			connNotFound: 'Not found (scanned {1})',
			connProtocol: 'Protocol',
			connPair: 'Pair',
			connPairHint: 'Start the local service, then enter the 6-digit pairing code shown in its window.',
			connPairPlaceholder: '6-digit code',
			connPairBtn: 'Pair',
			connRedetect: 'Detect again',
			connExport: 'Export service package',
			connUnpair: 'Unpair',
			connNote: 'The local service listens on 127.0.0.1 only. autoPair=true by default, so no pairing code is needed.',
			notConnectedTitle: 'Local service not found',
			helpStep1: 'Under "Connection", click "Export service package" and extract it into a permanent folder (e.g. D:\\tools\\easyeda-gateway)',
			helpStep2: 'Open "Connect an agent" -> "Let the agent install itself" and send the prompt to your AI',
			helpStep3: 'The agent copies the service, installs the easyeda-gateway skill, starts it, and writes the MCP config',
			helpStep4: 'Run start-gateway.bat from the folder only if the agent cannot start it; no pairing code is needed by default.',
			mcpNotConnected: 'Not connected to the local service yet. Use the prompt above to let the agent install itself; once connected, this page shows the ready state with a collapsible MCP config.',
			mcpReadyTitle: 'Bridge ready',
			mcpReadyDesc: 'The extension is connected to the local service; the agent can call eda_context and the other tools.',
			mcpShowConfig: 'Show MCP config',
			mcpPkgDirPlaceholder: 'e.g. D:\\tools\\easyeda-gateway',
			mcpPkgDirHint: 'Fill in the extracted folder and copy the prompt; the agent follows AGENT-SETUP.md there.',
			mcpLoading: 'Reading MCP config…',
			mcpSelfInstall: 'Let the agent install itself',
			mcpCopyAgent: 'Copy for agent',
			mcpHttp: 'HTTP MCP',
			mcpAddress: 'URL',
			mcpToken: 'Token',
			mcpCopyUrl: 'Copy URL',
			mcpCopyToken: 'Copy token',
			mcpShowToken: 'Show token',
			mcpHideToken: 'Hide token',
			mcpHttpConfig: 'Generic HTTP config',
			copy: 'Copy',
			mcpStdio: 'stdio relay',
			mcpStdioNote: 'Use this for stdio-only clients (e.g. Claude Desktop). If no service is running, it starts one in the background.',
			agentPrompt: 'Read "{1}/AGENT-SETUP.md" and follow its steps to connect Run API Gateway to yourself.',
			diagEnv: 'Environment',
			diagRun: 'Run checks',
			diagRunHint: 'Click "Run checks"',
			diagIndex: 'API index',
			diagUpdate: 'Update index',
			diagSource: 'Source',
			diagEdaVersion: 'EDA version',
			diagTypes: 'Types',
			diagState: 'State',
			diagStale: 'Different from current editor version',
			diagCurrent: 'Matches current editor',
			diagBuilding: 'Building index: {1}/{2}',
			diagRefresh: 'Refresh',
			diagLogs: 'Logs',
			diagLoadLogs: 'Click refresh to load logs',
			sourceBundled: 'Bundled',
			sourceStored: 'Extension DB',
			sourceBridge: 'Local service',
			checkEda: 'EDA version',
			checkHelp: 'sys_Help API',
			checkSystem: 'System APIs',
			checkBridge: 'Bridge service',
			checkNode: 'Node.js',
			checkPort: 'Listening port',
			checkDocs: 'API index snapshot',
			pairSuccess: 'Paired',
			enterCode: 'Enter the 6-digit code',
			enterServiceCode: 'Enter the pairing code shown in the service window',
			unpairConfirm: 'You will need to enter the pairing code again after unpairing.',
			unpairTitle: 'Unpair',
			unpairBtn: 'Unpair',
			cancel: 'Cancel',
			noConfirm: 'This environment cannot show a confirmation dialog; try again later',
			unpaired: 'Unpaired',
			zipSaved: 'Service package saved',
			openSettingsFailed: 'Could not open settings: {1}. Use the top menu Run API Gateway -> Settings... instead.',
			indexUpdated: 'API index updated',
		},
	};

	const S = {
		tab: 'conn',
		busy: false,
		status: null,
		mcp: null,
		docs: null,
		diag: null,
		logs: '',
		showToken: false,
		pkgDir: '',
		permissionOk: false,
		copies: {},
	};

	let control = null;
	let lang = 'zh';
	let lastSignature = '';

	function t(key, ...args) {
		const table = TEXT[lang] || TEXT.zh;
		const text = table[key] ?? TEXT.zh[key] ?? key;
		return String(text).replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index) - 1] ?? ''));
	}

	function esc(value) {
		return String(value == null ? '' : value).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '\'': '&#39;' })[ch]);
	}

	function ic(name, cls) {
		const body = (window.ICONS || {})[name] || '';
		return `<svg${cls ? ` class="${cls}"` : ''} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
	}

	function $(selector, root) {
		return (root || document).querySelector(selector);
	}

	// 所有界面提示统一走 EDA 的吐司接口；host 尚未就绪时直接尝试 iframe / parent 的 eda。
	function toast(message, type = 'info') {
		if (control?.host?.toast) {
			control.host.toast(message, type);
			return;
		}
		try {
			const eda = window.eda || window.parent?.eda;
			eda?.sys_Message?.showToastMessage?.(message, type);
		}
		catch { /* ignore */ }
	}

	async function copyText(text, label) {
		const message = label || t('copied');
		try {
			await navigator.clipboard.writeText(text);
			toast(message, 'success');
			return;
		}
		catch { /* fallback */ }
		try {
			const area = document.createElement('textarea');
			area.value = text;
			area.style.position = 'fixed';
			area.style.opacity = '0';
			document.body.appendChild(area);
			area.select();
			document.execCommand('copy');
			document.body.removeChild(area);
			toast(message, 'success');
		}
		catch {
			toast(t('copyFailed'), 'error');
		}
	}

	function statusInfo() {
		const state = control?.state || 'disconnected';
		if (state === 'connected') {
			const agent = control?.status?.agent;
			return { text: agent ? `${t('statusConnected')} · ${agent}` : t('statusConnected'), cls: 'ok' };
		}
		if (state === 'detecting') {
			return { text: t('statusDetecting'), cls: 'warn' };
		}
		if (state === 'pairing' || state === 'unconfigured') {
			return { text: t('statusUnpaired'), cls: 'warn' };
		}
		if (state === 'reconnecting') {
			return { text: t('statusReconnecting'), cls: 'warn' };
		}
		return { text: t('statusDisconnected'), cls: 'danger' };
	}

	function infoText() {
		const status = S.status;
		const context = control?.context;
		const consumer = status?.consumer;
		const eda = consumer?.eda || context?.eda || {};
		const isClient = !!(eda.isClient ?? control?.host?.eda?.sys_Environment?.isClient?.());
		return [
			t('infoService', control?.client.base || t('statusDisconnected')),
			t('infoProject', consumer?.project?.name || context?.project?.name || '—'),
			t('infoPage', consumer?.page?.name || context?.page?.name || '—'),
			t('infoEda', eda.version || control?.host?.eda?.sys_Environment?.getEditorCurrentVersion?.() || '—', isClient ? t('infoClient') : t('infoBrowser')),
			t('infoSystem', isClient ? t('infoAvailable') : t('infoUnavailable')),
		].join('\n');
	}

	function showInfo() {
		const text = infoText();
		const eda = control.host.eda;
		if (control.state === 'connected') {
			try {
				eda.sys_MessageBox.showConfirmationMessage(`${text}\n\n${t('infoCopyHint')}`, t('infoTitle'), t('mcpCopyAgent'), t('close'), (ok) => {
					if (ok) {
						void copyAgentPrompt();
					}
				});
				return;
			}
			catch { /* fallback */ }
		}
		try {
			eda.sys_Dialog.showInformationMessage(text, t('infoTitle'));
		}
		catch {
			control.host.log('info', text);
			toast(t('infoFailed'), 'warn');
		}
	}

	async function copyAgentPrompt() {
		await run(async () => {
			const mcp = await control.fetchMcpConfig();
			const cmd = `${mcp.stdio.command} ${mcp.stdio.args.map(arg => /\s/.test(arg) ? `"${arg}"` : arg).join(' ')}`;
			const prompt = t('agentPrompt', mcp.stdio.cwd, cmd, mcp.url, mcp.token);
			await copyText(prompt);
		});
	}

	function promptPair() {
		const eda = control.host.eda;
		if (typeof eda.sys_Dialog?.showInputDialog === 'function') {
			eda.sys_Dialog.showInputDialog(t('pairDialogBefore'), t('pairDialogAfter'), t('pairTitle'), 'text', '', { maxlength: 6, placeholder: t('connPairPlaceholder') }, (value) => {
				const code = String(value || '').trim();
				if (!/^\d{6}$/.test(code)) {
					toast(t('enterCode'), 'warn');
					return;
				}
				void run(async () => {
					await control.pair(code);
					await control.refreshStatus();
					renderMain();
				}, t('pairSuccess'));
			});
			return;
		}
		void openSettingsWindow();
	}

	function showDisconnectedHelp(reason) {
		const text = `${t('disconnectedHelp')}${reason ? `\n\n${reason}` : ''}`;
		const eda = control.host.eda;
		try {
			eda.sys_MessageBox.showConfirmationMessage(text, t('disconnectedTitle'), t('connExport'), t('later'), (ok) => {
				if (ok) {
					void run(() => control.exportServicePackage(), t('zipSaved'));
				}
			});
			return;
		}
		catch { /* fallback */ }
		try {
			eda.sys_Dialog.showInformationMessage(text, t('disconnectedTitle'));
			return;
		}
		catch { /* fallback */ }
		toast(t('disconnectedHelp'), 'warn');
	}

	function requestSettingsViaStorage(tab) {
		const storage = control.host.eda.sys_Storage;
		if (!storage || typeof storage.setExtensionUserConfig !== 'function') {
			return false;
		}
		try {
			storage.setExtensionUserConfig('hub.action.openSettings', { at: Date.now(), tab });
			return true;
		}
		catch {
			return false;
		}
	}

	function openSettingsViaBus(tab) {
		const bus = control.host.eda.sys_MessageBus;
		if (!bus) {
			return false;
		}
		const message = { tab };
		let sent = false;
		try {
			if (typeof bus.push === 'function') {
				bus.push('easyeda-gateway.open-settings', message);
				sent = true;
			}
		}
		catch { /* try public */ }
		try {
			if (typeof bus.pushPublic === 'function') {
				bus.pushPublic('easyeda-gateway.open-settings', message);
				sent = true;
			}
		}
		catch { /* ignore */ }
		return sent;
	}

	async function openSettingsWindow(tab = 'conn', showHelpOnFail = true) {
		// sys_IFrame 打开的是隔离环境，但隔离环境里仍可以打开本扩展注册的 iframe
		try {
			await control.host.storageSet('hub.panel.tab', tab);
		}
		catch { /* ignore */ }
		let open = null;
		try {
			open = control.host.eda.sys_IFrame?.openIFrame;
		}
		catch { /* ignore */ }
		const url = '/iframe/settings.html';
		const options = { title: t('settingsTitle'), maximizeButton: true, minimizeButton: true };
		if (typeof open === 'function') {
			try {
				const opened = await open(url, 440, 640, SETTINGS_ID, options);
				if (opened) {
					return true;
				}
			}
			catch { /* fallback */ }
			try {
				// 有些 EDA 版本不允许同时开两个 iframe：复用主窗口并换成设置页
				const opened = await open(url, 440, 640, 'edaAgentBridgePanel', options);
				if (opened) {
					return true;
				}
			}
			catch { /* fallback */ }
		}
		// 直接打开失败时，再让扩展入口或存储动作帮忙
		if (requestSettingsViaStorage(tab)) {
			return true;
		}
		if (openSettingsViaBus(tab)) {
			return true;
		}
		if (showHelpOnFail) {
			showDisconnectedHelp();
		}
		else {
			toast(t('openSettingsFailed', '—'), 'warn');
		}
		return false;
	}

	/* ------------------------------ 主窗口 ------------------------------ */

	function renderMain() {
		const status = statusInfo();
		document.body.classList.add('compact');
		$('#app').className = 'compact-app';
		$('#app').innerHTML = `<div class="compact-row">
			<button class="compact-status ${status.cls}" data-act="status" title="${esc(t('openSettings'))}">
				<span class="dot"></span><span>${status.text}</span>
			</button>
			<span class="compact-spacer"></span>
			<button class="compact-btn" data-act="info" title="${esc(t('infoOpen'))}">${ic('info')}</button>
			<button class="compact-btn" data-act="settings" title="${esc(t('settingsTip'))}">${ic('sliders')}</button>
		</div>`;
	}

	/* ------------------------------ 权限提示 ------------------------------ */

	function renderPermission() {
		document.body.classList.add('settings');
		const app = $('#app');
		app.className = 'settings-app';
		app.innerHTML = `<div class="settings-shell">
			<header class="s-head"><div class="s-brand">${ic('shield')}<div><b>Run API Gateway</b><small>${t('permissionTitle')}</small></div></div></header>
			<main class="s-body"><section class="sec"><div class="card help-card">
				<div class="card-title">${ic('alert')}${t('permissionTitle')}</div>
				<p class="sub">${t('permissionIntro')}</p>
				<ol class="steps">
					<li>${t('permissionStep1')}</li>
					<li>${t('permissionStep2')}</li>
					<li>${t('permissionStep3')}</li>
				</ol>
				<div class="note ${S.permissionOk ? 'info' : 'warn'}">${ic(S.permissionOk ? 'check' : 'alert')}<div>${S.permissionOk ? t('permissionOk') : t('permissionNotYet')}</div></div>
				<div class="btn-row" style="margin-top:10px">
					<button class="btn primary" data-act="check-permission">${ic('refresh')}${t('permissionRecheck')}</button>
					<button class="btn" data-act="permission-settings">${ic('sliders')}${t('permissionOpenSettings')}</button>
				</div>
			</div></section></main>
		</div>`;
	}

	/* ------------------------------ 设置窗口 ------------------------------ */

	function statusPill() {
		const status = statusInfo();
		return `<span class="pill ${status.cls}"><span class="dot"></span>${status.text}</span>`;
	}

	function settingsHeader() {
		return `<header class="s-head">
			<div class="s-brand">${ic('server')}<div><b>Run API Gateway</b><small>${t('settingsSubtitle')}</small></div></div>
			<div class="s-head-right">${statusPill()}<button class="icon-btn" data-act="refresh-status" title="${esc(t('refreshStatus'))}">${ic('refresh')}</button></div>
		</header>`;
	}

	function settingsTabs() {
		const tabs = [
			['conn', t('tabConn'), 'link'],
			['mcp', t('tabMcp'), 'terminal'],
			['diag', t('tabDiag'), 'activity'],
			['logs', t('tabLogs'), 'activity'],
			['info', t('tabInfo'), 'info'],
		];
		return `<nav class="s-tabs">${tabs.map(([id, label, icon]) => `<button class="${S.tab === id ? 'on' : ''}" data-act="tab" data-tab="${id}">${ic(icon)}${esc(label)}</button>`).join('')}</nav>`;
	}

	function renderSettings() {
		document.body.classList.add('settings');
		const app = $('#app');
		app.className = 'settings-app';
		app.innerHTML = `<div class="settings-shell">
			${settingsHeader()}
			${settingsTabs()}
			<main class="s-body" id="s-body">${tabHtml()}</main>
		</div>`;
	}

	function tabHtml() {
		if (S.tab === 'mcp') {
			return mcpHtml();
		}
		if (S.tab === 'diag') {
			return diagHtml();
		}
		if (S.tab === 'logs') {
			return logsHtml();
		}
		if (S.tab === 'info') {
			return infoHtml();
		}
		return connHtml();
	}

	function connHtml() {
		const connected = control.state === 'connected';
		const base = control.client.base || '';
		const pairing = !connected && control.health?.autoPair === false;
		const needHelp = !connected && control.state !== 'pairing' && control.state !== 'detecting';
		const helpCard = needHelp
			? `<div class="card help-card">
				<div class="card-title">${ic('alert')}${t('notConnectedTitle')}</div>
				<ol class="steps">
					<li>${t('helpStep1')}</li>
					<li>${t('helpStep2')}</li>
					<li>${t('helpStep3')}</li>
				</ol>
				<div class="note info">${ic('info')}<div>${t('helpStep4')}</div></div>
				<div class="btn-row" style="margin-top:10px"><button class="btn primary" data-act="export-zip">${ic('download')}${t('connExport')}</button><button class="btn" data-act="go-mcp">${ic('sparkle')}${t('tabMcp')}</button></div>
			</div>`
			: '';
		return `<section class="sec">
			${helpCard}
			<div class="card">
				<div class="card-title">${ic('link')}${t('connStatus')}</div>
				<div class="kv">
					<dt>${t('connState')}</dt><dd>${esc(control.stateDetail || statusInfo().text)}</dd>
					<dt>${t('connService')}</dt><dd>${base ? esc(base) : esc(t('connNotFound', control.scannedPorts()))}</dd>
					<dt>${t('connProtocol')}</dt><dd>${esc(control.info?.protocol ?? '—')}</dd>
				</div>
			</div>
			${pairing
		? `<div class="card">
				<div class="card-title">${ic('key')}${t('connPair')}</div>
				<p class="sub">${t('connPairHint')}</p>
				<div class="row">
					<input id="pairCode" class="input" inputmode="numeric" maxlength="6" placeholder="${esc(t('connPairPlaceholder'))}" />
					<button class="btn primary" data-act="pair">${t('connPairBtn')}</button>
				</div>
			</div>`
		: ''}
			<div class="btn-row">
				<button class="btn" data-act="connect">${ic('refresh')}${t('connRedetect')}</button>
				<button class="btn" data-act="export-zip">${ic('download')}${t('connExport')}</button>
				${connected ? `<button class="btn danger" data-act="unpair">${ic('x')}${t('connUnpair')}</button>` : ''}
			</div>
			<div class="note info">${ic('info')}<div>${esc(t('connNote'))}</div></div>
		</section>`;
	}

	function installPrompt(dir) {
		const folder = String(dir || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
		return t('agentPrompt', folder);
	}

	function mcpHtml() {
		if (!control.client.token || !control.client.base) {
			const prompt = installPrompt(S.pkgDir || '<服务包目录>');
			S.copies = { prompt };
			return `<section class="sec">
				<div class="card">
					<div class="card-title">${ic('sparkle')}${t('mcpSelfInstall')}</div>
					<p class="sub">${esc(t('mcpPkgDirHint'))}</p>
					<div class="row" style="margin-top:10px">
						<input id="pkgDir" class="input" placeholder="${esc(t('mcpPkgDirPlaceholder'))}" value="${esc(S.pkgDir)}" />
					</div>
					<pre class="code" id="pkgPrompt" style="margin-top:10px">${esc(prompt)}</pre>
					<div class="btn-row" style="margin-top:10px;justify-content:flex-end"><button class="btn sm primary" data-act="copy" data-key="prompt">${ic('copy')}${t('mcpCopyAgent')}</button></div>
				</div>
				<div class="note warn">${ic('alert')}<div>${esc(t('mcpNotConnected'))}</div></div>
			</section>`;
		}
		if (!S.mcp) {
			return `<section class="sec"><div class="empty-mini">${t('mcpLoading')}</div></section>`;
		}
		const url = S.mcp.url;
		const token = S.mcp.token;
		const stdio = S.mcp.stdio;
		const httpJson = JSON.stringify({ mcpServers: { 'easyeda-gateway': { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
		const stdioJson = JSON.stringify({ mcpServers: { 'easyeda-gateway': { command: stdio.command, args: stdio.args, cwd: stdio.cwd } } }, null, 2);
		S.copies = { url, token, http: httpJson, stdio: stdioJson };
		return `<section class="sec">
			<div class="card">
				<div class="card-title">${ic('check')}${t('mcpReadyTitle')}</div>
				<p class="sub">${esc(t('mcpReadyDesc'))}</p>
			</div>
			<details class="more">
				<summary>${ic('sliders')}${t('mcpShowConfig')}</summary>
				<div class="card">
					<div class="card-title">${ic('terminal')}${t('mcpHttp')}</div>
					<div class="kv"><dt>${t('mcpAddress')}</dt><dd>${esc(url)}</dd><dt>${t('mcpToken')}</dt><dd>${S.showToken ? esc(token) : '••••••••••••••••'}</dd></div>
					<div class="btn-row" style="margin-top:8px">
						<button class="btn sm" data-act="copy" data-key="url">${ic('copy')}${t('mcpCopyUrl')}</button>
						<button class="btn sm" data-act="copy" data-key="token">${ic('key')}${t('mcpCopyToken')}</button>
						<button class="btn sm ghost" data-act="toggle-token">${S.showToken ? t('mcpHideToken') : t('mcpShowToken')}</button>
					</div>
				</div>
				<div class="card">
					<div class="card-title">${ic('link')}${t('mcpHttpConfig')}<span class="spacer"></span><button class="btn sm" data-act="copy" data-key="http">${ic('copy')}${t('copy')}</button></div>
					<pre class="code">${esc(httpJson)}</pre>
				</div>
				<div class="card">
					<div class="card-title">${ic('terminal')}${t('mcpStdio')}<span class="spacer"></span><button class="btn sm" data-act="copy" data-key="stdio">${ic('copy')}${t('copy')}</button></div>
					<pre class="code">${esc(stdioJson)}</pre>
					<div class="note info" style="margin-top:8px">${ic('info')}<div>${esc(t('mcpStdioNote'))}</div></div>
				</div>
			</details>
		</section>`;
	}

	function checkLabel(check) {
		const map = {
			eda: 'checkEda',
			help: 'checkHelp',
			system: 'checkSystem',
			bridge: 'checkBridge',
			node: 'checkNode',
			port: 'checkPort',
			docs: 'checkDocs',
		};
		return map[check.id] ? t(map[check.id]) : check.name;
	}

	function sourceLabel(source) {
		if (source === 'bundled') {
			return t('sourceBundled');
		}
		if (source === 'stored') {
			return t('sourceStored');
		}
		return t('sourceBridge');
	}

	function diagHtml() {
		const docs = S.docs;
		const checks = S.diag || [];
		return `<section class="sec">
			<div class="card">
				<div class="card-title">${ic('activity')}${t('diagEnv')}<span class="spacer"></span><button class="btn sm" data-act="run-diag">${ic('play')}${t('diagRun')}</button></div>
				${checks.length ? `<div class="check-list">${checks.map(check => `<div class="check ${check.ok ? 'ok' : 'bad'}"><span>${check.ok ? ic('check') : ic('x')}</span><div><b>${esc(checkLabel(check))}</b><small>${esc(check.detail)}</small></div></div>`).join('')}</div>` : `<div class="empty-mini">${t('diagRunHint')}</div>`}
			</div>
			<div class="card">
				<div class="card-title">${ic('book')}${t('diagIndex')}<span class="spacer"></span><button class="btn sm" data-act="update-index">${ic('refresh')}${t('diagUpdate')}</button></div>
				<div class="kv">
					<dt>${t('diagSource')}</dt><dd>${docs ? esc(sourceLabel(docs.source)) : '—'}</dd>
					<dt>${t('diagEdaVersion')}</dt><dd>${docs ? esc(docs.edaVersion || '—') : '—'}</dd>
					<dt>${t('diagTypes')}</dt><dd>${docs ? esc(docs.types) : '—'}</dd>
					<dt>${t('diagState')}</dt><dd>${docs ? (docs.stale ? t('diagStale') : t('diagCurrent')) : '—'}</dd>
				</div>
				${control.docsProgress ? `<div class="note info" style="margin-top:8px">${ic('refresh')}<div>${esc(t('diagBuilding', control.docsProgress.done, control.docsProgress.total || '…'))}</div></div>` : ''}
			</div>
		</section>`;
	}

	function logsHtml() {
		return `<section class="logs-page">
			<div class="logs-head"><span>${ic('activity')}${t('diagLogs')}</span><button class="btn sm ghost" data-act="load-logs">${ic('refresh')}${t('diagRefresh')}</button></div>
			<pre class="log log-full">${esc(S.logs || t('diagLoadLogs'))}</pre>
		</section>`;
	}

	function infoHtml() {
		const status = S.status;
		const consumer = status?.consumer;
		const context = control.context;
		const eda = consumer?.eda || context?.eda || {};
		const isClient = !!(eda.isClient ?? control.host.eda.sys_Environment?.isClient?.());
		const project = consumer?.project?.name || context?.project?.name || '—';
		const page = consumer?.page?.name || context?.page?.name || '—';
		const version = eda.version || control.host.eda.sys_Environment?.getEditorCurrentVersion?.() || '—';
		return `<section class="sec">
			<div class="card">
				<div class="card-title">${ic('info')}${t('runInfo')}</div>
				<div class="kv">
					<dt>${t('connService')}</dt><dd>${esc(control.client.base || '—')}</dd>
					<dt>${t('runProject')}</dt><dd>${esc(project)}</dd>
					<dt>${t('runPage')}</dt><dd>${esc(page)}</dd>
					<dt>${t('runEda')}</dt><dd>${esc(version)}</dd>
					<dt>${t('runMode')}</dt><dd>${esc(isClient ? t('infoClient') : t('infoBrowser'))}</dd>
					<dt>${t('runSystem')}</dt><dd>${esc(isClient ? t('infoAvailable') : t('infoUnavailable'))}</dd>
				</div>
			</div>
			<div class="btn-row"><button class="btn" data-act="refresh-status">${ic('refresh')}${t('refreshStatus')}</button></div>
		</section>`;
	}

	/* ------------------------------ 行为 ------------------------------ */

	async function run(fn, successMessage) {
		if (S.busy) {
			return;
		}
		S.busy = true;
		try {
			await fn();
			if (successMessage) {
				toast(successMessage, 'success');
			}
		}
		catch (error) {
			toast(String(error?.message || error), 'error');
		}
		finally {
			S.busy = false;
		}
	}

	async function loadTab(tab) {
		S.tab = tab;
		renderSettings();
		if (tab === 'mcp' && control.client.token && control.client.base) {
			await run(async () => {
				S.mcp = await control.fetchMcpConfig();
				renderSettings();
			});
			return;
		}
		if (tab === 'diag') {
			await run(async () => {
				S.docs = await control.loadDocsInfo();
				renderSettings();
			});
		}
		if (tab === 'logs') {
			await run(async () => {
				S.logs = (await control.loadLogs(300)).join('\n');
				renderSettings();
			});
			return;
		}
		if (tab === 'info') {
			await run(async () => {
				await control.refreshStatus();
				await control.refreshContext().catch(() => null);
				renderSettings();
			});
		}
	}

	async function handleAction(element) {
		const act = element.dataset.act;
		if (act === 'check-permission') {
			const ok = await control.checkExternalPermission().catch(() => false);
			S.permissionOk = ok;
			renderPermission();
			toast(ok ? t('permissionOk') : t('permissionNotYet'), ok ? 'success' : 'warn');
			if (ok) {
				// 权限已开启：打开设置，并关闭仍在显示的权限提示窗口
				const opened = await openSettingsWindow('conn', false);
				if (opened) {
					try {
						await control.host.eda.sys_IFrame?.closeIFrame?.(PERMISSION_ID);
					}
					catch { /* ignore */ }
				}
			}
			return;
		}
		if (act === 'permission-settings') {
			void openSettingsWindow('conn');
			return;
		}
		if (act === 'settings') {
			void openSettingsWindow('conn');
			return;
		}
		if (act === 'status') {
			const state = control.state;
			if (state === 'pairing') {
				promptPair();
			}
			else if (state === 'connected' || state === 'detecting' || state === 'reconnecting') {
				const opened = await openSettingsWindow('info', false);
				if (!opened) {
					showInfo();
				}
			}
			else {
				const opened = await openSettingsWindow('conn', false);
				if (!opened) {
					showDisconnectedHelp();
				}
			}
			return;
		}
		if (act === 'info') {
			const opened = await openSettingsWindow('info', false);
			if (!opened) {
				showInfo();
			}
			return;
		}
		if (act === 'tab') {
			await loadTab(element.dataset.tab || 'conn');
			return;
		}
		if (act === 'refresh-status') {
			await run(async () => {
				await control.refreshStatus();
				S.docs = await control.loadDocsInfo().catch(() => S.docs);
				renderSettings();
			});
			return;
		}
		if (act === 'connect') {
			await run(async () => {
				const connected = await control.connect();
				if (!connected && control.state === 'pairing') {
					toast(t('enterServiceCode'), 'info');
				}
				renderSettings();
			});
			return;
		}
		if (act === 'pair') {
			const code = String($('#pairCode')?.value || '').trim();
			if (!/^\d{6}$/.test(code)) {
				toast(t('enterCode'), 'warn');
				return;
			}
			await run(async () => {
				await control.pair(code);
				await control.refreshStatus();
				S.docs = await control.loadDocsInfo().catch(() => null);
				renderSettings();
			}, t('pairSuccess'));
			return;
		}
		if (act === 'unpair') {
			let confirmed = false;
			try {
				confirmed = await new Promise((resolve) => {
					control.host.eda.sys_MessageBox.showConfirmationMessage(t('unpairConfirm'), t('unpairTitle'), t('unpairBtn'), t('cancel'), resolve);
				});
			}
			catch {
				toast(t('noConfirm'), 'warn');
				return;
			}
			if (!confirmed) {
				return;
			}
			await run(async () => {
				await control.unpair();
				renderSettings();
			}, t('unpaired'));
			return;
		}
		if (act === 'export-zip') {
			await run(() => control.exportServicePackage(), t('zipSaved'));
			return;
		}
		if (act === 'go-mcp') {
			S.tab = 'mcp';
			renderSettings();
			return;
		}
		if (act === 'copy') {
			const value = S.copies[element.dataset.key];
			if (value) {
				await copyText(value);
			}
			return;
		}
		if (act === 'toggle-token') {
			S.showToken = !S.showToken;
			renderSettings();
			return;
		}
		if (act === 'run-diag') {
			await run(async () => {
				S.diag = await control.runDiagnostics();
				renderSettings();
			});
			return;
		}
		if (act === 'update-index') {
			await run(async () => {
				S.docs = await control.updateDocsIndex();
				renderSettings();
			}, t('indexUpdated'));
			return;
		}
		if (act === 'load-logs') {
			await run(async () => {
				S.logs = (await control.loadLogs(300)).join('\n');
				renderSettings();
			});
		}
	}

	document.addEventListener('click', (event) => {
		const element = event.target.closest('[data-act]');
		if (!element) {
			return;
		}
		event.preventDefault();
		void handleAction(element);
	});

	document.addEventListener('keydown', (event) => {
		if (event.key === 'Enter' && event.target?.id === 'pairCode') {
			const button = $('[data-act="pair"]');
			if (button) {
				void handleAction(button);
			}
		}
	});

	document.addEventListener('input', (event) => {
		if (event.target?.id !== 'pkgDir' || !control) {
			return;
		}
		S.pkgDir = String(event.target.value || '').trim();
		void control.host.storageSet('hub.mcp.pkgDir', S.pkgDir);
		const prompt = installPrompt(S.pkgDir || '<服务包目录>');
		S.copies.prompt = prompt;
		const pre = document.getElementById('pkgPrompt');
		if (pre) {
			pre.textContent = prompt;
		}
	});

	/* ------------------------------ 启动 ------------------------------ */

	function mainSignature() {
		return [control.state, control.stateDetail, control.client.base, control.status?.agent, S.status?.consumer?.project?.name, S.status?.consumer?.page?.name].join('|');
	}

	async function detectLanguage() {
		try {
			const code = await control.host.eda.sys_I18n?.getCurrentLanguage?.();
			const value = String(code || globalThis.navigator?.language || '');
			lang = value.toLowerCase().startsWith('zh') ? 'zh' : 'en';
		}
		catch {
			lang = String(globalThis.navigator?.language || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
		}
	}

	async function init() {
		control = new C.BridgeControl(C.createIframeHost());
		window.__bridge = control;
		try {
			document.documentElement.dataset.theme = await control.host.theme();
		}
		catch { /* ignore */ }
		await detectLanguage();

		if (isPermission) {
			S.permissionOk = await control.checkExternalPermission().catch(() => false);
			renderPermission();
			return;
		}

		if (isSettings) {
			try {
				S.pkgDir = String(control.host.storageGet('hub.mcp.pkgDir') || '');
				const preferred = control.host.storageGet('hub.panel.tab');
				if (['conn', 'mcp', 'diag', 'logs', 'info'].includes(preferred)) {
					S.tab = preferred;
				}
				void control.host.storageSet('hub.panel.tab', '');
			}
			catch { /* ignore */ }
			renderSettings();
			await run(async () => {
				await control.connect();
				await control.refreshStatus();
				await control.refreshContext().catch(() => null);
				S.docs = await control.loadDocsInfo().catch(() => null);
			});
			renderSettings();
			let lastState = control.state;
			window.setInterval(async () => {
				if (!control || !isSettings) {
					return;
				}
				try {
					if (control.state === 'connected') {
						await control.refreshStatus();
					}
					else if (control.state === 'failed' || control.state === 'disconnected') {
						await control.connect();
					}
				}
				catch { /* ignore */ }
				if (control.state !== lastState) {
					lastState = control.state;
					renderSettings();
					return;
				}
				const pill = $('.s-head-right .pill');
				if (pill) {
					pill.outerHTML = statusPill();
				}
			}, 3000);
			return;
		}

		renderMain();
		await run(async () => {
			await control.connect();
			await control.refreshStatus();
			await control.refreshContext().catch(() => null);
		});
		lastSignature = mainSignature();
		renderMain();
		window.setInterval(async () => {
			if (!control || isSettings) {
				return;
			}
			try {
				if (control.state === 'connected') {
					await control.refreshStatus();
				}
				else {
					await control.connect();
				}
			}
			catch { /* ignore */ }
			const signature = mainSignature();
			if (signature !== lastSignature) {
				lastSignature = signature;
				renderMain();
			}
		}, 3000);
	}

	void init();
})();
