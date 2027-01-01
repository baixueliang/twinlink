/**
 * HTTP 路由层：把 tools/runner/scrcpy/proxy/static 拼成 API。
 *
 * 契约（前端 bridge.ts 按此对接）：
 *   GET  /api/tool-status?adb=&scrcpy=   -> { adb, scrcpy, adbSource, scrcpySource }
 *   POST /api/run { program, args, timeoutMs } -> { code, stdout, stderr }
 *   POST /api/scrcpy/start { program, args, adbPath } -> { ok:true }
 *   GET  /api/scrcpy/running             -> { running }（原生+自建会话合并）
 *   POST /api/scrcpy/stop                -> { ok:true }（原生+自建一起停）
 *   POST /api/mirror/start { serial, quality, adbPath, scrcpyPath, ... }
 *                                        -> { ok:true }（登记自建一体投屏会话）
 *   POST /api/mirror/stop { serial }     -> { ok:true }
 *   GET  /api/mirror/running             -> { running, serials }
 *   WS   /api/mirror/stream?serial=&token=  自建投屏 H.264 推流 + 控制注入
 *        （须先 mirror/start 登记会话；鉴权同 API，LAN 无码不推流）
 *   GET  /api/dirs                       -> { desktop, downloads, cache }
 *   POST /api/prepare-dir { path }       -> { ok:true, path }
 *   POST /api/reveal { path }            -> { ok }（失败 200 + ok:false，不抛 500）
 *   POST /api/upload（raw body + x-filename 头） -> { path, name, size }（空文件 400 不落盘）
 *   POST /api/file-size { path }        -> { size }（仅桌面/下载/缓存之下，传图对账）
 *   GET  /api/file?path=                 -> 文件内容（仅缓存目录之下）
 *   GET  /api/proxy                      -> { enabled, server, override, platform, missing[, note] }
 *   POST /api/proxy/lan-bypass           -> { ok, proxy, missing[, error] }（失败也是 200）
 *   GET  /api/proxy/tun-probe            -> { probe: TunProbe|null, platform }（只读探针）
 *   GET  /api/user-proxy                 -> 用户代理配置（无密码明文，只回 hasPassword）
 *   POST /api/user-proxy                 -> 保存用户代理配置（password 不传=不改，""=清除）
 *   POST /api/user-proxy/test            -> 真握手测试 { ok, ms?, error? }
 *   POST /api/user-proxy/apply-system    -> 把已保存配置写进系统代理 { ok, error? }
 *   GET  /api/discover                   -> { phones:[{name,host,port}], note }（mDNS 浏览）
 *   POST /api/companion/connect-request {host,port?,desktopName} -> { status, body }
 *   POST /api/companion/tokens {devices:[{token,deviceId,phoneHost,...}],authoritative?}
 *        -> { ok, devices }（登记已配对设备供 /v1 校验；默认合并，authoritative 才撤销）
 *   GET  /api/companion/devices          -> { devices }（服务端已配对记录回读，重启恢复）
 *   POST /api/companion/settings {settings}    -> { settings }（桌面改设置，更新本地副本）
 *   POST /api/companion/push-settings {host,port,token,settings} -> { settings }
 *   POST /api/companion/fetch-settings {host,port,token} -> { settings }
 *   POST /api/companion/clipboard {host,port,token,text} -> { ok }
 *   POST /api/companion/ring {host,port,token,action,seconds} -> { ok, ringing }（找手机响铃）
 *   GET  /api/companion/events           -> { notifications, clipboard, settings, pairings }（drain）
 *   POST /api/companion/pairing-code {desktopName} -> { code, expiresAt, name, host, port }（手动刷新）
 *   GET  /api/companion/pairing-code     -> { active, reason, code, expiresAt, remainingMs,
 *        attemptsLeft, refreshed, name, host, port }（状态回读；过期/已用自动换新码）
 *   GET  /api/companion/apk-info        -> { available, path, size, fileName }（随包 APK）
 *   POST /api/companion/install-apk {serial, adbPath} -> { code, stdout, stderr }（adb install 随包 APK）
 *   GET  /api/companion/apk             -> 随包 APK 文件下载（下载入口）
 *   GET  /api/agent/info                 -> { address, token, standaloneRunning, ... }
 *   POST /api/agent/reset-token          -> { ok, token }
 *   POST /api/agent/start|stop           -> { ok, running }（独立服务 49323 启停）
 * Agent 协议 /agent/v1/*（Bearer agent token）也挂在本端口，见 agent-api.mjs；
 * 手机直连的 /v1/settings 等在伴侣监听 49321（companion.mjs），不在本 API 上。
 * 错误统一 { error: "中文说明" } + 非 2xx 状态码，前端据此抛错展示。
 */
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { Transform } from "node:stream";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  hostAllowed,
  isAuthorized,
  originAllowed,
  resolveAuth,
} from "./auth.mjs";
import { isUnderAny, isUnderDir, knownDirs, sanitizeFilename, uploadsDir } from "./dirs.mjs";
import { createProxyService } from "./proxy.mjs";
import { createUserProxyService } from "./user-proxy.mjs";
import {
  ValidationError,
  runCommand,
  validateScrcpyStart,
} from "./runner.mjs";
import {
  connectRequest,
  createCompanionState,
  DESKTOP_PORT,
  fetchSettingsFromPhone,
  lanAddress,
  PHONE_PORT,
  ringPhone,
  pushClipboardToPhone,
  pushSettingsToPhone,
} from "./companion.mjs";
import { browseTwinlink } from "./mdns.mjs";
import { createScrcpyManager } from "./scrcpy.mjs";
import {
  createMirrorStreamManager,
  createWsConnection,
  wsAcceptKey,
} from "./mirror-stream.mjs";
import { mimeType, serveStatic } from "./static.mjs";
import { toolStatus } from "./tools.mjs";
import { companionApkInfo, installCompanionApk } from "./companion-apk.mjs";
import { createAgentApi } from "./agent-api.mjs";

