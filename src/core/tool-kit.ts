/**
 * 语义工具共享层：结果包装、运行时探测、动态调用、校验、轮询。
 *
 * 所有新工具（project / library / pcb / schematic / check / export / view / order）都从这里取能力，
 * 保证返回结构与错误码一致（见 tmp/mcp-tool-refactor-plan.md §3.3 / §9）。
 */
import type { Host } from './host';

/** 带错误码的执行错误：MCP 会把 code 一起返回给 Agent */
export class ToolError extends Error {
	readonly code: string;

	constructor(code: string, message: string) {
		super(message);
		this.name = 'ToolError';
		this.code = code;
	}
}

/** 工具上下文：执行器把 eda 运行时与宿主能力传给各语义模块 */
export interface ToolCtx {
	eda: any;
	host: Host;
	args: Record<string, any>;
}

/** 成功返回：顶层平铺（§3.3），action 专属字段直接展开 */
export function ok(action: string, data: Record<string, any> = {}, warnings: string[] = []): Record<string, any> {
	return { ok: true, action, warnings, ...data };
}

/** 必填参数校验 */
export function requireArg(args: Record<string, any>, key: string, action: string): any {
	const value = args[key];
	if (value === undefined || value === null || value === '') {
		throw new ToolError('INVALID_PARAM', `${action} is missing required parameter ${key}`);
	}
	return value;
}

export function optionalArg<T>(args: Record<string, any>, key: string, fallback: T): T {
	const value = args[key];
	return value === undefined || value === null ? fallback : (value as T);
}

/**
 * 布尔参数严格校验：只接受 true / false（以及字符串 "true" / "false"）。
 * 下单打开网页这类外部动作不能按 JS 真值判断——"yes" / "1" / "no" 都会误触发或误忽略。
 */
export function booleanArg(args: Record<string, any>, key: string, fallback: boolean): boolean {
	const value = args[key];
	if (value === undefined || value === null || value === '') {
		return fallback;
	}
	if (typeof value === 'boolean') {
		return value;
	}
	if (typeof value === 'string' && /^(?:true|false)$/i.test(value.trim())) {
		return value.trim().toLowerCase() === 'true';
	}
	throw new ToolError('INVALID_PARAM', `${key} must be a boolean (true / false); got ${JSON.stringify(value)}`);
}

/** 运行时探测：类 / 方法是否存在（§9 矩阵的「运行时探测优先于版本号判断」） */
export function has(eda: any, objPath: string, method?: string): boolean {
	try {
		let node: any = eda;
		for (const part of objPath.split('.')) {
			node = node?.[part];
		}
		if (method === undefined) {
			return node !== undefined && node !== null;
		}
		return typeof node?.[method] === 'function';
	}
	catch {
		return false;
	}
}

/** 动态调用：探测失败按语义报错（METHOD_NOT_FOUND），调用异常原样上抛由执行器包装 */
export async function callMethod(eda: any, objPath: string, method: string, args: any[] = []): Promise<any> {
	let node: any = eda;
	for (const part of objPath.split('.')) {
		node = node?.[part];
	}
	if (!node || typeof node[method] !== 'function') {
		throw new ToolError('UNSUPPORTED_IN_VERSION', `the current EDA version lacks ${objPath}.${method} (runtime probe failed); see the AGENT-SKILL version table for v3.2 and earlier v4.1.x capabilities`);
	}
	return await node[method](...args);
}

/** 桌面客户端判定：浏览器版缺少系统接口，部分渲染 API 会阻塞渲染进程 */
export function isDesktopEdition(eda: any): boolean {
	try {
		return !!eda?.sys_Environment?.isClient?.();
	}
	catch {
		return false;
	}
}

/** 3.x 编辑器（v3.2 浏览器版的部分接口会阻塞渲染进程） */
export function isLegacyEditor(eda: any): boolean {
	try {
		const version = String(eda?.sys_Environment?.getEditorCurrentVersion?.() || '');
		const major = Number.parseInt(version.split('.')[0] || '', 10);
		return Number.isFinite(major) && major < 4;
	}
	catch {
		return false;
	}
}

