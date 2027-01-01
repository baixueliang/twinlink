/**
 * 手机 App（伴侣）下载/安装的纯逻辑：下载链接配置、安装计划、结果判定。
 *
 * 老板定的方案：投屏通道已通时一键推送安装随包 APK 为主；连接页下载
 * 二维码兜底（手机扫码自装）。二维码链接是统一配置项（设置里可改），
 * 默认占位指向未来官网下载页——官网待定、仓库未上传，占位链接暂时
 * 下不到东西，界面必须如实标注，不假装可用。装不装 App 都不影响投屏。
 */

/** 随包 APK 文件名（Windows resources/companion/、网页版 companion/ 同名）。 */
export const COMPANION_APK_FILE_NAME = "TwinLink-companion.apk";

/**
 * 下载二维码默认链接（占位）：官网下载页，官网待定测完再说。
 * 用户可在连接页「装手机 App」一行里改成真实链接（存设置 companionDownloadUrl）。
 */
export const DEFAULT_COMPANION_DOWNLOAD_URL = "https://twinlink.example.com/download";

/**
 * 规范化用户配置的下载链接：空 = 用默认占位；只接受 https（下载入口
 * 不走明文）；不合法返回 null，调用方提示改链接而不是生成坏二维码。
 */
export function normalizeCompanionDownloadUrl(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return DEFAULT_COMPANION_DOWNLOAD_URL;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== "https:") return null;
    return url.toString();
  } catch {
    return null;
  }
}

/** 当前链接是否还是占位（默认 example.com 域名）：扫码暂时下不到，要明说。 */
export function isPlaceholderDownloadUrl(url: string): boolean {
  try {
    return new URL(url).hostname.endsWith("example.com");
  } catch {
    return false;
  }
}

/** 随包 APK 信息（bridge 从后端拿：Windows Rust 资源目录 / 网页版后端 companion/）。 */
export interface CompanionApkInfo {
  available: boolean;
  /** 本机随包 APK 完整路径，缺失时 null */
  path: string | null;
  size: number | null;
  fileName: string;
}

export interface CompanionInstallPlan {
  /** 主按钮能不能点：一键推送需要投屏通道（已连设备）+ 随包 APK 在 */
  canInstall: boolean;
  primaryLabel: string;
  hint: string;
}

/**
 * 一键推送安装计划（纯函数，界面只渲染）：
 * - 没连手机：主按钮禁用，提示先连投屏通道或扫码兜底；
 * - 随包 APK 缺失：禁用并如实说缺失，指向扫码/下载入口；
 * - 都齐：可点，标签带目标手机名。
 * apkAvailable=null 表示还没查到（加载中），不误报缺失。
 */
export function companionInstallPlan(input: {
  deviceLabel: string | null;
  apkAvailable: boolean | null;
}): CompanionInstallPlan {
  if (!input.deviceLabel) {
    return {
      canInstall: false,
      primaryLabel: "一键推送安装到手机",
      hint: "还没连上手机：先在上方连上投屏通道，这里就能一键推送安装；也可以让手机扫下面的二维码自己装。",
    };
  }
  if (input.apkAvailable === null) {
    return {
      canInstall: false,
      primaryLabel: "一键推送安装到手机",
      hint: `已连上 ${input.deviceLabel}，正在确认随包 APK…`,
    };
  }
  if (!input.apkAvailable) {
    return {
      canInstall: false,
      primaryLabel: "一键推送安装到手机",
      hint: "随包 APK 没找到（安装包不完整）：先让手机扫下面的二维码下载，或重新安装 TwinLink 后再推。",
    };
  }
  return {
    canInstall: true,
    primaryLabel: `一键推送安装到 ${input.deviceLabel}`,
    hint: `投屏已连接：点一下就把随包 APK 装到 ${input.deviceLabel}，手机上可能要确认一次安装。`,
  };
}

