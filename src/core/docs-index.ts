/**
 * API 索引存储：扩展数据库里的用户生成索引，以及「索引信息」的计算。
 */
import type { DocType } from './doc-service';
import type { DocsInfo } from './protocol';

export const KEY_DOCS_INDEX = 'hub.docs.index';

export interface StoredDocsIndex {
	edaVersion: string;
	updatedAt: number;
	types: DocType[];
}

/** 比较 EDA 版本号（4.1.124 这类数字段逐段比较）；无法解析时返回 0 */
export function compareEdaVersions(a: string, b: string): number {
	const parse = (value: string): number[] => String(value || '')
		.split(/\D+/)
		.filter(Boolean)
		.map(Number);
	const left = parse(a);
	const right = parse(b);
	const length = Math.max(left.length, right.length);
	for (let i = 0; i < length; i++) {
		const x = left[i] || 0;
		const y = right[i] || 0;
		if (x !== y) {
			return x > y ? 1 : -1;
		}
	}
	return 0;
}

export function parseStoredIndex(value: any): StoredDocsIndex | null {
	try {
		const data = typeof value === 'string' ? JSON.parse(value) : value;
		if (!data || typeof data !== 'object' || !Array.isArray(data.types) || !data.types.length) {
			return null;
		}
		return { edaVersion: String(data.edaVersion || ''), updatedAt: Number(data.updatedAt) || 0, types: data.types };
	}
	catch {
		return null;
	}
}

export function storedDocsInfo(index: StoredDocsIndex, currentVersion: string, uploaded = false): DocsInfo {
	return {
		source: 'stored',
		edaVersion: index.edaVersion,
		types: index.types.length,
		updatedAt: index.updatedAt,
		stale: !!currentVersion && index.edaVersion !== currentVersion,
		uploaded,
	};
}
