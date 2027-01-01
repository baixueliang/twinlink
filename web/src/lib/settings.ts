/** 设置持久化（localStorage）。解析做防御：坏数据回退默认值，绝不让应用起不来。 */
import { parsePairedDevices } from "./devices";
import { QUALITIES } from "./mirror";
import { normalizeSyncSettings, syncFromLegacyClipboard } from "./sync";
import { DEFAULT_SETTINGS, type AppSettings, type Quality } from "./types";

const STORAGE_KEY = "twinlink.settings.v1";

export function parseSettings(raw: string | null): AppSettings {
  if (!raw) return structuredClone(DEFAULT_SETTINGS);
  try {
    const data = JSON.parse(raw) as Partial<AppSettings>;
    const mirror = data.mirror ?? DEFAULT_SETTINGS.mirror;
    const quality: Quality = QUALITIES.includes(mirror.quality)
      ? mirror.quality
      : DEFAULT_SETTINGS.mirror.quality;
    const clipboardSync = mirror.clipboardSync !== false;
    return {
      mirror: {
        quality,
        screenOff: Boolean(mirror.screenOff),
        stayAwake: mirror.stayAwake !== false,
        clipboardSync,
        windowMode: mirror.windowMode === "native" ? "native" : "custom",
      },
      adbPath: typeof data.adbPath === "string" ? data.adbPath : "",
      scrcpyPath: typeof data.scrcpyPath === "string" ? data.scrcpyPath : "",
      lastSerial: typeof data.lastSerial === "string" ? data.lastSerial : "",
      lastModel: typeof data.lastModel === "string" ? data.lastModel : "",
      phoneDir:
        typeof data.phoneDir === "string" && data.phoneDir.startsWith("/sdcard")
          ? data.phoneDir
          : DEFAULT_SETTINGS.phoneDir,
      // 新字段缺失（旧版本数据）时从旧单开关迁移，不丢用户原意。
      sync: data.sync
        ? normalizeSyncSettings(data.sync)
        : syncFromLegacyClipboard(clipboardSync),
      pairedDevices: parsePairedDevices(data.pairedDevices),
      activeSerial: typeof data.activeSerial === "string" ? data.activeSerial : "",
      onboarded: data.onboarded === true,
      companionDownloadUrl:
        typeof data.companionDownloadUrl === "string" ? data.companionDownloadUrl : "",
    };
  } catch {
    return structuredClone(DEFAULT_SETTINGS);
  }
}

export function loadSettings(storage: Pick<Storage, "getItem"> = localStorage): AppSettings {
  return parseSettings(storage.getItem(STORAGE_KEY));
}

export function saveSettings(
  settings: AppSettings,
  storage: Pick<Storage, "setItem"> = localStorage,
): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(settings));
}
