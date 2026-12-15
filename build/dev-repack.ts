import path from 'node:path';
import process from 'node:process';
import fs from 'fs-extra';
import JSZip from 'jszip';
import { readBuildVersion, readJson, rootDir } from './version-utils.ts';

/**
 * dev 构建收尾：把临时版本写进 .eext 内部的 extension.json，并按临时版本重命名产物。
 * 本地 extension.json 保持正式版本不变，只改构建产物本身；
 * 临时版本来自 tmp/build-version.txt（version:bump 写入）。
 * 由 `npm run build:dev` 经 build.ts 在 packaged 之后调用。
 */
async function main(): Promise<void> {
	const buildVersion = readBuildVersion();
	if (!buildVersion) {
		throw new Error('dev:repack 需要 tmp/build-version.txt（由 version:bump 写入）');
	}
	const extensionConfig = readJson('extension.json');
	const extensionName = extensionConfig.name ?? 'extension';
	const distDir = path.join(rootDir, 'build', 'dist');
	const sourcePath = path.join(distDir, `${extensionName}_v${extensionConfig.version}.eext`);
	if (!fs.existsSync(sourcePath)) {
		throw new Error(`dev:repack 找不到打包产物: ${sourcePath}`);
	}

	const zip = await JSZip.loadAsync(fs.readFileSync(sourcePath));
	const entry = zip.file('extension.json');
	if (!entry) {
		throw new Error('dev:repack 在包内找不到 extension.json');
	}
	const config = JSON.parse(await entry.async('string'));
	config.version = buildVersion;
	zip.file('extension.json', `${JSON.stringify(config, null, '\t')}\n`);

	const targetPath = path.join(distDir, `${extensionName}_v${buildVersion}.eext`);
	const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 9 } });
	fs.writeFileSync(targetPath, buffer);
	if (targetPath !== sourcePath) {
		fs.removeSync(sourcePath);
	}
	console.log(`[dev-repack] package version -> ${buildVersion}: ${targetPath}`);
}

main().catch((error) => {
	console.error('dev repack failed:', error);
	process.exit(1);
});
