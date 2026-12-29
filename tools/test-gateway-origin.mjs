import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import JSZip from 'jszip';
import WebSocket from 'ws';

// npm run assets 后执行。只使用临时服务包、独立配置及端口，不访问企业站点。
async function main() {
	fs.mkdirSync('tmp', { recursive: true });
	const dir = fs.mkdtempSync(path.resolve('tmp', 'gateway-test-'));
	const outfile = path.join(dir, 'control.mjs');
	await build({ entryPoints: ['src/core/index.ts'], bundle: true, format: 'esm', platform: 'browser', loader: { '.zip': 'binary' }, outfile });
	const { BridgeControl, customEdaOrigin } = await import(pathToFileURL(outfile));
	const site = 'https://eda.example.com';
	for (const url of ['https://lceda.cn', 'https://pro.lceda.cn:443', 'null', 'file:///']) {
		assert.equal(customEdaOrigin(url), '');
	}
	assert.equal(customEdaOrigin(site), site);
	assert.equal(customEdaOrigin('https://lceda.cn.example.com'), 'https://lceda.cn.example.com');
	let file;
	const requests = [];
	let dataError = '';
	const dataUrl = 'data:text/plain,gateway-permission-check';
	const eda = {
		sys_Environment: { isClient: () => false, getEditorCurrentVersion: () => '3.2' },
		sys_ClientUrl: { request: async (url) => {
			requests.push(url);
			if (url === dataUrl) {
				if (dataError) {
					throw new Error(dataError);
				}
				return new Response('gateway-permission-check');
			}
			throw new Error('Failed to fetch');
		} },
	};
	const host = { eda, storageGet: () => undefined, storageSet: async () => true, saveFile: async (data) => {
		file = data;
	}, now: Date.now, setTimeout, clearTimeout };
	const control = new BridgeControl(host);
	const saved = new Map();
	const configHost = { ...host, storageGet: key => saved.get(key), storageSet: async (key, value) => !!saved.set(key, value) };
	const panel = new BridgeControl(configHost);
	assert.equal(panel.getTrustedSite(site), '');
	await panel.setTrustedSite(site, site);
	const reopened = new BridgeControl(configHost);
	assert.equal(reopened.getTrustedSite(site), site);
	assert.equal(reopened.getTrustedSite('https://other.example.com'), '');
	await reopened.setTrustedSite(site, 'eda.example.com:8443');
	assert.equal(panel.getTrustedSite(site), 'https://eda.example.com:8443');
	await panel.setTrustedSite(site, '');
	assert.equal(panel.getTrustedSite(site), '');
	control.config = { mode: 'manual', host: '127.0.0.1', port: 49991 };
	control.client.tryWsHealth = async () => null;
	await control.connect();
	assert.equal(control.client.needsPermission, false);
	assert.deepEqual(requests, ['http://127.0.0.1:49991/v1/health', dataUrl]);
	dataError = '错误：未启用扩展和独立脚本的外部交互权限！';
	await control.connect();
	assert.equal(control.client.needsPermission, true);
	dataError = 'Failed to fetch';
	await control.connect();
	assert.equal(control.client.needsPermission, false);
	dataError = '';
	assert.equal(await control.client.checkExternalPermission(), true);
	await assert.rejects(control.exportServicePackage('https://*.example.com'));
	await control.exportServicePackage();
	const original = await JSZip.loadAsync(await file.arrayBuffer());
	assert.equal(JSON.parse(await original.file('config.json').async('string')).edaOrigin, '');
	await control.exportServicePackage('eda.example.com');
	const zip = await JSZip.loadAsync(await file.arrayBuffer());
	const config = JSON.parse(await zip.file('config.json').async('string'));
	assert.equal(config.edaOrigin, site);
	fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ ...config, portRange: [49991, 49999] }));
	fs.writeFileSync(path.join(dir, 'bridge.mjs'), await zip.file('bridge.mjs').async('nodebuffer'));
	const child = spawn(process.execPath, ['bridge.mjs'], { cwd: dir, env: { ...process.env, EASYEDA_GATEWAY_HOME: path.join(dir, 'state'), EASYEDA_GATEWAY_NO_CLIPBOARD: '1', EASYEDA_GATEWAY_PORT: '', EASYEDA_GATEWAY_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'inherit'] });
	let output = '';
	child.stdout.on('data', (data) => {
		output += data;
	});
	try {
		for (let i = 0; i < 100 && !output.includes('Pairing code'); i++) {
			await delay(50);
		}
		const code = output.match(/Pairing code\s*:\s*(\d{6})/)[1];
		const { port, pid } = JSON.parse(fs.readFileSync(path.join(dir, 'endpoint.json')));
		assert.equal(pid, child.pid);
		const base = `127.0.0.1:${port}`;
		const socket = origin => new Promise((resolve, reject) => {
			const ws = new WebSocket(`ws://${base}/ws`, { origin, handshakeTimeout: 3000 });
			ws.on('open', () => {
				ws.close();
				resolve(101);
			});
			ws.on('unexpected-response', (_, res) => {
				res.destroy();
				ws.terminate();
				resolve(res.statusCode);
			});
			ws.on('error', reject);
		});
		assert.equal(await socket(site), 101);
		const autoPair = async (origin) => {
			const response = await fetch(`http://${base}/v1/health`, { headers: { Origin: origin } });
			return (await response.json()).data.autoPair;
		};
		assert.equal(await autoPair('https://pro.lceda.cn'), true);
		assert.equal(await autoPair(site), true);
		assert.equal(await autoPair('https://sub.eda.example.com'), false);
		assert.equal(await autoPair('http://eda.example.com'), false);
		assert.equal(await autoPair('https://eda.example.com:8443'), false);
		eda.sys_ClientUrl.request = (url, method, body, options) => fetch(url, { method, body, headers: { ...options.headers, Origin: site } });
		const trusted = new BridgeControl(host);
		trusted.config = { ...control.config, port };
		assert.equal(await trusted.connect(), true);
		assert.equal(trusted.state, 'connected');
		// 未配置的站点仍可通过 HTTP 手动配对。
		const unlisted = 'https://other.example.com';
		assert.equal(await socket(unlisted), 403);
		eda.sys_ClientUrl.request = (url, method, body, options) => fetch(url, { method, body, headers: { ...options.headers, Origin: unlisted } });
		control.config.port = port;
		await control.connect();
		assert.equal(control.state, 'pairing');
		await control.pair(code);
		assert.equal(control.state, 'connected');
		console.log('PASS permissions, site visibility, ZIP, WebSocket, pairing and authenticated status');
	}
	finally {
		child.kill();
	}
}

void main();
