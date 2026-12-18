/**
 * 构建期资源生成：
 *  1. 自举脚本 start-gateway.bat（注入 Node 版本 / SHA-256、桥接服务版本 / SHA-256）
 *  2. 完整服务包 easyeda-gateway.zip（bridge.mjs + 脚本 + 说明，离线可用）
 *  3. 设置面板：把 src/core 与 iframe/src 打包 / 内联成单文件 iframe/index.html
 *
 * 在 `npm run build` 与 `npm run debug` 之前执行。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import fs from 'fs-extra';
import JSZip from 'jszip';

const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../');
const bridgeDir = path.join(rootDir, 'bridge');
const outDir = path.join(rootDir, 'build', 'assets');
fs.ensureDirSync(outDir);

const extensionConfig = fs.readJsonSync(path.join(rootDir, 'extension.json'));

// 便携版 Node：版本与 SHA-256 取自 nodejs.org 官方 SHASUMS256.txt（2026-12-05 已与清华镜像实测一致）
const NODE_VER = 'v26.14.0';
const NODE_SHA256 = '3a86e25cddbf8d669289f91130c59ba6b0d4a0f4726a5a1d85f26ea50806920c';
const PACKAGE_FILES = ['bridge.mjs', 'config.json', 'stop.bat', 'stop.sh', 'README.txt', 'README.en.txt', 'AGENT-SETUP.md', 'AGENT-SKILL.md', 'start-gateway.sh'];

/** bat 会被用户直接双击运行：必须是纯 ASCII，占位符必须全部替换掉 */
function checkBat(name: string, text: string) {
	if (/__[A-Z_]+__/.test(text)) {
		throw new Error(`${name} still contains placeholders`);
	}
	if (Array.from(text).some(ch => ch.codePointAt(0) > 127)) {
		throw new Error(`${name} must be ASCII only`);
	}
}

/** 仓库里存的是 LF（core.autocrlf=input），但 cmd 最稳的是 CRLF：打包时统一转换 */
function toCrLf(text: string) {
	return text.replace(/\r?\n/g, '\r\n');
}

/** sh 脚本带 CR 会在 macOS / Linux 上直接报错（`/bin/sh^M`），所以必须是 LF */
function checkSh(name: string, text: string) {
	if (/__[A-Z_]+__/.test(text)) {
		throw new Error(`${name} still contains placeholders`);
	}
	if (text.includes('\r')) {
		throw new Error(`${name} must use LF line endings`);
	}
}

async function main() {
	// dev 构建经 EEXT_BUILD_VERSION 传入临时版本（bat 会进服务包 zip，compile 时嵌入扩展）
	const bridgeVersion = process.env.EEXT_BUILD_VERSION || extensionConfig.version;
	// 1. 自举脚本
	const bridgeSource = fs.readFileSync(path.join(bridgeDir, 'bridge.mjs'));
	const bridgeSha = crypto.createHash('sha256').update(bridgeSource).digest('hex');
	const bat = fs.readFileSync(path.join(bridgeDir, 'start-gateway.bat'), 'utf8')
		.replaceAll('__NODE_VER__', NODE_VER)
		.replaceAll('__NODE_SHA256__', NODE_SHA256)
		.replaceAll('__BRIDGE_VER__', `v${bridgeVersion}`)
		.replaceAll('__BRIDGE_URL__', process.env.BRIDGE_RELEASE_URL || '')
		.replaceAll('__BRIDGE_SHA256__', bridgeSha);
	if (/__[A-Z_]+__/.test(bat)) {
		throw new Error('start-gateway.bat still contains placeholders');
	}
	if (Array.from(bat).some(ch => ch.codePointAt(0) > 127)) {
		throw new Error('start-gateway.bat must be ASCII only');
	}
	// 2. 服务包
	const zip = new JSZip();
	for (const name of PACKAGE_FILES) {
		const content = fs.readFileSync(path.join(bridgeDir, name));
		if (name.endsWith('.bat')) {
			const text = toCrLf(content.toString('utf8'));
			checkBat(name, text);
			zip.file(name, text);
			continue;
		}
		if (name.endsWith('.sh')) {
			checkSh(name, content.toString('utf8'));
		}
		zip.file(name, content);
	}
	checkBat('start-gateway.bat', bat);
	zip.file('start-gateway.bat', toCrLf(bat));
	const zipBuffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
	fs.writeFileSync(path.join(outDir, 'easyeda-gateway.zip'), zipBuffer);

	// 2.1 面板页面：内联样式、图标、核心与视图脚本，生成单文件 iframe/index.html
	const coreBundle = await esbuild.build({
		entryPoints: [path.join(rootDir, 'src/core/index.ts')],
		bundle: true,
		format: 'iife',
		globalName: 'AgentBridgeCore',
		platform: 'browser',
		target: 'es2020',
		loader: { '.zip': 'binary' },
		write: false,
		minify: false,
		sourcemap: false,
		legalComments: 'none',
		logLevel: 'warning',
	});
	const safeInline = (code: string) => code.replace(/<\/script/gi, '<\\/script');
	// 面板文案与扩展 i18n 共用 locales 下的 JSON；构建时注入，避免 iframe 运行时依赖 sys_I18n 初始化顺序。
	const localeTables = {
		zh: fs.readJsonSync(path.join(rootDir, 'locales/zh-Hans.json')),
		en: fs.readJsonSync(path.join(rootDir, 'locales/en.json')),
	};
	const template = fs.readFileSync(path.join(rootDir, 'iframe/src/index.html'), 'utf8');
	const html = template
		.replace('/*__STYLE__*/', () => fs.readFileSync(path.join(rootDir, 'iframe/src/style.css'), 'utf8'))
		.replace('/*__ICONS__*/', () => safeInline(fs.readFileSync(path.join(rootDir, 'iframe/src/icons.js'), 'utf8')))
		.replace('/*__CORE__*/', () => safeInline(coreBundle.outputFiles[0].text))
		.replace('/*__LOCALES__*/', () => safeInline(JSON.stringify(localeTables)))
		.replace('/*__APP__*/', () => safeInline(fs.readFileSync(path.join(rootDir, 'iframe/src/app.js'), 'utf8')));
	fs.writeFileSync(path.join(rootDir, 'iframe/index.html'), html);
	const settingsHtml = html.replace('window.__BRIDGE_VIEW__ = "main";', 'window.__BRIDGE_VIEW__ = "settings";');
	fs.writeFileSync(path.join(rootDir, 'iframe/settings.html'), settingsHtml);
	const permissionHtml = html.replace('window.__BRIDGE_VIEW__ = "main";', 'window.__BRIDGE_VIEW__ = "permission";');
	fs.writeFileSync(path.join(rootDir, 'iframe/permission.html'), permissionHtml);
	console.log(`[assets] easyeda-gateway.zip (${zipBuffer.length} bytes, bridge sha256 ${bridgeSha.slice(0, 12)}…), iframe/index.html, iframe/settings.html, iframe/permission.html`);
}

main().catch((err) => {
	console.error('[assets] failed:', err);
	process.exit(1);
});
