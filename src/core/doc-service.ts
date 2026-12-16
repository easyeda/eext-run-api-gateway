/**
 * 渐进式 API 文档服务：封装 eda.sys_Help.help，并可后台枚举出索引上传给桥接服务。
 *
 * 实测（4.1.124）：
 * - help() → { description, eda: [{name, comment, visibility}], external, callConventions }
 * - help('eda', 'LIB_Device') → { title, remarks, visibility, deprecated, methods: [{name, comment, visibility, hasRemarks}], callPath }
 * - help('eda', 'LIB_Device', 'search') → { title, remarks, visibility, params, returns, deprecated, example, isAsync }
 * - 枚举返回 { name, comment, remarks, visibility, deprecated, values }
 * - className 必须是类型名（lib_Device 会抛错）
 */
import type { Host } from './host';

export interface DocMethod {
	name: string;
	comment?: string;
	visibility?: string;
}

export interface DocType {
	name: string;
	comment?: string;
	kind: 'class' | 'enum' | 'other';
	callPath?: string;
	visibility?: string;
	methods: DocMethod[];
}

export interface DocIndex {
	edaVersion: string;
	types: DocType[];
}

function flattenText(value: any, depth = 0): string {
	if (value === null || value === undefined) {
		return '';
	}
	if (typeof value === 'string') {
		return value;
	}
	if (typeof value !== 'object' || depth > 3) {
		return '';
	}
	if (Array.isArray(value)) {
		return value.map(item => flattenText(item, depth + 1)).filter(Boolean).join('；');
	}
	return Object.values(value).map(item => flattenText(item, depth + 1)).filter(Boolean).join('\n');
}

export class DocService {
	readonly available: boolean;
	classToProperty: Record<string, string> = {};
	private overviewCache: any = null;
	private readonly classCache = new Map<string, any>();
	private readonly methodCache = new Map<string, any>();

	constructor(private readonly host: Host) {
		this.available = typeof host.eda.sys_Help?.help === 'function';
	}

	private help(namespace?: string, className?: string, methodName?: string): Promise<any> {
		return this.host.eda.sys_Help.help(namespace, className, methodName);
	}

	/** 总览（含 callConventions）；带缓存 */
	async overview(): Promise<any> {
		if (!this.overviewCache) {
			this.overviewCache = await this.help();
			this.classToProperty = this.overviewCache?.callConventions?.classToProperty || {};
		}
		return this.overviewCache;
	}

	/** 命名空间下的类型总览（裁剪为名称与说明） */
	async namespaceOverview(namespace = 'eda'): Promise<any> {
		if (namespace === 'eda') {
			const overview = await this.overview();
			const types = (overview.eda || []).map((item: any) => ({ name: item.name, comment: item.comment }));
			return { namespace, count: types.length, types, note: 'Use eda_api({ className }) to list a type methods; eda_api({ query }) for keyword search.' };
		}
		const data = await this.help(namespace);
		const types = (data.types || []).map((item: any) => ({ name: item.name, comment: item.comment }));
		return { namespace, description: data.description, count: types.length, types };
	}

	/** sys_Help 的类名区分大小写（PCB_PrimitivePad），运行时属性名（pcb_PrimitivePad）需换成文档名 */
	private async canonicalClassName(className: string, namespace: string): Promise<string | null> {
		const lower = className.toLowerCase();
		try {
			const types = namespace === 'eda' ? (await this.overview())?.eda : (await this.help(namespace))?.types;
			const match = (Array.isArray(types) ? types : []).find((item: any) => String(item?.name || '').toLowerCase() === lower);
			return match?.name ? String(match.name) : null;
		}
		catch {
			return null;
		}
	}

	async classInfo(className: string, namespace = 'eda'): Promise<any> {
		const key = `${namespace}:${className}`;
		if (!this.classCache.has(key)) {
			try {
				this.classCache.set(key, await this.help(namespace, className));
			}
			catch (error) {
				const canonical = await this.canonicalClassName(className, namespace);
				if (canonical && canonical !== className) {
					try {
						const data = await this.help(namespace, canonical);
						this.classCache.set(key, { ...data, resolvedClassName: canonical });
						return this.classCache.get(key);
					}
					catch { /* 走下面的统一错误 */ }
				}
				return { error: String((error as any)?.message || error), hint: `className must be the documented type name (e.g. LIB_Device / PCB_PrimitivePad); the runtime property name (lib_Device) is not accepted by sys_Help — search it with eda_api({ query })` };
			}
		}
		return this.classCache.get(key);
	}

