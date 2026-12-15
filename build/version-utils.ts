import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const rootDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../');
export const backupPath = path.join(rootDir, 'tmp', 'version-backup.json');
export const buildVersionPath = path.join(rootDir, 'tmp', 'build-version.txt');

export interface VersionBackup {
	extension: string;
	package: string;
	lock: string;
	lockRoot?: string;
	buildVersion: string;
}

export function readJson(file: string): any {
	return JSON.parse(fs.readFileSync(path.join(rootDir, file), 'utf8'));
}

export function writeJson(file: string, value: unknown, indent: string): void {
	fs.writeFileSync(path.join(rootDir, file), `${JSON.stringify(value, null, indent)}\n`, 'utf8');
}

/**
 * 把 extension.json / package.json / package-lock.json 的版本恢复成构建前的值。
 * 仅用于清理旧版 dev 构建流程（先改文件后还原）可能留下的临时版本；现流程不再产生备份。
 */
export function restoreVersion(): boolean {
	if (!fs.existsSync(backupPath)) {
		return false;
	}

	const backup = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as VersionBackup;
	const extensionConfig = readJson('extension.json');
	const packageJson = readJson('package.json');
	const packageLock = readJson('package-lock.json');

	extensionConfig.version = backup.extension;
	packageJson.version = backup.package;
	packageLock.version = backup.lock;
	if (packageLock.packages?.[''] && backup.lockRoot) {
		packageLock.packages[''].version = backup.lockRoot;
	}

	writeJson('extension.json', extensionConfig, '\t');
	writeJson('package.json', packageJson, '\t');
	writeJson('package-lock.json', packageLock, '\t');
	fs.rmSync(backupPath, { force: true });
	return true;
}

/** dev 构建版本：`<base>-<MMDDHHmm>`（北京时间） */
export function computeDevVersion(baseVersion: string): string {
	const parts = new Intl.DateTimeFormat('en-GB', {
		timeZone: 'Asia/Shanghai',
		hourCycle: 'h23',
		month: '2-digit',
		day: '2-digit',
		hour: '2-digit',
		minute: '2-digit',
	}).formatToParts(new Date());
	const get = (type: string) => parts.find(part => part.type === type)?.value ?? '00';
	return `${baseVersion}-${get('month')}${get('day')}${get('hour')}${get('minute')}`;
}

/** 读取本次 dev 构建的临时版本（version:bump 写入 tmp；没有则返回 null） */
export function readBuildVersion(): string | null {
	try {
		const value = fs.readFileSync(buildVersionPath, 'utf8').trim();
		return value || null;
	}
	catch {
		return null;
	}
}

export function writeBuildVersion(version: string): void {
	fs.mkdirSync(path.dirname(buildVersionPath), { recursive: true });
	fs.writeFileSync(buildVersionPath, `${version}\n`, 'utf8');
}
