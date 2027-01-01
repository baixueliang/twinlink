/** 展示格式化（纯函数）。 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = units[0] ?? "KB";
  for (let i = 1; i < units.length && value >= 1024; i++) {
    value /= 1024;
    unit = units[i] ?? unit;
  }
  return `${value >= 100 ? value.toFixed(0) : value.toFixed(1)} ${unit}`;
}

/** epoch 秒 → 2026-12-30 21:30（本地时区）；未知返回空串。 */
export function formatMtime(mtime: number | null): string {
  if (mtime === null) return "";
  const d = new Date(mtime * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 相册按日期分组的组名：今天 / 昨天 / 2026-12-28。 */
export function dateGroupLabel(mtime: number | null, now: Date): string {
  if (mtime === null) return "未知日期";
  const d = new Date(mtime * 1000);
  const startOfDay = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diffDays = Math.round((startOfDay(now) - startOfDay(d)) / 86_400_000);
  if (diffDays === 0) return "今天";
  if (diffDays === 1) return "昨天";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export const ALBUM_DIRS = ["/sdcard/DCIM/Camera", "/sdcard/Pictures/Screenshots"] as const;

export const ALBUM_EXTENSIONS = ["jpg", "jpeg", "png", "heic", "webp", "mp4", "mov"] as const;

export function isAlbumMedia(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return (ALBUM_EXTENSIONS as readonly string[]).includes(ext);
}

export const isThumbnailable = (path: string, size: number): boolean => {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return ["jpg", "jpeg", "png", "webp"].includes(ext) && size < 20_000_000;
};
