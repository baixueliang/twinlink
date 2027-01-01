/**
 * 粘贴二维码/链接解析（纯逻辑，可单测）。
 * 流程：粘贴图片 → 先本地解码（BarcodeDetector，能用才用）→ 解出链接直接手机打开；
 * 解不出/不支持 → 图片传手机相册，用户在相册长按识别。粘贴链接文本 → 手机直接打开。
 */

export type PasteKind = "url" | "text" | "empty";

/** 从粘贴文本里提取第一个 http(s) 链接（容忍前后中文说明与标点包裹）。 */
export function extractUrl(text: string): string | null {
  const m = /https?:\/\/[^\s<>"'，。；、）)】]+/i.exec(text.trim());
  if (!m) return null;
  // 去掉句尾标点（链接本身很少以这些结尾）
  return m[0].replace(/[.,;:!?]+$/, "");
}

export function classifyPasteText(text: string): { kind: PasteKind; url: string | null } {
  const trimmed = text.trim();
  if (!trimmed) return { kind: "empty", url: null };
  const url = extractUrl(trimmed);
  // 整段就是链接（或链接占绝大部分）才算 url，避免把带链接的长文误开
  if (url && url.length >= trimmed.length * 0.6) return { kind: "url", url };
  return { kind: "text", url };
}

const IMAGE_MIME = /^image\/(png|jpe?g|gif|webp|bmp|heic|heif)$/i;
const IMAGE_EXT = /\.(png|jpe?g|gif|webp|bmp|heic|heif)$/i;

export function isImageFile(name: string, type: string): boolean {
  return IMAGE_MIME.test(type) || IMAGE_EXT.test(name);
}

/** 粘贴图片落盘文件名：粘贴二维码-20261231-083000.png（扩展名按 mime，默认 png）。 */
export function pastedImageName(now: Date, mime: string): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ext = /jpe?g/i.test(mime) ? "jpg" : /webp/i.test(mime) ? "webp" : "png";
  return `粘贴二维码-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}.${ext}`;
}

/** 手机相册目录：粘贴图片传这里，用户打开相册即可长按识别。 */
export const PHONE_PICTURES_DIR = "/sdcard/Pictures/TwinLink";

/* ---------------- BarcodeDetector 解码（能力探测，失败返回 null 不抛） ---------------- */

interface DetectedBarcode {
  rawValue?: string;
}
interface BarcodeDetectorLike {
  detect(source: unknown): Promise<DetectedBarcode[]>;
}

export function barcodeDetectorAvailable(
  scope: Record<string, unknown> = globalThis as Record<string, unknown>,
): boolean {
  return typeof scope.BarcodeDetector === "function";
}

/**
 * 尝试解码图片中的二维码。source 可为 Blob/ImageBitmap/HTMLImageElement。
 * 不支持或解不出返回 null，调用方走「传相册」兜底。绝不抛错。
 */
export async function decodeQrImage(
  source: unknown,
  scope: Record<string, unknown> = globalThis as Record<string, unknown>,
): Promise<string | null> {
  const Ctor = scope.BarcodeDetector as
    | (new (opts?: { formats?: string[] }) => BarcodeDetectorLike)
    | undefined;
  if (typeof Ctor !== "function") return null;
  try {
    const detector = new Ctor({ formats: ["qr_code"] });
    const results = await detector.detect(source);
    const value = results.find((r) => r.rawValue)?.rawValue?.trim();
    return value ? value : null;
  } catch {
    return null;
  }
}

/** 解码结果处置：是链接就手机打开；是纯文本就复制到手机剪贴板方向发送。 */
export function planDecodedQr(value: string): { action: "open-url" | "send-text"; url: string | null } {
  const url = extractUrl(value);
  if (url && url.length >= value.trim().length * 0.6) return { action: "open-url", url };
  return { action: "send-text", url: null };
}

/* ---------------- 粘贴图片/文件（paste 事件补齐） ---------------- */

/** paste 事件里能拿到的文件形状（ClipboardEvent.clipboardData 的子集，可单测）。 */
export interface ClipboardDataLike {
  files?: ArrayLike<{ name: string; type: string }> | null;
  items?: ArrayLike<{
    kind: string;
    type: string;
    getAsFile?: () => { name: string; type: string } | null;
  }> | null;
}

/**
 * 从 paste 事件提取全部文件（图片+任意文件）：优先 clipboardData.files，
 * 为空时退到 items 里 kind=file 的 getAsFile()（部分浏览器只给 items）。
 * 同一文件两边都出现时只取一份（按 name+type+size 去重由调用方文件对象身份保证，
 * 这里 files 非空就不再看 items，避免重复发送）。
 */
export function clipboardFiles<T extends { name: string; type: string }>(
  data: ClipboardDataLike | null | undefined,
): T[] {
  if (!data) return [];
  const files = data.files ? Array.from(data.files as ArrayLike<T>) : [];
  if (files.length > 0) return files;
  const out: T[] = [];
  if (data.items) {
    for (const item of Array.from(data.items)) {
      if (item.kind !== "file") continue;
      const file = item.getAsFile?.() as T | null | undefined;
      if (file) out.push(file);
    }
  }
  return out;
}

export type PasteFilesPlan =
  | { kind: "none" }
  | { kind: "image"; fileIndex: 0 }
  | { kind: "files" };

/** 粘贴文件处置：单张图片走二维码识别/进相册；其余（多文件/非图片）走统一文件发送。 */
export function planPastedFiles(
  files: readonly { name: string; type: string }[],
): PasteFilesPlan {
  if (files.length === 0) return { kind: "none" };
  if (files.length === 1 && isImageFile(files[0]!.name, files[0]!.type))
    return { kind: "image", fileIndex: 0 };
  return { kind: "files" };
}