/**
 * 3.x 浏览器版上会阻塞渲染线程、拖断桥接的接口族（Source 写通道 / 打开库条目编辑页 / 文档源码读取）。
 * 3.2.217 实测：这些调用一进入就卡住主线程，连心跳定时器都不再触发，桥接 30s 后判定离线、任务 TASK_UNKNOWN，
 * 浏览器版的服务调用也无法 abort —— 超时护栏救不回来，只能在调用前就绕开。
 */
export function legacyBrowserUnstable(eda: any): boolean {
	return isLegacyEditor(eda) && !isDesktopEdition(eda);
}

/**
 * 3.x 浏览器版实测会挂死的接口族：调用前直接拒绝，返回 UNSUPPORTED_IN_BROWSER。
 * 这些调用一进入就阻塞渲染线程，定时器不再触发，超时护栏和画布回读都救不回来 —— 只能不调用。
 */
export function rejectOnLegacyBrowser(eda: any, api: string, alternative: string): void {
	if (!legacyBrowserUnstable(eda)) {
		return;
	}
	throw new ToolError('UNSUPPORTED_IN_BROWSER', `${api} blocks the EDA renderer thread on 3.x browser editions (verified on 3.2.217) and cannot be aborted — calling it drops the bridge connection and wedges the runtime until the page is refreshed. ${alternative}`);
}

export function sleep(host: Host, ms: number): Promise<void> {
	return new Promise(resolve => host.setTimeout(() => resolve(), ms));
}

/**
 * 给 EDA 接口调用加超时：3.2 浏览器版部分就绪接口（waitForDocumentReady / waitForReady）存在但永不 resolve，
 * 直接 await 会把整个任务循环挂死。超时抛 TOOL_TIMEOUT；被放弃的原 promise 挂 catch 防止未处理拒绝。
 */
export async function withTimeout<T>(host: Host, work: Promise<T> | T, ms: number, label = 'EDA API call'): Promise<T> {
	const promise = Promise.resolve(work);
	promise.catch(() => undefined);
	let timer: any = null;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = host.setTimeout(() => reject(new ToolError('TOOL_TIMEOUT', `${label} did not return within ${ms}ms; the EDA API may be hanging in this version`)), ms);
			}),
		]);
	}
	finally {
		if (timer !== null) {
			host.clearTimeout(timer);
		}
	}
}

/** 就绪等待带超时：返回 true 表示在 ms 内完成（成功或抛错），false 表示超时或失败 */
export async function settleWithin(host: Host, work: () => any, ms = 8000): Promise<boolean> {
	let promise: Promise<any>;
	try {
		promise = Promise.resolve(work());
	}
	catch {
		return false;
	}
	promise.catch(() => undefined);
	let timer: any = null;
	try {
		return await Promise.race([
			promise.then(() => true, () => false),
			new Promise<boolean>((resolve) => {
				timer = host.setTimeout(() => resolve(false), ms);
			}),
		]);
	}
	finally {
		if (timer !== null) {
			host.clearTimeout(timer);
		}
	}
}

export interface PollOptions<T> {
	timeoutMs: number;
	intervalMs: number;
	/** 返回 done=true 时结束；否则继续轮询，超时抛 TOOL_TIMEOUT */
	fn: () => Promise<{ done: boolean; value?: T }>;
}

export async function poll<T>(host: Host, options: PollOptions<T>): Promise<T> {
	const started = Date.now();
	for (;;) {
		const remaining = Math.max(1000, options.timeoutMs - (Date.now() - started));
		let step: { done: boolean; value?: T };
		try {
			// 单次探测也要有界：探测接口本身挂起时不能把整个轮询无限拖住
			step = await withTimeout(host, options.fn(), Math.min(remaining, 15000), 'poll step');
		}
		catch (error) {
			if (!(error instanceof ToolError) || error.code !== 'TOOL_TIMEOUT') {
				throw error;
			}
			step = { done: false };
		}
		if (step.done) {
			return step.value as T;
		}
		if (Date.now() - started >= options.timeoutMs) {
			throw new ToolError('TOOL_TIMEOUT', `polling exceeded ${options.timeoutMs}ms (query eda_task for the late result when the outcome is unknown)`);
		}
		await sleep(host, options.intervalMs);
	}
}

