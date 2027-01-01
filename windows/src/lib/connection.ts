/**
 * 连接状态机（纯 reducer，可单测）。
 *
 * 四种连接方式（Wi-Fi 自动发现 / 扫码配对 / 配对码 / USB）共用一条状态链，
 * UI 只渲染状态、副作用层（app.ts）负责真正调用 adb 并回派事件。
 * 非法转移一律忽略（返回原状态），避免轮询与手动操作竞态把状态打乱。
 */
import type { ConnMode } from "./types";

export type ConnStatus =
  | "idle" // 未连接，等待选择连接方式
  | "discovering" // Wi-Fi 自动发现 / 等待扫码中
  | "pairing" // 已发现配对服务，正在 adb pair
  | "connecting" // 正在 adb connect
  | "connected" // 已连接
  | "unauthorized" // USB 已插但手机未点「允许」
  | "error"; // 出错，可重试

export interface ConnState {
  status: ConnStatus;
  mode: ConnMode | null;
  serial: string | null;
  model: string;
  message: string;
}

export const INITIAL_CONN_STATE: ConnState = {
  status: "idle",
  mode: null,
  serial: null,
  model: "",
  message: "",
};

export type ConnEvent =
  | { type: "START"; mode: ConnMode }
  | { type: "PAIRING" }
  | { type: "CONNECTING" }
  | { type: "CONNECTED"; serial: string; model: string }
  | { type: "UNAUTHORIZED" }
  | { type: "DISCONNECTED" }
  | { type: "FAIL"; message: string }
  | { type: "RESET" };

export function connReducer(state: ConnState, event: ConnEvent): ConnState {
  switch (event.type) {
    case "START":
      // 已连接时不允许重新发起（先断开再说）；其余状态可切换连接方式重试。
      if (state.status === "connected") return state;
      return { ...state, status: "discovering", mode: event.mode, message: "" };
    case "PAIRING":
      if (state.status !== "discovering") return state;
      return { ...state, status: "pairing" };
    case "CONNECTING":
      if (
        state.status !== "discovering" &&
        state.status !== "pairing" &&
        state.status !== "idle" &&
        state.status !== "error"
      ) {
        return state;
      }
      return { ...state, status: "connecting" };
    case "CONNECTED":
      // 轮询随时可能发现设备（USB 插入、自动重连），任何状态都可直达已连接。
      return {
        status: "connected",
        mode: state.mode,
        serial: event.serial,
        model: event.model,
        message: "",
      };
    case "UNAUTHORIZED":
      if (state.status === "connected") return state;
      return { ...state, status: "unauthorized", serial: null };
    case "DISCONNECTED":
      if (state.status === "idle") return state;
      return { ...INITIAL_CONN_STATE, mode: state.mode };
    case "FAIL":
      if (state.status === "connected") return state;
      return { ...state, status: "error", message: event.message };
    case "RESET":
      return INITIAL_CONN_STATE;
    default:
      return state;
  }
}

export const isBusyConnecting = (s: ConnState): boolean =>
  s.status === "discovering" || s.status === "pairing" || s.status === "connecting";

/** 状态对应的中文提示（UI 与日志共用）。 */
export function connStatusText(s: ConnState): string {
  switch (s.status) {
    case "idle":
      return "还没连上手机，选一种连接方式开始。";
    case "discovering":
      return s.mode === "qr"
        ? "等待手机扫码…（手机：开发者选项 → 无线调试 → 使用二维码配对）"
        : "正在局域网里找手机…";
    case "pairing":
      return "已发现手机，正在配对…";
    case "connecting":
      return "正在连接…";
    case "connected":
      return `已连接：${s.model || s.serial || ""}`;
    case "unauthorized":
      return "手机已插上，但还没授权 — 请在手机上点「允许 USB 调试」。";
    case "error":
      return s.message || "连接失败，请重试。";
  }
}
