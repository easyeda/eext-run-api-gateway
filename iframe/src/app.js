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

	// 文案统一维护在 locales/zh-Hans.json 与 locales/en.json，构建时注入 iframe。
	const TEXT = window.__BRIDGE_LOCALES__ || { zh: {}, en: {} };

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
		const table = TEXT[lang] || TEXT.en || TEXT.zh || {};
		// 当前语言缺失时统一回退英文，避免英文界面出现中文。
		const text = table[key] ?? TEXT.en?.[key] ?? key;
		return String(text).replace(/\$\{(\d+)\}/g, (_, index) => String(args[Number(index) - 1] ?? ''));
	}

	// 服务端错误码 → 本地文案；没有映射时回退到 error.message。
	const ERROR_TEXT = {
		PAIR_CODE_INVALID: 'pairCodeInvalid',
		PAIR_CODE_REQUIRED: 'pairCodeRequired',
		RATE_LIMITED: 'rateLimited',
		UNAUTHORIZED: 'unauthorizedPair',
		EDA_NOT_CONNECTED: 'edaNotConnected',
		CLIENT_BUSY: 'clientBusy',
	};

	function errorText(error) {
		const key = ERROR_TEXT[String(error?.code || '')];
		return key ? t(key) : String(error?.message || error);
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
			return { text: t('statusConnected'), cls: 'ok' };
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
			t('infoProject', context?.project?.name || consumer?.project?.name || '—'),
			t('infoPage', context?.page?.name || consumer?.page?.name || '—'),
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

	function serviceDirText(dir) {
		return String(dir || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
	}

	function cliCardHtml(dir) {
		const folder = serviceDirText(dir);
		const prompt = t('mcpCliPrompt', folder);
		const commands = t('mcpCliCommands', folder);
		return `<div class="card">
			<div class="card-title">${ic('terminal')}${t('mcpCli')}<span class="spacer"></span><button class="btn sm" data-act="copy" data-key="cliPrompt">${ic('copy')}${t('mcpCliCopyPrompt')}</button></div>
			<p class="sub">${esc(t('mcpCliNote'))}</p>
			<pre class="code" id="cliPrompt" style="margin-top:10px">${esc(prompt)}</pre>
			<div class="card-title" style="margin-top:12px">${t('mcpCliCommandsTitle')}<span class="spacer"></span><button class="btn sm" data-act="copy" data-key="cliCommands">${ic('copy')}${t('copy')}</button></div>
			<pre class="code" id="cliCommands">${esc(commands)}</pre>
		</div>`;
	}

	function mcpHtml() {
		if (!control.client.token || !control.client.base) {
			const folder = serviceDirText(S.pkgDir || t('pkgDirFallback'));
			const prompt = installPrompt(S.pkgDir || t('pkgDirFallback'));
			S.copies = { prompt, cliPrompt: t('mcpCliPrompt', folder), cliCommands: t('mcpCliCommands', folder) };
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
				${cliCardHtml(S.pkgDir || t('pkgDirFallback'))}
				<div class="note warn">${ic('alert')}<div>${esc(t('mcpNotConnected'))}</div></div>
			</section>`;
		}
		if (!S.mcp) {
			return `<section class="sec"><div class="empty-mini">${t('mcpLoading')}</div></section>`;
		}
		const url = S.mcp.url;
		const token = S.mcp.token;
		const stdio = S.mcp.stdio;
		const cliDir = S.mcp.cli?.cwd || stdio.cwd || S.pkgDir || t('pkgDirFallback');
		const cliFolder = serviceDirText(cliDir);
		const httpJson = JSON.stringify({ mcpServers: { 'easyeda-gateway': { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
		const stdioJson = JSON.stringify({ mcpServers: { 'easyeda-gateway': { command: stdio.command, args: stdio.args, cwd: stdio.cwd } } }, null, 2);
		S.copies = { url, token, http: httpJson, stdio: stdioJson, cliPrompt: t('mcpCliPrompt', cliFolder), cliCommands: t('mcpCliCommands', cliFolder) };
		return `<section class="sec">
			<div class="card">
				<div class="card-title">${ic('check')}${t('mcpReadyTitle')}</div>
				<p class="sub">${esc(t('mcpReadyDesc'))}</p>
			</div>
			${cliCardHtml(cliDir)}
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

	function windowsHtml() {
		const windows = (S.status?.windows || []).filter(w => w && (w.online || w.busy));
		if (!windows.length) {
			return '';
		}
		const localUuid = control.context?.project?.uuid || '';
		const rows = windows.map((w) => {
			const isLocal = !!localUuid && !!w.project?.uuid && w.project.uuid === localUuid;
			const projectName = w.project?.name || '—';
			const title = [projectName, w.page?.name || '', isLocal ? `【${t('runWindowCurrent')}】` : ''].filter(Boolean).join(' · ');
			const meta = [w.clientId, w.edaVersion ? `EDA ${w.edaVersion}` : '', w.busy ? t('runWindowBusy') : ''].filter(Boolean).join(' · ');
			return `<div class="check ${w.online ? 'ok' : 'bad'}"><span>${ic(w.online ? 'check' : 'x')}</span><div><b>${esc(title)}</b><small>${esc(meta)}</small></div></div>`;
		}).join('');
		const hint = windows.length > 1 ? `<div class="note info" style="margin-top:8px">${ic('info')}<div>${esc(t('runWindowsHint'))}</div></div>` : '';
		return `<div class="card">
				<div class="card-title">${ic('layers')}${t('runWindows')}<span class="spacer"></span><span class="pill">${windows.length}</span></div>
				<div class="check-list">${rows}</div>
				${hint}
			</div>`;
	}

	function infoHtml() {
		const status = S.status;
		const consumer = status?.consumer;
		const context = control.context;
		const eda = context?.eda || consumer?.eda || {};
		const isClient = !!(eda.isClient ?? control.host.eda.sys_Environment?.isClient?.());
		const project = context?.project?.name || consumer?.project?.name || '—';
		const page = context?.page?.name || consumer?.page?.name || '—';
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
			${windowsHtml()}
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
			toast(errorText(error), 'error');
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
		const folder = serviceDirText(S.pkgDir || t('pkgDirFallback'));
		const prompt = installPrompt(S.pkgDir || t('pkgDirFallback'));
		S.copies.prompt = prompt;
		S.copies.cliPrompt = t('mcpCliPrompt', folder);
		S.copies.cliCommands = t('mcpCliCommands', folder);
		const pre = document.getElementById('pkgPrompt');
		if (pre) {
			pre.textContent = prompt;
		}
		const cliPre = document.getElementById('cliPrompt');
		if (cliPre) {
			cliPre.textContent = S.copies.cliPrompt;
		}
		const cliCommandsPre = document.getElementById('cliCommands');
		if (cliCommandsPre) {
			cliCommandsPre.textContent = S.copies.cliCommands;
		}
	});

	/* ------------------------------ 启动 ------------------------------ */

	function mainSignature() {
		const windows = (S.status?.windows || []).filter(w => w && w.online).map(w => `${w.clientId}:${w.project?.name || ''}:${w.page?.name || ''}`).join(',');
		const project = control.context?.project?.name || S.status?.consumer?.project?.name || '';
		const page = control.context?.page?.name || S.status?.consumer?.page?.name || '';
		return [control.state, control.stateDetail, control.client.base, project, page, windows].join('|');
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

	/**
	 * EDA 4.1 会把 ESC 交给最上层 display: flex 的弹窗，本扩展的非模态窗口打开时（无论折叠或展开）
	 * 画布因此收不到 ESC。改用 grid 布局让出 ESC，并关闭标题栏的「ESC 关闭窗口」。
	 */
	function releaseHostEscape() {
		const root = window.frameElement?.closest('[data-render="react"][mask="false"]');
		if (!root) {
			return;
		}
		const release = () => {
			// 隐藏状态（display: none）保持不变
			if (getComputedStyle(root).display === 'flex') {
				root.style.display = 'grid';
			}
			root.setAttribute('esc', 'false');
		};
		// showIFrame 会重新写回 display: flex
		const observer = new MutationObserver(release);
		const start = () => {
			release();
			observer.observe(root, { attributes: true, attributeFilter: ['style'] });
		};
		// 宿主的拖拽处理按 flex 查找当前窗口，仅在 mousedown 派发期间恢复
		const onMouseDown = () => {
			observer.disconnect();
			if (root.style.display === 'grid') {
				root.style.display = 'flex';
			}
			window.setTimeout(start, 0);
		};
		root.addEventListener('mousedown', onMouseDown, true);
		// 窗口关闭后宿主会复用同一个根节点
		window.addEventListener('pagehide', () => {
			observer.disconnect();
			root.removeEventListener('mousedown', onMouseDown, true);
		}, { once: true });
		start();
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

	try {
		releaseHostEscape();
	}
	catch { /* 跨域或非 EDA 宿主 */ }
	void init();
})();