/** 坐标 / 数值校验 */
export function finiteNumber(value: any, name: string): number {
	const num = Number(value);
	if (!Number.isFinite(num)) {
		throw new ToolError('INVALID_PARAM', `${name} must be a finite number, got: ${JSON.stringify(value)}`);
	}
	return num;
}

/** 点集校验：至少 min 个点、相邻点不重合、坐标有限；返回数值化点集 */
export function normalizePoints(points: any, name: string, min = 2): Array<[number, number]> {
	if (!Array.isArray(points) || points.length < min) {
		throw new ToolError('INVALID_PARAM', `${name} needs at least ${min} points`);
	}
	const out: Array<[number, number]> = points.map((point: any) => {
		if (!Array.isArray(point) || point.length < 2) {
			throw new ToolError('INVALID_PARAM', `${name} points must be [x, y] arrays`);
		}
		return [finiteNumber(point[0], `${name}.x`), finiteNumber(point[1], `${name}.y`)] as [number, number];
	});
	for (let i = 1; i < out.length; i++) {
		if (out[i][0] === out[i - 1][0] && out[i][1] === out[i - 1][1]) {
			throw new ToolError('INVALID_PARAM', `${name} points ${i - 1} and ${i} coincide`);
		}
	}
	return out;
}

/** 把点集转成 MathPolygon 源数组：[x0,y0,'L',x1,y1,…,x0,y0]（闭合） */
export function polygonSource(points: Array<[number, number]>): any[] {
	if (points.length < 3) {
		throw new ToolError('INVALID_PARAM', 'a polygon needs at least 3 distinct points');
	}
	const first = points[0];
	const last = points[points.length - 1];
	const closed = first[0] === last[0] && first[1] === last[1];
	const body: any[] = [first[0], first[1]];
	for (let i = 1; i < points.length; i++) {
		body.push('L', points[i][0], points[i][1]);
	}
	if (!closed) {
		body.push('L', first[0], first[1]);
	}
	return body;
}

/** 图页类型常量（EDMT_EditorDocumentType，与 context.ts 一致） */
export const DOC_TYPE_SCHEMATIC_PAGE = 1;
export const DOC_TYPE_PCB = 3;

/** 当前激活文档信息（dmt_SelectControl），无打开文档时返回 null */
export async function currentDocument(eda: any): Promise<any> {
	try {
		const doc = await eda.dmt_SelectControl?.getCurrentDocumentInfo?.();
		return doc && Number.isFinite(Number(doc.documentType)) && Number(doc.documentType) !== -1 && Number(doc.documentType) !== 0 ? doc : null;
	}
	catch {
		return null;
	}
}

export async function requireDocType(eda: any, docType: number, label: string): Promise<any> {
	const doc = await currentDocument(eda);
	if (!doc || Number(doc.documentType) !== docType) {
		throw new ToolError('DOC_NOT_ACTIVE', `the active document is not a ${label}; open and activate it with eda_project open_page first (tools never switch documents on their own)`);
	}
	return doc;
}

/** 把 Blob / File 转成 base64（浏览器版与 render 目检共用） */
export async function blobToBase64(blob: Blob): Promise<{ base64: string; size: number; mime: string }> {
	const buffer = new Uint8Array(await blob.arrayBuffer());
	let binary = '';
	for (let i = 0; i < buffer.length; i += 0x8000) {
		binary += String.fromCharCode(...buffer.subarray(i, i + 0x8000));
	}
	return { base64: btoa(binary), size: blob.size, mime: blob.type || 'application/octet-stream' };
}

/** 系统库目标直接拒绝：先 copy 到可写库（§4.2.5） */
export function rejectSystemLibrary(libraryUuid: any, systemUuid?: string | null): void {
	if (systemUuid !== undefined && String(libraryUuid) === String(systemUuid)) {
		throw new ToolError('SYSTEM_LIBRARY_READONLY', 'system libraries are read-only: copy the entry into the project / personal library with eda_library copy first, then edit the copy');
	}
}

/**
 * 找到器件的位号属性图元（原理图 / PCB 通用）：
 * 位号文字是器件的属性图元（Key === 'Designator'），位置 / 旋转通过 Attribute.modify 修改。
 * 已在 lceda-pro 4.1.128 CLI 核实：sch_PrimitiveAttribute.modify 支持 x / y / rotation，
 * pcb_PrimitiveAttribute.getAllPrimitiveId(parentPrimitiveId) 支持按器件过滤。
 */
