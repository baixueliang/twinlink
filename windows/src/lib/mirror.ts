/** scrcpy 投屏/录屏参数拼接（纯函数）。流畅优先：默认流畅档 + 零视频缓冲低延迟。 */
import type { MirrorSettings, Quality } from "./types";

export const QUALITY_PRESETS: Record<
  Quality,
  { maxSize: number; bitRate: string; maxFps: number }
> = {
  流畅: { maxSize: 1024, bitRate: "2M", maxFps: 30 },
  均衡: { maxSize: 1440, bitRate: "8M", maxFps: 60 },
  清晰: { maxSize: 1920, bitRate: "16M", maxFps: 60 },
};

export const QUALITIES = Object.keys(QUALITY_PRESETS) as Quality[];

/**
 * 拼接 scrcpy 参数。recordPath 非空时同时录屏（含声音，MP4）。
 * 注意：scrcpy 需要能找到 adb——后端启动时会把 adb 所在目录注入 PATH，
 * 并设置 ADB 环境变量指向解析到的 adb.exe。
 */
/**
 * 多开投屏画质自动降档：1 台用用户档；2 台封顶均衡；3–4 台降流畅。
 * 只影响新开的窗口，已开的不打断；关掉多余窗口后新开自动恢复用户档。
 */
export function effectiveQuality(base: Quality, mirroringCount: number): Quality {
  const count = Math.max(1, Math.floor(mirroringCount));
  if (count >= 3) return "流畅";
  if (count === 2) return base === "清晰" ? "均衡" : base;
  return base;
}

export function mirrorSettingsForCount(
  settings: MirrorSettings,
  mirroringCount: number,
): MirrorSettings {
  return { ...settings, quality: effectiveQuality(settings.quality, mirroringCount) };
}

export function buildScrcpyArgs(
  serial: string,
  settings: MirrorSettings,
  recordPath?: string,
  windowTitle?: string,
): string[] {
  const preset = QUALITY_PRESETS[settings.quality];
  const args = [
    "-s",
    serial,
    "--window-title",
    windowTitle || "TwinLink 双生 · 手机投屏",
    "--max-size",
    String(preset.maxSize),
    "--video-bit-rate",
    preset.bitRate,
    "--max-fps",
    String(preset.maxFps),
    // 低延迟：显式零视频缓冲（scrcpy 官方默认即无缓冲、最低延迟，
    // 写死防以后改参数时被顺手加缓冲；音频缓冲默认 50ms 不动，降了易爆音）。
    "--video-buffer",
    "0",
  ];
  if (settings.stayAwake) args.push("--stay-awake");
  if (settings.screenOff) args.push("--turn-screen-off");
  if (!settings.clipboardSync) args.push("--no-clipboard-autosync");
  if (recordPath) args.push("--record", recordPath);
  return args;
}

/** 录屏文件名：手机录屏-20261230-213000.mp4（本地时间）。 */
export function recordFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `手机录屏-${date}-${time}.mp4`;
}

/**
 * 录屏收尾判定：文件太小说明没录到画面帧（手机熄屏时 scrcpy 只写
 * 48 字节 MP4 头，2026-12-31 网页版真机实测），不能报「已保存」。
 * size 为 null（查不到文件）同样算失败。正常录屏哪怕 1 秒也远超 1KB。
 */
export function recordFinishProblem(size: number | null): string | null {
  if (size === null) return "录屏文件没找到，这次没录上。下一步：确认手机已解锁亮屏，再录一次";
  if (size < 1024) return "这次没录到画面（手机可能熄屏了），录屏文件是空的。下一步：点亮手机屏幕再录一次";
  return null;
}

/** 一体窗真嵌入的 server 参数（与原生 scrcpy 同画质档，码率用数值 bps）。 */
export function embedParamsForQuality(quality: Quality): {
  maxSize: number;
  bitRate: number;
  maxFps: number;
} {
  const preset = QUALITY_PRESETS[quality];
  const bitRate = preset.bitRate.endsWith("M")
    ? Number.parseFloat(preset.bitRate) * 1_000_000
    : Number.parseInt(preset.bitRate, 10);
  return { maxSize: preset.maxSize, bitRate, maxFps: preset.maxFps };
}
