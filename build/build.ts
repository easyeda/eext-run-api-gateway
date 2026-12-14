import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import process from 'node:process';
import { buildVersionPath, restoreVersion } from './version-utils.ts';

/**
 * 构建编排：
 *   npm run build      使用 extension.json 的正式版本打包，不修改版本文件
 *   npm run build:dev  临时把版本改成 <version>.<MMDDHHmm> 再打包，结束后还原
 *
 * 流程：version:bump（仅 dev）→ assets → compile → packaged → version:restore（仅 dev）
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

// 上次 dev 构建异常退出时可能留下临时版本，先还原
restoreVersion();
// 正式构建不产生构建版本，清掉上一次 dev 构建留下的记录
if (!dev) {
	fs.rmSync(buildVersionPath, { force: true });
}

try {
	if (dev) {
		run('version:bump');
	}
	run('assets');
	run('compile');
	run('packaged');
}
finally {
	if (dev) {
		run('version:restore');
	}
}