export const UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024 * 1024; // 2GB
const JSON_LIMIT_BYTES = 1024 * 1024;

const DEFAULT_DIST_DIR = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "dist",
);

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res, status, message) {
  sendJson(res, status, { error: message });
}

/** 读取 JSON 请求体。要求 Content-Type: application/json（挡跨站简单请求）。 */
async function readJsonBody(req) {
  const contentType = String(req.headers["content-type"] ?? "");
  if (!contentType.toLowerCase().startsWith("application/json")) {
    const err = new Error("请求体必须是 application/json");
    err.statusCode = 415;
    throw err;
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > JSON_LIMIT_BYTES) {
      const err = new Error("请求体太大了");
      err.statusCode = 413;
      throw err;
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed;
  } catch {
    const err = new Error("请求体不是合法的 JSON 对象");
    err.statusCode = 400;
    throw err;
  }
}

/** 默认的文件管理器打开方式（分离进程，不等退出；explorer 成功也常返回非零码）。 */
function defaultOpener(program, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      shell: false,
      detached: true,
      stdio: "ignore",
      windowsHide: false,
    });
    child.once("error", reject);
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
}

/**
 * 创建应用（不监听）。options 可注入 dirs/platform/auth/proxy/scrcpy/opener
 * 等，方便单测不碰真系统。返回 { server, dirs, auth, scrcpy, listen, close }。
 */
