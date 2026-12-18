/**
 * 核心模块出口：打包为 iframe 页面里的全局 AgentBridgeCore，供设置面板使用。
 * 扩展入口直接引用 ./runtime。
 */
export * from './assets';
export * from './bridge-client';
export * from './bundled-index';
export * from './connection';
export * from './context';
export * from './control';
export * from './doc-service';
export * from './docs-index';
export * from './executor';
export * from './host';
export * from './protocol';
