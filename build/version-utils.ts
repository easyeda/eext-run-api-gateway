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
 * 返回是否真的做了恢复（没有备份文件时返回 false）。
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

export function saveVersionBackup(backup: VersionBackup): void {
	fs.mkdirSync(path.dirname(backupPath), { recursive: true });
	fs.writeFileSync(backupPath, `${JSON.stringify(backup, null, '\t')}\n`, 'utf8');
}

export function writeBuildVersion(version: string): void {
	fs.mkdirSync(path.dirname(buildVersionPath), { recursive: true });
	fs.writeFileSync(buildVersionPath, `${version}\n`, 'utf8');
}
