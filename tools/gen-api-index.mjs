/**
 * 生成内置 API 索引：src/assets/api-index.json
 *
 * 在运行中的嘉立创EDA专业版里开启桥接，调用面板自己的 DocService.buildIndex()
 * （逐个读取 eda.sys_Help），把结果写成 JSON 提交进仓库；打包时内联进扩展。
 *
 * 用法（需要桌面客户端已打开、扩展已安装并开启外部交互）：
 *   node tools/gen-api-index.mjs [--session <会话ID>]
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

const out = run(['invoke', '--session', sessionId(), '--code', code]);
const line = out.split(/\r?\n/).find(item => item.trim().startsWith('{'));
const envelope = JSON.parse(line);
if (!envelope.ok) {
	throw new Error(envelope.error?.message || 'invoke 失败');
}
const index = JSON.parse(envelope.value);
const payload = { edaVersion: index.edaVersion, generatedAt: new Date().toISOString(), types: index.types };
const target = path.join(root, 'src/assets/api-index.json');
fs.mkdirSync(path.dirname(target), { recursive: true });
fs.writeFileSync(target, `${JSON.stringify(payload)}\n`);
console.log(`已写入 ${path.relative(root, target)}：EDA ${payload.edaVersion}，${payload.types.length} 个类型，${(fs.statSync(target).size / 1024).toFixed(0)} KB`);
