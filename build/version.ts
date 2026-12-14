import process from 'node:process';
import { readJson, restoreVersion, saveVersionBackup, writeBuildVersion, writeJson } from './version-utils.ts';

/**
 * 构建前准备版本号。
 *
 * 版本格式：`<extension.json 的 version>.<MMDDHHmm>`（北京时间）。
 * EDA 不接受 `-HHmmss` 这类预发布后缀（导入会报「扩展必须拥有 name、version 和 entry
 * 字段并符合其约定格式」），所以用点分数字追加构建时间。
 *
 * 只在这一个构建进程链里临时写入三个版本文件；`build/build.ts` 会在
 * 构建结束后调用 `version:restore` 还原，仓库里的 extension.json 不会被永久修改。
 *
 * 一般由 `npm run build:dev` 调用；`npm run build` 直接使用正式版本，不修改版本文件。
 * 设置 `BUILD_VERSION` 可以固定某次临时构建的版本号。
 */
function timeSuffix(): string {
	const parts = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Asia/Shanghai',
		hourCycle: 'h23',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
	}).formatToParts(new Date());
	const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00';
	return `${get('month')}${get('day')}${get('hour')}${get('minute')}`;
}

function buildVersionFor(baseVersion: string): string {
	return `${baseVersion}.${timeSuffix()}`;
}

function main(): void {
	// 上次构建异常退出时可能留下了临时版本，先还原，避免在临时版本上再叠时间戳
	restoreVersion();

	const extensionConfig = readJson('extension.json');
	const packageJson = readJson('package.json');
	const packageLock = readJson('package-lock.json');

	const baseVersion = extensionConfig.version as string;
	const buildVersion = (process.env.BUILD_VERSION ?? '').trim() || buildVersionFor(baseVersion);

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
