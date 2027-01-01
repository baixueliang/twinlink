/**
 * 统一发送框（纯逻辑，可单测）：粘贴/拖入任何内容自动判断去向——
 * 链接→手机浏览器、文字→剪贴板、图片→相册（二维码图先识别跳转）、
 * 文件→Download、APK→安装。回执分已收到/已打开/不在线暂存/失败。
 */
import { classifyPasteText, isImageFile } from "./paste";

export const SEND_TITLE = "发送到手机";
export const SEND_SUBTITLE = "粘贴或拖入任何内容，自动送到手机";
export const SEND_HINT = "链接会在手机浏览器打开 · 文字进剪贴板 · 图片进相册 · 二维码自动识别";

export type SendKind = "url" | "text" | "image" | "file" | "apk" | "empty";
export type ReceiptStatus = "received" | "opened" | "queued" | "failed";

export interface SendPlan {
  kind: SendKind;
  /** 手机端落点说明（标题说动作、副标题说结果） */
  destination: string;
  url: string | null;
}

export function planSendText(text: string): SendPlan {
  const classified = classifyPasteText(text);
  if (classified.kind === "empty") return { kind: "empty", destination: "", url: null };
  if (classified.kind === "url" && classified.url)
    return { kind: "url", destination: "在手机浏览器打开", url: classified.url };
  return { kind: "text", destination: "进手机剪贴板", url: null };
}

export function planSendFile(name: string, type = ""): SendPlan {
  if (/\.apk$/i.test(name)) return { kind: "apk", destination: "在手机上安装", url: null };
  if (isImageFile(name, type))
    return { kind: "image", destination: "进手机相册（二维码自动识别）", url: null };
  return { kind: "file", destination: "进手机 Download 文件夹", url: null };
}

export const PHONE_DOWNLOAD_DIR = "/sdcard/Download";

/** 回执一行话：状态 + 结果，用户不用猜送没送到。 */
export function receiptText(status: ReceiptStatus, label: string): string {
  switch (status) {
    case "opened":
      return `已打开 · ${label}`;
    case "received":
      return `已收到 · ${label}`;
    case "queued":
      return `未连接暂存 · ${label}（手机连上后自动发送）`;
    case "failed":
      return `没送到 · ${label}`;
  }
}

/* ---------------- 不在线暂存队列（持久化在 localStorage，纯逻辑在此） ---------------- */

export interface QueuedSend {
  kind: Exclude<SendKind, "empty">;
  /** 文本/链接原文，或本机文件路径（图片/文件/APK） */
  payload: string;
  label: string;
  at: number;
}

export const SEND_QUEUE_CAP = 20;

export function enqueueSend(queue: QueuedSend[], item: QueuedSend): QueuedSend[] {
  return [...queue, item].slice(-SEND_QUEUE_CAP);
}

export function parseSendQueue(raw: string | null): QueuedSend[] {
  if (!raw) return [];
  try {
    const data = JSON.parse(raw) as unknown;
    if (!Array.isArray(data)) return [];
    const kinds = new Set(["url", "text", "image", "file", "apk"]);
    return data
      .filter(
        (d): d is QueuedSend =>
          Boolean(d) &&
          typeof d === "object" &&
          kinds.has(String((d as QueuedSend).kind)) &&
          typeof (d as QueuedSend).payload === "string" &&
          (d as QueuedSend).payload.length > 0,
      )
      .map((d) => ({
        kind: d.kind,
        payload: d.payload,
        label: typeof d.label === "string" && d.label ? d.label : d.payload.slice(0, 40),
        at: typeof d.at === "number" ? d.at : 0,
      }))
      .slice(-SEND_QUEUE_CAP);
  } catch {
    return [];
  }
}

export const serializeSendQueue = (queue: QueuedSend[]): string => JSON.stringify(queue);

/** 发送前判断：现在能送，还是先暂存。文字有同步通道就能送，其余要投屏通道（adb）。 */
export function sendRoute(
  kind: SendKind,
  channels: { mirrorOn: boolean; syncOn: boolean },
): "send" | "queue" {
  if (kind === "text") return channels.syncOn || channels.mirrorOn ? "send" : "queue";
  return channels.mirrorOn ? "send" : "queue";
}

/**
 * 暂存补发分拣：只补发当前通道真能送的，其余原样留暂存。
 * 同步单通道在线时文件/链接/APK 送不了（要 adb），以前每轮扫描都
 * 硬补发一遍、每 15 秒弹一次「0/1 成功」红提示（2027-01-01 真机）。
 */
export function partitionSendQueue(
  queue: readonly QueuedSend[],
  channels: { mirrorOn: boolean; syncOn: boolean },
): { ready: QueuedSend[]; waiting: QueuedSend[] } {
  const ready: QueuedSend[] = [];
  const waiting: QueuedSend[] = [];
  for (const item of queue) {
    (sendRoute(item.kind, channels) === "send" ? ready : waiting).push(item);
  }
  return { ready, waiting };
}
