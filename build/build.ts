import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { buildVersionPath, readBuildVersion, restoreVersion } from './version-utils.ts';

/**
 * 构建编排：
 *   npm run build      使用 extension.json 的正式版本打包，不修改任何版本文件
 *   npm run build:dev  临时版本 `<version>-<MMDDHHmm>` 只进构建产物（包内 extension.json
 *                      与服务包 bat 占位符），本地三个版本文件全程不改、无需还原
 *
 * 流程：version:bump（仅 dev，记录版本到 tmp）→ assets → compile → packaged → dev:repack（仅 dev，把临时版本写进 .eext）
 */
function run(script: string): void {
	const result = spawnSync('npm', ['run', script], {
		stdio: 'inherit',
		shell: process.platform === 'win32',
	});
	if (result.error) {
		throw result.error;
	}
	if (result.status !== 0) {
		throw new Error(`npm run ${script} exited with status ${result.status}`);
	}
}

const dev = process.argv.includes('--dev');

// 旧版 dev 流程（先改文件后还原）异常退出可能留下备份，先还原
restoreVersion();
// 正式构建不产生构建版本，清掉上一次 dev 构建留下的记录
if (!dev) {
	fs.rmSync(buildVersionPath, { force: true });
}

if (dev) {
	// 记录本次临时版本（只写 tmp）；assets / dev:repack 分别从环境变量与 tmp 文件读取
	run('version:bump');
	const buildVersion = readBuildVersion();
	if (!buildVersion) {
		throw new Error('version:bump did not record the build version');
	}
	process.env.EEXT_BUILD_VERSION = buildVersion;
}

run('assets');
run('compile');
run('packaged');
if (dev) {
	run('dev:repack');
}
