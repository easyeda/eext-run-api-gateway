/**
 * 打包内置的 API 索引（由 tools/gen-api-index.mjs 生成）。
 * 单独成文件，避免扩展入口的构建把服务包 zip 也带进来。
 */
import type { DocType } from './doc-service';
import apiIndex from '../assets/api-index.json';

export interface BundledApiIndex {
	edaVersion: string;
	generatedAt?: string;
	types: DocType[];
}

export const BUNDLED_API_INDEX = apiIndex as unknown as BundledApiIndex;