	async methodInfo(className: string, methodName: string, namespace = 'eda'): Promise<any> {
		const key = `${namespace}:${className}:${methodName}`;
		if (!this.methodCache.has(key)) {
			try {
				this.methodCache.set(key, await this.help(namespace, className, methodName));
			}
			catch (error) {
				const canonical = await this.canonicalClassName(className, namespace);
				if (canonical && canonical !== className) {
					try {
						const data = await this.help(namespace, canonical, methodName);
						this.methodCache.set(key, { ...data, resolvedClassName: canonical });
						return this.methodCache.get(key);
					}
					catch { /* 走下面的统一错误 */ }
				}
				return { error: String((error as any)?.message || error), hint: 'confirm the class / method name with eda_api({ className, methodName }) first; sys_Help requires the documented type name (LIB_Device, not lib_Device)' };
			}
		}
		return this.methodCache.get(key);
	}

	/** 把类型名或运行时属性名解析为 eda 上的属性名 */
	async resolveClass(name: string): Promise<string | null> {
		const direct = (key: string) => this.host.eda[key] && typeof this.host.eda[key] === 'object';
		if (!this.available) {
			if (direct(name)) {
				return name;
			}
			const guessed = name.replace(/^([A-Z]+)_/, (_all, prefix: string) => `${prefix.toLowerCase()}_`);
			return direct(guessed) ? guessed : null;
		}
		await this.overview();
		if (this.classToProperty[name]) {
			return this.classToProperty[name];
		}
		if (direct(name)) {
			return name;
		}
		// 兜底：按命名空间前缀小写规则推断（SCH_Netlist → sch_Netlist）
		const guessed = name.replace(/^([A-Z]+)_/, (_all, prefix: string) => `${prefix.toLowerCase()}_`);
		return direct(guessed) ? guessed : null;
	}

	/** 方法的必填参数个数（来自 sys_Help；无文档时返回 null） */
	async requiredParams(className: string, methodName: string): Promise<{ required: number; names: string[] } | null> {
		if (!this.available) {
			return null;
		}
		const info = await this.methodInfo(className, methodName);
		if (!info || info.error || !Array.isArray(info.params)) {
			return null;
		}
		const names = info.params.filter((param: any) => param.required !== false).map((param: any) => param.name);
		return { required: names.length, names };
	}

	/** 官方调用约定正文（不含 classToProperty 映射表） */
	async conventionsText(maxChars = 6000): Promise<string> {
		const overview = await this.overview();
		const conventions = overview?.callConventions || {};
		const parts = [
			['查询方式', conventions.queryGuide],
			['异步约定', conventions.asyncConvention],
			['Source API 约定', conventions.sourceApiConvention],
			['原理图绘图约定', conventions.schematicDrawingConvention],
			['文档', conventions.documentation],
		]
			.map(([title, value]) => {
				const text = flattenText(value).trim();
				return text ? `### ${title}\n${text}` : '';
			})
			.filter(Boolean);
		const text = parts.join('\n\n');
		return text.length > maxChars ? `${text.slice(0, maxChars)}\n…（已截断）` : text;
	}

	/** 后台枚举全部类型，生成索引（供桥接服务本地检索） */
	async buildIndex(onProgress?: (done: number, total: number) => void): Promise<DocIndex> {
		const overview = await this.overview();
		const list: any[] = overview.eda || [];
		const types: DocType[] = Array.from({ length: list.length });
		let cursor = 0;
		let done = 0;
		const worker = async () => {
			for (;;) {
				const index = cursor++;
				if (index >= list.length) {
					return;
				}
				const item = list[index];
				let detail: any = null;
				try {
					detail = await this.help('eda', item.name);
				}
				catch {
					detail = null;
				}
				if (detail?.values) {
					types[index] = { name: item.name, comment: item.comment, kind: 'enum', visibility: detail.visibility, methods: [] };
				}
				else if (detail?.methods || detail?.callPath) {
					types[index] = { name: item.name, comment: item.comment, kind: 'class', callPath: detail.callPath, visibility: detail.visibility, methods: (detail.methods || []).map((method: any) => ({ name: method.name, comment: method.comment, visibility: method.visibility })) };
				}
				else {
					types[index] = { name: item.name, comment: item.comment, kind: 'other', visibility: item.visibility, methods: [] };
				}
				done++;
				if (done % 50 === 0) {
					onProgress?.(done, list.length);
				}
			}
		};
		await Promise.all(Array.from({ length: 6 }, () => worker()));
		onProgress?.(list.length, list.length);
		return { edaVersion: this.host.eda.sys_Environment.getEditorCurrentVersion(), types };
	}
}
