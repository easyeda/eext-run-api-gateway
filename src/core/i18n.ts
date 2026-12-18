import type { Host } from './host';
import en from '../../locales/en.json' with { type: 'json' };

const EN = en as Record<string, string>;

/** 与 sys_I18n 一致：替换 ${1}、${2} 占位符 */
function interpolate(text: string, args: Array<string | number>): string {
	return text.replace(/\$\{(\d+)\}/g, (_, index) => String(args[Number(index) - 1] ?? ''));
}

/**
 * 读取扩展运行时文案；当前语言缺少 key 或运行时不可用时统一回退英文。
 *
 * `sys_I18n.text(tag, namespace?, language?, ...args)`：占位符从第 4 个参数开始。
 */
export function i18nText(host: Host, key: string, fallback: string, ...args: Array<string | number>): string {
	try {
		const value = host.eda.sys_I18n?.text?.(key, undefined, undefined, ...args);
		if (value && value !== key) {
			return value;
		}
	}
	catch {
		// 运行时 i18n 不可用时走内置英文
	}
	const text = EN[key] ?? fallback;
	return interpolate(text, args);
}
