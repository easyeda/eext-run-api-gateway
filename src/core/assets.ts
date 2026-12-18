/**
 * 构建期嵌入的资源：完整服务包 zip（由 build/assets.ts 生成，内含 bridge.mjs 与启动脚本）。
 * 只在设置面板（iframe）里使用，不要在扩展入口引入。
 */
import serviceZip from '../../build/assets/easyeda-gateway.zip';

export const SERVICE_ZIP: Uint8Array = serviceZip;
