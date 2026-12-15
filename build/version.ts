import process from 'node:process';
import { computeDevVersion, readJson, restoreVersion, writeBuildVersion } from './version-utils.ts';

/**
 * 计算并记录本次 dev 构建的版本号。
 *
 * 版本格式：`<extension.json 的 version>-<MMDDHHmm>`（北京时间）。
 * EDA 不支持 4 段版本（如 2.0.0.12141103），开发构建用 `-` 追加月日时分。
 *
 * 版本号只写入 tmp/build-version.txt，供 build.ts 传给后续构建步骤（assets 的服务包
 * 占位符、dev:repack 的包内 extension.json）。**本地 extension.json / package.json /
 * package-lock.json 全程不做修改，也无需还原**；仓库里保持正式版本。
 *
 * 一般由 `npm run build:dev` 经 build.ts 调用；`npm run build` 直接使用正式版本。
 * 设置 `BUILD_VERSION` 可以固定某次临时构建的版本号。
 */
function main(): void {
	// 旧版 dev 流程（先改文件后还原）异常退出可能留下备份，先还原
	restoreVersion();

	const baseVersion = readJson('extension.json').version as string;
	const buildVersion = (process.env.BUILD_VERSION ?? '').trim() || computeDevVersion(baseVersion);
	writeBuildVersion(buildVersion);

	console.log(`[version] build ${baseVersion} -> ${buildVersion} (package-only; local files untouched)`);
}

main();
