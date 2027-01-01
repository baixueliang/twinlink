/**
 * 五类导航（纯逻辑，可单测）：连接 / 投屏 / 发送 / 同步 / 设置，
 * 与 Mac / 安卓一致。现有功能全部归位到五类，不丢失：
 * 应用启动归投屏（操控手机），文件/相册归发送（双向传文件），
 * 运行记录归设置（低频诊断）。
 */

export type Tab = "connect" | "mirror" | "send" | "sync" | "settings";

export const TABS: { id: Tab; label: string }[] = [
  { id: "connect", label: "连接" },
  { id: "mirror", label: "投屏" },
  { id: "send", label: "发送" },
  { id: "sync", label: "同步" },
  { id: "settings", label: "设置" },
];

export const isTab = (value: string): value is Tab =>
  TABS.some((t) => t.id === value);

/** 每个功能模块的归位页签（防重组时丢功能，单测锁死）。 */
export const FEATURE_HOME: Record<string, Tab> = {
  "扫描手机与6种连接方式": "connect",
  "设备列表与断开重连": "connect",
  "连接诊断": "connect",
  "开始停止投屏与投屏设置": "mirror",
  "快捷控制与找手机": "mirror",
  "打开手机应用": "mirror",
  "发送到手机": "send",
  "文件管理与相册": "send",
  "通知与剪贴板总开关": "sync",
  "同步细项": "sync",
  "Agent接入": "settings",
  "代理": "settings",
  "工具路径": "settings",
  "运行记录": "settings",
};
