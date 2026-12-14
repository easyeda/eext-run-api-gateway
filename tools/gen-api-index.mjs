/**
 * 生成内置 API 索引：src/assets/api-index.json
 *
 * 在运行中的嘉立创EDA专业版里开启桥接，调用面板自己的 DocService.buildIndex()
 * （逐个读取 eda.sys_Help），把结果写成 JSON 提交进仓库；打包时内联进扩展。
 *
 * 用法（需要桌面客户端已打开、扩展已安装并开启外部交互）：
 *   node tools/gen-api-index.mjs [--session <会话ID>]
 * 或免面板模式（只用 CLI 逐类查询 sys_Help，无需安装扩展）：
 *   node tools/gen-api-index.mjs --cli
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const extension = JSON.parse(fs.readFileSync(path.join(root, 'extension.json'), 'utf8'));
const cli = process.env.EDA_CLI || (process.platform === 'win32' ? 'lceda-pro' : 'easyeda-pro');

function run(args, input) {
	return execFileSync(cli, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, input });
}

/** buildIndex 逐个读 sys_Help，714+ 类型会超过 invoke 默认 60s 预算，放宽到 10 分钟 */
const INVOKE_TIMEOUT_MS = 600000;

function sessionId() {
	const flag = process.argv.indexOf('--session');
	if (flag >= 0 && process.argv[flag + 1]) {
		return process.argv[flag + 1];
	}
	const out = run(['session', 'list']);
	const line = out.split(/\r?\n/).find(item => item.trim().startsWith('{'));
	const list = JSON.parse(line).value || [];
	const alive = list.find(item => item.status === 'alive');
	if (!alive) {
		throw new Error('没有运行中的编辑器会话，请先打开嘉立创EDA专业版桌面客户端');
	}
	return alive.sessionId;
}

const code = `globalThis.window._MSG_BUS2_EXTAPI_.publish('extensionApi.callFunctionInExtension', '${extension.uuid}.openPanel');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let frame = null;
for (let i = 0; i < 30 && !frame; i++) {
	await sleep(500);
	frame = [...globalThis.window.document.querySelectorAll('iframe')].find(f => { try { return !!f.contentWindow.__hub; } catch { return false; } });
}
if (!frame) {
	throw new Error('面板没有打开');
}
const index = await frame.contentWindow.__hub.docs.buildIndex();
return JSON.stringify(index);`;

/** --cli 模式：不走面板，直接用 CLI 的 doc api 全量 dump + 并发逐类查询拼装索引（同源 sys_Help）。 */
async function buildIndexFromCli() {
	const { execFile } = await import('node:child_process');
	const exec = args => new Promise((resolve, reject) => {
		execFile(cli, args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, timeout: 60000 }, (error, stdout) => {
			if (error && !stdout) {
				reject(error);
				return;
			}
			const jsonLine = String(stdout).split(/\r?\n/).find(item => item.trim().startsWith('{'));
			if (!jsonLine) {
				reject(new Error(`CLI 无 JSON 输出：${args.join(' ')}`));
				return;
			}
			const envelope = JSON.parse(jsonLine);
			if (!envelope.ok) {
				reject(new Error(envelope.error?.message || 'CLI 查询失败'));
				return;
			}
			resolve(envelope.value);
		});
	});

	const doctor = await exec(['doctor']);
	const edaVersion = String(doctor.bridgeVersion || '').match(/(\d+\.\d+\.\d+)/)?.[1] || 'unknown';
	const bare = await exec(['doc', 'api']);
	const names = (bare.types || []).map(type => type.name);
	const bareByName = new Map((bare.types || []).map(type => [type.name, type]));

	// 并发逐类查询（每类给出 callPath 与 methods），池大小 8
	const concurrency = 8;
	const details = new Map();
	let cursor = 0;
	async function worker() {
		while (cursor < names.length) {
			const name = names[cursor++];
			try {
				const value = await exec(['doc', 'api', '--class-name', name]);
				details.set(name, value);
			}
			catch {
				// 单类失败不阻塞整体（bare dump 仍有 name / comment / visibility）
			}
		}
	}
	await Promise.all(Array.from({ length: concurrency }, worker));

	const guessKind = name => (name.startsWith('E') ? 'enum' : name.startsWith('I') ? 'interface' : name.startsWith('T') ? 'type' : 'class');
	const types = names.map((name) => {
		const detail = details.get(name);
		const bareType = bareByName.get(name) || {};
		return {
			name,
			comment: bareType.comment || detail?.title || '',
			kind: guessKind(name),
			visibility: bareType.visibility || detail?.visibility || 'public',
			callPath: detail?.callPath,
			methods: (detail?.methods || []).map(method => ({ name: method.name, comment: method.comment, visibility: method.visibility })),
		};
	});
	return { edaVersion, types };
}

if (process.argv.includes('--cli')) {
	buildIndexFromCli().then((index) => {
		const cliPayload = { edaVersion: index.edaVersion, generatedAt: new Date().toISOString(), types: index.types };
		writePayload(cliPayload);
	}).catch((error) => {
		console.error(error);
		process.exitCode = 1;
	});
}
else {
	const out = run(['invoke', '--session', sessionId(), '--code', code, '--timeout', String(INVOKE_TIMEOUT_MS)]);
	const line = out.split(/\r?\n/).find(item => item.trim().startsWith('{'));
	const envelope = JSON.parse(line);
	if (!envelope.ok) {
		throw new Error(envelope.error?.message || 'invoke 失败');
	}
	const index = JSON.parse(envelope.value);
	writePayload({ edaVersion: index.edaVersion, generatedAt: new Date().toISOString(), types: index.types });
}

function writePayload(data) {
	const target = path.join(root, 'src/assets/api-index.json');
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, `${JSON.stringify(data)}\n`);
	console.log(`已写入 ${path.relative(root, target)}：EDA ${data.edaVersion}，${data.types.length} 个类型，${(fs.statSync(target).size / 1024).toFixed(0)} KB`);
}
