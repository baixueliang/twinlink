#!/usr/bin/env node
/**
 * TwinLink 网页版后端入口。
 *
 * 启动（在 web/ 目录）：node server/index.mjs
 * 环境变量：
 *   TWINLINK_PORT   端口，默认 8765
 *   TWINLINK_LAN=1  局域网模式：绑 0.0.0.0，必须带访问码访问 API
 *   TWINLINK_TOKEN  访问码；局域网模式未设则随机生成 6 位并打印，
 *                   本机模式设了也会校验
 *   TWINLINK_ADB / TWINLINK_SCRCPY  指定工具路径（优先于 PATH）
 *   TWINLINK_DIST   前端构建产物目录，默认 web/dist
 *   TWINLINK_COMPANION_PORT  伴侣通道端口，默认 49321，设 0 关闭（手机回连 /v1/settings）
 *   TWINLINK_COMPANION_STORE 已配对记录落盘路径，默认 ~/.twinlink/companion-pairings.json
 * 零运行时依赖，只用 Node 标准库（Node >= 20，开发机为 Node 24）。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "./api.mjs";
import { resolveAuth } from "./auth.mjs";
import {
  createCompanionServer,
  defaultCompanionStorePath,
  DESKTOP_PORT,
} from "./companion.mjs";

const env = process.env;
const portRaw = env.TWINLINK_PORT ?? "8765";
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 1 || port > 65_535) {
  console.error(`TWINLINK_PORT 不合法：${portRaw}（应为 1–65535 的整数）`);
  process.exit(1);
}

const auth = resolveAuth(env);
const host = auth.lan ? "0.0.0.0" : "127.0.0.1";
const companionPortRaw = env.TWINLINK_COMPANION_PORT ?? String(DESKTOP_PORT);
const companionPort = Number(companionPortRaw);
const app = createApp({
  env,
  auth,
  // 已配对记录落盘 ~/.twinlink/companion-pairings.json，重启恢复不丢配对。
  companionStorePath: defaultCompanionStorePath(env),
  desktopPort: Number.isInteger(companionPort) && companionPort > 0 ? companionPort : DESKTOP_PORT,
});
const companionServer =
  Number.isInteger(companionPort) && companionPort > 0
    ? createCompanionServer(app.companion)
    : null;

function lanAddresses() {
  const addresses = [];
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal) addresses.push(entry.address);
    }
  }
  return addresses;
}

if (companionServer) {
  // 伴侣监听失败（端口被占等）不拦主服务：投屏/文件照常用，只是手机回连设置/通知不可用。
  await companionServer.listen(companionPort).catch((err) => {
    console.log(`伴侣通道监听 ${companionPort} 失败：${err.message}（设置同步/通知回连不可用，其余功能正常）`);
  });
}
try {
  await app.listen(port, host);
} catch (err) {
  if (err.code === "EADDRINUSE") {
    console.error(
      `端口 ${port} 已被占用，可能 TwinLink 本地服务已经在跑。换个端口：TWINLINK_PORT=8766 node server/index.mjs`,
    );
  } else {
    console.error(`启动失败：${err.message}`);
  }
  process.exit(1);
}

console.log("TwinLink 双生 · 网页版本地服务已启动");
if (auth.lan) {
  const addresses = lanAddresses();
  if (addresses.length) {
    for (const address of addresses) {
      console.log(`  局域网打开：http://${address}:${port}/?token=${auth.token}`);
    }
  } else {
    console.log(`  局域网模式已开（没读到本机局域网 IP），端口 ${port}`);
  }
  console.log(
    `  访问码：${auth.token}${auth.generated ? "（本次随机生成，重启会变；固定访问码可用 TWINLINK_TOKEN 指定）" : "（来自 TWINLINK_TOKEN）"}`,
  );
  console.log("  注意：局域网内知道访问码的人都能操作手机文件与投屏，别把访问码发给不信任的人。");
} else {
  console.log(`  本机打开：http://127.0.0.1:${port}/`);
  if (auth.token) console.log("  已设访问码（TWINLINK_TOKEN），API 需要带访问码。");
  console.log("  只绑本机回环地址，局域网设备访问不到；需要局域网访问时加 TWINLINK_LAN=1。");
}
if (!fs.existsSync(path.join(app.distDir, "index.html"))) {
  console.log(
    `  提示：${app.distDir} 里还没有前端构建产物，打开页面会看到提示页；API 已可用。`,
  );
}
console.log("  按 Ctrl+C 停止。");

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  console.log(`\n收到 ${signal}，正在停止（先停 scrcpy 再关服务）…`);
  await companionServer?.close().catch(() => {});
  await app.close().catch(() => {});
  process.exit(0);
}
process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
