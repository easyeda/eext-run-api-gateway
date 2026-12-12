import { spawnSync } from 'node:child_process';
import process from 'node:process';

/**
 * 构建编排：
 *   1. version:bump  临时把版本改成 <base>-<HHmmss>，并记录原始版本
 *   2. assets        生成 iframe / 服务包
 *   3. compile       编译 dist
 *   4. packaged      打包 .eext（使用临时版本）
 *   5. version:restore  无论成功失败都还原 extension.json / package.json / package-lock.json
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

try {
	run('version:bump');
	run('assets');
	run('compile');
	run('packaged');
}
finally {
	run('version:restore');
}
