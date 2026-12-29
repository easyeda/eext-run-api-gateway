#!/usr/bin/env node
/**
 * EDA Run API Gateway —— 本地桥接服务（单文件、零依赖，Node >= 20）
 *
 * 作用：把本机 AI Agent（CLI / GUI）通过 MCP 接到嘉立创EDA专业版的扩展运行时。
 *   Agent ──MCP(Streamable HTTP 或 stdio 转发)──► bridge.mjs ──长轮询──► EDA 扩展入口
 * Agent 调用 eda_* 工具时，请求进入任务队列，由扩展入口在自己的 eda 运行时内执行并回传结果。
 *
 * 权限：桥接不做审批、不做风险分级；是否允许写操作由 Agent 客户端自己控制。
 *
 * 安全：只监听 127.0.0.1；除 /v1/health、/v1/pair 外都需要 Bearer 令牌；
 *       校验 Host 头防 DNS 重绑定；配对码 6 位、10 分钟轮换、失败限流；
 *       浏览器版跨域回显任意 http(s) 来源；未信任来源（公网自定义域名）必须输入配对码，
 *       不能免配对码自动接入。
 *
 * 用法：
 *   node bridge.mjs [--port N] [--host 127.0.0.1]
 *   node bridge.mjs --mcp-stdio        # 作为 stdio MCP 服务运行（由外部 Agent 启动），内部转发到主进程
 *   node bridge.mjs status             # CLI 模式：查看服务与 EDA 连接状态
 *   node bridge.mjs tools              # CLI 模式：列出可用工具
 *   node bridge.mjs call <tool> [--args '<json>' | --args-file <path>]
 *   node bridge.mjs --help | --version
 */
import { Buffer } from 'node:buffer';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ */
/* 常量与目录                                                           */
/* ------------------------------------------------------------------ */

const SERVICE = 'easyeda-gateway';
const VERSION = '1.0.0';
const PROTOCOL = 1;
const OFFLINE_MS = 30000; // 心跳与挂起中的长轮询在 30s 内都无活动即视为离线
const WINDOW_QUEUE_GRACE_MS = 30000; // 绑定窗口在线但既不在轮询也无在途任务时的排队宽限
const CLIENT_PRUNE_MS = 10 * 60 * 1000; // 长期离线且无在途任务的客户端记录清理阈值
const PAIR_ROTATE_MS = 10 * 60 * 1000;
const PAIR_FAIL_PER_MIN = 5;
const PAIR_FAIL_GLOBAL = 20;
const PAIR_LOCK_MS = 15 * 60 * 1000;
const MAX_BODY = 32 * 1024 * 1024;

const PKG_DIR = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = process.env.EASYEDA_GATEWAY_HOME
	|| (process.platform === 'win32'
		? path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'easyeda-gateway')
		: path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'easyeda-gateway'));
const DIRS = {
	app: APP_DIR,
	logs: path.join(APP_DIR, 'logs'),
	blobs: path.join(APP_DIR, 'blobs'),
	docs: path.join(APP_DIR, 'docs'),
	tmp: path.join(APP_DIR, 'tmp'),
};
for (const dir of Object.values(DIRS)) {
	fs.mkdirSync(dir, { recursive: true });
}

/* ------------------------------------------------------------------ */
/* 小工具                                                               */
/* ------------------------------------------------------------------ */

const now = () => Date.now();
const uid = (prefix = '') => prefix + crypto.randomBytes(8).toString('hex');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safe(fn) {
	try {
		return fn();
	}
	catch { return undefined; }
}

function mask(text) {
	return String(text)
		.replace(/(Bearer\s+)[\w.-]+/gi, '$1***')
		.replace(/("(?:token|authorization)"\s*:\s*")[^"]+/gi, '$1***')
		.replace(/\b([a-f0-9]{6})[a-f0-9]{20,}\b/gi, '$1…');
}

function atomicWrite(file, content) {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, content);
	fs.renameSync(tmp, file);
}

/* ------------------------------------------------------------------ */
/* 客户端名称                                                           */
/* ------------------------------------------------------------------ */

/** 客户端名做目录名：只允许字母数字和 . _ -，避免路径穿越 */
function safeClientName(name) {
	const value = String(name || '').trim();
	return /^[\w.-]{1,64}$/.test(value) ? value : 'external';
}

function readJsonFile(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	}
	catch {
		return fallback;
	}
}

function deepMerge(target, source) {
	if (!source || typeof source !== 'object') {
		return target;
	}
	for (const [key, value] of Object.entries(source)) {
		if (value && typeof value === 'object' && !Array.isArray(value) && target[key] && typeof target[key] === 'object' && !Array.isArray(target[key])) {
			deepMerge(target[key], value);
		}
		else {
			target[key] = value;
		}
	}
	return target;
}

class HttpError extends Error {
	constructor(status, code, message, extra) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra || null;
	}
}

/* ------------------------------------------------------------------ */
/* 日志                                                                 */
/* ------------------------------------------------------------------ */

let logStream = null;
const LOG_FILE = path.join(DIRS.logs, `bridge-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}.log`);
try {
	logStream = fs.createWriteStream(LOG_FILE, { flags: 'a' });
}
catch {
	logStream = null;
}
const DEBUG = !!process.env.EASYEDA_GATEWAY_DEBUG;

function log(level, message, extra) {
	const line = `${new Date().toISOString()} [${level}] ${mask(message)}${extra === undefined ? '' : ` ${mask(typeof extra === 'string' ? extra : JSON.stringify(extra))}`}`;
	if (level !== 'debug' || DEBUG) {
		console.log(line);
	}
	try {
		logStream?.write(`${line}\n`);
	}
	catch { /* ignore */ }
}

/* ------------------------------------------------------------------ */
/* 配置                                                                 */
/* ------------------------------------------------------------------ */

const DEFAULT_CONFIG = {
	host: '127.0.0.1',
	port: 0, // 0 = 在 portRange 内自动选择
	portRange: [49800, 49809],
	portStrict: false,
	allowRemote: false,
	// 默认允许扩展自动接入，不需要手输配对码；设为 false 则恢复 6 位配对码
	autoPair: true,
	// UA 里识别 Agent 产品名的名单（小写子串匹配）；用户配置后整表替换默认值，
	// 识别结果只用于日志，不参与权限判断，也不在面板上展示
	agentNames: ['trae', 'workbuddy', 'codex', 'claude', 'cursor', 'windsurf', 'qwen', 'gemini'],
	timeouts: { execMs: 60000, taskMaxMs: 600000 },
	cors: [
		'https://client',
		'https://pro.lceda.cn',
		'https://pro.easyeda.com',
		'https://lceda.cn',
		'https://easyeda.com',
		'https://www.lceda.cn',
		'https://www.easyeda.com',
		'https://oshwhub.com',
		'https://pro.oshwhub.com',
	],
	// 浏览器版可能部署在上述域名的其他子域上：允许任意 https 子域（仍需令牌或配对码）
	corsSuffixes: ['lceda.cn', 'easyeda.com', 'oshwhub.com'],
};

const config = structuredClone(DEFAULT_CONFIG);
const PKG_CONFIG_FILE = path.join(PKG_DIR, 'config.json');
// 站点信任只来自当前服务包，避免把此包的授权复制到其他安装目录。
const edaOrigin = readJsonFile(PKG_CONFIG_FILE, {})?.edaOrigin;
for (const file of [PKG_CONFIG_FILE, path.join(APP_DIR, 'config.json')]) {
	if (fs.existsSync(file)) {
		const loaded = readJsonFile(file, null);
		if (loaded) {
			deepMerge(config, loaded);
		}
		else {
			console.error(`[warn] config file could not be parsed and was ignored: ${file}`);
		}
	}
}
// 旧版配置里的 Agent / 策略字段直接丢弃
delete config.edaOrigin;
delete config.agent;
delete config.model;
delete config.effort;
delete config.agents;
delete config.policy;
let configRev = 1;

function saveConfig() {
	safe(() => atomicWrite(path.join(APP_DIR, 'config.json'), JSON.stringify(config, null, 2)));
	configRev++;
}

function parseArgs(argv) {
	const out = { _: [] };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg.startsWith('--')) {
			const key = arg.slice(2);
			const next = argv[i + 1];
			if (next === undefined || next.startsWith('--')) {
				out[key] = true;
			}
			else {
				out[key] = next;
				i++;
			}
		}
		else {
			out._.push(arg);
		}
	}
	return out;
}

const args = parseArgs(process.argv.slice(2));

/* ------------------------------------------------------------------ */
/* 配对与令牌                                                           */
/* ------------------------------------------------------------------ */

const TOKENS_FILE = path.join(APP_DIR, 'tokens.json');
const tokenStore = readJsonFile(TOKENS_FILE, { panel: [], agent: '' });
if (!Array.isArray(tokenStore.panel)) {
	tokenStore.panel = [];
}
if (typeof tokenStore.agent !== 'string') {
	tokenStore.agent = '';
}
const panelTokens = new Set(tokenStore.panel);
let agentToken = tokenStore.agent;
if (!agentToken) {
	agentToken = crypto.randomBytes(32).toString('hex');
	tokenStore.agent = agentToken;
}
function persistTokens() {
	tokenStore.panel = [...panelTokens];
	safe(() => atomicWrite(TOKENS_FILE, JSON.stringify(tokenStore, null, 2)));
}
persistTokens();

const bridgeId = uid('b');
let pairCode = '';
let pairCodeAt = 0;
let pairFails = [];
let pairLockedUntil = 0;

function rotatePairCode() {
	pairCode = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
	pairCodeAt = now();
}
rotatePairCode();

function copyToClipboard(text) {
	if (process.platform !== 'win32') {
		return false;
	}
	try {
		const child = spawn('clip', [], { stdio: ['pipe', 'ignore', 'ignore'], shell: false });
		child.stdin.end(text);
		return true;
	}
	catch {
		return false;
	}
}

function pair(code, clientInfo, origin = '') {
	const t = now();
	// 公网自定义域名等未信任来源：不能免配对码自动接入，必须输入服务窗口的配对码
	const trustedOrigin = !origin || isOriginTrusted(origin);
	if (!trustedOrigin && (!code || code === 'auto')) {
		throw new HttpError(403, 'PAIR_CODE_REQUIRED', '当前站点需要输入服务窗口显示的配对码');
	}
	const auto = config.autoPair && trustedOrigin && clientInfo?.name === 'easyeda-gateway' && (!code || code === 'auto');
	if (!auto) {
		pairFails = pairFails.filter(ts => t - ts < 10 * 60 * 1000);
		if (t < pairLockedUntil) {
			throw new HttpError(429, 'RATE_LIMITED', `配对已锁定，请 ${Math.ceil((pairLockedUntil - t) / 1000)} 秒后再试`);
		}
		const recent = pairFails.filter(ts => t - ts < 60 * 1000).length;
		if (recent >= PAIR_FAIL_PER_MIN) {
			throw new HttpError(429, 'RATE_LIMITED', '配对失败次数过多，请 1 分钟后再试');
		}
		const okCode = typeof code === 'string' && code.trim() === pairCode && t - pairCodeAt < PAIR_ROTATE_MS;
		if (!okCode) {
			pairFails.push(t);
			if (pairFails.length >= PAIR_FAIL_GLOBAL) {
				pairLockedUntil = t + PAIR_LOCK_MS;
				log('warn', 'pairing locked for 15 minutes due to repeated failures');
			}
			throw new HttpError(403, 'PAIR_CODE_INVALID', '配对码错误或已过期');
		}
	}
	const token = crypto.randomBytes(32).toString('hex');
	panelTokens.add(token);
	persistTokens();
	log('info', auto ? 'client auto-paired' : 'client paired', { name: clientInfo?.name, clientId: clientInfo?.clientId, eda: clientInfo?.edaVersion });
	return { token, bridgeId, name: 'EDA Run API Gateway' };
}

/* ------------------------------------------------------------------ */
/* HTTP 基础                                                            */
/* ------------------------------------------------------------------ */

/**
 * 浏览器版：网页（https://pro.lceda.cn 等）与本服务不同源，浏览器会先发 OPTIONS 预检，
 * 之后每个请求都要带 Access-Control-Allow-Origin。
 *
 * 允许的来源：
 * - config.cors 精确匹配；
 * - config.corsSuffixes 下的任意 https 子域（公有云版）；
 * - 私有化 / 内网部署：localhost、内网 IP、单标签主机名、内网域名后缀自动允许，无需配置。
 */
const PRIVATE_HOST_SUFFIXES = ['.local', '.lan', '.internal', '.intranet', '.corp', '.home', '.localdomain'];

function isPrivateHost(host) {
	const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
	if (!h) {
		return false;
	}
	if (h === 'localhost' || h.endsWith('.localhost')) {
		return true;
	}
	if (/^127\./.test(h) || /^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(h)) {
		return true;
	}
	if (h === '::1' || /^f[cd][0-9a-f]{0,2}:/i.test(h) || /^fe80:/i.test(h)) {
		return true;
	}
	// 单标签主机名（如 http://eda/）通常是内网部署
	if (!h.includes('.')) {
		return true;
	}
	return PRIVATE_HOST_SUFFIXES.some(suffix => h.endsWith(suffix));
}

function originAllowed(origin) {
	if (!origin || typeof origin !== 'string') {
		return false;
	}
	if (config.cors.includes(origin) || (origin === edaOrigin && /^https?:\/\//i.test(origin))) {
		return true;
	}
	let url;
	try {
		url = new URL(origin);
	}
	catch {
		return false;
	}
	if (url.protocol !== 'https:' && url.protocol !== 'http:') {
		return false;
	}
	const host = url.hostname.toLowerCase();
	if (url.protocol === 'https:') {
		const suffixes = Array.isArray(config.corsSuffixes) ? config.corsSuffixes : [];
		if (suffixes.some(suffix => host === String(suffix).toLowerCase() || host.endsWith(`.${String(suffix).toLowerCase()}`))) {
			return true;
		}
	}
	return isPrivateHost(host);
}

/** 是否信任该来源：无 Origin（本机进程）或已识别为公有云 / 私有化 / 内网来源 */
function isOriginTrusted(origin) {
	return !origin || originAllowed(origin);
}

function corsHeaders(req) {
	const origin = req.headers.origin;
	const headers = {
		'Access-Control-Allow-Methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
		'Access-Control-Allow-Headers': 'Authorization, Content-Type, X-Client-Id, X-Lease-Id, Idempotency-Key, Accept, Last-Event-ID, X-Bridge-Client, Mcp-Session-Id, Mcp-Protocol-Version',
		'Access-Control-Allow-Private-Network': 'true',
		'Access-Control-Expose-Headers': 'Mcp-Session-Id',
		'Vary': 'Origin',
	};
	// CORS 对任何 http(s) 来源回显，保证公网自定义域名的私有化部署也能发起配对；
	// 未信任来源不能免配对码自动接入（见 pair），MCP 仍只接受受信任来源。
	if (origin && /^https?:\/\//i.test(origin)) {
		headers['Access-Control-Allow-Origin'] = origin;
		headers['Access-Control-Allow-Credentials'] = 'true';
	}
	return headers;
}

function send(res, status, payload) {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		'Content-Type': 'application/json; charset=utf-8',
		'Content-Length': Buffer.byteLength(body),
		...corsHeaders(res.req),
	});
	res.end(body);
}
const ok = (res, data) => send(res, 200, { ok: true, data });
const fail = (res, status, code, message) => send(res, status, { ok: false, error: { code, message } });

