/**
 * 手机 App 随包 APK（网页版后端）：解析随包路径 + 一键推送安装。
 *
 * APK 随网页版包带在 web/companion/TwinLink-companion.apk（bundle-tools.sh
 * 从仓库根的安卓构建产物拷入）；env TWINLINK_COMPANION_APK 可覆盖路径
 * （单测/特殊部署）。安装只装这一个随包文件：前端只传 serial 与已解析
 * 的 adb 路径，不接受任意 APK 路径，防借接口装任意文件。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { runRaw, ValidationError } from "./runner.mjs";
import { isToolFileName, resolveTool } from "./tools.mjs";

export const COMPANION_APK_FILE_NAME = "TwinLink-companion.apk";

/** 随包 companion 目录（web/companion/，与 server/ 同级）。 */
export const BUNDLED_COMPANION_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "companion",
);

/** serial 校验：adb serial 字符集（IP:端口 / USB 序列号 / emulator-xxxx）。 */
export function validateSerial(serial) {
  if (typeof serial !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:\-[\]]{0,127}$/.test(serial.trim())) {
    throw new ValidationError("serial 不合法：先连上手机再推送安装");
  }
  return serial.trim();
}

/** 解析随包 APK 路径（不查存在性）；env 覆盖优先。 */
export function companionApkPath({ env = process.env } = {}) {
  const override = env.TWINLINK_COMPANION_APK;
  if (typeof override === "string" && override.trim()) return override.trim();
  return path.join(BUNDLED_COMPANION_DIR, COMPANION_APK_FILE_NAME);
}

/** GET /api/companion/apk-info 的返回体：缺失如实 available=false，不编造。 */
export function companionApkInfo({ env = process.env } = {}) {
  const apkPath = companionApkPath({ env });
  try {
    const stat = fs.statSync(apkPath);
    if (stat.isFile()) {
      return { available: true, path: apkPath, size: stat.size, fileName: COMPANION_APK_FILE_NAME };
    }
  } catch {
    /* 缺失走下面 */
  }
  return { available: false, path: null, size: null, fileName: COMPANION_APK_FILE_NAME };
}

/**
 * 一键推送安装：adb -s <serial> install -r <随包 APK>。
 * adb 路径前端传已解析值时校验文件名必须是 adb；没传/不合法则后端
 * 自己解析（随包 tools > PATH）。返回 { code, stdout, stderr }，
 * 成败判定（Success 文案）在前端纯逻辑 parseCompanionInstallResult。
 */
export async function installCompanionApk(
  { serial, adbPath } = {},
  { env = process.env, platform = process.platform, runner = runRaw } = {},
) {
  const target = validateSerial(serial);
  const info = companionApkInfo({ env });
  if (!info.available) {
    throw new ValidationError("随包 APK 没找到（安装包不完整）：先扫二维码下载，或重新解压网页版包");
  }
  let adb = typeof adbPath === "string" ? adbPath.trim() : "";
  if (!adb || !isToolFileName(adb, "adb") || !fs.existsSync(adb)) {
    adb = resolveTool("adb", "", { env, platform }).path ?? "";
  }
  if (!adb) {
    throw new ValidationError("没找到 adb：检查本地服务随附的工具，或在设置页指定 adb 路径");
  }
  return runner(adb, ["-s", target, "install", "-r", info.path], { timeoutMs: 300_000 });
}
