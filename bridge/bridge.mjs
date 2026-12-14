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
import { fileURLToPath } from 'node:url';

/* ------------------------------------------------------------------ */
/* 常量与目录                                                           */
/* ------------------------------------------------------------------ */

const SERVICE = 'easyeda-gateway';
const VERSION = '1.0.0';
const PROTOCOL = 1;
const OFFLINE_MS = 30000; // 心跳与挂起中的长轮询在 30s 内都无活动即视为离线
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
	exports: path.join(APP_DIR, 'exports'),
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
/* 导出文件：Agent 写到本机，返回值带绝对路径                             */
/* ------------------------------------------------------------------ */

const EXPORT_MAX_BYTES = 64 * 1024 * 1024;

/** 客户端名做目录名：只允许字母数字和 . _ -，避免路径穿越 */
function safeClientName(name) {
	const value = String(name || '').trim();
	return /^[\w.-]{1,64}$/.test(value) ? value : 'external';
}

/** Agent 显示名：允许空格，去掉控制字符（只用于状态展示） */
function displayAgentName(name) {
	const value = String(name || '').trim().replace(/\p{Cc}/gu, '').slice(0, 64);
	return value || 'external';
}

function exportDir(client) {
	const dir = path.join(DIRS.exports, safeClientName(client));
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

function exportPath(name, client) {
	const safe = path.basename(String(name || '')).trim();
	if (!safe || safe === '.' || safe === '..' || !/^[^\s\\/:*?"<>|]{1,120}$/.test(safe)) {
		throw new HttpError(400, 'BAD_FILE_NAME', '文件名不合法（不能包含路径和特殊字符）');
	}
	return { safe, file: path.join(exportDir(client), safe) };
}

function listExports(client) {
	const dir = exportDir(client);
	return fs.readdirSync(dir)
		.filter(name => !name.startsWith('.'))
		.map((name) => {
			const stat = fs.statSync(path.join(dir, name));
			return { name, bytes: stat.size, updatedAt: Math.round(stat.mtimeMs), isFile: stat.isFile() };
		})
		.filter(item => item.isFile && item.bytes <= EXPORT_MAX_BYTES)
		.map(({ isFile, ...item }) => ({ ...item, client: safeClientName(client) }))
		.sort((a, b) => b.updatedAt - a.updatedAt)
		.slice(0, 100);
}

/** 不指定客户端时列出所有客户端目录里的导出文件 */
function listAllExports() {
	const out = [];
	for (const entry of fs.readdirSync(DIRS.exports, { withFileTypes: true })) {
		if (!entry.isDirectory()) {
			continue;
		}
		out.push(...listExports(entry.name));
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 200);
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
	constructor(status, code, message) {
		super(message);
		this.status = status;
		this.code = code;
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
	if (config.cors.includes(origin)) {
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

function requireAuth(req) {
	const matched = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization || '');
	const token = matched ? matched[1].trim() : '';
	if (!token || !panelTokens.has(token)) {
		throw new HttpError(401, 'UNAUTHORIZED', '令牌缺失或失效，请重新配对');
	}
	return token;
}

function clientIdOf(req) {
	return String(req.headers['x-client-id'] || '').trim();
}

/** MCP 客户端名称：只用于日志和导出目录，不参与任何权限判断 */
function mcpClientOf(req) {
	const explicit = String(req.headers['x-bridge-client'] || '').trim();
	if (explicit) {
		return safeClientName(explicit);
	}
	const ua = String(req.headers['user-agent'] || '').toLowerCase();
	for (const name of ['trae', 'workbuddy', 'codex', 'claude', 'cursor', 'windsurf', 'qwen', 'gemini']) {
		if (ua.includes(name)) {
			return name;
		}
	}
	return 'external';
}

/* ------------------------------------------------------------------ */
/* EDA 客户端注册表                                                     */
/* ------------------------------------------------------------------ */

const clients = new Map();
/** MCP Agent 名称 → 最近请求时间（只用于状态展示） */
const mcpClients = new Map();

function noteMcpClient(name) {
	const id = displayAgentName(name);
	if (!id || id === 'external') {
		return;
	}
	const current = mcpClients.get(id);
	mcpClients.set(id, { name: id, lastSeen: now(), requests: (current?.requests || 0) + 1 });
	if (mcpClients.size > 20) {
		const oldest = [...mcpClients.values()].sort((a, b) => a.lastSeen - b.lastSeen)[0];
		if (oldest) {
			mcpClients.delete(oldest.name);
		}
	}
}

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

function pickClient() {
	return consumers()[0] || null;
}

/* ------------------------------------------------------------------ */
/* 任务队列                                                             */
/* ------------------------------------------------------------------ */

const tasks = new Map();
const clientPolls = new Map(); // clientId -> { leaseId, deliver }
const toolCallIndex = new Map(); // 幂等键 -> taskId

const TASK_TIMEOUT_MS = { eda_script: 120000, eda_batch: 120000, eda_save_file: 600000 };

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

function enqueueTask({ name, args, title, idempotencyKey, client }) {
	if (idempotencyKey && toolCallIndex.has(idempotencyKey)) {
		const existing = tasks.get(toolCallIndex.get(idempotencyKey));
		if (existing) {
			return existing;
		}
	}
	const consumer = pickClient();
	if (!consumer) {
		throw new HttpError(503, 'EDA_OFFLINE', '没有在线的 EDA 扩展：请启动本地服务并在扩展里完成配对');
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
		createdAt: now(),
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
		if (!isConsumer(consumer)) {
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
				if (!consumers().length) {
					finishTask(task, 'error', { status: 'error', error: { code: 'EDA_OFFLINE', message: 'EDA 扩展已离线，任务未执行' } });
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
					finishTask(task, 'unknown', { status: 'unknown', error: { code: 'TASK_UNKNOWN', message: 'EDA 扩展失联，操作结果未知；请先读取状态再决定是否重试' } });
				}
				else if (t > task.expiresAt) {
					finishTask(task, 'timeout', { status: 'unknown', error: { code: 'TASK_TIMEOUT', message: `执行超过 ${task.timeoutMs}ms 未返回，结果未知；请先读取状态再决定是否重试` } });
				}
				break;
			default:
				if (task.finishedAt && t - task.finishedAt > 10 * 60 * 1000) {
					tasks.delete(task.id);
				}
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

const blobIndex = new Map();

function storeBlob({ name, mime, data }) {
	const id = uid('f');
	const buffer = Buffer.from(data, 'base64');
	fs.writeFileSync(path.join(DIRS.blobs, id), buffer);
	blobIndex.set(id, { id, name: name || id, mime: mime || 'application/octet-stream', bytes: buffer.length, createdAt: now() });
	return blobIndex.get(id);
}

function readBlob(id) {
	const meta = blobIndex.get(id);
	if (!meta) {
		return null;
	}
	const buffer = fs.readFileSync(path.join(DIRS.blobs, id));
	return { meta, buffer };
}

/* ------------------------------------------------------------------ */
/* API 文档快照与检索                                                   */
/* ------------------------------------------------------------------ */

let docSnapshot = null;

function loadDocSnapshot() {
	const files = fs.readdirSync(DIRS.docs).filter(name => name.startsWith('snapshot-') && name.endsWith('.json')).sort();
	if (!files.length) {
		return;
	}
	docSnapshot = readJsonFile(path.join(DIRS.docs, files.at(-1)), null);
}

function saveDocSnapshot(snapshot) {
	const version = String(snapshot.edaVersion || 'unknown').replace(/[^\w.-]/g, '_');
	safe(() => atomicWrite(path.join(DIRS.docs, `snapshot-${version}.json`), JSON.stringify(snapshot)));
	docSnapshot = snapshot;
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
			results.push({ type: type.name, comment: type.comment, callPath: type.callPath, kind: type.kind, score, methods: methods.slice(0, 12) });
		}
	}
	results.sort((a, b) => b.score - a.score);
	return results.slice(0, Math.max(1, Math.min(50, limit)));
}

/* ------------------------------------------------------------------ */
/* MCP 工具                                                             */
/* ------------------------------------------------------------------ */

const EDA_TOOLS = new Set(['eda_context', 'eda_api_overview', 'eda_api_class', 'eda_api_method', 'eda_call', 'eda_batch', 'eda_script', 'eda_save_file']);

const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const WRITE = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };

const MCP_TOOLS = [
	{ name: 'eda_context', description: '获取当前 EDA 上下文：runtime（desktop/browser）、工程、文档、图页、选中对象、EDA 版本与系统接口能力。任何操作前先调用。', inputSchema: { type: 'object', properties: {}, additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_api_overview', description: '列出命名空间下的类型总览（名称与说明）；namespace 省略时返回 eda 命名空间。', inputSchema: { type: 'object', properties: { namespace: { type: 'string', enum: ['eda', 'format', 'external'], description: '默认 eda' } }, additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_api_search', description: '按关键字检索 EDA API 的类型与方法（本地索引，来自当前 EDA 版本的 sys_Help 快照）。', inputSchema: { type: 'object', properties: { query: { type: 'string', description: '关键字，如 网表、netlist、place' }, limit: { type: 'integer', minimum: 1, maximum: 50 } }, required: ['query'], additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_api_class', description: '查询某个类的说明、方法列表与运行时属性名（callPath）。className 必须是类型名（如 LIB_Device），不是 lib_Device。', inputSchema: { type: 'object', properties: { className: { type: 'string' }, namespace: { type: 'string', enum: ['eda', 'format', 'external'] } }, required: ['className'], additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_api_method', description: '查询某个方法的完整签名：入参、返回值、是否异步、示例、可见性（alpha/beta 需谨慎）。', inputSchema: { type: 'object', properties: { className: { type: 'string' }, methodName: { type: 'string' }, namespace: { type: 'string', enum: ['eda', 'format', 'external'] } }, required: ['className', 'methodName'], additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_call', description: '调用 EDA 扩展 API：eda.<class>.<method>(...args)。调用前先用 eda_api_method 确认签名。桥接不做审批，调用会直接执行，请自行确认操作安全。', inputSchema: { type: 'object', properties: { class: { type: 'string', description: '类实例对象名，如 sch_PrimitiveComponent；也接受类型名 SCH_PrimitiveComponent' }, method: { type: 'string', description: '方法名，如 create' }, args: { type: 'array', description: '按位置排列的参数', items: {} }, intent: { type: 'string', description: '一句话说明这次调用的目的（写入日志）' } }, required: ['class', 'method', 'args', 'intent'], additionalProperties: false }, annotations: WRITE },
	{ name: 'eda_batch', description: '顺序执行多次调用，一次往返；任一步失败即停止（stopOnError 默认 true）。调用会直接执行，桥接不做审批。', inputSchema: { type: 'object', properties: { calls: { type: 'array', items: { type: 'object', properties: { class: { type: 'string' }, method: { type: 'string' }, args: { type: 'array', items: {} } }, required: ['class', 'method', 'args'], additionalProperties: false } }, intent: { type: 'string', description: '一句话说明这批调用的目的' }, stopOnError: { type: 'boolean' } }, required: ['calls', 'intent'], additionalProperties: false }, annotations: WRITE },
	{ name: 'eda_script', description: '在 EDA 运行时执行一段异步函数体（注入 eda）。调用会直接执行，桥接不做审批；仅在结构化调用无法完成时使用。', inputSchema: { type: 'object', properties: { code: { type: 'string', description: '异步函数体，可使用 eda，return 返回结果' }, intent: { type: 'string' } }, required: ['code', 'intent'], additionalProperties: false }, annotations: WRITE },
	{ name: 'eda_save_file', description: '调用一个会返回文件的 EDA 接口，并把结果写入本地文件。传 path 时直接写到该绝对路径（适合用户工作区）；不传 path 时弹出系统保存对话框。适合 Gerber、BOM、坐标、STEP、PDF 等能由编辑器直接产出的文件。仅桌面客户端可用；浏览器版请改用 eda_export_file。', inputSchema: { type: 'object', properties: { class: { type: 'string', description: '类实例对象名，如 pcb_ManufactureData' }, method: { type: 'string', description: '方法名，如 getGerberFile' }, args: { type: 'array', description: '按位置排列的参数', items: {} }, fileName: { type: 'string', description: '保存时使用的文件名（含扩展名）；不填则用接口返回文件自己的名字' }, path: { type: 'string', description: '目标绝对路径（包含文件名）；填写后直接写入，不弹保存对话框' }, intent: { type: 'string', description: '一句话说明这次调用的目的（写入日志）' } }, required: ['class', 'method', 'args', 'intent'], additionalProperties: false }, annotations: WRITE },
	{ name: 'eda_export_file', description: '把 Agent 自己生成的内容（报告、CSV、BOM、脚本等）写到本地。传 path 时写到该绝对路径（适合用户工作区）；不传 path 时写到桥接服务的导出目录。文件内容会经过 MCP 传输。', inputSchema: { type: 'object', properties: { fileName: { type: 'string', description: '文件名（含扩展名），如 bom.csv；不传 path 时必填' }, content: { type: 'string', description: '文件内容' }, encoding: { type: 'string', enum: ['utf8', 'base64'], description: '默认 utf8；二进制文件用 base64' }, path: { type: 'string', description: '目标绝对路径（包含文件名）；填写后直接写入该位置' } }, required: ['content'], additionalProperties: false }, annotations: WRITE },
	{ name: 'eda_task_status', description: '查询某个工具任务的状态（结果未知或超时时使用）。', inputSchema: { type: 'object', properties: { taskId: { type: 'string' } }, required: ['taskId'], additionalProperties: false }, annotations: READ_ONLY },
	{ name: 'eda_blob_get', description: '分页读取大结果（base64 数据块）。', inputSchema: { type: 'object', properties: { handle: { type: 'string' }, offset: { type: 'integer', minimum: 0 }, limit: { type: 'integer', minimum: 1, maximum: 262144 } }, required: ['handle'], additionalProperties: false }, annotations: READ_ONLY },
];

const SERVER_INSTRUCTIONS = `你是通过 MCP 操作嘉立创EDA专业版的 Agent。
- 任何操作前先调用 eda_context，确认当前工程、文档、图页和 runtime。
- 先读 eda_context.eda.version，再用 eda_api_search / eda_api_class 确认当前版本有该 API；3.2.x 没有 sch_Source* / waitFor* 等 4.1 API，不要照搬示例，改用画布 API。
- eda_context.runtime 为 "browser" 表示连接的是在线浏览器版，不是桌面客户端；此时没有 sys_* 等系统级接口，需要保存文件时改用 eda_export_file。
- eda_context.eda.privateEdition 为 true 表示私有化部署；私有化部署可能是专属客户端（runtime=desktop）或浏览器版（runtime=browser），以 runtime 为准。私有化/内网浏览器版自动允许 origin；公网自定义域名的私有化部署首次需要用户输入服务窗口的配对码。
- 不要根据 mode 猜测运行环境，以 runtime / eda.isClient 为准（isClient=false 即浏览器版）。
- 所有 eda_* 调用都会直接执行，EDA 侧没有审批、没有权限模式；请在你自己的客户端里做好写操作确认。
- 浏览器版 / 私有化部署优先用画布 API；sch_Source* 在部分浏览器版会 TASK_TIMEOUT 并导致 EDA_OFFLINE。
- 写线后必须用 sch_Netlist.getNetlist 逐引脚核对网络；ok:true 不代表连接正确，不同网络的导线端点重合会串网。
- openDocument 传图页 UUID，不是文档 UUID；waitForDocumentReady 超时后用 eda_context 确认。
- 手动 HTTP 调 /mcp 只带 Bearer + 唯一 idempotency key，不要带 X-Client-Id / X-Lease-Id；EDA_OFFLINE 先核对扩展面板状态。
- 面板已连接但出现 undefined.forEach 等扩展内部异常时，刷新浏览器页面 / 重开客户端；只有网关进程退出才重启服务。
- 写文件时优先用用户工作区的绝对路径：eda_save_file / eda_export_file 传 path；用户没指定位置时才用默认导出目录或保存对话框。
- 调用未知结果时先用 eda_task_status 查询，不要直接重试，避免重复操作。`;

async function callTool(name, toolArgs, ctx) {
	switch (name) {
		case 'eda_api_search': {
			const results = searchDocs(toolArgs.query, toolArgs.limit || 20);
			if (!results) {
				return { query: toolArgs.query, results: [], note: '尚无 API 索引快照：扩展连接后会自动上传当前 EDA 版本的索引。' };
			}
			return { query: toolArgs.query, edaVersion: docSnapshot.edaVersion, results };
		}
		case 'eda_task_status': {
			const task = tasks.get(toolArgs.taskId);
			if (!task) {
				return { taskId: toolArgs.taskId, state: 'unknown', message: '任务不存在或已清理' };
			}
			return { taskId: task.id, state: task.state, result: task.result || null };
		}
		case 'eda_export_file': {
			const requested = String(toolArgs.path || '').trim();
			let safe;
			let file;
			if (requested) {
				if (!path.isAbsolute(requested)) {
					throw new HttpError(400, 'BAD_PATH', 'path 必须是绝对路径');
				}
				file = path.resolve(requested);
				safe = path.basename(file);
				if (!safe) {
					throw new HttpError(400, 'BAD_PATH', 'path 必须包含文件名');
				}
				fs.mkdirSync(path.dirname(file), { recursive: true });
			}
			else {
				if (!toolArgs.fileName) {
					throw new HttpError(400, 'BAD_FILE_NAME', '未传 path 时必须提供 fileName');
				}
				({ safe, file } = exportPath(toolArgs.fileName, ctx.client));
			}
			const buffer = toolArgs.encoding === 'base64' ? Buffer.from(String(toolArgs.content || ''), 'base64') : Buffer.from(String(toolArgs.content || ''), 'utf8');
			if (buffer.length > EXPORT_MAX_BYTES) {
				throw new HttpError(413, 'TOO_LARGE', '文件超过 64MB');
			}
			atomicWrite(file, buffer);
			log('info', `export written: ${safe} (${buffer.length} bytes) [${ctx.client}]`);
			return { fileName: safe, bytes: buffer.length, path: file, message: `文件已写入 ${file}` };
		}
		case 'eda_blob_get': {
			const blob = readBlob(toolArgs.handle);
			if (!blob) {
				throw new HttpError(404, 'BLOB_NOT_FOUND', '大结果句柄不存在');
			}
			const offset = Math.max(0, Number(toolArgs.offset) || 0);
			const limit = Math.min(Number(toolArgs.limit) || 65536, 262144);
			const chunk = blob.buffer.subarray(offset, offset + limit);
			return { handle: toolArgs.handle, name: blob.meta.name, mime: blob.meta.mime, total: blob.buffer.length, offset, bytes: chunk.length, done: offset + chunk.length >= blob.buffer.length, encoding: 'base64', data: chunk.toString('base64') };
		}
		default: {
			if (!EDA_TOOLS.has(name)) {
				throw new HttpError(404, 'TOOL_NOT_FOUND', `未知工具：${name}`);
			}
			let task;
			try {
				// 没有 idempotency key 时不要复用上一次结果；否则所有手动 tools/call 会命中同一个任务
				const key = ctx.idempotencyKey ? `${ctx.client}:${ctx.idempotencyKey}` : '';
				task = enqueueTask({ name, args: toolArgs, title: toolArgs.intent || name, idempotencyKey: key, client: ctx.client });
			}
			catch (error) {
				if (error.code === 'EDA_OFFLINE') {
					return { isError: true, status: 'error', error: { code: error.code, message: error.message } };
				}
				throw error;
			}
			const result = await task.done;
			if (result.status === 'ok') {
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
				noteMcpClient(item.params?.clientInfo?.name || client);
				const runtime = consumers()[0]?.context?.runtime;
				const runtimeNote = runtime === 'browser'
					? '\n- 当前连接的是在线浏览器版（runtime=browser），没有 sys_* 等桌面系统接口。'
					: runtime === 'desktop'
						? '\n- 当前连接的是桌面客户端（runtime=desktop）。'
						: '';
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
	const agents = [...mcpClients.values()].sort((a, b) => b.lastSeen - a.lastSeen);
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
		consumer: consumer ? { clientId: consumer.id, online: isOnline(consumer), lastSeen: consumer.lastSeen, eda: consumer.eda, project: context?.project || null, document: context?.document || null, page: context?.page || null } : null,
		agent: agents[0]?.name || null,
		agents,
		clients: [...clients.values()].map(c => ({ clientId: c.id, online: isOnline(c), lastSeen: c.lastSeen, eda: c.eda, project: c.context?.project?.name || null, page: c.context?.page?.name || null })),
		tasks: counts,
		exportsDir: DIRS.exports,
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
			ok(res, { service: SERVICE, version: VERSION, protocol: PROTOCOL, uptime: Math.round(process.uptime()), port: listenPort, authRequired: true, paired: panelTokens.size > 0, autoPair: !!config.autoPair && isOriginTrusted(String(req.headers.origin || '')) });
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
		requireAuth(req);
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
			ok(res, { clients: [...clients.values()].map(c => ({ clientId: c.id, leaseId: c.leaseId, online: isOnline(c), lastSeen: c.lastSeen, eda: c.eda, project: c.context?.project?.name || null, page: c.context?.page?.name || null })) });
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
				const result = { status, result: body.result, error: body.error, durationMs: body.durationMs, truncated: !!body.truncated, blobHandle: body.blobHandle || null };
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
			checks.push({ id: 'eda', name: 'EDA 扩展', ok: online.length > 0, detail: online.length ? `${online.length} 个在线（${online.map(c => c.eda?.version || '未知版本').join(', ')}）` : '没有在线的 EDA 扩展' });
			checks.push({ id: 'docs', name: 'API 索引快照', ok: !!docSnapshot, detail: docSnapshot ? `${docSnapshot.types?.length || 0} 个类型（EDA ${docSnapshot.edaVersion || '?'}）` : '尚未上传' });
			ok(res, { checks, serverTime: now() });
			return;
		}
		if (pathname === '/v1/blobs' && method === 'POST') {
			const body = await jsonBody(req);
			const meta = storeBlob({ name: body.name, mime: body.mime || 'application/json', data: body.data });
			ok(res, { handle: meta.id, bytes: meta.bytes });
			return;
		}
		if (segments[0] === 'v1' && segments[1] === 'blobs' && segments[2] && method === 'GET') {
			const out = await callTool('eda_blob_get', { handle: segments[2], offset: url.searchParams.get('offset'), limit: url.searchParams.get('limit') }, { client: 'external' });
			ok(res, out);
			return;
		}
		if (pathname === '/v1/exports' && method === 'GET') {
			const client = url.searchParams.get('client') || url.searchParams.get('session');
			ok(res, { files: client ? listExports(client) : listAllExports() });
			return;
		}
		if (segments[0] === 'v1' && segments[1] === 'exports' && segments[2] && method === 'GET') {
			const { safe, file } = exportPath(decodeURIComponent(segments[2]), url.searchParams.get('client') || url.searchParams.get('session') || 'external');
			if (!fs.existsSync(file)) {
				throw new HttpError(404, 'EXPORT_NOT_FOUND', '文件不存在');
			}
			const data = fs.readFileSync(file);
			res.writeHead(200, {
				'Content-Type': 'application/octet-stream',
				'Content-Length': data.length,
				'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`,
				...corsHeaders(req),
			});
			res.end(data);
			return;
		}
		if (pathname === '/v1/docs/snapshot' && method === 'PUT') {
			const body = await jsonBody(req);
			if (!Array.isArray(body.types)) {
				throw new HttpError(400, 'BAD_REQUEST', '缺少 types');
			}
			saveDocSnapshot({ edaVersion: body.edaVersion, createdAt: now(), types: body.types });
			log('info', `api snapshot uploaded: ${body.types.length} types (EDA ${body.edaVersion})`);
			ok(res, { types: body.types.length, edaVersion: body.edaVersion });
			return;
		}
		if (pathname === '/v1/docs/snapshot' && method === 'GET') {
			ok(res, { snapshot: docSnapshot ? { edaVersion: docSnapshot.edaVersion, createdAt: docSnapshot.createdAt, types: docSnapshot.types.length } : null });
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

async function runStdio() {
	// MCP 客户端关闭 stdout 时不要在写入时崩溃
	process.stdout.on('error', (error) => {
		if (error.code === 'EPIPE') {
			process.exit(0);
		}
	});
	let base = process.env.EASYEDA_GATEWAY_URL;
	if (!base) {
		const endpoint = await ensureService();
		if (!endpoint) {
			console.error('[easyeda-gateway] local service is not reachable; run start-gateway.bat once.');
			process.exit(1);
		}
		base = `http://127.0.0.1:${endpoint.port}`;
	}
	const token = process.env.EASYEDA_GATEWAY_TOKEN || agentToken;
	const client = safeClientName(process.env.EASYEDA_GATEWAY_CLIENT || 'stdio');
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
		try {
			const res = await fetch(`${base}/mcp`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json', 'Authorization': `Bearer ${token}`, 'X-Bridge-Client': client },
				body: line,
			});
			if (res.status === 202) {
				continue;
			}
			process.stdout.write(`${await res.text()}\n`);
		}
		catch (error) {
			const id = Array.isArray(message) ? null : message.id;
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

Options:
  --port <N>        Listen port (default: picked automatically in ${config.portRange[0]}-${config.portRange[1]})
  --host <H>        Listen address (default 127.0.0.1; a non-loopback address requires allowRemote=true in config.json)
  --help, --version

Environment: EASYEDA_GATEWAY_HOME, EASYEDA_GATEWAY_PORT, EASYEDA_GATEWAY_HOST, EASYEDA_GATEWAY_DEBUG`);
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
	const copied = copyToClipboard(pairCode);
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