function readBody(req) {
	return new Promise((resolve, reject) => {
		const chunks = [];
		let size = 0;
		req.on('data', (chunk) => {
			size += chunk.length;
			if (size > MAX_BODY) {
				reject(new HttpError(413, 'BODY_TOO_LARGE', '请求体过大'));
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
		req.on('error', reject);
	});
}

async function jsonBody(req) {
	const raw = await readBody(req);
	if (!raw) {
		return {};
	}
	try {
		return JSON.parse(raw);
	}
	catch {
		throw new HttpError(400, 'BAD_JSON', '请求体不是合法的 JSON');
	}
}

function requireAuth(req, allowAgent = false) {
	const matched = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
	const token = matched ? matched[1].trim() : '';
	if (!token || (!panelTokens.has(token) && !(allowAgent && token === agentToken))) {
		throw new HttpError(401, 'UNAUTHORIZED', '令牌缺失或失效，请重新配对');
	}
	return token;
}

function clientIdOf(req) {
	return String(req.headers['x-client-id'] || '').trim();
}

/** UA 命中已知 Agent 产品名（用户可识别的名字），未命中返回 null；名单来自 config.json 的 agentNames */
function knownAgentFromRequest(req) {
	const ua = String(req.headers['user-agent'] || '').toLowerCase();
	const names = Array.isArray(config.agentNames) ? config.agentNames : [];
	for (const raw of names) {
		const name = String(raw).trim().toLowerCase();
		if (name && ua.includes(name)) {
			return name;
		}
	}
	return null;
}

/** MCP 客户端名称：只用于日志和导出目录，不参与任何权限判断 */
function mcpClientOf(req) {
	const explicit = String(req.headers['x-bridge-client'] || '').trim();
	if (explicit) {
		return safeClientName(explicit);
	}
	return knownAgentFromRequest(req) || 'external';
}

/* ------------------------------------------------------------------ */
/* EDA 客户端注册表                                                     */
/* ------------------------------------------------------------------ */

const clients = new Map();

function touchClient(clientId, leaseId, patch) {
	let client = clients.get(clientId);
	if (!client) {
		client = { id: clientId, leaseId: leaseId || '', eda: null, context: null, lastSeen: now(), lastPoll: 0, inbox: [], pollActive: false };
		clients.set(clientId, client);
	}
	client.lastSeen = now();
	if (leaseId) {
		client.leaseId = leaseId;
	}
	if (patch) {
		Object.assign(client, patch);
	}
	return client;
}

const isOnline = client => !!client && (now() - client.lastSeen < OFFLINE_MS || client.pollActive);
/** 任务消费者：最近 30s 内轮询过任务（或有挂起中的长轮询）的客户端 */
const isConsumer = client => !!client && (client.pollActive || now() - client.lastPoll < OFFLINE_MS);

function onlineClients() {
	return [...clients.values()].filter(isOnline).sort((a, b) => b.lastSeen - a.lastSeen);
}

function consumers() {
	return [...clients.values()].filter(isConsumer).sort((a, b) => a.lastPoll - b.lastPoll);
}

/** 当前能接任务的候选窗口：在线且在轮询任务 */
function candidateConsumers() {
	return consumers().filter(isOnline);
}

const tasks = new Map();
const clientPolls = new Map(); // clientId -> { leaseId, deliver }
const toolCallIndex = new Map(); // 幂等键 -> taskId

/* ------------------------------------------------------------------ */
/* 多窗口：窗口清单与目标解析                                            */
/* ------------------------------------------------------------------ */

/** 该 client 是否有已认领/执行中的任务（忙窗口仍可用作目标，任务允许排队等待） */
function hasRunningTask(clientId) {
	for (const task of tasks.values()) {
		if (task.clientId === clientId && (task.state === 'claimed' || task.state === 'running')) {
			return true;
		}
	}
	return false;
}

function windowSummary(client) {
	const ctx = client.context || {};
	const project = ctx.project || null;
	const document = ctx.document || null;
	const page = ctx.page || null;
	return {
		clientId: client.id,
		online: isOnline(client),
		consumer: isConsumer(client),
		busy: hasRunningTask(client.id),
		runtime: ctx.runtime || null,
		edaVersion: client.eda?.version || null,
		project: project ? { uuid: project.uuid || null, name: project.name || project.friendlyName || null } : null,
		document: document ? { uuid: document.uuid || null, name: document.name || null, type: document.type || null } : null,
		page: page ? { uuid: page.uuid || null, name: page.name || null } : null,
		lastSeen: client.lastSeen || 0,
	};
}

/** 在线或有在途任务的窗口清单（给 Agent、CLI 与设置页看） */
function windowList() {
	return [...clients.values()]
		.filter(c => isOnline(c) || hasRunningTask(c.id))
		.sort((a, b) => Number(isOnline(b)) - Number(isOnline(a)) || b.lastSeen - a.lastSeen)
		.map(windowSummary);
}

const sameText = (a, b) => String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase();

function matchWindowTarget(client, target) {
	if (sameText(client.id, target)) {
		return true;
	}
	const project = client.context?.project || {};
	return (!!project.uuid && sameText(project.uuid, target))
		|| (!!project.name && sameText(project.name, target))
		|| (!!project.friendlyName && sameText(project.friendlyName, target));
}

/** 可用作派发目标的窗口：在线、在轮询，或正有在途任务（忙窗口允许排队） */
function isAvailableClient(client) {
	return !!client && (isOnline(client) || isConsumer(client) || hasRunningTask(client.id));
}

/**
 * 把 window 参数解析成目标窗口：clientId > 工程 UUID > 工程名（忽略大小写）。
 * 匹配不到 / 匹配到多个 / 已离线都抛带 windows 清单的 HttpError，由 callTool 转成结构化工具错误。
 */
function resolveWindowTarget(target) {
	const value = String(target ?? '').trim();
	if (!value) {
		throw new HttpError(400, 'INVALID_PARAM', 'window must be a non-empty clientId, project UUID or project name');
	}
	const all = [...clients.values()];
	const available = all.filter(c => isAvailableClient(c) && matchWindowTarget(c, value));
	if (available.length === 1) {
		return available[0];
	}
	if (available.length > 1) {
		throw new HttpError(409, 'WINDOW_AMBIGUOUS', `window "${value}" matches ${available.length} connected EDA windows — pass the unique clientId from the list instead`, { windows: available.map(windowSummary) });
	}
	const offline = all.filter(c => !isAvailableClient(c) && matchWindowTarget(c, value));
	if (offline.length) {
		throw new HttpError(409, 'WINDOW_OFFLINE', `EDA window "${value}" is not connected — open Run API Gateway from that window's menu, or pass another window from the list`, { windows: offline.map(windowSummary) });
	}
	throw new HttpError(404, 'WINDOW_NOT_FOUND', `no connected EDA window matches "${value}" — pass a clientId or project name from the list`, { windows: windowList() });
}

/** 窗口主动断开（关闭面板）：立即标为离线，避免 20–30s 的幽灵窗口 */
function disconnectClient(clientId) {
	const client = clients.get(clientId);
	if (!client) {
		return false;
	}
	client.lastSeen = 0;
	client.lastPoll = 0;
	client.inbox = [];
	const poll = clientPolls.get(clientId);
	clientPolls.delete(clientId);
	if (poll) {
		client.pollActive = false;
		poll.deliver([]);
	}
	return true;
}

/* ------------------------------------------------------------------ */
/* 任务队列                                                             */
/* ------------------------------------------------------------------ */

// 任务超时特判（§6）：eda_pcb（start_auto_route / import_changes / set_layers）与 eda_view（take_screenshot_3d）600s；
// eda_library（向导 / 文档源码 / 渲染）与 eda_export（制造文件导出）也可能偏慢；其余默认 execMs
const TASK_TIMEOUT_MS = { eda_script: 120000, eda_pcb: 600000, eda_view: 600000, eda_check: 300000, eda_library: 600000, eda_export: 600000, eda_project: 120000, eda_schematic: 120000, eda_order: 120000 };

function publicTask(task) {
	return {
		id: task.id,
		name: task.name,
		args: task.args,
		title: task.title,
		timeoutMs: task.timeoutMs,
		createdAt: task.createdAt,
	};
}

function enqueueTask({ name, args, title, idempotencyKey, client, target }) {
	if (idempotencyKey && toolCallIndex.has(idempotencyKey)) {
		const existing = tasks.get(toolCallIndex.get(idempotencyKey));
		if (existing) {
			return existing;
		}
	}
	let consumer = null;
	const pinned = target !== undefined && target !== null && String(target).trim() !== '';
	if (pinned) {
		consumer = resolveWindowTarget(target);
	}
	else {
		const candidates = candidateConsumers();
		if (!candidates.length) {
			throw new HttpError(503, 'EDA_NOT_CONNECTED', 'The EDA extension is not connected to the bridge: open the Run API Gateway panel from the menu and make sure it is connected');
		}
		if (candidates.length > 1) {
			throw new HttpError(409, 'WINDOW_REQUIRED', `${candidates.length} EDA windows are connected — pass window: <clientId or project name> on this call (see windows)`, { windows: windowList() });
		}
		consumer = candidates[0];
	}
	const timeoutMs = Math.min(TASK_TIMEOUT_MS[name] || config.timeouts.execMs, config.timeouts.taskMaxMs);
	const task = {
		id: uid('k'),
		name,
		args: args || {},
		title: title || name,
		client: safeClientName(client),
		timeoutMs,
		state: 'queued',
		clientId: consumer.id,
		target: pinned ? String(target).trim() : null,
		pinned,
		createdAt: now(),
		queuedAt: now(),
		dispatchedAt: 0,
		claimedAt: 0,
		expiresAt: 0,
		result: null,
		waiters: [],
	};
	task.done = new Promise((resolve) => {
		task.waiters.push(resolve);
	});
	tasks.set(task.id, task);
	if (idempotencyKey) {
		toolCallIndex.set(idempotencyKey, task.id);
	}
	pump();
	return task;
}

function pump() {
	for (const task of tasks.values()) {
		if (task.state !== 'queued') {
			continue;
		}
		let consumer = clients.get(task.clientId);
		if (task.pinned) {
			// 绑定任务只投给目标窗口，永不改投：忙窗口等它下次轮询时再投递
			if (!isConsumer(consumer) || !isOnline(consumer)) {
				continue;
			}
		}
		else if (!isConsumer(consumer)) {
			consumer = consumers()[0];
			if (!consumer) {
				continue;
			}
			task.clientId = consumer.id;
		}
		task.state = 'dispatched';
		task.dispatchedAt = now();
		consumer.inbox.push(task);
		const poll = clientPolls.get(consumer.id);
		if (poll) {
			clientPolls.delete(consumer.id);
			consumer.pollActive = false;
			poll.deliver(consumer.inbox.map(publicTask));
			consumer.inbox = [];
		}
	}
}

function finishTask(task, state, result) {
	if (task.result) {
		return;
	}
	task.state = state;
	task.result = result;
	task.finishedAt = now();
	for (const resolve of task.waiters) {
		resolve(result);
	}
	task.waiters = [];
}

function sweepTasks() {
	const t = now();
	for (const task of tasks.values()) {
		const client = clients.get(task.clientId);
		switch (task.state) {
			case 'queued':
				if (task.pinned) {
					// 目标窗口忙（有执行中的任务）：继续排队等它
					if (hasRunningTask(task.clientId)) {
						break;
					}
					if (!isOnline(client)) {
						finishTask(task, 'error', { status: 'error', error: { code: 'WINDOW_DISCONNECTED', message: 'The target EDA window disconnected before the task ran; list the windows with eda_context and retry' } });
					}
					else if (!isConsumer(client) && t - task.queuedAt > WINDOW_QUEUE_GRACE_MS) {
						finishTask(task, 'error', { status: 'error', error: { code: 'WINDOW_NOT_RESPONDING', message: 'The target EDA window is online but is not polling tasks (its runtime may be reconnecting); open the Run API Gateway panel in that window and retry' } });
					}
					else {
						pump();
					}
				}
				else if (!consumers().length) {
					finishTask(task, 'error', { status: 'error', error: { code: 'EDA_NOT_CONNECTED', message: 'The EDA extension disconnected before the task ran' } });
				}
				else {
					pump();
				}
				break;
			case 'dispatched':
				if (t - task.dispatchedAt > 5000) {
					// 未认领：尚未执行，可安全重投
					if (client) {
						client.inbox = client.inbox.filter(item => item !== task);
					}
					task.state = 'queued';
					pump();
				}
				break;
			case 'claimed':
			case 'running':
				if (!isOnline(client)) {
					finishTask(task, 'unknown', { status: 'unknown', error: { code: 'TASK_UNKNOWN', message: 'The EDA extension connection dropped and the result is unknown; query eda_task to retrieve the late result — do not blindly retry writes' } });
				}
				else if (t > task.expiresAt) {
					finishTask(task, 'timeout', { status: 'unknown', error: { code: 'TASK_TIMEOUT', message: `Execution exceeded ${task.timeoutMs}ms and the result is unknown; query eda_task to retrieve the late result — do not blindly retry writes` } });
				}
				break;
			default:
				if (task.finishedAt && t - task.finishedAt > 10 * 60 * 1000) {
					tasks.delete(task.id);
				}
		}
	}
	// 清理长期离线且无在途任务的窗口记录，避免历史 client 无限增长或干扰按工程名匹配
	for (const [id, client] of clients) {
		if (!isOnline(client) && !isConsumer(client) && !hasRunningTask(id) && t - client.lastSeen > CLIENT_PRUNE_MS) {
			clients.delete(id);
		}
	}
	for (const [key, id] of toolCallIndex) {
		if (!tasks.has(id)) {
			toolCallIndex.delete(key);
		}
	}
}

function findTask(id) {
	const task = tasks.get(id);
	if (!task) {
		throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在或已清理');
	}
	return task;
}

function requireTaskClient(req, task) {
	const clientId = clientIdOf(req);
	if (!clientId || task.clientId !== clientId) {
		throw new HttpError(403, 'FORBIDDEN', '该任务不属于当前客户端');
	}
	touchClient(clientId);
	return clientId;
}

/* ------------------------------------------------------------------ */
/* Blob                                                                 */
/* ------------------------------------------------------------------ */

function storeBlob({ name, mime, data }) {
	const id = uid('f');
	const buffer = Buffer.from(data, 'base64');
	const file = path.join(DIRS.blobs, id);
	fs.writeFileSync(file, buffer);
	return { id, name: name || id, mime: mime || 'application/octet-stream', bytes: buffer.length, path: file, createdAt: now() };
}

/* ------------------------------------------------------------------ */
/* API 文档快照与检索                                                   */
/* ------------------------------------------------------------------ */

let docSnapshot = null;

function loadDocSnapshot() {
	const files = fs.readdirSync(DIRS.docs).filter(name => name.startsWith('get_snapshot-') && name.endsWith('.json')).sort();
	if (!files.length) {
		return;
	}
	docSnapshot = readJsonFile(path.join(DIRS.docs, files.at(-1)), null);
}

function saveDocSnapshot(get_snapshot) {
	const version = String(get_snapshot.edaVersion || 'unknown').replace(/[^\w.-]/g, '_');
	safe(() => atomicWrite(path.join(DIRS.docs, `get_snapshot-${version}.json`), JSON.stringify(get_snapshot)));
	docSnapshot = get_snapshot;
}

function searchDocs(query, limit = 20) {
	if (!docSnapshot || !Array.isArray(docSnapshot.types)) {
		return null;
	}
	const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
	if (!terms.length) {
		return [];
	}
	const results = [];
	for (const type of docSnapshot.types) {
		const head = `${type.name} ${type.comment || ''} ${type.callPath || ''}`.toLowerCase();
		let score = 0;
		for (const term of terms) {
			if (type.name.toLowerCase() === term) {
				score += 6;
			}
			else if (head.includes(term)) {
				score += type.name.toLowerCase().includes(term) ? 3 : 2;
			}
		}
		const methods = [];
		for (const method of type.methods || []) {
			const hay = `${method.name} ${method.comment || ''}`.toLowerCase();
			let hits = 0;
			for (const term of terms) {
				if (hay.includes(term)) {
					hits += method.name.toLowerCase() === term ? 3 : 1;
				}
			}
			if (hits) {
				score += hits;
				methods.push({ name: method.name, comment: method.comment });
			}
		}
		if (score) {
			results.push({ className: type.name, comment: type.comment, callPath: type.callPath, kind: type.kind, score, methods: methods.slice(0, 12) });
		}
	}
	results.sort((a, b) => b.score - a.score);
	return results.slice(0, Math.max(1, Math.min(50, limit)));
}

/* ------------------------------------------------------------------ */
/* MCP 工具                                                             */
/* ------------------------------------------------------------------ */

const EDA_TOOLS = new Set(['eda_context', 'eda_api', 'eda_project', 'eda_library', 'eda_call', 'eda_script', 'eda_pcb', 'eda_schematic', 'eda_check', 'eda_export', 'eda_view', 'eda_order']);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const actionEnum = values => ({ type: 'string', enum: values, description: 'Action name, see the parameter descriptions' });
const pointArray = { type: 'array', description: 'Point list [[x, y], …] with finite numeric coordinates', items: { type: 'array', items: { type: 'number' } } };

const MCP_TOOLS = [
	{
		name: 'eda_context',
		description: 'Get the current EDA runtime environment and canvas selection: runtime (desktop/browser), EDA version, isClient/isWeb, privateEdition/edition, mode, capabilities (systemApi/saveFile), canvas selection. Always the first call of a task; for project / document / page state use eda_project status.',
		inputSchema: { type: 'object', properties: {}, additionalProperties: false },
		annotations: READ_ONLY,
	},
	{
		name: 'eda_api',
		description: 'Query the EDA API docs: `query` runs keyword search (answered from the bridge-side local index); without className returns the namespace overview; with className returns the class method list; with className + methodName returns the full signature. `className` is the documented type name (LIB_Device, PCB_PrimitivePad); a runtime property name (lib_Device) is resolved case-insensitively when possible. Semantic tools already probe versions internally — you only need this before using eda_call / eda_script.',
		inputSchema: {
			type: 'object',
			properties: {
				query: { type: 'string', description: 'Keyword search, e.g. netlist, pour; mutually exclusive with className/methodName' },
				limit: { type: 'integer', minimum: 1, maximum: 50 },
				namespace: { type: 'string', enum: ['eda', 'format', 'external'], description: 'Defaults to eda' },
				className: { type: 'string', description: 'Type name, e.g. LIB_Device' },
				methodName: { type: 'string' },
			},
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'eda_project',
		description: 'Project-domain operations: get_status returns the current project / open documents / page list / Board association (reads getCurrentProjectInfo even when no document is active — the EDA 3.2 browser edition can open a project without an active document; without an active document documents lists the project files with active:false plus a warning, and an unreadable project is never returned as ok with no warning); list_projects lists projects across teams (limit default 200, capped at 200 per call — reading several hundred entries in one pass can drop the bridge connection; page with offset, the response carries offset / limit / hasMore; a failing team becomes a warning instead of aborting); create_project creates a project from scratch (name required; private deployments such as EDA 3.2 may have no personal project space, then createProject returns nothing unless teamUuid is given — the error lists the available teams; after creation it reads the document list and reuses the default Board / schematic / PCB / panel, only creating a Board when the project has no documents; withBoard false skips that fallback; readiness waits are time-boxed, so a hanging waitForReady / waitForDocumentReady on the 3.2 browser edition yields a warning instead of a timeout, and a createProject call that does not return in 60s fails with PROJECT_CREATE_TIMEOUT — check list_projects before retrying); open_project opens a project (a UUID is resolved directly without scanning every team; on the 3.2 browser edition opening a large project can block the renderer past the bridge timeout — check eda_task for a late result before retrying); open_page opens a page by uuid or name (a duplicate page name is resolved by passing uuid; returns tabId; the waitForDocumentReady barrier is time-boxed to 8s — on the 3.2 browser edition it can never resolve, then the call returns ready:false + warning while the page still opens; confirm with eda_context / get_status before editing); save_document saves the active document, or the document given by uuid (it is opened and activated first); close_document closes the active document, or the document given by uuid (the target tab is resolved via openDocument first; on EDA 3.x browser editions closeDocument blocks the renderer for 30s+ and drops the bridge — even with the persist wait disabled — so the action fails with UNSUPPORTED_IN_BROWSER before calling it; close the tab in the EDA UI instead).',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['get_status', 'list_projects', 'create_project', 'open_project', 'open_page', 'save_document', 'close_document']),
				scope: { type: 'string', enum: ['current', 'all'], description: 'list: defaults to the current team; all iterates every team' },
				limit: { type: 'integer', minimum: 1, maximum: 200, description: 'list_projects: maximum projects to return per call, default 200 (capped at 200; page with offset)' },
				offset: { type: 'integer', minimum: 0, description: 'list_projects: skip the first N projects (paging); the response carries offset / limit / hasMore' },
				name: { type: 'string', description: 'create_project: project friendly name (spaces / Chinese allowed); open / open_page: project or page name' },
				projectName: { type: 'string', description: 'create_project: project name (letters, digits, hyphen only; must be unique; generated from the friendly name when omitted)' },
				teamUuid: { type: 'string', description: 'create_project: team to create the project in (required on deployments without a personal project space, e.g. EDA 3.2 private deployments; get team UUIDs from the create_project error or list_projects)' },
				description: { type: 'string', description: 'create_project: project description' },
				fileFormat: { type: 'string', enum: ['eprj3', 'eprj2'], description: 'create_project: project file format (half-offline / offline clients only; online mode and the browser edition store projects in the cloud and ignore it, with a warning; defaults to the client setting)' },
				withBoard: { type: 'boolean', description: 'create_project: also create one Board with a linked schematic page + PCB, default true (a fresh project has no documents)' },
				uuid: { type: 'string', description: 'Target project or page by UUID directly' },
				page: { type: 'string', description: 'open_page: page name (schematic page or PCB)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_library',
		description: 'Library operations: list_libraries lists usable libraries; search_devices searches devices (scope: system/personal/all-user/library/project; lcsc only under system; a scope whose library does not exist — private deployments such as EDA 3.2 often have no personal library, and an explicit libraryUuid that lib_LibrariesList does not report also counts as nonexistent — fails with LIBRARY_UNAVAILABLE instead of silently searching the system library, and hits whose owner library does not match the requested one raise SEARCH_SCOPE_MISMATCH; when the single-query fallback is used total is null because that API returns one page and no total); batch_search_devices searches several keywords in one call (v4.1.103+, grouped hits with total / offset paging; when the batch API is missing or fails — e.g. offline / private deployments — it searches each keyword separately and warns); search_footprints / search_models3d search footprints and 3D models; bind_footprint / bind_model3d bind associations and verify the readback (they fail instead of reporting a false success); copy_entry copies an entry into the project library or another writable library (on EDA 4.1.128 browser editions lib_*.copy works too; on 3.x browser editions create_* only creates an empty skeleton and get_source / update_source are unavailable, so build geometry in the desktop client); create_device / create_footprint / create_symbol build a skeleton plus geometry (wizard params for standard packages; after a wizard generation the document is saved before its editor tab closes — `saved` reports whether that worked — because an unsaved footprint document has no readable source; get_source + update_source for irregular ones; on EDA 3.x browser editions the wizard path fails fast with UNSUPPORTED_IN_BROWSER before opening the editor page — openInEditor blocks the renderer and both wizards returned false on 3.2.217 — so only an empty skeleton can be created there; build geometry in the desktop client; EDA 3.x does not support creating directly in the project library — a project libraryUuid is refused with UNSUPPORTED_IN_VERSION (entries silently land in the team library or cannot be rendered), pass a personal / team library uuid from list_libraries); modify_entry edits attributes with positional parameters per entry kind, maps device property keys to the structured ILIB_DeviceModifyProperty shape (free-form duplicates of Device keys used to be silently ignored) and verifies every submitted attribute by readback, failing with MODIFY_FAILED instead of reporting a false success; render_entry returns a render image for visual check (kind symbol / footprint / device — a device renders its associated symbol, falling back to its footprint when there is no symbol; works in the browser edition too); get_source reads the 3.0 (efoo) document source through lib_*.getDocumentSource without opening the editor (works in the browser edition too); when the class method returns nothing (a wizard-generated footprint that was never saved), it opens the entry editor tab, reads the source there, closes the tab and warns that the entry has no stored source — on the 3.x browser edition both opening that tab and getDocumentSource itself block the renderer and drop the bridge connection, so get_source fails with SOURCE_READ_FAILED before calling either and points at getGeometry / render_entry; it verifies the DOCHEAD uuid and fails with SOURCE_MISMATCH instead of returning another entry, fallback openInEditor + sys_FileManager on older versions; update_source always reads the source back and compares it with what was submitted, whichever value the API returned (it reports false for an identical write and sometimes true for a write that was not applied): identical content returns ok with updated:false, unchanged:true and a warning (do not retry), a different stored source raises UPDATE_FAILED with verified:false instead of reporting a false success. On EDA 3.x browser editions update_source fails fast with UNSUPPORTED_IN_BROWSER before calling EDA: getDocumentSource blocks the renderer so the write can be neither read back nor validated, and updateDocumentSource returns true even for invalid content (verified on 3.2.217) — a bad write silently corrupts the entry; edit geometry in the desktop client there. Symbol and footprint rendering both work in the browser edition (verified on 4.1.128 browser). Device results carry libraryUuid / uuid / name / description / supplierId / symbol / footprint / model3D; an empty search returns devices: []. System libraries are read-only — copy first. Placing devices onto the canvas is eda_schematic / eda_pcb place_component.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['list_libraries', 'search_devices', 'batch_search_devices', 'search_footprints', 'search_models3d', 'bind_footprint', 'bind_model3d', 'copy_entry', 'create_device', 'create_footprint', 'create_symbol', 'get_source', 'update_source', 'modify_entry', 'render_entry']),
				scope: { type: 'string', enum: ['system', 'personal', 'project', 'library', 'all-user'] },
				query: { type: 'string', description: 'Search keyword' },
				queries: { type: 'array', description: 'batch_search_devices: keywords, as strings or [{ wd, limit?, offset? }] (max 100; each keyword is paged independently)', items: {} },
				limit: { type: 'integer', minimum: 1, maximum: 50 },
				lcsc: { type: 'string', description: 'LCSC part number (only with scope: system)' },
				libraryUuid: { type: 'string', description: 'Owner library UUID (required when scope: library; also the owner library for bind / modify / copy / create / render / place)' },
				targetUuid: { type: 'string', description: 'bind_* / modify: target device or footprint UUID' },
				footprintUuid: { type: 'string' },
				footprintLibraryUuid: { type: 'string' },
				modelUuid: { type: 'string' },
				modelLibraryUuid: { type: 'string' },
				modelName: { type: 'string' },
				target: { type: 'string', enum: ['device', 'footprint'], description: 'bind_model3d / modify / render: object type' },
				kind: { type: 'string', enum: ['device', 'footprint', 'symbol'], description: 'copy_entry / modify_entry / render_entry: entry type (create uses the dedicated create_device / create_footprint / create_symbol actions)' },
				sourceUuid: { type: 'string' },
				sourceLibraryUuid: { type: 'string' },
				targetLibraryUuid: { type: 'string', description: 'copy: target library; "project" means the current project library' },
				newName: { type: 'string' },
				name: { type: 'string', description: 'create: entry name' },
				classification: { type: 'array', items: {} },
				association: { type: 'object', description: 'create device: initial symbol / footprint association' },
				property: { type: 'object', description: 'create device: designator / addIntoBom / addIntoPcb' },
				description: { type: 'string', description: 'create / modify_entry: entry description (modify: use this top-level field; a Description key inside otherProperty is mapped here for devices)' },
				otherProperty: { type: 'object', description: 'create / modify: attribute key-values. Device keys are designator / addIntoBom / addIntoPcb / net / manufacturer / manufacturerId / supplier / supplierId; Name / Description are mapped to name / description; any other key is stored under property.otherProperty (free-form). Footprint / symbol keys are free-form. modify_entry verifies every submitted key by readback and fails with MODIFY_FAILED when the stored value did not change' },
				parameters: { type: 'object', description: 'modify: alias of otherProperty (attribute key-values)' },
				uuid: { type: 'string', description: 'modify / render / get_source / update_source: entry UUID' },
				wizard: { type: 'object', description: 'create_footprint / create_symbol: wizard params (TLIB_FootprintWizardParams, millimetres; fields via eda_api on ILIB_FootprintWizard*Params)' },
				source: { type: 'string', description: 'update_source: the rewritten document source (read it back with get_source first; never author from scratch)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_call',
		description: 'Single low-level call `eda.<className>.<method>(...args)`. Prefer the semantic tools (eda_pcb etc.) when they cover the action; you must confirm the signature and enums with eda_api first. Executes directly with no approval gate.',
		inputSchema: {
			type: 'object',
			properties: {
				className: { type: 'string', description: 'Type name (e.g. sch_PrimitiveComponent) or runtime object name' },
				method: { type: 'string' },
				args: { type: 'array', description: 'Positional arguments', items: {} },
				intent: { type: 'string', description: 'One-line purpose of this call (written to the log)' },
			},
			required: ['className', 'method', 'args', 'intent'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_script',
		description: 'Execute an async function body inside the EDA runtime (`eda` injected); 120s timeout. Use only when eda_call / the semantic tools cannot do the job; returned File/Blob values come back as summaries — convert to base64 inside the script when you need the content. A thrown error comes back as code SCRIPT_ERROR with the script line numbers (line N:M) appended to the message. Executes directly with no approval gate.',
		inputSchema: {
			type: 'object',
			properties: {
				code: { type: 'string', description: 'Async function body; `eda` is available, return the result' },
				intent: { type: 'string' },
			},
			required: ['code', 'intent'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_pcb',
		description: 'PCB operations: on EDA 3.x browser editions primitive writes work (create / modify / delete without command groups: set_outline, move_components, route_tracks, add_vias, place_component, set_designator, delete_primitives, add_pour, add_fill — command groups are skipped there and the result reports grouped:false; copper rebuild is skipped with a warning). Still blocked on 3.x browser (fail fast with UNSUPPORTED_IN_BROWSER before calling EDA, because they hang the renderer thread and drop the bridge): commit_command_group, get_stackup, set_layers, set_stackup — use the desktop client. get_snapshot (the PCB must be the active document, otherwise DOC_NOT_ACTIVE — activate it with eda_project open_page; returns components with primitiveId + outlineIds + activeDocument, and a still-empty snapshot carries a warning, because on the 3.2 browser edition the canvas can read empty when the PCB is open but not the shown tab — activate the PCB before concluding it was cleared); set_outline board outline (explicit coordinates; coordinates are in mil — the PCB canvas unit, 1 mm = 39.37 mil, so a 30×20 mm board is width 1181.1, height 787.4; rect x/y is the TOP-LEFT corner, Y grows upward; replaceExisting clears every layer-11 outline and returns deletedIds (works on 3.x browser editions since command groups are skipped there); an outline may be either a closed polyline or independent lines on layer 11 — both forms are found, deleted and read back; creation tries the polyline first and falls back to per-segment lines, reports createdAs / outlineIds and fails with OUTLINE_FAILED when no layer-11 primitive appears); add_pour dynamic copper / add_fill static copper (explicit point list; move / delete rebuild copper automatically); get_stackup / set_layers / set_stackup stackup and layer count (on EDA 3.x browser editions these layer APIs block the renderer — get_stackup hung ~9.4 min on 3.2.217 — so they fail with UNSUPPORTED_IN_BROWSER before calling; use the desktop client); place_component places a library device (footprint required); move_components moves components by designator; route_tracks explicit coordinates (each segment is a PCB_PrimitiveLine; returns primitiveIds); start_auto_route automatic routing (default optimization 1; keeps existing routing; returns trackCount / viaCount / unroutedCount and retries once when the engine produced no tracks; on EDA 4.1+ it uses the startAutoRouting job model; on EDA 3.x, including 3.2 browser editions verified on 3.2.217, it uses pcb_Document.autoRouting — the router keeps running in the background while the RPC returns, so the tool polls the track / via count until it settles; optimization 2 ULTRA_FAST and engineConfig are 4.1+ only and are downgraded with a warning on 3.x; clearFirst on 3.x deletes tracks / vias directly because clearRouting hangs there); add_vias (holeDiameter / diameter per the API order; both must be positive, hole < diameter); set_designator moves / rotates the designator text (values stay synced from the schematic); delete_primitives (the owning class is resolved by enumerating primitives, the result is verified and notFound is reported — a missing ID never counts as deleted); import_changes schematic→PCB (creates the Board, activates the PCB, polls the component readback after the import — the browser edition refreshes asynchronously — warns about duplicate designators, and fails with IMPORT_EMPTY when importChanges reports success but the PCB readback stays empty instead of returning applied:true; that usually means the schematic has unsaved changes: the importer reads persisted project source data, so save the schematic with eda_project save_document before importing; on EDA 3.x browser editions the force flag is ignored and a confirmation dialog always pops up: the call is time-boxed to 5s because it can block until the user clicks, and when the designator set is still unchanged the tool returns applied:false + pendingConfirmation:true immediately — the user must click confirm in EDA before anything is imported; ask the user to confirm, then verify with get_snapshot; do not re-run import_changes while the dialog is open); commit_command_group commits a command group left open by a failed batch (otherwise it blocks every later write; write actions auto-commit a lingering group). All coordinates must be passed explicitly — no automatic layout.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['get_snapshot', 'set_outline', 'add_pour', 'add_fill', 'get_stackup', 'set_layers', 'set_stackup', 'place_component', 'move_components', 'route_tracks', 'start_auto_route', 'add_vias', 'set_designator', 'delete_primitives', 'import_changes', 'commit_command_group']),
				libraryUuid: { type: 'string', description: 'place_component: owner library UUID' },
				deviceUuid: { type: 'string', description: 'place_component: device UUID from eda_library search' },
				shape: { type: 'string', enum: ['rect', 'polyline'], description: 'set_outline' },
				rect: { type: 'object', description: 'set_outline rect: { x, y (top-left), width, height, cornerRadius }' },
				points: pointArray,
				lineWidth: { type: 'number' },
				replaceExisting: { type: 'boolean', description: 'set_outline: must pass true explicitly to replace an existing outline' },
				net: { type: 'string', description: 'add_pour / route_tracks / add_vias: net name' },
				layer: { type: 'number', description: 'Copper layer: 1 = top (place_component target layer)' },
				x: { type: 'number', description: 'place_component: X coordinate (mil)' },
				y: { type: 'number', description: 'place_component: Y coordinate (mil)' },
				fillMethod: { type: 'string', enum: ['solid', '45grid', '90grid'], description: 'add_pour fill style' },
				fillMode: { type: 'string', enum: ['solid', 'mesh', 'innerElectrical'], description: 'add_fill mode' },
				pourName: { type: 'string' },
				priority: { type: 'number', description: 'add_pour: priority within the layer, 0 first' },
				preserveSilos: { type: 'boolean' },
				count: { type: 'number', description: 'set_layers: even number 2–32' },
				layers: { type: 'array', description: 'set_stackup: stackup definitions (alpha; unsupported on most versions). Must be the full non-empty layer array from get_stackup with the edited entries (thickness / material live inside each entry); a bare thickness parameter is rejected with INVALID_PARAM, and an unchanged readback produces a warning' },
				items: { type: 'array', description: 'move_components: [{ designator | primitiveId, x, y, rotation?, layer? }]; set_designator: [{ designator | primitiveId, x?, y?, rotation? }] (moves / rotates the designator TEXT; values stay synced from the schematic)' },
				allowOutsideBoard: { type: 'boolean', description: 'move_components: allow placing outside the board outline (rejected by default)' },
				tracks: { type: 'array', description: 'route_tracks: [{ net?, layer, points, width }]' },
				optimization: { type: 'number', description: 'start_auto_route: engine optimization, default 1 (2 = ULTRA_FAST may silently produce 0 tracks on some builds; the tool retries with 1 when that happens)' },
				existingPrimitiveMode: { type: 'string', description: 'start_auto_route: existing routing is kept by default; "remove" must be passed explicitly' },
				clearFirst: { type: 'boolean', description: 'start_auto_route: clear existing routing before routing (4.1+: clearRouting(all); 3.x: deletes all track / via primitives directly because clearRouting hangs on 3.2 browser editions)' },
				engineConfig: { type: 'object', description: 'start_auto_route ultra-fast engine config (fields via eda_api on IPCB_AutoRouteEngineConfig)' },
				timeoutMs: { type: 'number', description: 'start_auto_route polling cap, default 540000; the job is cancelled via cancelAutoJob on timeout' },
				vias: { type: 'array', description: 'add_vias: [{ net?, x, y, diameter, holeDiameter }]' },
				designators: { type: 'array', items: { type: 'string' }, description: 'delete_primitives: by designator' },
				primitiveIds: { type: 'array', items: { type: 'string' }, description: 'delete_primitives: by primitive ID' },
				schematicUuid: { type: 'string', description: 'import_changes: schematic entity UUID (NOT the page UUID)' },
				pcbUuid: { type: 'string' },
				pcbName: { type: 'string', description: 'import_changes: target PCB (opened automatically when inactive)' },
				createIfMissing: { type: 'boolean', description: 'import_changes: create the Board when missing (default true)' },
				force: { type: 'boolean', description: 'import_changes: default true asks EDA to skip the confirmation dialog (ignored on EDA 3.x browser editions, which always show it — the call is time-boxed to 5s and the result carries pendingConfirmation:true until the user clicks confirm in EDA); false shows the dialog on every version' },
				groupId: { type: 'string', description: 'commit_command_group: the groupId from the CONFLICT error (e.g. apigroup-...)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_schematic',
		description: 'Schematic operations: get_snapshot (includes pin geometry; power flags / ports without a designator go to otherPrimitives instead of being mixed into components); place_component places a library device onto the page (Source add on v4.1.83+, resolving projectId / schematicName / pageName and the device name automatically; falls back to canvas create when Source fails; on EDA 3.x browser editions the Source channel is skipped entirely — it blocks the renderer thread and drops the bridge — so placement always goes through sch_PrimitiveComponent.create and a warning says so); move_components moves components by explicit coordinates; add_wires draws wires (horizontal / vertical only; uses sch_SourcePrimitiveWire.add with projectId / schematicName / pageName resolved from the active page — skipped on EDA 3.x browser editions, where it blocks the renderer, so the canvas path runs with a warning — and detects the browser-edition canvas pseudo-success — when the wire primitive count does not increase on a 3.x canvas write the tool warns and returns verified:false instead of failing, because EDA merges segments into an existing wire of the same net (confirm with eda_check get_netlist); the Source API does not snap — a wire whose endpoints miss the pin endpoints stays netless and is reported with a warning, it will not appear in get_netlist; on EDA 3.x browser editions a single add_wires call is limited to 4 wires — larger batches can block the canvas renderer and drop the bridge connection (17 wires disconnected for ~50s on 3.2.217 and left a partial write), so split into batches of at most 4 and call add_wires repeatedly); add_net_label net labels (v4+; createNetLabel does not snap — the label names a net only when it lands on a wire or pin endpoint, so rapid successive labels may refresh late; always confirm with eda_check get_netlist and redraw any label that does not appear; on EDA 3.x browser editions createNetLabel never resolves — hung 119s until timeout on 3.2.217 — so it fails fast with UNSUPPORTED_IN_BROWSER; use add_net_flag there); add_net_flag power / ground flags; set_page_size page size (A3 / A4; pages created through createSchematicPage carry no title-block definition, so the call fails with PAGE_TITLE_BLOCK_NOT_READY after retrying — set the size in the editor or copy an existing page); set_designator renames and moves / rotates the designator text (uniqueness validated for the whole batch; moves are read back — when the editor flips the y sign of sch_PrimitiveAttribute.modify (EDA 3.x browser editions) the tool re-applies -y automatically and reports verify coordinates + a warning); delete_primitives; import_changes imports PCB changes into the schematic (PCB→schematic full re-import that can replace schematic-side wiring — use eda_pcb import_changes to push schematic edits to the PCB; the result reports netsBefore / netsAfter / wiresBefore / wiresAfter and warns when wiring was removed, and componentCount counts real components only; on EDA 3.x browser editions sch_Document.importChanges blocks after the confirmation dialog appears — force is ignored and the call hung >120s on 3.2.217 — so it fails fast with UNSUPPORTED_IN_BROWSER before calling: use eda_pcb import_changes to push schematic changes to the PCB, or run the schematic import in the desktop client).',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['get_snapshot', 'place_component', 'move_components', 'add_wires', 'add_net_label', 'add_net_flag', 'set_page_size', 'set_designator', 'delete_primitives', 'import_changes']),
				libraryUuid: { type: 'string', description: 'place_component: owner library UUID' },
				deviceUuid: { type: 'string', description: 'place_component: device UUID from eda_library search' },
				name: { type: 'string', description: 'place_component: device name override (the Source API places by libraryUuid + name and resolves it from the library when omitted)' },
				rotation: { type: 'number', description: 'place_component: rotation in degrees' },
				mirror: { type: 'boolean', description: 'place_component: mirror the symbol' },
				subPartName: { type: 'string', description: 'place_component: sub-part name for multi-part symbols' },
				includePins: { type: 'boolean', description: 'get_snapshot: read pin geometry, default true' },
				items: { type: 'array', description: 'move_components: [{ designator | primitiveId, x, y, rotation?, mirror? }]; set_designator: [{ from | primitiveId, to?, x?, y?, rotation? }] — `to` renames, x / y / rotation moves / rotates the designator TEXT' },
				wires: { type: 'array', description: 'add_wires: [{ net?, points }] with horizontal / vertical polylines' },
				x: { type: 'number' },
				y: { type: 'number' },
				net: { type: 'string' },
				flagType: { type: 'string', enum: ['Power', 'Ground', 'AnalogGround', 'ProtectGround'] },
				size: { type: 'string', enum: ['A3', 'A4'] },
				from: { type: 'string' },
				to: { type: 'string' },
				designators: { type: 'array', items: { type: 'string' } },
				primitiveIds: { type: 'array', items: { type: 'string' } },
				pageUuid: { type: 'string' },
				pageName: { type: 'string', description: 'import_changes: target page opened automatically when inactive; add_wires: Source page name override (defaults to the active page)' },
				schematicName: { type: 'string', description: 'add_wires: Source schematic name override (defaults to the schematic owning the active page)' },
				projectId: { type: 'string', description: 'add_wires: Source project UUID override (defaults to the current project)' },
				force: { type: 'boolean', description: 'import_changes: default true; false shows the confirmation dialog (pendingConfirmation)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_check',
		description: 'Post-write verification (read-only): get_netlist returns the netlist text (pair with expect and verify yourself; an empty netlist comes back with empty:true and a warning — header-only output such as "PROTEL NETLIST 2.0" counts as empty, meaning nothing is connected yet); run_drc runs DRC (target: schematic / pcb; with strict, warnings also count as failures; the PCB result is IPCB_DrcResult — passed requires state "passed" with totalCount 0, errorCount is totalCount, and failedItems > 0 makes incomplete true, which is never a pass; legacy / grouped results count every non-warning severity, including "failed" and unknown types, as an error); get_unrouted lists PCB unconnected ratlines (paged query, starts the ratline calculation only when it is inactive; re-run once if the count looks stale). On EDA 3.x browser editions run_drc fails with UNSUPPORTED_IN_BROWSER before calling sch_Drc / pcb_Drc: both block the renderer thread (verified on 3.2.217: the consumer disappears and the runtime stays wedged until the page is refreshed), and browser calls cannot be aborted — use the desktop client for DRC; get_unrouted fails the same way on 3.x browser editions (pcb_Document.getRatlines / ratline calculation wedged the runtime on 3.2.217). ok:true + passed:false means "check failed", not a tool error; ok:true + incomplete:true means the DRC did not finish, so re-run it.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['get_netlist', 'run_drc', 'get_unrouted']),
				format: { type: 'string', description: 'get_netlist: defaults to Protel2' },
				expect: { type: 'array', description: 'get_netlist: expected [{ pin, net }] list (the raw netlist is returned; parsing is up to you)' },
				target: { type: 'string', enum: ['schematic', 'pcb'] },
				strict: { type: 'boolean', description: 'Default false; true counts warnings as failures' },
				includeGroups: { type: 'boolean', description: 'pcb drc: default true' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: READ_ONLY,
	},
	{
		name: 'eda_export',
		description: 'Save EDA-produced files (absorbs the old eda_save_file): presets export_bom / export_gerber / export_pick_place / export_step / export_pdf / export_netlist (the PCB or schematic interface is picked from the active document) plus `save_file` as the generic escape hatch for any file-returning API. export_netlist passes format as the netlist type (Protel2 / PADS / Allegro / JLCEDA / EasyEDA / DISA) and the API appends the matching suffix; BOM / pick-and-place format must be csv (default) or xlsx (netlist types are rejected with INVALID_PARAM before the API call). save_file resolves class names case-insensitively (PCB_ManufactureData works as pcb_ManufactureData). Desktop: with path writes directly (no overwrite; overwrite: true deletes first — it must be a real boolean), without path opens the save dialog; browser edition returns base64. BOM / pick-and-place files are UTF-16 LE + TSV. On the browser edition the returned file name can lack an extension (export_step "3D_File", export_pick_place "Pick_Place" on 3.2.217) — a warning reports it; save with the matching suffix (.step / .csv). PDF export works on the browser edition too (returns base64 / blobs like the other presets; verified on 4.1.128 browser). Do not use this for content you generate yourself.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['export_bom', 'export_gerber', 'export_pick_place', 'export_step', 'export_pdf', 'export_netlist', 'save_file']),
				format: { type: 'string', description: 'export_bom / export_pick_place: fileType, csv (default) or xlsx only — any other value raises INVALID_PARAM (an invalid fileType blocks the browser-edition renderer and drops the connection). export_netlist: netlist type (Protel2 / PADS / Allegro / JLCEDA / EasyEDA / DISA), passed as the netlistType parameter' },
				path: { type: 'string', description: 'Absolute target path (with file name); omit to open the save dialog; ignored on the browser edition which returns base64' },
				fileName: { type: 'string', description: 'export_netlist: base file name (the type suffix is appended); save_file: file name' },
				overwrite: { type: 'boolean', description: 'Default false: existing file fails with SAVE_FAILED; true deletes first' },
				className: { type: 'string', description: 'save_file: file-returning API class (case-insensitive)' },
				method: { type: 'string', description: 'save_file: method name' },
				args: { type: 'array', items: {} },
				intent: { type: 'string', description: 'One-line purpose of this export (written to the log)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_task',
		description: 'Query a task state by taskId: after a lost response or TASK_TIMEOUT, read this to retrieve the late result instead of blindly retrying (retrying a write causes double imports / duplicate copper). Answered directly by the bridge.',
		inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false },
		annotations: READ_ONLY,
	},
	{
		name: 'eda_view',
		description: 'Visual verification: take_screenshot takes a 2D image; take_screenshot_3d opens the PCB 3D preview and captures it (v4.1.112+; keepPreview: false closes the preview page; on EDA 3.x browser editions it fails fast with UNSUPPORTED_IN_BROWSER before calling EDA — the 3D preview wedged the runtime on 3.2.217, so use take_screenshot 2D there); render_page renders a schematic page (or an explicit region) to a png / svg file (v4.1.83+; pass page to target a specific page — renderRegion and the auto-fit both read the active page, so the tool opens the target page first and retries once if the render still reports not active; on EDA 3.x browser editions it fails fast with UNSUPPORTED_IN_BROWSER before calling EDA — renderRegion wedged the runtime on 3.2.217); zoom_to_all / zoom_to_region / zoom_to_selected adjust the viewport (zoom_to_region maps x1 / x2 to left / right and y1 / y2 to top / bottom of dmt_EditorControl.zoomToRegion(left, right, top, bottom, tabId?), normalizing left<right and top>bottom because PCB Y grows upward and top<bottom is a no-op on 3.2.217). The capture APIs are all beta; desktop writes via path, browser edition returns base64.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['take_screenshot', 'take_screenshot_3d', 'render_page', 'zoom_to_all', 'zoom_to_region', 'zoom_to_selected']),
				tabId: { type: 'string' },
				keepPreview: { type: 'boolean', description: 'take_screenshot_3d: default false closes the preview page' },
				path: { type: 'string' },
				fileName: { type: 'string' },
				overwrite: { type: 'boolean' },
				page: { type: 'string', description: 'render_page: page name or UUID (default: the active schematic page)' },
				format: { type: 'string', enum: ['png', 'svg'], description: 'render_page: output format, default png' },
				width: { type: 'number', description: 'render_page: output pixel width; higher = finer resolution' },
				x1: { type: 'number', description: 'zoom_to_region / render_page: region bound (render_page uses schematic 10mil units; omitted = auto-fit to content)' },
				y1: { type: 'number', description: 'zoom_to_region / render_page: region bound' },
				x2: { type: 'number', description: 'zoom_to_region / render_page: region bound' },
				y2: { type: 'number', description: 'zoom_to_region / render_page: region bound' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
	{
		name: 'eda_order',
		description: 'Ordering entry (external action): order_pcb / order_smt / order_components / order_layout. Defaults to returning only the order-page URL — never opens a page or submits an order; pass open: true (a real boolean; anything else such as "yes" raises INVALID_PARAM, and the flag is validated before any EDA call) to open it via sys_Window.open (the browser edition fails with UNSUPPORTED_IN_BROWSER and puts the URL in the message; on EDA 3.x browser editions the manufacture-data URL APIs themselves block the renderer — verified on 3.2.217 — so every order action fails with UNSUPPORTED_IN_BROWSER; order from the EDA menu or the desktop client). Preconditions (DRC / BOM, explicit user request) are documented conventions enforced by your client-side write confirmations. layout has no schematic interface; the associated PCB is activated via the Board automatically.',
		inputSchema: {
			type: 'object',
			properties: {
				action: actionEnum(['order_pcb', 'order_smt', 'order_components', 'order_layout']),
				open: { type: 'boolean', description: 'Default false returns the URL only; true opens the order page' },
				confirm: { type: 'boolean', description: 'Legacy fallback only: when the URL APIs are missing (< v4.1.115), allows place*Order to open the in-EDA order dialog (no URL returned)' },
			},
			required: ['action'],
			additionalProperties: false,
		},
		annotations: WRITE,
	},
];

// 多窗口：所有 EDA 工具都接受可选的 window 参数（桥接在派发前取出并删除，扩展 handler 看不到它）
const WINDOW_SCHEMA = {
	type: 'string',
	description: 'Target EDA window when several are connected: a clientId (from eda_context / bridge.mjs status windows), a project UUID or a project name. Omit when only one EDA window is connected; with several connected, eda_context returns the window list and every other tool requires it.',
};
for (const tool of MCP_TOOLS) {
	if (EDA_TOOLS.has(tool.name) && tool.inputSchema?.properties) {
		tool.inputSchema.properties.window = WINDOW_SCHEMA;
	}
}

const SERVER_INSTRUCTIONS = `You are an agent operating JLCEDA Pro (EasyEDA Pro) through MCP.
- Prefer the semantic tools: eda_project (project / pages), eda_pcb / eda_schematic (explicit-coordinate editing), eda_check (post-write verification), eda_export (file output), eda_view (take_screenshot inspection), eda_library (library search / create / binding), eda_order (ordering, URL-only by default). eda_call / eda_script are fallbacks for what the semantic tools do not cover.
- Start every task with eda_context to read the runtime and version; use eda_project status for project / document state.
- The semantic tools (eda_pcb / eda_schematic / eda_library …) already probe versions and degrade for v3.2 internally — use them directly; do not hand-roll low-level APIs for actions they already cover. On failure handle by error.code: DOC_NOT_ACTIVE → open the target page with eda_project open_page; UNSUPPORTED_IN_VERSION → the capability does not exist on this version; DOC_TYPE_MISMATCH → switch to the right document type first.
- Only eda_call / eda_script require confirming the signature and enums with eda_api({ className, methodName }) first (never call unchecked; the parameter name is className, not class). Keyword search is eda_api({ query }).
- After wiring / changing connections run eda_check({ action: "get_netlist" }); after layout / routing run eda_check({ action: "run_drc", target: "pcb" }); use eda_view take_screenshot to inspect results visually. ok:true only means the call executed, not that the result is correct.
- Multiple EDA windows may be connected (each a client with its own project/page). eda_context returns window (the window that answered) and windows (all connected ones, with project/page). When more than one window is connected, eda_context without window returns only the windows list + hint, and every other tool fails with WINDOW_REQUIRED + windows unless you pass window: "<clientId or project name/uuid>". Pick the window whose project matches the user's request (ask the user when unsure), then pass the same window on every call of the task; never guess between windows. WINDOW_AMBIGUOUS means pass the clientId; WINDOW_OFFLINE / WINDOW_DISCONNECTED means that window's panel is closed — open Run API Gateway there or pick another window.
- eda_context.runtime === "browser" means the browser edition: no sys_* system APIs; eda_export returns base64 there (results over 256KB go to a blobs file) — write files with your own filesystem.
- eda_context.eda.privateEdition === true means a private deployment; it may be a dedicated client (runtime=desktop) or the browser edition — trust runtime.
- Long actions (start_auto_route / import_changes / take_screenshot_3d) get a 600s timeout budget; on TASK_TIMEOUT read eda_task first to retrieve the late result — never retry blindly (retrying a write causes double imports / duplicate copper).
- start_auto_route defaults to optimization: 1 and keeps existing routing; clearing requires explicit clearFirst: true, and removing conflicting primitives requires explicit existingPrimitiveMode. Check trackCount / unroutedCount in the reply — completed: true with trackCount 0 means nothing was routed (AUTO_ROUTE_NO_TRACKS).
- Ordering (eda_order) is an external action: only call it when the user explicitly asks; it returns the URL by default; open: true opens the page; the legacy fallback (confirm: true) opens the in-EDA order dialog where the user finishes the order — never claim an order was placed.
- For manual HTTP calls to /mcp send only Bearer + a unique idempotency key, never X-Client-Id / X-Lease-Id; EDA_NOT_CONNECTED means the extension is not connected to the bridge — check the extension panel status first.
- If the panel shows connected but you see extension-internal errors like undefined.forEach, refresh the browser page / reopen the client; restart the service only when the gateway process itself exited.`;

/** 以结构化工具错误返回给 Agent 的错误码（消息里可带 windows 清单等额外字段） */
const STRUCTURED_ERROR_CODES = new Set(['EDA_NOT_CONNECTED', 'WINDOW_REQUIRED', 'WINDOW_NOT_FOUND', 'WINDOW_AMBIGUOUS', 'WINDOW_OFFLINE', 'INVALID_PARAM']);

function toolErrorMessage(error) {
	const out = { code: error.code, message: error.message };
	if (error.extra && typeof error.extra === 'object') {
		Object.assign(out, error.extra);
	}
	return out;
}

async function callTool(name, toolArgs, ctx) {
	// eda_api({ query }) 由桥接侧 searchDocs 直接应答（§6）：不进任务队列、零 EDA 往返
	if (name === 'eda_api' && toolArgs.query) {
		const results = searchDocs(toolArgs.query, toolArgs.limit || 20);
		if (!results) {
			return { query: toolArgs.query, results: [], note: 'No API index get_snapshot yet: the extension uploads an index for the current EDA version automatically once connected.' };
		}
		return { query: toolArgs.query, edaVersion: docSnapshot.edaVersion, results };
	}
	switch (name) {
		case 'eda_task': {
			const task = tasks.get(toolArgs.taskId);
			if (!task) {
				return { taskId: toolArgs.taskId, state: 'unknown', message: 'Task not found or already cleaned up' };
			}
			return { taskId: task.id, state: task.state, result: task.result || null };
		}
		default: {
			if (!EDA_TOOLS.has(name)) {
				throw new HttpError(404, 'TOOL_NOT_FOUND', `Unknown tool: ${name}`);
			}
			const targetWindow = toolArgs.window === undefined || toolArgs.window === null ? '' : String(toolArgs.window).trim();
			const args = { ...toolArgs };
			delete args.window;
			// 多窗口且未指定 window：eda_context 直接返回窗口清单（只读、不进队列），让 Agent 先选窗口
			if (name === 'eda_context' && !targetWindow && candidateConsumers().length > 1) {
				return {
					ambiguous: true,
					windows: windowList(),
					hint: 'Multiple EDA windows are connected: call eda_context with window: "<clientId or project name>" to read one, and pass window on every other tool call.',
				};
			}
			let task;
			try {
				// 没有 idempotency key 时不要复用上一次结果；否则所有手动 tools/call 会命中同一个任务
				const key = ctx.idempotencyKey ? `${ctx.client}:${ctx.idempotencyKey}` : '';
				task = enqueueTask({ name, args, title: toolArgs.intent || name, idempotencyKey: key, client: ctx.client, target: targetWindow || undefined });
			}
			catch (error) {
				if (STRUCTURED_ERROR_CODES.has(error.code)) {
					return { isError: true, status: 'error', error: toolErrorMessage(error) };
				}
				throw error;
			}
			const result = await task.done;
			if (result.status === 'ok') {
				if (name === 'eda_context' && result.result && typeof result.result === 'object' && !Array.isArray(result.result)) {
					const client = clients.get(task.clientId);
					return { ...result.result, window: client ? windowSummary(client) : null, windows: windowList() };
				}
				return result.result;
			}
			return { isError: true, status: result.status, error: result.error, taskId: task.id };
		}
	}
}

function bearerToken(req) {
	const matched = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
	return matched ? matched[1].trim() : '';
}

async function handleMcp(req, res) {
	const origin = req.headers.origin;
	if (origin && !originAllowed(origin)) {
		fail(res, 403, 'FORBIDDEN_ORIGIN', '来源不被允许');
		return;
	}
	const token = bearerToken(req);
	if (token !== agentToken && !panelTokens.has(token)) {
		fail(res, 401, 'UNAUTHORIZED', 'MCP 令牌无效');
		return;
	}
	if (req.method !== 'POST') {
		// Streamable HTTP：服务端不主动推送，GET / DELETE 直接拒绝
		res.writeHead(req.method === 'DELETE' ? 204 : 405, corsHeaders(req));
		res.end();
		return;
	}
	const raw = await readBody(req);
	let message;
	try {
		message = JSON.parse(raw);
	}
	catch {
		fail(res, 400, 'BAD_JSON', 'JSON-RPC 请求体不合法');
		return;
	}
	const client = mcpClientOf(req);
	const reply = (id, result) => ({ jsonrpc: '2.0', id, result });
	const handle = async (item) => {
		if (DEBUG) {
			log('debug', 'mcp request', String(item.method));
		}
		switch (item.method) {
			case 'initialize': {
				const candidates = candidateConsumers();
				const runtime = candidates[0]?.context?.runtime;
				const runtimeNote = (runtime === 'browser'
					? '\n- 当前连接的是在线浏览器版（runtime=browser），没有 sys_* 等桌面系统接口。'
					: runtime === 'desktop'
						? '\n- 当前连接的是桌面客户端（runtime=desktop）。'
						: '')
					+ (candidates.length > 1
						? `\n- ${candidates.length} EDA windows are connected: call eda_context to list windows, then pass window (clientId or project name/uuid) on every tool call; never guess.`
						: '');
				return reply(item.id, { protocolVersion: item.params?.protocolVersion || '2025-06-18', capabilities: { tools: { listChanged: false } }, serverInfo: { name: SERVICE, version: VERSION }, instructions: SERVER_INSTRUCTIONS + runtimeNote });
			}
			case 'notifications/initialized':
			case 'notifications/cancelled':
			case 'notifications/progress':
				return null;
			case 'ping':
				return reply(item.id, {});
			case 'tools/list':
				return reply(item.id, { tools: MCP_TOOLS });
			case 'tools/call': {
				const name = item.params?.name;
				const toolArgs = item.params?.arguments || {};
				const meta = item.params?._meta || {};
				const idempotencyKey = meta['claudecode/toolUseId'] || meta.idempotencyKey || '';
				try {
					const out = await callTool(name, toolArgs, { client, idempotencyKey });
					if (out && out.isError) {
						const { isError, ...rest } = out;
						return reply(item.id, { content: [{ type: 'text', text: JSON.stringify(rest, null, 1) }], isError: true });
					}
					return reply(item.id, { content: [{ type: 'text', text: typeof out === 'string' ? out : JSON.stringify(out, null, 1) }] });
				}
				catch (error) {
					if (error instanceof HttpError) {
						return { jsonrpc: '2.0', id: item.id, error: { code: -32602, message: error.message } };
					}
					log('error', `mcp tool ${name} failed`, String(error?.stack || error));
					return { jsonrpc: '2.0', id: item.id, error: { code: -32603, message: 'internal error' } };
				}
			}
			default:
				if (String(item.method || '').startsWith('notifications/')) {
					return null;
				}
				return { jsonrpc: '2.0', id: item.id, error: { code: -32601, message: `method not found: ${item.method}` } };
		}
	};
	const responses = (await Promise.all((Array.isArray(message) ? message : [message]).map(handle))).filter(Boolean);
	if (!responses.length) {
		res.writeHead(202, corsHeaders(req));
		res.end();
		return;
	}
	const body = JSON.stringify(Array.isArray(message) ? responses : responses[0]);
	res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...corsHeaders(req) });
	res.end(body);
}

/* ------------------------------------------------------------------ */
/* HTTP 路由                                                            */
/* ------------------------------------------------------------------ */

let listenPort = 0;

function statusPayload() {
	const consumer = consumers()[0] || null;
	const context = consumer?.context || null;
	const counts = { queued: 0, dispatched: 0, claimed: 0, running: 0, total: 0 };
	for (const task of tasks.values()) {
		if (counts[task.state] !== undefined) {
			counts[task.state]++;
		}
		if (!task.finishedAt) {
			counts.total++;
		}
	}
	return {
		service: SERVICE,
		version: VERSION,
		protocol: PROTOCOL,
		port: listenPort,
		uptime: Math.round(process.uptime()),
		client: consumer ? { clientId: consumer.id, online: isOnline(consumer), lastSeen: consumer.lastSeen, eda: consumer.eda, project: context?.project || null, document: context?.document || null, page: context?.page || null } : null,
		clients: [...clients.values()].map(c => ({ clientId: c.id, online: isOnline(c), lastSeen: c.lastSeen, eda: c.eda, project: c.context?.project?.name || null, page: c.context?.page?.name || null })),
		windows: windowList(),
		tasks: counts,
	};
}

function activityPayload(limit = 50) {
	return [...tasks.values()]
		.sort((a, b) => b.createdAt - a.createdAt)
		.slice(0, Math.max(1, Math.min(200, limit)))
		.map(task => ({
			id: task.id,
			name: task.name,
			title: task.title,
			client: task.client,
			state: task.state,
			createdAt: task.createdAt,
			finishedAt: task.finishedAt || null,
			durationMs: task.result?.durationMs ?? null,
			error: task.result?.error || null,
		}));
}

async function handleRequest(req, res) {
	res.req = req;
	try {
		const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
		const pathname = url.pathname;
		if (req.method === 'OPTIONS') {
			res.writeHead(204, corsHeaders(req));
			res.end();
			return;
		}
		// 防 DNS 重绑定：Host 必须是本机回环地址
		if (config.host === '127.0.0.1' || config.host === 'localhost') {
			const host = String(req.headers.host || '').toLowerCase();
			if (host !== `127.0.0.1:${listenPort}` && host !== `localhost:${listenPort}` && host !== `[::1]:${listenPort}`) {
				fail(res, 403, 'FORBIDDEN_HOST', 'Host 头不被允许');
				return;
			}
		}
		if (pathname === '/mcp') {
			await handleMcp(req, res);
			return;
		}
		if (pathname === '/v1/health') {
			// pairingCode 仅在健康检查里返回给本机回环请求：Agent 自动拉起服务后用户可能看不到服务窗口，
			// Agent 读到码后转述给用户，在 EDA 设置里输入；公网外发请求不带此字段
			const loopback = /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i.test(String(req.headers.host || '').toLowerCase());
			ok(res, {
				service: SERVICE,
				version: VERSION,
				protocol: PROTOCOL,
				uptime: Math.round(process.uptime()),
				port: listenPort,
				authRequired: true,
				paired: panelTokens.size > 0,
				autoPair: !!config.autoPair && isOriginTrusted(String(req.headers.origin || '')),
				...(loopback && !isOriginTrusted(String(req.headers.origin || '')) && !panelTokens.size ? { pairingCode: pairCode, pairingCodeExpiresInMs: Math.max(0, PAIR_ROTATE_MS - (now() - pairCodeAt)) } : {}),
			});
			return;
		}
		if (pathname === '/v1/pair') {
			if (req.method !== 'POST') {
				throw new HttpError(405, 'METHOD_NOT_ALLOWED', '仅支持 POST');
			}
			const body = await jsonBody(req);
			ok(res, pair(body.code, body.clientInfo, String(req.headers.origin || '')));
			return;
		}
		requireAuth(req, pathname === '/v1/status' && req.method === 'GET');
		const method = req.method;
		const segments = pathname.split('/').filter(Boolean); // ['v1', ...]
		const clientId = clientIdOf(req);
		if (clientId) {
			touchClient(clientId);
		}

		// ---- 桥接通道 ----
		if (pathname === '/v1/status' && method === 'GET') {
			ok(res, statusPayload());
			return;
		}
		if (pathname === '/v1/activity' && method === 'GET') {
			ok(res, { activity: activityPayload(Number(url.searchParams.get('limit')) || 50) });
			return;
		}
		if (pathname === '/v1/bridge/info' && method === 'GET') {
			ok(res, { bridgeId, name: 'EDA Run API Gateway', version: VERSION, protocol: PROTOCOL, configRev, serverTime: now() });
			return;
		}
		if (pathname === '/v1/mcp/config' && method === 'GET') {
			ok(res, {
				url: `http://${config.host}:${listenPort}/mcp`,
				token: agentToken,
				stdio: { command: 'node', args: [path.join(PKG_DIR, 'bridge.mjs'), '--mcp-stdio'], cwd: PKG_DIR },
				cli: { command: 'node', script: path.join(PKG_DIR, 'bridge.mjs'), cwd: PKG_DIR },
			});
			return;
		}
		if (pathname === '/v1/bridge/heartbeat' && method === 'POST') {
			const body = await jsonBody(req);
			if (!body.clientId) {
				throw new HttpError(400, 'BAD_REQUEST', '缺少 clientId');
			}
			const client = touchClient(body.clientId, body.leaseId, { eda: body.eda || null, context: body.context || null });
			const pending = [...tasks.values()].filter(task => task.clientId === client.id && ['queued', 'dispatched', 'claimed', 'running'].includes(task.state)).length;
			ok(res, { serverTime: now(), configRev, pendingTasks: pending, protocol: PROTOCOL, paired: true });
			return;
		}
		if (pathname === '/v1/bridge/clients' && method === 'GET') {
			ok(res, {
				clients: windowList().map((w) => {
					const c = clients.get(w.clientId);
					return { ...w, leaseId: c?.leaseId || '', eda: c?.eda || null, projectName: w.project?.name || null, pageName: w.page?.name || null };
				}),
			});
			return;
		}
		if (pathname === '/v1/bridge/disconnect' && method === 'POST') {
			// 只允许断开请求头 X-Client-Id 自己，不接受按任意 clientId 踢人
			if (!clientId) {
				throw new HttpError(400, 'BAD_REQUEST', '缺少 X-Client-Id');
			}
			const body = await jsonBody(req).catch(() => ({}));
			if (body.clientId && String(body.clientId) !== clientId) {
				throw new HttpError(400, 'BAD_REQUEST', '只能断开自己的 clientId');
			}
			const disconnected = disconnectClient(clientId);
			sweepTasks();
			ok(res, { clientId, disconnected });
			return;
		}
		if (pathname === '/v1/bridge/tasks' && method === 'GET') {
			if (!clientId) {
				throw new HttpError(400, 'BAD_REQUEST', '缺少 X-Client-Id');
			}
			const leaseId = String(url.searchParams.get('leaseId') || req.headers['x-lease-id'] || '');
			const existing = clientPolls.get(clientId);
			if (existing && existing.leaseId && leaseId && existing.leaseId !== leaseId) {
				throw new HttpError(409, 'CLIENT_BUSY', '另一宿主正在消费任务');
			}
			if (existing) {
				clientPolls.delete(clientId);
				existing.deliver([]);
			}
			const client = touchClient(clientId, leaseId);
			client.lastPoll = now();
			pump();
			if (client.inbox.length) {
				const tasksOut = client.inbox.map(publicTask);
				client.inbox = [];
				ok(res, { tasks: tasksOut });
				return;
			}
			const wait = Math.max(0, Math.min(Number(url.searchParams.get('wait')) || 20000, 30000));
			client.pollActive = true;
			const tasksOut = await new Promise((resolve) => {
				const timer = setTimeout(() => {
					clientPolls.delete(clientId);
					client.pollActive = false;
					resolve([]);
				}, wait);
				clientPolls.set(clientId, {
					leaseId,
					deliver: (items) => {
						clearTimeout(timer);
						client.pollActive = false;
						resolve(items);
					},
				});
			});
			ok(res, { tasks: tasksOut });
			return;
		}
		if (segments[0] === 'v1' && segments[1] === 'bridge' && segments[2] === 'tasks' && segments[3]) {
			const task = findTask(segments[3]);
			const action = segments[4];
			if (!action && method === 'GET') {
				ok(res, { task: { ...publicTask(task), state: task.state, result: task.result || null } });
				return;
			}
			requireTaskClient(req, task);
			if (action === 'claim' && method === 'POST') {
				if (['done', 'error', 'rejected', 'expired', 'unknown', 'timeout'].includes(task.state)) {
					throw new HttpError(409, 'TASK_EXPIRED', '任务已结束');
				}
				task.state = 'claimed';
				task.claimedAt = now();
				task.expiresAt = now() + task.timeoutMs;
				const client = clients.get(clientId);
				if (client) {
					client.inbox = client.inbox.filter(item => item !== task);
				}
				ok(res, { taskId: task.id, state: task.state, expiresAt: task.expiresAt });
				return;
			}
			if (action === 'status' && method === 'POST') {
				const body = await jsonBody(req);
				if (body.status === 'running' && ['claimed', 'running'].includes(task.state)) {
					task.state = 'running';
				}
				ok(res, { taskId: task.id, state: task.state });
				return;
			}
			if (action === 'progress' && method === 'POST') {
				ok(res, { taskId: task.id });
				return;
			}
			if (action === 'result' && method === 'POST') {
				const body = await jsonBody(req);
				if (task.result) {
					ok(res, { taskId: task.id, duplicate: true });
					return;
				}
				const status = ['ok', 'error', 'rejected', 'unknown', 'expired'].includes(body.status) ? body.status : 'error';
				const result = { status, result: body.result, error: body.error, durationMs: body.durationMs, truncated: !!body.truncated, blobPath: body.blobPath || null };
				if (['timeout', 'unknown'].includes(task.state) || task.cancelled) {
					task.result = result;
					ok(res, { taskId: task.id, late: true });
					return;
				}
				finishTask(task, status, result);
				ok(res, { taskId: task.id });
				return;
			}
		}

		// ---- 日志、诊断、文件、文档 ----
		if (pathname === '/v1/logs' && method === 'GET') {
			const tail = Math.min(Number(url.searchParams.get('tail')) || 200, 2000);
			const lines = fs.existsSync(LOG_FILE) ? fs.readFileSync(LOG_FILE, 'utf8').split('\n').filter(Boolean).slice(-tail) : [];
			ok(res, { file: LOG_FILE, lines });
			return;
		}
		if (pathname === '/v1/diagnostics/run' && method === 'POST') {
			const checks = [];
			const nodeOk = Number(process.versions.node.split('.')[0]) >= 20;
			checks.push({ id: 'node', name: 'Node.js', ok: nodeOk, detail: process.version });
			checks.push({ id: 'port', name: '监听端口', ok: true, detail: `${config.host}:${listenPort}` });
			const online = onlineClients();
			checks.push({ id: 'eda', name: 'EDA 扩展', ok: online.length > 0, detail: online.length ? `${online.length} 个已连接（${online.map(c => c.eda?.version || '未知版本').join(', ')}）` : '没有已连接的 EDA 扩展' });
			checks.push({ id: 'docs', name: 'API 索引快照', ok: !!docSnapshot, detail: docSnapshot ? `${docSnapshot.types?.length || 0} 个类型（EDA ${docSnapshot.edaVersion || '?'}）` : '尚未上传' });
			ok(res, { checks, serverTime: now() });
			return;
		}
		if (pathname === '/v1/blobs' && method === 'POST') {
			const body = await jsonBody(req);
			const meta = storeBlob({ name: body.name, mime: body.mime || 'application/json', data: body.data });
			ok(res, { handle: meta.id, path: meta.path, bytes: meta.bytes });
			return;
		}
		if (pathname === '/v1/docs/get_snapshot' && method === 'PUT') {
			const body = await jsonBody(req);
			if (!Array.isArray(body.types)) {
				throw new HttpError(400, 'BAD_REQUEST', '缺少 types');
			}
			saveDocSnapshot({ edaVersion: body.edaVersion, createdAt: now(), types: body.types });
			log('info', `api get_snapshot uploaded: ${body.types.length} types (EDA ${body.edaVersion})`);
			ok(res, { types: body.types.length, edaVersion: body.edaVersion });
			return;
		}
		if (pathname === '/v1/docs/get_snapshot' && method === 'GET') {
			ok(res, { get_snapshot: docSnapshot ? { edaVersion: docSnapshot.edaVersion, createdAt: docSnapshot.createdAt, types: docSnapshot.types.length } : null });
			return;
		}

		throw new HttpError(404, 'NOT_FOUND', `未知的接口：${method} ${pathname}`);
	}
	catch (error) {
		if (res.headersSent) {
			res.end();
			return;
		}
		if (error instanceof HttpError) {
			fail(res, error.status, error.code, error.message);
			return;
		}
		log('error', `request ${req.method} ${req.url} failed`, String(error?.stack || error));
		fail(res, 500, 'INTERNAL', '服务内部错误');
	}
}

/* ------------------------------------------------------------------ */
/* WebSocket RPC 通道（浏览器版回退：JLCONE 等内嵌 Chromium 会按 PNA 拦截   */
/* 公网页面 fetch 127.0.0.1，但允许 WebSocket）                          */
/* ------------------------------------------------------------------ */

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const WS_MAX_MESSAGE = 64 * 1024 * 1024;

function wsEncodeFrame(opcode, payload = Buffer.alloc(0)) {
	const len = payload.length;
	let header;
	if (len < 126) {
		header = Buffer.alloc(2);
		header[1] = len;
	}
	else if (len < 65536) {
		header = Buffer.alloc(4);
		header[1] = 126;
		header.writeUInt16BE(len, 2);
	}
	else {
		header = Buffer.alloc(10);
		header[1] = 127;
		header.writeBigUInt64BE(BigInt(len), 2);
	}
	header[0] = 0x80 | opcode;
	return Buffer.concat([header, payload]);
}

function wsFakeRequest(method, url, headers, body, host) {
	const stream = Readable.from(body ? [Buffer.from(body, 'utf8')] : []);
	stream.method = method;
	stream.url = url;
	stream.headers = { ...headers, host };
	return stream;
}

function wsFakeResponse(req, finish) {
	let ended = false;
	return {
		req,
		headersSent: false,
		statusCode: 200,
		_headers: {},
		writeHead(status, headers) {
			this.statusCode = status;
			this._headers = headers || {};
			this.headersSent = true;
			return this;
		},
		end(body) {
			if (ended) {
				return;
			}
			ended = true;
			this.headersSent = true;
			const text = body === undefined || body === null ? '' : String(body);
			finish({ status: this.statusCode || 200, headers: this._headers || {}, body: text });
		},
	};
}

function attachWsConnection(socket, req, head) {
	const origin = String(req.headers.origin || '');
	const host = String(req.headers.host || '');
	let buffer = head && head.length ? Buffer.from(head) : Buffer.alloc(0);
	let fragments = [];
	let fragmentOpcode = 0;

	const sendFrame = (opcode, payload) => {
		try {
			socket.write(wsEncodeFrame(opcode, payload));
		}
		catch { /* socket closed */ }
	};
	const sendJson = payload => sendFrame(0x1, Buffer.from(JSON.stringify(payload), 'utf8'));

	const handleMessage = (text) => {
		let message;
		try {
			message = JSON.parse(text);
		}
		catch {
			sendJson({ id: null, status: 400, headers: {}, body: JSON.stringify({ ok: false, error: { code: 'BAD_JSON', message: '请求体不是合法的 JSON' } }) });
			return;
		}
		const id = message && message.id !== undefined ? message.id : null;
		if (!message || typeof message.path !== 'string' || typeof message.method !== 'string') {
			sendJson({ id, status: 400, headers: {}, body: JSON.stringify({ ok: false, error: { code: 'BAD_REQUEST', message: 'invalid ws rpc message' } }) });
			return;
		}
		const headers = {};
		for (const [key, value] of Object.entries(message.headers || {})) {
			headers[String(key).toLowerCase()] = String(value);
		}
		headers.host = host || headers.host || `127.0.0.1:${listenPort}`;
		// 以 WebSocket 握手的真实 Origin 为准，忽略消息里自报的 origin
		if (origin) {
			headers.origin = origin;
		}
		const body = typeof message.body === 'string' ? message.body : (message.body === undefined || message.body === null ? '' : String(message.body));
		const fakeReq = wsFakeRequest(String(message.method).toUpperCase(), message.path, headers, body, headers.host);
		let done = false;
		const finish = (out) => {
			if (done) {
				return;
			}
			done = true;
			sendJson({ id, ...out });
		};
		const fakeRes = wsFakeResponse(fakeReq, finish);
		handleRequest(fakeReq, fakeRes).catch((error) => {
			log('error', `ws request ${fakeReq.method} ${fakeReq.url} failed`, String(error?.stack || error));
			if (!fakeRes.headersSent) {
				finish({ status: 500, headers: { 'content-type': 'application/json; charset=utf-8' }, body: JSON.stringify({ ok: false, error: { code: 'INTERNAL', message: '服务内部错误' } }) });
			}
			else {
				finish({ status: fakeRes.statusCode || 200, headers: fakeRes._headers || {}, body: '' });
			}
		});
	};

	const processBuffer = () => {
		for (;;) {
			if (buffer.length < 2) {
				return;
			}
			const b0 = buffer[0];
			const b1 = buffer[1];
			const fin = (b0 & 0x80) !== 0;
			const opcode = b0 & 0x0F;
			const masked = (b1 & 0x80) !== 0;
			let len = b1 & 0x7F;
			let offset = 2;
			if (len === 126) {
				if (buffer.length < 4) {
					return;
				}
				len = buffer.readUInt16BE(2);
				offset = 4;
			}
			else if (len === 127) {
				if (buffer.length < 10) {
					return;
				}
				const big = buffer.readBigUInt64BE(2);
				if (big > BigInt(WS_MAX_MESSAGE)) {
					socket.destroy();
					return;
				}
				len = Number(big);
				offset = 10;
			}
			if (len > WS_MAX_MESSAGE) {
				socket.destroy();
				return;
			}
			let mask = null;
			if (masked) {
				if (buffer.length < offset + 4) {
					return;
				}
				mask = buffer.subarray(offset, offset + 4);
				offset += 4;
			}
			if (buffer.length < offset + len) {
				return;
			}
			const payload = Buffer.from(buffer.subarray(offset, offset + len));
			if (mask) {
				for (let i = 0; i < payload.length; i++) {
					payload[i] ^= mask[i % 4];
				}
			}
			buffer = buffer.subarray(offset + len);
			if (opcode === 0x8) {
				sendFrame(0x8, Buffer.alloc(0));
				socket.end();
				return;
			}
			if (opcode === 0x9) {
				sendFrame(0xA, payload);
				continue;
			}
			if (opcode === 0xA) {
				continue;
			}
			if (opcode === 0x1 || opcode === 0x2) {
				if (fin) {
					handleMessage(payload.toString('utf8'));
				}
				else {
					fragmentOpcode = opcode;
					fragments = [payload];
				}
				continue;
			}
			if (opcode === 0x0 && fragmentOpcode) {
				fragments.push(payload);
				if (fin) {
					const full = Buffer.concat(fragments);
					const op = fragmentOpcode;
					fragments = [];
					fragmentOpcode = 0;
					if (op === 0x1 || op === 0x2) {
						handleMessage(full.toString('utf8'));
					}
				}
			}
		}
	};

	socket.on('data', (chunk) => {
		buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
		processBuffer();
	});
	socket.on('error', () => { /* 客户端断开 */ });
	socket.on('close', () => { /* cleanup */ });
	processBuffer();
}

function handleUpgrade(req, socket, head) {
	const reject = (status, text) => {
		try {
			socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
		}
		catch { /* ignore */ }
		socket.destroy();
	};
	try {
		const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
		if (url.pathname !== '/ws') {
			reject(404, 'Not Found');
			return;
		}
		if (config.host === '127.0.0.1' || config.host === 'localhost') {
			const host = String(req.headers.host || '').toLowerCase();
			if (host !== `127.0.0.1:${listenPort}` && host !== `localhost:${listenPort}` && host !== `[::1]:${listenPort}`) {
				reject(403, 'Forbidden');
				return;
			}
		}
		const origin = String(req.headers.origin || '');
		if (origin && !originAllowed(origin)) {
			reject(403, 'Forbidden');
			return;
		}
		const key = req.headers['sec-websocket-key'];
		if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') {
			reject(400, 'Bad Request');
			return;
		}
		const accept = crypto.createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
		socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
		attachWsConnection(socket, req, head);
	}
	catch {
		socket.destroy();
	}
}

/* ------------------------------------------------------------------ */
/* stdio MCP 模式                                                       */
/* ------------------------------------------------------------------ */

function readEndpoint() {
	for (const dir of [APP_DIR, PKG_DIR]) {
		const endpoint = readJsonFile(path.join(dir, 'endpoint.json'), null);
		if (endpoint && Number(endpoint.port)) {
			return endpoint;
		}
	}
	return null;
}

async function serviceReachable(endpoint) {
	if (!endpoint?.port) {
		return false;
	}
	try {
		const res = await fetch(`http://127.0.0.1:${endpoint.port}/v1/health`, { signal: AbortSignal.timeout(1200) });
		return res.ok;
	}
	catch {
		return false;
	}
}

/** 先看 endpoint，再扫一遍端口段，避免 endpoint.json 过期 */
async function findService() {
	const existing = readEndpoint();
	if (existing && await serviceReachable(existing)) {
		return existing;
	}
	const [low, high] = Array.isArray(config.portRange) && config.portRange.length === 2 ? config.portRange.map(Number) : [49800, 49809];
	for (let port = low; port <= high; port++) {
		if (await serviceReachable({ port })) {
			return { port };
		}
	}
	return null;
}

/** stdio 模式：没有运行中的服务时，自动拉起一个后台桥接进程 */
async function ensureService() {
	const existing = await findService();
	if (existing) {
		return existing;
	}
	try {
		const child = spawn(process.execPath, [fileURLToPath(import.meta.url)], {
			detached: true,
			stdio: 'ignore',
			windowsHide: true,
			env: process.env,
		});
		child.unref();
	}
	catch { /* fall through to polling */ }
	for (let i = 0; i < 50; i++) {
		await sleep(200);
		const endpoint = await findService();
		if (endpoint) {
			return endpoint;
		}
	}
	return null;
}

/* ------------------------------------------------------------------ */
/* CLI 模式（不注册 MCP 的 Agent 通过本地命令调用工具）                  */
/* ------------------------------------------------------------------ */

function cliError(message, code = 2) {
	const error = new Error(message);
	error.cliCode = code;
	throw error;
}

async function readStdinText() {
	let data = '';
	for await (const chunk of process.stdin) {
		data += chunk;
	}
	return data;
}

async function cliFetch(base, pathname, options = {}) {
	const { method = 'GET', token = '', body, timeoutMs = 10000, mcp = false } = options;
	const headers = {};
	if (token) {
		headers.Authorization = `Bearer ${token}`;
	}
	if (body !== undefined) {
		headers['Content-Type'] = 'application/json';
	}
	if (mcp) {
		headers.Accept = 'application/json, text/event-stream';
		headers['X-Bridge-Client'] = 'cli';
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`${base}${pathname}`, {
			method,
			headers,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: controller.signal,
		});
		const text = await res.text();
		let json = null;
		try {
			json = text ? JSON.parse(text) : null;
		}
		catch { /* 非 JSON 响应由调用方处理 */ }
		return { res, text, json };
	}
	catch (error) {
		if (error?.name === 'AbortError') {
			cliError(`request to ${base}${pathname} timed out after ${timeoutMs} ms`, 2);
		}
		cliError(`cannot reach local bridge at ${base}: ${error?.message || error}`, 2);
	}
	finally {
		clearTimeout(timer);
	}
}

async function cliResolveBase(autoStart) {
	if (process.env.EASYEDA_GATEWAY_URL) {
		const base = String(process.env.EASYEDA_GATEWAY_URL).replace(/\/+$/, '');
		const health = await cliFetch(base, '/v1/health', { timeoutMs: 3000 });
		if (!health.res.ok || health.json?.data?.service !== SERVICE) {
			cliError(`EASYEDA_GATEWAY_URL is not a reachable ${SERVICE} service: ${base}`, 2);
		}
		return base;
	}
	let endpoint = await findService();
	if (!endpoint && autoStart) {
		endpoint = await ensureService();
	}
	if (!endpoint) {
		cliError('local bridge service is not running; run start-gateway.bat (macOS/Linux: sh start-gateway.sh) once, or run a call/tools command without --no-start to start it in the background', 2);
	}
	return `http://127.0.0.1:${endpoint.port}`;
}

function cliToken() {
	const override = typeof args.token === 'string' ? args.token : '';
	return process.env.EASYEDA_GATEWAY_TOKEN || override || agentToken;
}

async function cliMcp(base, token, payload, timeoutMs) {
	const out = await cliFetch(base, '/mcp', { method: 'POST', token, body: payload, timeoutMs, mcp: true });
	if (!out.res.ok) {
		const err = out.json?.error;
		cliError(`bridge returned HTTP ${out.res.status}${err ? `: ${err.code || ''} ${err.message || ''}`.trimEnd() : ''}`, 2);
	}
	if (!out.json) {
		cliError(`bridge returned an invalid JSON response (HTTP ${out.res.status})`, 2);
	}
	if (out.json.error) {
		const err = out.json.error;
		cliError(`MCP error${err.code !== undefined ? ` ${err.code}` : ''}: ${err.message || JSON.stringify(err)}`, 2);
	}
	return out.json;
}

async function cliInitialize(base, token) {
	await cliMcp(base, token, {
		jsonrpc: '2.0',
		id: 1,
		method: 'initialize',
		params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'easyeda-gateway-cli', version: VERSION } },
	}, 15000);
}

async function runCli(command) {
	try {
		if (command === 'status') {
			const base = await cliResolveBase(false);
			const health = await cliFetch(base, '/v1/health', { timeoutMs: 3000 });
			if (!health.res.ok || health.json?.data?.service !== SERVICE) {
				cliError(`not a ${SERVICE} service at ${base}`, 2);
			}
			const token = cliToken();
			const status = await cliFetch(base, '/v1/status', { token, timeoutMs: 5000 });
			if (!status.res.ok) {
				const err = status.json?.error;
				cliError(`bridge returned HTTP ${status.res.status}${err ? `: ${err.code || ''} ${err.message || ''}`.trimEnd() : ''}`, 2);
			}
			const data = status.json?.data || {};
			const consumer = data.consumer || null;
			const windows = Array.isArray(data.windows) ? data.windows : [];
			const onlineWindows = windows.filter(w => w && w.online);
			const out = {
				service: data.service || SERVICE,
				version: data.version || health.json?.data?.version || null,
				protocol: data.protocol ?? health.json?.data?.protocol ?? null,
				port: data.port ?? health.json?.data?.port ?? null,
				paired: !!health.json?.data?.paired,
				edaConnected: onlineWindows.length > 0 || !!(consumer && consumer.online),
				eda: consumer?.eda || onlineWindows[0]?.edaVersion || null,
				project: consumer?.project || null,
				document: consumer?.document || null,
				page: consumer?.page || null,
				windows: windows.map(w => ({
					clientId: w.clientId,
					online: !!w.online,
					busy: !!w.busy,
					project: w.project || null,
					document: w.document || null,
					page: w.page || null,
					edaVersion: w.edaVersion || null,
					runtime: w.runtime || null,
				})),
				tasks: data.tasks || null,
			};
			if (!out.edaConnected) {
				out.hint = 'EDA extension is not connected: open Run API Gateway from the EDA menu and keep the panel open or minimized.';
			}
			else if (onlineWindows.length > 1) {
				out.hint = 'Multiple EDA windows are connected — pass --window <clientId or project name> to call (or set EASYEDA_GATEWAY_WINDOW), and pass "window" in MCP tool arguments.';
			}
			// EDA 扩展还连不上、且该来源不走自动配对时，把当前配对码透出，让 Agent 转述给用户
			const healthData = health.json?.data || {};
			if (healthData.pairingCode) {
				out.pairingCode = healthData.pairingCode;
				out.pairingNote = `the EDA extension must enter this pairing code in Run API Gateway -> Settings -> Connection (valid for ${Math.round((healthData.pairingCodeExpiresInMs || 0) / 60000)} minutes, then it rotates) — relay it to the user in your reply`;
			}
			console.log(JSON.stringify(out, null, 2));
			return;
		}
		if (command === 'tools') {
			const base = await cliResolveBase(!args['no-start']);
			const token = cliToken();
			await cliInitialize(base, token);
			const response = await cliMcp(base, token, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, 15000);
			const tools = Array.isArray(response.result?.tools) ? response.result.tools : [];
			if (args.json) {
				console.log(JSON.stringify({ count: tools.length, tools }, null, 2));
			}
			else {
				console.log(JSON.stringify({
					count: tools.length,
					tools: tools.map(tool => ({
						name: tool.name,
						description: String(tool.description || '').replace(/\s+/g, ' ').slice(0, 160),
					})),
				}, null, 2));
			}
			return;
		}
		if (command === 'call') {
			const tool = args._[1];
			if (!tool) {
				cliError('usage: node bridge.mjs call <tool> [--args \'<json>\' | --args-file <path>] [--window <target>]', 2);
			}
			let rawArgs = '{}';
			if (typeof args['args-file'] === 'string') {
				if (args['args-file'] === '-') {
					rawArgs = await readStdinText();
				}
				else {
					try {
						rawArgs = fs.readFileSync(path.resolve(process.cwd(), args['args-file']), 'utf8');
					}
					catch (error) {
						cliError(`cannot read --args-file: ${error?.message || error}`, 2);
					}
				}
			}
			else if (typeof args.args === 'string') {
				rawArgs = args.args === '-' ? await readStdinText() : args.args;
			}
			else if (args._[2] !== undefined) {
				rawArgs = args._[2] === '-' ? await readStdinText() : String(args._[2]);
			}
			let toolArgs;
			try {
				toolArgs = JSON.parse(rawArgs);
			}
			catch (error) {
				cliError(`tool arguments are not valid JSON: ${error?.message || error}`, 2);
			}
			if (!toolArgs || typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
				cliError('tool arguments must be a JSON object', 2);
			}
			if (args.window === true) {
				cliError('--window requires a value (clientId, project UUID or project name)', 2);
			}
			const flagWindow = typeof args.window === 'string' ? args.window.trim() : '';
			const existingWindow = typeof toolArgs.window === 'string' ? toolArgs.window.trim() : '';
			const envWindow = String(process.env.EASYEDA_GATEWAY_WINDOW || '').trim();
			const windowTarget = flagWindow || (existingWindow ? '' : envWindow);
			if (flagWindow && existingWindow && flagWindow !== existingWindow) {
				console.error(`[easyeda-gateway] --window "${flagWindow}" overrides arguments.window "${existingWindow}"`);
			}
			if (tool !== 'eda_task' && windowTarget) {
				toolArgs.window = windowTarget;
			}
			const timeoutValue = Number(args.timeout);
			const timeoutMs = Number.isFinite(timeoutValue) && timeoutValue > 0 ? timeoutValue : 620000;
			const idempotencyKey = typeof args['idempotency-key'] === 'string' && args['idempotency-key']
				? args['idempotency-key']
				: crypto.randomUUID();
			const base = await cliResolveBase(!args['no-start']);
			const token = cliToken();
			await cliInitialize(base, token);
			const response = await cliMcp(base, token, {
				jsonrpc: '2.0',
				id: 2,
				method: 'tools/call',
				params: { name: tool, arguments: toolArgs, _meta: { idempotencyKey } },
			}, timeoutMs);
			if (args.raw) {
				console.log(JSON.stringify(response, null, 2));
				process.exitCode = response.result?.isError ? 1 : 0;
				return;
			}
			const result = response.result;
			const content = Array.isArray(result?.content) ? result.content : [];
			const texts = content.filter(item => item && item.type === 'text' && typeof item.text === 'string').map(item => item.text);
			const output = texts.length ? texts.join('\n') : JSON.stringify(result ?? response, null, 2);
			process.stdout.write(output.endsWith('\n') ? output : `${output}\n`);
			process.exitCode = result?.isError ? 1 : 0;
			return;
		}
		cliError(`unknown CLI command: ${command} (supported: status / tools / call)`, 2);
	}
	catch (error) {
		if (error?.cliCode) {
			console.error(`[easyeda-gateway] ${error.message}`);
			process.exitCode = error.cliCode;
			return;
		}
		throw error;
	}
}

async function runStdio() {
	// MCP 客户端关闭 stdout 时不要在写入时崩溃
	process.stdout.on('error', (error) => {
		if (error.code === 'EPIPE') {
			process.exit(0);
		}
	});
	const fixedUrl = process.env.EASYEDA_GATEWAY_URL || '';
	const envWindow = String(process.env.EASYEDA_GATEWAY_WINDOW || '').trim();
	let base = fixedUrl;
	const token = process.env.EASYEDA_GATEWAY_TOKEN || agentToken;
	let client = safeClientName(process.env.EASYEDA_GATEWAY_CLIENT || 'stdio');
	async function ensureBase() {
		if (fixedUrl) {
			return fixedUrl;
		}
		const endpoint = await ensureService();
		if (!endpoint) {
			throw new Error('local service is not reachable');
		}
		base = `http://127.0.0.1:${endpoint.port}`;
		return base;
	}
	let edaWaitFailedAt = 0;
	async function waitForEdaOnline(ms = 8000) {
		const deadline = Date.now() + ms;
		while (Date.now() < deadline) {
			try {
				const res = await fetch(`${base}/v1/status`, {
					headers: { Authorization: `Bearer ${token}` },
					signal: AbortSignal.timeout(1200),
				});
				if (res.ok) {
					const body = await res.json();
					if (body?.data?.consumer?.online) {
						edaWaitFailedAt = 0;
						return true;
					}
				}
			}
			catch { /* service or EDA still coming up */ }
			await sleep(250);
		}
		edaWaitFailedAt = Date.now();
		return false;
	}
	async function postMcp(line) {
		const send = () => fetch(`${base}/mcp`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'X-Bridge-Client': client },
			body: line,
		});
		try {
			return await send();
		}
		catch (firstError) {
			if (fixedUrl) {
				throw firstError;
			}
			// 只有「连接被拒」（服务不在，请求未送达）才安全重试；连接中途断开（ECONNRESET 等）
			// 意味着请求可能已被旧服务受理并执行，重试会造成同一写任务双重执行
			const causeCode = String(firstError?.cause?.code || '');
			if (causeCode !== 'ECONNREFUSED') {
				throw firstError;
			}
			await ensureBase();
			return await send();
		}
	}
	if (!fixedUrl) {
		try {
			await ensureBase();
		}
		catch {
			console.error('[easyeda-gateway] local service is not reachable; run start-gateway.bat once.');
			process.exit(1);
		}
	}
	const rl = readline.createInterface({ input: process.stdin });
	for await (const line of rl) {
		if (!line.trim()) {
			continue;
		}
		let message;
		try {
			message = JSON.parse(line);
		}
		catch {
			continue;
		}
		// initialize 时记住 Agent 真名（clientInfo.name），后续转发用它标识；X-Bridge-Client 头用于日志与状态展示
		for (const item of Array.isArray(message) ? message : [message]) {
			if (item?.method === 'initialize' && item.params?.clientInfo?.name) {
				const seen = safeClientName(item.params.clientInfo.name);
				if (seen && seen !== 'external') {
					client = seen;
				}
			}
		}
		const id = Array.isArray(message) ? null : message.id;
		const method = Array.isArray(message) ? '' : String(message.method || '');
		// 环境变量 EASYEDA_GATEWAY_WINDOW：把该客户端固定到某个窗口（仅 EDA 工具，参数里已写明 window 时不覆盖）
		let outLine = line;
		if (envWindow && !Array.isArray(message) && message?.method === 'tools/call') {
			const params = message.params || {};
			const callArgs = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? params.arguments : null;
			if (params.name !== 'eda_task' && callArgs && !String(callArgs.window ?? '').trim()) {
				message.params = { ...params, arguments: { ...callArgs, window: envWindow } };
				outLine = JSON.stringify(message);
			}
		}
		try {
			let res = await postMcp(outLine);
			let text = await res.text();
			// 只对 tools/call 做该检查：initialize 的 instructions 文本同样含有 EDA_NOT_CONNECTED 字样，
			// 全文匹配会让 MCP 客户端在 EDA 未连接时每次启动都白等 8 秒
			if (!fixedUrl && method === 'tools/call' && id !== null && id !== undefined && text.includes('EDA_NOT_CONNECTED')) {
				// 30 秒内已等待失败过：EDA 确实离线，直接返回错误，避免离线期间每个调用都阻塞 8 秒
				if (Date.now() - edaWaitFailedAt > 30000 && await waitForEdaOnline(8000)) {
					res = await postMcp(outLine);
					text = await res.text();
				}
			}
			if (res.status === 202) {
				continue;
			}
			process.stdout.write(`${text}\n`);
		}
		catch (error) {
			if (id !== null && id !== undefined) {
				process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: `bridge unreachable: ${error.message}` } })}\n`);
			}
		}
	}
}

/* ------------------------------------------------------------------ */
/* 启动                                                                 */
/* ------------------------------------------------------------------ */

function listenOnce(server, port, host) {
	return new Promise((resolve, reject) => {
		const onError = (error) => {
			server.off('error', onError);
			reject(error);
		};
		server.once('error', onError);
		server.listen(port, host, () => {
			server.off('error', onError);
			resolve(port);
		});
	});
}

async function listenWithFallback(server) {
	const [low, high] = Array.isArray(config.portRange) && config.portRange.length === 2 ? config.portRange.map(Number) : [49800, 49809];
	if (config.port) {
		try {
			await listenOnce(server, config.port, config.host);
			return config.port;
		}
		catch (error) {
			if (config.portStrict) {
				throw error;
			}
			log('warn', `port ${config.port} is unavailable, trying ${low}-${high}`);
		}
	}
	for (let port = low; port <= high; port++) {
		try {
			await listenOnce(server, port, config.host);
			return port;
		}
		catch (error) {
			if (error.code !== 'EADDRINUSE' && error.code !== 'EACCES') {
				throw error;
			}
		}
	}
	throw new Error(`no free port in ${low}-${high}`);
}

function acquireLock() {
	const lockFile = path.join(APP_DIR, 'bridge.lock');
	try {
		if (fs.existsSync(lockFile)) {
			const pid = Number(fs.readFileSync(lockFile, 'utf8'));
			if (pid && pid !== process.pid) {
				try {
					process.kill(pid, 0);
					throw new Error(`another bridge is already running (pid ${pid})`);
				}
				catch (error) {
					if (error.message?.includes('another bridge')) {
						throw error;
					}
				}
			}
		}
		fs.writeFileSync(lockFile, String(process.pid));
	}
	catch (error) {
		if (error.message?.includes('another bridge')) {
			throw error;
		}
	}
	return () => safe(() => fs.unlinkSync(lockFile));
}

function printHelp() {
	console.log(`EDA Run API Gateway v${VERSION} (protocol ${PROTOCOL})

Usage:
  node bridge.mjs [options]
  node bridge.mjs --mcp-stdio
  node bridge.mjs status
  node bridge.mjs tools [--json]
  node bridge.mjs call <tool> [--args '<json>' | --args-file <path>] [--window <target>] [--timeout <ms>] [--idempotency-key <key>]

Options:
  --port <N>        Listen port (default: picked automatically in ${config.portRange[0]}-${config.portRange[1]})
  --host <H>        Listen address (default 127.0.0.1; a non-loopback address requires allowRemote=true in config.json)
  --no-start        CLI mode: do not start the bridge in the background when it is not running
  --window <target> CLI call: target EDA window when several are connected — clientId, project UUID or project name
  --json            CLI tools: print the full tool schemas
  --raw             CLI call: print the raw JSON-RPC response
  --help, --version

CLI mode (agents that cannot register MCP):
  node bridge.mjs call eda_context '{}'
  node bridge.mjs call eda_project --args-file tmp/args.json
  node bridge.mjs call eda_pcb --window my-board '{"action":"get_status"}'
  The CLI talks to the same local /mcp endpoint with the agent token; no MCP config is modified.
  Multiple EDA windows: run 'node bridge.mjs status' to list windows, then pass --window (or set
  EASYEDA_GATEWAY_WINDOW); MCP clients pass the same value as the tool argument "window".
  Exit codes: 0 success, 1 tool error, 2 connection / argument error.

Environment: EASYEDA_GATEWAY_HOME, EASYEDA_GATEWAY_PORT, EASYEDA_GATEWAY_HOST, EASYEDA_GATEWAY_DEBUG, EASYEDA_GATEWAY_TOKEN, EASYEDA_GATEWAY_URL, EASYEDA_GATEWAY_WINDOW`);
}

async function main() {
	if (args.help) {
		printHelp();
		return;
	}
	if (args.version) {
		console.log(VERSION);
		return;
	}
	const cliCommand = args._[0];
	if (cliCommand === 'status' || cliCommand === 'tools' || cliCommand === 'call') {
		await runCli(cliCommand);
		return;
	}
	if (args['mcp-stdio']) {
		await runStdio();
		return;
	}
	if (args.port !== undefined) {
		config.port = Number(args.port) || 0;
	}
	if (args.host !== undefined) {
		config.host = String(args.host);
	}
	if (process.env.EASYEDA_GATEWAY_PORT) {
		config.port = Number(process.env.EASYEDA_GATEWAY_PORT) || 0;
	}
	if (process.env.EASYEDA_GATEWAY_HOST) {
		config.host = process.env.EASYEDA_GATEWAY_HOST;
	}
	if (config.host !== '127.0.0.1' && config.host !== 'localhost' && !config.allowRemote) {
		console.error('[ERROR] Listening on a non-loopback address requires allowRemote=true in config.json; you are responsible for HTTPS and token safety.');
		process.exit(1);
	}
	const releaseLock = acquireLock();
	// 每次启动都重写一次，顺手清掉旧版本遗留的 agent / policy 字段
	saveConfig();
	loadDocSnapshot();

	const server = http.createServer((req, res) => {
		handleRequest(req, res).catch((error) => {
			log('error', 'unhandled request error', String(error?.stack || error));
			if (!res.headersSent) {
				fail(res, 500, 'INTERNAL', '服务内部错误');
			}
		});
	});
	server.keepAliveTimeout = 65000;
	server.headersTimeout = 66000;
	server.requestTimeout = 0;
	server.on('upgrade', handleUpgrade);
	listenPort = await listenWithFallback(server);
	const endpoint = { service: SERVICE, version: VERSION, protocol: PROTOCOL, host: config.host, port: listenPort, pid: process.pid, startedAt: new Date().toISOString() };
	for (const dir of [APP_DIR, PKG_DIR]) {
		safe(() => atomicWrite(path.join(dir, 'endpoint.json'), JSON.stringify(endpoint, null, 2)));
	}

	const sweep = setInterval(sweepTasks, 1000);
	const rotate = setInterval(() => {
		rotatePairCode();
		console.log(`\n[Pairing code] ${pairCode} (rotated)  -- rotates again in 10 minutes\n`);
	}, PAIR_ROTATE_MS);
	const copied = process.env.EASYEDA_GATEWAY_NO_CLIPBOARD !== '1' && copyToClipboard(pairCode);
	const stdioCommand = `node "${path.join(PKG_DIR, 'bridge.mjs')}" --mcp-stdio`;
	console.log('============================================================');
	console.log(`  Run API Gateway v${VERSION}  started`);
	console.log(`  Listening on : http://${config.host}:${listenPort}`);
	console.log(`  MCP endpoint : http://${config.host}:${listenPort}/mcp`);
	console.log(`  MCP token    : ${agentToken}`);
	console.log(`  stdio command: ${stdioCommand}`);
	if (config.autoPair) {
		console.log(`  Pairing      : auto for local / public EDA / intranet origins`);
	}
	console.log(`  Pairing code : ${pairCode}${copied ? ' (copied to clipboard)' : ''}`);
	console.log(`  Config dir   : ${APP_DIR}`);
	console.log('  In EasyEDA open Run API Gateway; enter the pairing code only for an unrecognized public custom domain.');
	console.log('  Press Ctrl+C to stop the service.');
	console.log('============================================================');
	log('info', `bridge started on ${config.host}:${listenPort}`, { pid: process.pid });

	let shuttingDown = false;
	const shutdown = (signal) => {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		log('info', `shutting down (${signal})`);
		clearInterval(sweep);
		clearInterval(rotate);
		for (const dir of [APP_DIR, PKG_DIR]) {
			safe(() => fs.unlinkSync(path.join(dir, 'endpoint.json')));
		}
		releaseLock();
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 1500).unref();
	};
	process.on('SIGINT', () => shutdown('SIGINT'));
	process.on('SIGTERM', () => shutdown('SIGTERM'));
	process.on('uncaughtException', (error) => {
		log('error', 'uncaught exception', String(error?.stack || error));
	});
	process.on('unhandledRejection', (reason) => {
		log('error', 'unhandled rejection', String(reason?.stack || reason));
	});
}

main().catch((error) => {
	console.error(`[ERROR] ${error?.message || error}`);
	log('error', 'startup failed', String(error?.stack || error));
	process.exit(1);
});