/** adb install 结果判定：退出码 0 且输出含 Success 才算装上；失败给人话原因。 */
export function parseCompanionInstallResult(result: {
  code: number;
  stdout: string;
  stderr: string;
}): { ok: boolean; message: string } {
  const out = `${result.stdout}\n${result.stderr}`;
  if (result.code === 0 && /\bSuccess\b/.test(out)) {
    return { ok: true, message: "手机 App 已装好，打开它就能配对同步（通知/剪贴板）。" };
  }
  if (/INSTALL_FAILED_VERSION_DOWNGRADE/.test(out)) {
    return { ok: false, message: "手机上已有更新版本的 TwinLink，没降级覆盖；不用重复装。" };
  }
  if (/INSTALL_FAILED_UPDATE_INCOMPATIBLE|signatures do not match/i.test(out)) {
    return {
      ok: false,
      message: "手机上已装的 TwinLink 签名不一致：先在手机上卸载旧版，再点一次推送安装。",
    };
  }
  if (/INSTALL_FAILED_INSUFFICIENT_STORAGE/.test(out)) {
    return { ok: false, message: "手机存储空间不够：清一点空间后再点一次推送安装。" };
  }
  if (/INSTALL_FAILED_USER_RESTRICTED|INSTALL_CANCELED_BY_USER/.test(out)) {
    return { ok: false, message: "安装被手机拦下或取消了：在手机上允许安装后，再点一次推送。" };
  }
  if (/device .*not found|no devices|offline|unauthorized/i.test(out)) {
    return { ok: false, message: "手机连接断了：先在上方重新连上投屏通道，再点一次推送安装。" };
  }
  const failure = out.match(/Failure \[([^\]]+)\]/)?.[1];
  return {
    ok: false,
    message: failure
      ? `安装没成功（${failure}）：确认手机已连接、允许安装，再试一次；或扫二维码自己装。`
      : "安装没成功：确认手机已连接、允许安装，再试一次；或扫二维码自己装。",
  };
}

/* ---------------- 配对成功后自动检测伴侣 App ----------------
 * 原生扫码/配对码配对只通投屏通道，手机可能没装伴侣 App。
 * 配对连上后自动查一次：没装弹窗一键推送安装，装好（或本来就装了
 * 但同步没通）引导打开 App 扫码补同步；同步已通或查不清就不打扰。
 */

/** 伴侣 App 包名（与 android applicationId 一致）。 */
export const COMPANION_PACKAGE = "com.twinlink.companion";

/**
 * 解析 `adb shell pm path com.twinlink.companion`：
 * 装了输出 package:/data/app/.../base.apk；没装输出为空；
 * 连接/权限类错误返回 null（查不清，不误报没装去弹窗打扰）。
 */
export function parseCompanionInstalled(result: {
  code: number;
  stdout: string;
  stderr: string;
}): boolean | null {
  const out = `${result.stdout}\n${result.stderr}`;
  if (/^package:\S+/m.test(out)) return true;
  if (result.code !== 0) return null;
  if (/error|offline|unauthorized|not found|no devices/i.test(out)) return null;
  if (!out.trim()) return false;
  return null;
}

export interface CompanionPromptPlan {
  action: "none" | "prompt-install" | "guide-sync";
  title: string;
  body: string;
  okLabel: string;
  /** prompt-install 时随包 APK 是否可直接推（缺失则只能引导去连接页扫码装） */
  canInstall: boolean;
}

/**
 * 配对后检测结果 -> 下一步（纯函数，界面只弹窗/跳转）：
 * - 查不清（null）或已装且同步已通：不打扰；
 * - 没装：弹窗一键推送安装（APK 缺失则如实说、引导连接页扫码）；
 * - 已装但同步没通：引导打开 App 扫码补同步。
 */
export function companionPromptPlan(input: {
  installed: boolean | null;
  syncOn: boolean;
  apkAvailable: boolean | null;
  deviceLabel: string;
}): CompanionPromptPlan {
  const none: CompanionPromptPlan = {
    action: "none",
    title: "",
    body: "",
    okLabel: "",
    canInstall: false,
  };
  if (input.installed === null) return none;
  if (input.installed) {
    if (input.syncOn) return none;
    return {
      action: "guide-sync",
      title: "手机 App 已装，还差同步",
      body: `${input.deviceLabel} 已装 TwinLink App，但同步还没通。打开手机 App，扫电脑上的码就能补上通知/剪贴板同步；不补也不影响投屏。`,
      okLabel: "去补同步",
      canInstall: false,
    };
  }
  if (input.apkAvailable === false) {
    return {
      action: "prompt-install",
      title: "这台手机还没装 TwinLink App",
      body: `${input.deviceLabel} 投屏已连接，但没装伴侣 App，通知/剪贴板同步用不了。随包 APK 没找到、没法一键推送；去连接页「装手机 App」一行让手机扫二维码装，或重新安装 TwinLink 后再推。不装也不影响投屏。`,
      okLabel: "去连接页看看",
      canInstall: false,
    };
  }
  return {
    action: "prompt-install",
    title: "这台手机还没装 TwinLink App",
    body: `${input.deviceLabel} 投屏已连接，但没装伴侣 App，通知/剪贴板同步用不了。现在一键推送安装到手机（手机上可能要确认一次），装好再引导你补同步。不装也不影响投屏。`,
    okLabel: "一键推送安装",
    canInstall: true,
  };
}
