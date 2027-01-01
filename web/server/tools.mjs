/**
 * adb / scrcpy 工具路径解析。
 *
 * 优先级：
 *   1. 前端配置路径（tool-status 的 adb/scrcpy 查询参数）——文件存在且
 *      文件名确实是 adb/scrcpy 才用，source=configured；
 *   2. 环境变量 TWINLINK_ADB / TWINLINK_SCRCPY——同上，source=configured；
 *   3. 随包 tools/ 目录（web/tools/，打包脚本放入 adb/scrcpy+动态库），source=bundled；
 *   4. 系统 PATH 查找，source=path；
 *   5. 找不到，path=null、source=missing。
 * 配置了但文件不存在时继续往下解析，前端按 source 显示实际来源，不假装已配置。
 *
 * 文件名校验是安全边界：不允许把任意程序（如 /bin/sh）配置成「adb」再经
 * /api/run 执行，所以改名过的 adb 不被接受，请保留原文件名。
 */
import fs from "node:fs";
import { pathApi } from "./dirs.mjs";
import { fileURLToPath } from "node:url";
import path from "node:path";

/** 随包 tools 目录（web/tools/，与 server/ 同级）。 */
export const BUNDLED_TOOLS_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)), "..", "tools");

const TOOL_ENV = { adb: "TWINLINK_ADB", scrcpy: "TWINLINK_SCRCPY" };

/** 平台下的可执行文件名：Windows 带 .exe，其余不带。 */
export function exeName(tool, platform = process.platform) {
  return platform === "win32" ? `${tool}.exe` : tool;
}

/** 取路径最后一段文件名（同时认 / 与 \，便于跨平台判断）。 */
export function baseNameOf(program) {
  if (typeof program !== "string") return "";
  const parts = program.split(/[\\/]+/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : "";
}

/** 该路径的文件名是否就是指定工具（adb / adb.exe，大小写不敏感）。 */
export function isToolFileName(program, tool) {
  const base = baseNameOf(program).toLowerCase();
  return base === tool || base === `${tool}.exe`;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath, platform) {
  if (!isFile(filePath)) return false;
  if (platform === "win32") return true;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 在 PATH 里找工具（自己查，不依赖 where/which，行为可预期）。 */
export function findInPath(tool, { env = process.env, platform = process.platform } = {}) {
  const p = pathApi(platform);
  const pathVar = env.PATH ?? env.Path ?? "";
  const delimiter = platform === "win32" ? ";" : ":";
  const name = exeName(tool, platform);
  for (const rawDir of String(pathVar).split(delimiter)) {
    const dir = rawDir.trim().replace(/^"|"$/g, "");
    if (!dir) continue;
    const candidate = p.join(dir, name);
    if (isExecutableFile(candidate, platform)) return candidate;
  }
  return null;
}

/** 解析单个工具，返回 { path, source }。 */
export function resolveTool(
  tool,
  configured,
  { env = process.env, platform = process.platform } = {},
) {
  const candidates = [configured, env[TOOL_ENV[tool]]];
  for (const candidate of candidates) {
    if (typeof candidate !== "string" || !candidate.trim()) continue;
    const trimmed = candidate.trim();
    if (isToolFileName(trimmed, tool) && isFile(trimmed)) {
      return { path: trimmed, source: "configured" };
    }
    // 配置了但不存在/文件名不对：继续自动解析，不报错、不假装。
  }
  const bundled = pathApi(platform).join(
    env.TWINLINK_TOOLS_DIR || BUNDLED_TOOLS_DIR, exeName(tool, platform));
  if (isExecutableFile(bundled, platform)) {
    return { path: bundled, source: "bundled" };
  }
  const inPath = findInPath(tool, { env, platform });
  if (inPath) return { path: inPath, source: "path" };
  return { path: null, source: "missing" };
}

/** GET /api/tool-status 的返回体。 */
export function toolStatus({
  adbConfigured = "",
  scrcpyConfigured = "",
  env = process.env,
  platform = process.platform,
} = {}) {
  const adb = resolveTool("adb", adbConfigured, { env, platform });
  const scrcpy = resolveTool("scrcpy", scrcpyConfigured, { env, platform });
  return {
    adb: adb.path,
    scrcpy: scrcpy.path,
    adbSource: adb.source,
    scrcpySource: scrcpy.source,
  };
}
