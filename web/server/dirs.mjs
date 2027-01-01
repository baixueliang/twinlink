/**
 * 本机目录与路径包含判断。
 *
 * 网页版后端只允许碰三个目录：桌面、下载、缓存（os.tmpdir()/twinlink-web）。
 * 所有本地文件校验（push/pull/prepare-dir/reveal/file）都收敛到这里的
 * isUnderDir，避免各端点各写一份、口径不一致。
 */
import { execFileSync } from "node:child_process";
import os from "node:os";
import path from "node:path";

/** 按平台取路径工具：win32 用反斜杠语义，其余用 POSIX。便于在 Linux 上单测 Windows 路径。 */
export function pathApi(platform = process.platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

/**
 * 解析 `reg query HKCU\...\User Shell Folders` 输出，取桌面/下载真实位置。
 * Windows 用户常把桌面重定向到 D 盘（2026-12-31 真机：D:\Users\...\Desktop），
 * 只拼 homedir\Desktop 会把截图/录屏存进看不见的 C 盘空目录。
 * 下载目录在注册表里是 GUID 名；值可能是 REG_EXPAND_SZ 带 %USERPROFILE%。
 */
export function parseUserShellFolders(output, env = process.env) {
  const wanted = {
    desktop: "Desktop",
    downloads: "{374DE290-123F-4565-9164-39C4925E467B}",
  };
  const found = {};
  for (const line of String(output ?? "").split(/\r?\n/)) {
    const m = line.match(/^\s+(\S+)\s+REG_(?:EXPAND_)?SZ\s+(.+?)\s*$/);
    if (!m) continue;
    for (const [key, name] of Object.entries(wanted)) {
      if (m[1].toLowerCase() === name.toLowerCase()) {
        found[key] = m[2].replace(/%([^%]+)%/g, (whole, varName) => {
          const value = env[varName] ?? env[varName.toUpperCase()];
          return typeof value === "string" && value ? value : whole;
        });
      }
    }
  }
  return found;
}

function readUserShellFolders() {
  try {
    return execFileSync(
      "reg.exe",
      [
        "query",
        "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders",
      ],
      { encoding: "utf8", timeout: 5_000, windowsHide: true },
    );
  } catch {
    return "";
  }
}

/**
 * 推导三个已知目录。
 * 环境变量 TWINLINK_DESKTOP_DIR / TWINLINK_DOWNLOADS_DIR / TWINLINK_CACHE_DIR
 * 可覆盖（主要给单测与特殊部署用）；Windows 无覆盖时先读注册表
 * User Shell Folders（桌面/下载可能被重定向到别的盘），读不到再拼 homedir。
 */
export function knownDirs({
  env = process.env,
  platform = process.platform,
  home = os.homedir(),
  tmp = os.tmpdir(),
  shellFoldersOutput,
} = {}) {
  const p = pathApi(platform);
  const pick = (value, fallback) =>
    typeof value === "string" && value.trim() ? value.trim() : fallback;
  const shell =
    platform === "win32"
      ? parseUserShellFolders(shellFoldersOutput ?? readUserShellFolders(), env)
      : {};
  return {
    desktop: pick(
      env.TWINLINK_DESKTOP_DIR,
      pick(shell.desktop, p.join(home, "Desktop")),
    ),
    downloads: pick(
      env.TWINLINK_DOWNLOADS_DIR,
      pick(shell.downloads, p.join(home, "Downloads")),
    ),
    cache: pick(env.TWINLINK_CACHE_DIR, p.join(tmp, "twinlink-web")),
  };
}

/** 上传临时目录：缓存目录下的 uploads 子目录，push/install 的本地源文件只认这里与桌面/下载。 */
export function uploadsDir(dirs, platform = process.platform) {
  return pathApi(platform).join(dirs.cache, "uploads");
}

/**
 * child 是否等于 parent 或位于 parent 之下（按路径段判断，防 /a/DownloadsEvil 冒充 /a/Downloads）。
 * 两边都必须是绝对路径，否则返回 false。Windows 下大小写不敏感。
 * 注意：这里只做词法规范化，不解析符号链接；调用方对已存在文件可再 realpath 复核。
 */
export function isUnderDir(child, parent, platform = process.platform) {
  if (typeof child !== "string" || typeof parent !== "string") return false;
  if (!child.trim() || !parent.trim()) return false;
  const p = pathApi(platform);
  if (!p.isAbsolute(child) || !p.isAbsolute(parent)) return false;
  let c = p.resolve(child);
  let base = p.resolve(parent);
  if (platform === "win32") {
    c = c.toLowerCase();
    base = base.toLowerCase();
  }
  if (c === base) return true;
  const rel = p.relative(base, c);
  return rel !== "" && !rel.startsWith(`..${p.sep}`) && rel !== ".." && !p.isAbsolute(rel);
}

/** child 是否位于任一允许目录之下。 */
export function isUnderAny(child, parents, platform = process.platform) {
  return parents.some((parent) => isUnderDir(child, parent, platform));
}

/**
 * 上传文件名消毒：只取最后一段，替换文件系统非法字符与控制字符。
 * 防 ../../ 穿越，也防 Windows 保留字符。空名/点名回退为 "file"。
 * 保留中文、空格等正常字符；超长截断但尽量保住扩展名。
 */
export function sanitizeFilename(rawName) {
  const decoded = typeof rawName === "string" ? rawName : "";
  const lastSegment = decoded.split(/[\\/]+/).filter(Boolean).pop() ?? "";
  let name = lastSegment
    // eslint-disable-next-line no-control-regex
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, "_")
    .trim()
    .replace(/^\.+/, "")
    .replace(/[. ]+$/, "");
  if (!name || name === "." || name === "..") name = "file";
  const MAX = 200;
  if (name.length > MAX) {
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 && name.length - dot <= 16 ? name.slice(dot) : "";
    name = name.slice(0, MAX - ext.length) + ext;
  }
  return name;
}