export async function findDesignatorAttribute(eda: any, path: string, componentId: string): Promise<any> {
	if (!has(eda, path, 'getAllPrimitiveId') || !has(eda, path, 'get') || !has(eda, path, 'modify')) {
		throw new ToolError('UNSUPPORTED_IN_VERSION', `this version lacks ${path}.getAllPrimitiveId / get / modify (beta); designator position / rotation unavailable`);
	}
	const ids = await (eda as any)[path].getAllPrimitiveId(componentId);
	const list = Array.isArray(ids) ? ids : [ids];
	if (list.length === 0) {
		throw new ToolError('DESIGNATOR_NOT_FOUND', `component ${componentId} has no attribute primitives (the designator text may be hidden)`);
	}
	const attrs = await (eda as any)[path].get(list);
	const arr = Array.isArray(attrs) ? attrs : [attrs];
	for (const attr of arr) {
		let key = '';
		try {
			key = String(typeof attr?.getState_Key === 'function' ? attr.getState_Key() : attr?.key ?? '');
		}
		catch { /* ignore */ }
		if (key.toLowerCase() === 'designator') {
			if (typeof attr?.getState_PrimitiveId === 'function') {
				return attr.getState_PrimitiveId();
			}
			return attr?.primitiveId ?? attr;
		}
	}
	throw new ToolError('DESIGNATOR_NOT_FOUND', `no "Designator" attribute found on component ${componentId}`);
}

/** 从 EDA 的 CONFLICT 报错里取出遗留命令组 ID（形如 apigroup-xxx） */
export function lingeringCommandGroupId(error: any): string | null {
	const message = String((error as any)?.message ?? error ?? '');
	const match = /(apigroup-[\w-]+)/i.exec(message) || /command\s*group\W*(?:id[:=]\s*)?([\w-]{6,})/i.exec(message);
	return match ? match[1] : null;
}

async function beginCommandGroup(eda: any): Promise<string> {
	const started = await eda.pcb_Document.beginCommandGroup(`gateway-${Date.now()}`);
	const groupId = started?.groupId ?? started;
	if (!groupId) {
		throw new ToolError('COMMAND_GROUP_CONFLICT', 'beginCommandGroup returned no groupId');
	}
	return String(groupId);
}

/**
 * commandGroup 包装（v4.1.93+）：
 * 1. beginCommandGroup 返回 { groupId }，必须取字段而不是整个对象；
 * 2. 上一个未提交的命令组会以 CONFLICT 阻断所有写操作——自动提交遗留组后重试一次，
 *    已完成的编辑保留而不是被回滚。
 */
export async function withCommandGroup(eda: any, fn: () => Promise<void>): Promise<{ grouped: boolean; rolledBack: boolean; recoveredGroup?: string }> {
	// 3.2.217 浏览器版实测：pcb_Document.beginCommandGroup 会阻塞渲染线程（挂起 >100s，运行时被拖死），
	// 而图元 delete / create 本身正常（各约 0.7s）。旧浏览器版绕过 commandGroup，顺序执行并返回 grouped:false。
	if (legacyBrowserUnstable(eda) || !has(eda, 'pcb_Document', 'beginCommandGroup')) {
		await fn();
		return { grouped: false, rolledBack: false };
	}
	let recoveredGroup: string | undefined;
	let groupId: string;
	try {
		groupId = await beginCommandGroup(eda);
	}
	catch (error) {
		const lingering = lingeringCommandGroupId(error);
		if (!lingering || !has(eda, 'pcb_Document', 'commitCommandGroup')) {
			throw error;
		}
		await eda.pcb_Document.commitCommandGroup(lingering);
		recoveredGroup = lingering;
		groupId = await beginCommandGroup(eda);
	}
	try {
		await fn();
		await eda.pcb_Document.commitCommandGroup(groupId);
		return { grouped: true, rolledBack: false, recoveredGroup };
	}
	catch (error) {
		try {
			await eda.pcb_Document.rollbackCommandGroup(groupId);
		}
		catch { /* 回滚失败时保留原错误上抛 */ }
		throw error;
	}
}
