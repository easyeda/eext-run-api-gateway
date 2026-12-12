import process from 'node:process';
import { readJson, restoreVersion, saveVersionBackup, writeBuildVersion, writeJson } from './version-utils.ts';

/**
 * 构建前准备版本号。
 *
 * 版本格式：`<extension.json 的版本>-<HHmmss>`（北京时间）。
 * 只在这一个构建进程链里临时写入三个版本文件；`build/build.ts` 会在
 * 构建结束后调用 `version:restore` 还原，仓库里的 extension.json 不会被永久修改。
 *
 * CI 同一次运行里会执行多次 `npm run build`（基础包 / global 包），第一次构建
 * 生成的版本会通过 `BUILD_VERSION` 环境变量传给后续构建，避免每次 build 都换时间。
 */
function timeSuffix(): string {
	const parts = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Asia/Shanghai',
		hourCycle: 'h23',
		hour: '2-digit',
		minute: '2-digit',
		second: '2-digit',
	}).formatToParts(new Date());
	const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00';
	return `${get('hour')}${get('minute')}${get('second')}`;
}

function main(): void {
	// 上次构建异常退出时可能留下了临时版本，先还原，避免在临时版本上再叠时间戳
	restoreVersion();

	const extensionConfig = readJson('extension.json');
	const packageJson = readJson('package.json');
	const packageLock = readJson('package-lock.json');

	const baseVersion = extensionConfig.version as string;
	const buildVersion = (process.env.BUILD_VERSION ?? '').trim() || `${baseVersion}-${timeSuffix()}`;

	saveVersionBackup({
		extension: baseVersion,
		package: packageJson.version,
		lock: packageLock.version,
		lockRoot: packageLock.packages?.['']?.version,
		buildVersion,
	});
	writeBuildVersion(buildVersion);

	extensionConfig.version = buildVersion;
	packageJson.version = buildVersion;
	packageLock.version = buildVersion;
	if (packageLock.packages?.['']) {
		packageLock.packages[''].version = buildVersion;
	}

	writeJson('extension.json', extensionConfig, '\t');
	writeJson('package.json', packageJson, '\t');
	writeJson('package-lock.json', packageLock, '\t');

	console.log(`[version] build ${baseVersion} -> ${buildVersion} (temporary; restored after build)`);
}

main();
