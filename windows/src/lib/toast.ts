/**
 * Toast 状态机（纯 reducer，可单测）：成功/失败/信息小提示，最多同屏 3 条，
 * 同文案去重（刷新计时），超时自动过期，点击可关，可带一个动作（如复制验证码）。
 */

export type ToastKind = "success" | "error" | "info";

export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
  /** 动作按钮文案（如「复制验证码」），无动作时为空串 */
  actionLabel: string;
  /** 动作载荷（如验证码），UI 层解释 */
  actionPayload: string;
  expiresAt: number;
}

export const MAX_TOASTS = 3;
export const TOAST_DURATION_MS: Record<ToastKind, number> = {
  success: 2600,
  info: 3200,
  error: 4500,
};

export type ToastEvent =
  | {
      type: "PUSH";
      message: string;
      kind?: ToastKind;
      actionLabel?: string;
      actionPayload?: string;
      now: number;
      /** 持续提示（如等待手机确认）：不自动过期，直到 DISMISS */
      sticky?: boolean;
    }
  | { type: "DISMISS"; id: number }
  | { type: "EXPIRE"; now: number };

let nextId = 1;

export function toastReducer(state: ToastItem[], event: ToastEvent): ToastItem[] {
  switch (event.type) {
    case "PUSH": {
      const kind = event.kind ?? "info";
      const expiresAt = event.sticky
        ? Number.POSITIVE_INFINITY
        : event.now + TOAST_DURATION_MS[kind];
      const existing = state.find((t) => t.message === event.message && t.kind === kind);
      const item: ToastItem = {
        id: existing?.id ?? nextId++,
        message: event.message,
        kind,
        actionLabel: event.actionLabel ?? "",
        actionPayload: event.actionPayload ?? "",
        expiresAt,
      };
      const rest = state.filter((t) => t.id !== item.id);
      // 新提示放最后（视觉上最下/最新），超上限挤掉最旧的非 sticky。
      const next = [...rest, item];
      while (next.length > MAX_TOASTS) {
        const dropIdx = next.findIndex((t) => t.expiresAt !== Number.POSITIVE_INFINITY);
        next.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }
      return next;
    }
    case "DISMISS":
      return state.filter((t) => t.id !== event.id);
    case "EXPIRE":
      return state.filter((t) => t.expiresAt > event.now);
    default:
      return state;
  }
}

/** 下一条 toast 过期还需多久（ms）；没有待过期时返回 null。UI 据此设定时器。 */
export function nextToastExpiryIn(state: ToastItem[], now: number): number | null {
  const finite = state.map((t) => t.expiresAt).filter((t) => Number.isFinite(t));
  if (finite.length === 0) return null;
  return Math.max(0, Math.min(...finite) - now);
}