export function createApp(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const dirs = options.dirs ?? knownDirs({ env, platform });
  const distDir = options.distDir ?? env.TWINLINK_DIST ?? DEFAULT_DIST_DIR;
  const auth = options.auth ?? resolveAuth(env);
  const proxy = options.proxy ?? createProxyService({ platform });
  const userProxy =
    options.userProxy ??
    createUserProxyService({
      configPath: path.join(dirs.cache, "twinlink-proxy.json"),
      platform,
    });
  const scrcpy = options.scrcpy ?? createScrcpyManager({ platform, env });
  const mirrorStream =
    options.mirrorStream ??
    createMirrorStreamManager({ env, platform, logger: options.logger ?? console });
  const opener = options.opener ?? defaultOpener;
  // 已配对记录落盘（重启恢复）：生产入口 index.mjs 传 companionStorePath；
  // 单测不传则只存内存，不碰真实用户目录。
  const companion =
    options.companion ??
    createCompanionState({
      storePath: options.companionStorePath ?? null,
      logger: options.logger ?? console,
    });
  const browse = options.browse ?? browseTwinlink;
  const companionClient = options.companionClient ?? {
    connectRequest,
    pushSettingsToPhone,
    fetchSettingsFromPhone,
    pushClipboardToPhone,
    ringPhone,
  };
  const desktopPort = options.desktopPort ?? DESKTOP_PORT;
  const agentApi =
    options.agentApi ?? createAgentApi({ env, companion, logger: options.logger ?? console });
  const logger = options.logger ?? console;
  const uploadLimitBytes = options.uploadLimitBytes ?? UPLOAD_LIMIT_BYTES;

  // tool-status 解析出的工具路径并入 /api/run 白名单（文件名本就必须是工具名）。
  const resolvedToolPaths = new Set(
    [env.TWINLINK_ADB, env.TWINLINK_SCRCPY].filter(
      (v) => typeof v === "string" && v.trim(),
    ),
  );

  async function handleUpload(req, res) {
    const rawName = req.headers["x-filename"];
    if (typeof rawName !== "string" || !rawName) {
      return sendError(res, 400, "缺少 x-filename 请求头（URL 编码的文件名）");
    }
    let decodedName = rawName;
    try {
      decodedName = decodeURIComponent(rawName);
    } catch {
      // 解码失败就用原样，消毒环节会兜底。
    }
    const name = sanitizeFilename(decodedName);
    const declared = Number(req.headers["content-length"]);
    if (declared === 0) {
      req.resume();
      return sendError(res, 400, `「${name}」是空文件（0 字节），没有发送`);
    }
    if (Number.isFinite(declared) && declared > uploadLimitBytes) {
      req.resume();
      return sendError(res, 413, "文件太大了（上限 2GB）");
    }
    const subDir = path.join(
      uploadsDir(dirs),
      crypto.randomBytes(8).toString("hex"),
    );
    await fs.promises.mkdir(subDir, { recursive: true });
    const filePath = path.join(subDir, name);
    let received = 0;
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        if (received > uploadLimitBytes) {
          callback(new Error("文件太大了（上限 2GB）"));
          return;
        }
        callback(null, chunk);
      },
    });
    try {
      await pipeline(req, counter, fs.createWriteStream(filePath));
    } catch (err) {
      await fs.promises.rm(subDir, { recursive: true, force: true }).catch(() => {});
      if (received > uploadLimitBytes) {
        if (!res.destroyed) sendError(res, 413, "文件太大了（上限 2GB）");
        return;
      }
      if (!res.destroyed) sendError(res, 500, `上传失败：${err.message}`);
      return;
    }
    if (received === 0) {
      // 没声明长度的空 body 同样不落 0 字节文件：删掉临时目录再报错。
      await fs.promises.rm(subDir, { recursive: true, force: true }).catch(() => {});
      return sendError(res, 400, `「${name}」是空文件（0 字节），没有发送`);
    }
    return sendJson(res, 200, { path: filePath, name, size: received });
  }

  async function handleReveal(body, res) {
    const target = body.path;
    const fail = (error) => sendJson(res, 200, { ok: false, error });
    if (typeof target !== "string" || !target.trim()) {
      return fail("path 不能为空");
    }
    if (!isUnderAny(target, [dirs.desktop, dirs.downloads, dirs.cache], platform)) {
      return fail("只能打开桌面、下载、缓存目录之下的路径");
    }
    let isDir = false;
    try {
      isDir = fs.statSync(target).isDirectory();
    } catch {
      return fail(`路径不存在：${target}`);
    }
    try {
      if (platform === "darwin") {
        // 文件用 open -R 在访达中定位；目录直接打开。
        await opener("open", isDir ? [target] : ["-R", target]);
      } else if (platform === "win32") {
        await opener("explorer.exe", isDir ? [target] : [`/select,${target}`]);
      } else {
        await opener("xdg-open", [isDir ? target : path.dirname(target)]);
      }
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return fail(`打开文件管理器失败：${err.message}`);
    }
  }

  async function handleFile(url, res) {
    const target = url.searchParams.get("path") ?? "";
    if (!target || !isUnderDir(target, dirs.cache, platform)) {
      return sendError(res, 403, "只能读取缓存目录之下的文件");
    }
    let stat;
    try {
      // 已存在文件再用 realpath 复核，防缓存目录里的符号链接指到外面。
      const real = fs.realpathSync(target);
      const realCache = fs.realpathSync(dirs.cache);
      if (!isUnderDir(real, realCache, platform)) {
        return sendError(res, 403, "只能读取缓存目录之下的文件");
      }
      stat = fs.statSync(real);
      if (!stat.isFile()) return sendError(res, 404, "文件不存在");
      res.writeHead(200, {
        "content-type": mimeType(real),
        "content-length": stat.size,
        "cache-control": "no-store",
      });
      fs.createReadStream(real).pipe(res);
      return undefined;
    } catch {
      return sendError(res, 404, "文件不存在");
    }
  }

  async function handleApi(req, res, url) {
    const route = `${req.method} ${url.pathname}`;
    switch (route) {
      case "GET /api/tool-status": {
        const status = toolStatus({
          adbConfigured: url.searchParams.get("adb") ?? "",
          scrcpyConfigured: url.searchParams.get("scrcpy") ?? "",
          env,
          platform,
        });
        if (status.adb) resolvedToolPaths.add(status.adb);
        if (status.scrcpy) resolvedToolPaths.add(status.scrcpy);
        return sendJson(res, 200, status);
      }
      case "POST /api/run": {
        const body = await readJsonBody(req);
        try {
          const result = await runCommand(
            { program: body.program, args: body.args, timeoutMs: body.timeoutMs },
            { dirs, platform, extraAllowedPrograms: [...resolvedToolPaths], env },
          );
          return sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof ValidationError) return sendError(res, 400, err.message);
          if (err.code === "ETIMEOUT") return sendError(res, 504, err.message);
          return sendError(res, 500, err.message);
        }
      }
      case "POST /api/scrcpy/start": {
        const body = await readJsonBody(req);
        try {
          validateScrcpyStart(
            { program: body.program, args: body.args, adbPath: body.adbPath },
            { dirs, platform, extraAllowedPrograms: [...resolvedToolPaths] },
          );
        } catch (err) {
          return sendError(res, 400, err.message);
        }
        try {
          // 同一台切原生窗口：先注销自建会话，避免两路 server 抢同一台。
          const serial = typeof body.serial === "string" ? body.serial : undefined;
          if (serial) await mirrorStream.stop(serial);
          await scrcpy.start({
            program: body.program,
            args: body.args,
            adbPath: body.adbPath || null,
            serial,
          });
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }
      case "GET /api/scrcpy/running": {
        const serial = url.searchParams.get("serial") ?? undefined;
        const nativeSerials = scrcpy.runningSerials ? scrcpy.runningSerials() : [];
        const serials = [...new Set([...nativeSerials, ...mirrorStream.runningSerials()])];
        return sendJson(res, 200, {
          running: serial ? serials.includes(serial) : serials.length > 0,
          serials,
        });
      }
      case "POST /api/scrcpy/stop": {
        const body = await readJsonBody(req);
        const serial = typeof body.serial === "string" && body.serial ? body.serial : undefined;
        await mirrorStream.stop(serial);
        await scrcpy.stop(serial);
        return sendJson(res, 200, { ok: true });
      }
      case "POST /api/mirror/start": {
        const body = await readJsonBody(req);
        try {
          // 登记自建会话前停掉同台原生窗口（录屏切原生走 scrcpy/start，
          // 反之亦然）；校验失败（无 adb/jar）在此同步报错给主界面。
          const prepared = await mirrorStream.prepare({
            serial: body.serial,
            quality: body.quality,
            adbPath: body.adbPath || null,
            scrcpyPath: body.scrcpyPath || null,
            stayAwake: body.stayAwake,
            screenOff: body.screenOff,
            clipboardSync: body.clipboardSync,
          });
          await scrcpy.stop(prepared.serial);
          return sendJson(res, 200, prepared);
        } catch (err) {
          if (err instanceof ValidationError) return sendError(res, 400, err.message);
          return sendJson(res, 500, { ok: false, error: err.message });
        }
      }
      case "POST /api/mirror/stop": {
        const body = await readJsonBody(req);
        await mirrorStream.stop(
          typeof body.serial === "string" && body.serial ? body.serial : undefined,
        );
        return sendJson(res, 200, { ok: true });
      }
      case "GET /api/mirror/running": {
        const serial = url.searchParams.get("serial") ?? undefined;
        return sendJson(res, 200, {
          running: mirrorStream.running(serial),
          serials: mirrorStream.runningSerials(),
        });
      }
      case "GET /api/dirs":
        return sendJson(res, 200, dirs);
      case "POST /api/prepare-dir": {
        const body = await readJsonBody(req);
        const target = body.path;
        if (typeof target !== "string" || !target.trim()) {
          return sendError(res, 400, "path 不能为空");
        }
        if (!isUnderAny(target, [dirs.desktop, dirs.downloads, dirs.cache], platform)) {
          return sendError(res, 400, "只能在桌面、下载、缓存目录之下建目录");
        }
        try {
          await fs.promises.mkdir(target, { recursive: true });
          const stat = await fs.promises.stat(target);
          if (!stat.isDirectory()) return sendError(res, 400, `路径已存在且不是目录：${target}`);
          return sendJson(res, 200, { ok: true, path: target });
        } catch (err) {
          return sendError(res, 500, `创建目录失败：${err.message}`);
        }
      }
      case "POST /api/reveal": {
        const body = await readJsonBody(req);
        return handleReveal(body, res);
      }
      case "POST /api/upload":
        return handleUpload(req, res);
      case "POST /api/file-size": {
        const body = await readJsonBody(req);
        const target = body.path;
        if (typeof target !== "string" || !target.trim()) {
          return sendError(res, 400, "path 不能为空");
        }
        if (!isUnderAny(target, [dirs.desktop, dirs.downloads, dirs.cache], platform)) {
          return sendError(res, 400, "只能查桌面、下载、缓存目录之下的文件大小");
        }
        try {
          const stat = await fs.promises.stat(target);
          return sendJson(res, 200, { size: stat.isFile() ? stat.size : null });
        } catch {
          return sendJson(res, 200, { size: null });
        }
      }
      case "GET /api/file":
        return handleFile(url, res);
      case "GET /api/proxy": {
        try {
          return sendJson(res, 200, await proxy.getProxy());
        } catch (err) {
          return sendError(res, 500, err.message);
        }
      }
      case "GET /api/proxy/tun-probe": {
        // 只读探针：失败也回 200 + probe:null（信号不足），前端如实提示。
        const probe =
          typeof proxy.getTunProbe === "function"
            ? await proxy.getTunProbe()
            : null;
        return sendJson(res, 200, { probe, platform });
      }
      case "POST /api/proxy/lan-bypass": {
        await readJsonBody(req);
        try {
          return sendJson(res, 200, await proxy.applyLanBypass());
        } catch (err) {
          return sendJson(res, 200, {
            ok: false,
            proxy: null,
            missing: [],
            error: `没改成功（${err.message}）。`,
          });
        }
      }
      case "GET /api/user-proxy":
        return sendJson(res, 200, userProxy.get());
      case "POST /api/user-proxy": {
        const body = await readJsonBody(req);
        try {
          return sendJson(res, 200, userProxy.save(body));
        } catch (err) {
          return sendError(res, err.statusCode ?? 500, err.message);
        }
      }
      case "POST /api/user-proxy/test": {
        const body = await readJsonBody(req);
        return sendJson(res, 200, await userProxy.test(body));
      }
      case "POST /api/user-proxy/apply-system": {
        await readJsonBody(req);
        return sendJson(res, 200, await userProxy.applyToSystem());
      }
      case "GET /api/discover": {
        const result = await browse();
        return sendJson(res, 200, result);
      }
      case "POST /api/companion/connect-request": {
        const body = await readJsonBody(req);
        const host = typeof body.host === "string" ? body.host.trim() : "";
        if (!host) return sendError(res, 400, "host 不能为空");
        const result = await companionClient.connectRequest(
          {
            host,
            port: typeof body.port === "number" ? body.port : PHONE_PORT,
            desktopName: typeof body.desktopName === "string" ? body.desktopName : "TwinLink 电脑",
            desktopHost: lanAddress(),
            desktopPort,
          },
          { fetchImpl: userProxy.fetchFor(host) },
        );
        return sendJson(res, 200, result);
      }
      case "POST /api/companion/tokens": {
        const body = await readJsonBody(req);
        // devices 带身份（deviceId/host）优先；旧版只传 tokens 字符串数组兼容。
        // authoritative=true 才以该列表为准撤销（解除配对），默认合并登记。
        const list = Array.isArray(body.devices)
          ? body.devices
          : Array.isArray(body.tokens)
            ? body.tokens
            : [];
        companion.setTokens(list, { authoritative: body.authoritative === true });
        return sendJson(res, 200, { ok: true, devices: companion.listDevices() });
      }
      case "GET /api/companion/devices":
        // 服务端已配对记录回读：重启恢复/前端本地记录丢失时合并回列表。
        return sendJson(res, 200, { devices: companion.listDevices() });
      case "POST /api/companion/settings": {
        const body = await readJsonBody(req);
        return sendJson(res, 200, { settings: companion.setSettingsFromDesktop(body.settings) });
      }
      case "POST /api/companion/push-settings": {
        const body = await readJsonBody(req);
        try {
          const settings = await companionClient.pushSettingsToPhone(
            {
              host: body.host,
              port: body.port,
            token: body.token,
              settings: body.settings,
            },
            { fetchImpl: userProxy.fetchFor(body.host) },
          );
          companion.setSettingsFromDesktop(settings);
          return sendJson(res, 200, { settings });
        } catch (err) {
          return sendError(res, 502, err.message);
        }
      }
      case "POST /api/companion/fetch-settings": {
        const body = await readJsonBody(req);
        try {
          const settings = await companionClient.fetchSettingsFromPhone(
            {
              host: body.host,
              port: body.port,
            token: body.token,
            },
            { fetchImpl: userProxy.fetchFor(body.host) },
          );
          return sendJson(res, 200, { settings });
        } catch (err) {
          return sendError(res, 502, err.message);
        }
      }
      case "POST /api/companion/clipboard": {
        const body = await readJsonBody(req);
        if (typeof body.text !== "string" || !body.text) {
          return sendError(res, 400, "text 不能为空");
        }
        try {
          await companionClient.pushClipboardToPhone(
            {
              host: body.host,
              port: body.port,
            token: body.token,
              text: body.text,
            },
            { fetchImpl: userProxy.fetchFor(body.host) },
          );
          return sendJson(res, 200, { ok: true });
        } catch (err) {
          return sendError(res, 502, err.message);
        }
      }
      case "POST /api/companion/ring": {
        const body = await readJsonBody(req);
        try {
          const result = await companionClient.ringPhone(
            {
              host: body.host,
              port: body.port,
              token: body.token,
              action: body.action === "stop" ? "stop" : "start",
              seconds: Number(body.seconds) || 30,
            },
            { fetchImpl: userProxy.fetchFor(body.host) },
          );
          return sendJson(res, 200, { ok: true, ...result });
        } catch (err) {
          return sendError(res, 502, err.message);
        }
      }
      case "GET /api/companion/events":
        return sendJson(res, 200, companion.drainEvents());
      case "GET /api/agent/info":
        return sendJson(res, 200, await agentApi.info());
      case "POST /api/agent/reset-token": {
        await readJsonBody(req);
        return sendJson(res, 200, agentApi.resetToken());
      }
      case "POST /api/agent/start": {
        await readJsonBody(req);
        return sendJson(res, 200, await agentApi.startStandalone());
      }
      case "POST /api/agent/stop": {
        await readJsonBody(req);
        return sendJson(res, 200, await agentApi.stopStandalone());
      }
      case "GET /api/companion/apk-info":
        return sendJson(res, 200, companionApkInfo({ env }));
      case "POST /api/companion/install-apk": {
        const body = await readJsonBody(req);
        try {
          const result = await installCompanionApk(
            { serial: body.serial, adbPath: body.adbPath },
            { env, platform },
          );
          return sendJson(res, 200, result);
        } catch (err) {
          if (err instanceof ValidationError) return sendError(res, 400, err.message);
          if (err.code === "ETIMEOUT") return sendError(res, 504, err.message);
          return sendError(res, 500, err.message);
        }
      }
      case "GET /api/companion/apk": {
        // 下载入口：只下发随包 APK 这一个文件，不接受路径参数。
        const info = companionApkInfo({ env });
        if (!info.available || !info.path) {
          return sendError(res, 404, "随包 APK 没找到，安装包不完整");
        }
        res.writeHead(200, {
          "content-type": "application/vnd.android.package-archive",
          "content-length": info.size,
          "content-disposition": `attachment; filename="${info.fileName}"`,
          "cache-control": "no-store",
        });
        fs.createReadStream(info.path).pipe(res);
        return undefined;
      }
      case "POST /api/companion/pairing-code": {
        const body = await readJsonBody(req);
        const issued = companion.issuePairingCode(body.desktopName);
        // host/port 以实际伴侣监听为准（env 改端口时二维码跟着变，协议默认 49321）。
        return sendJson(res, 200, { ...issued, host: issued.host || lanAddress(), port: desktopPort });
      }
      case "GET /api/companion/pairing-code": {
        // 状态回读：过期/已用服务端自动换新码（refreshed=true），
        // 失败作废如实回 voided 不自动换；前端展示以此为准。
        const status = companion.getPairingCodeStatus();
        return sendJson(res, 200, {
          ...status,
          host: status.host || lanAddress(),
          port: desktopPort,
        });
      }
      default: {
        const knownPaths = new Set([
          "/api/tool-status",
          "/api/run",
          "/api/scrcpy/start",
          "/api/scrcpy/running",
          "/api/scrcpy/stop",
          "/api/mirror/start",
          "/api/mirror/stop",
          "/api/mirror/running",
          "/api/mirror/stream",
          "/api/dirs",
          "/api/prepare-dir",
          "/api/reveal",
          "/api/upload",
          "/api/file-size",
          "/api/file",
          "/api/proxy",
          "/api/proxy/lan-bypass",
          "/api/proxy/tun-probe",
          "/api/user-proxy",
          "/api/user-proxy/test",
          "/api/user-proxy/apply-system",
          "/api/discover",
          "/api/companion/connect-request",
          "/api/companion/tokens",
          "/api/companion/devices",
          "/api/companion/settings",
          "/api/companion/push-settings",
          "/api/companion/fetch-settings",
          "/api/companion/clipboard",
          "/api/companion/events",
          "/api/companion/pairing-code",
          "/api/companion/apk-info",
          "/api/companion/install-apk",
          "/api/companion/apk",
          "/api/agent/info",
          "/api/agent/reset-token",
          "/api/agent/start",
          "/api/agent/stop",
        ]);
        if (knownPaths.has(url.pathname)) {
          return sendError(res, 405, `方法不允许：${req.method} ${url.pathname}`);
        }
        return sendError(res, 404, `接口不存在：${url.pathname}`);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const startedAt = Date.now();
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.on("finish", () => {
      // 只记方法和路径，不记查询串（里面可能有 token）。
      const pathname = (req.url ?? "").split("?")[0];
      logger.log?.(
        `${req.method} ${pathname} ${res.statusCode} ${Date.now() - startedAt}ms`,
      );
    });
    try {
      const url = new URL(req.url ?? "/", "http://twinlink.local");
      if (!hostAllowed(req, auth)) {
        return sendError(res, 403, "Host 不被允许（本机模式只接受 localhost 访问）");
      }
      if (url.pathname.startsWith("/agent/v1/")) {
        // Agent 协议：Bearer agent token 鉴权（handler 内），不走网页访问码。
        return await agentApi.handleAgentRoute(req, res, url);
      }
      if (url.pathname.startsWith("/api/")) {
        if (!originAllowed(req)) {
          return sendError(res, 403, "跨站请求不被允许");
        }
        if (!isAuthorized(req, url, auth.token)) {
          return sendError(res, 401, "访问码不对或没带访问码");
        }
        return await handleApi(req, res, url);
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        return sendError(res, 405, "方法不允许");
      }
      let urlPath;
      try {
        urlPath = decodeURIComponent(url.pathname);
      } catch {
        return sendError(res, 400, "路径编码不合法");
      }
      return serveStatic(req, res, { distDir, urlPath });
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        return sendError(res, err.statusCode ?? 500, err.message || "服务器内部错误");
      }
      res.destroy();
      return undefined;
    }
  });

  // 自建投屏推流 WS 升级：与 API 同一套防线（Host/Origin/访问码），
  // 且必须先 POST /api/mirror/start 登记会话——LAN 无码或没登记的
  // serial 一律不推流，不凭 WS 请求凭空拉起手机上的 server。
  server.on("upgrade", (req, socket, head) => {
    const reject = (status, message) => {
      socket.write(
        `HTTP/1.1 ${status} ${message}\r\ncontent-type: text/plain; charset=utf-8\r\nconnection: close\r\n\r\n${message}`,
      );
      socket.destroy();
    };
    let url;
    try {
      url = new URL(req.url ?? "/", "http://twinlink.local");
    } catch {
      return reject(400, "Bad Request");
    }
    if (url.pathname !== "/api/mirror/stream") return reject(404, "Not Found");
    if (!hostAllowed(req, auth)) return reject(403, "Forbidden");
    if (!originAllowed(req)) return reject(403, "Forbidden");
    if (!isAuthorized(req, url, auth.token)) return reject(401, "Unauthorized");
    const serial = url.searchParams.get("serial") ?? "";
    if (!serial || !mirrorStream.hasSession(serial)) {
      return reject(404, "Mirror session not prepared");
    }
    const key = req.headers["sec-websocket-key"];
    if (typeof key !== "string" || !key) return reject(400, "Bad Request");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "upgrade: websocket\r\n" +
        "connection: Upgrade\r\n" +
        `sec-websocket-accept: ${wsAcceptKey(key)}\r\n` +
        "\r\n",
    );
    socket.setNoDelay?.(true);
    const connection = createWsConnection(socket);
    if (head?.length) socket.unshift(head);
    mirrorStream.attach(serial, connection);
    return undefined;
  });

  return {
    server,
    dirs,
    auth,
    scrcpy,
    mirrorStream,
    proxy,
    userProxy,
    companion,
    agentApi,
    distDir,
    listen(port, host) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    async close() {
      await mirrorStream.stop().catch(() => {});
      await scrcpy.stop().catch(() => {});
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
