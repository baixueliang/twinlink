/**
 * Agent 协议在网页后端的接入：
 * - 同等 /agent/v1/* 路由挂在本服务端口上（复用 agent/core.mjs + server.mjs
 *   的请求处理，Bearer agent token 鉴权，与独立服务 49323 逻辑一致）；
 * - /api/agent/* 管理端点（走网页版访问码鉴权）供「Agent 接入」卡片用：
 *   info（地址/token/状态）、reset-token、start/stop 独立服务（49323）。
 * 通知来源：伴侣状态的通知历史（手机配对同步推来的，不 drain 前端队列）。
 * 依赖仓库根 agent/ 目录（网页版与 agent/ 同仓分发）。
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  AGENT_HOST,
  AGENT_PORT,
  createAgentService,
  defaultTokenFile,
  loadOrCreateToken,
  resetToken,
} from "../../agent/core.mjs";
import { createAgentRequestHandler } from "../../agent/server.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
export const AGENT_DIR = path.join(repoRoot, "agent");
export const SKILL_PATH = path.join(repoRoot, "skills", "twinlink", "SKILL.md");

export function createAgentApi(options = {}) {
  const env = options.env ?? process.env;
  const companion = options.companion ?? null;
  const logger = options.logger ?? console;
  const port = options.port ?? Number(env.TWINLINK_AGENT_PORT ?? AGENT_PORT);
  const tokenFile = options.tokenFile ?? defaultTokenFile(env);
  const fixedToken = options.token ?? env.TWINLINK_AGENT_TOKEN ?? null;
  if (!fixedToken) loadOrCreateToken(tokenFile);
  const currentToken = () => fixedToken ?? loadOrCreateToken(tokenFile);

  const service =
    options.service ??
    createAgentService({
      env,
      notificationsProvider: () => {
        const list = companion?.peekNotifications?.() ?? [];
        return list.length
          ? { notifications: list }
          : {
              notifications: [],
              note: "暂无通知：手机与 TwinLink 伴侣配对并开启通知同步后，通知会出现在这里。",
            };
      },
    });
  const handler = createAgentRequestHandler({ service, currentToken, logger });

  let managedChild = null;

  async function probeStandalone() {
    try {
      const res = await fetch(`http://${AGENT_HOST}:${port}/agent/v1/health`, {
        headers: { authorization: `Bearer ${currentToken()}` },
        signal: AbortSignal.timeout(800),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  return {
    service,
    /** 处理 /agent/v1/*（自带 Bearer 鉴权）；不是该前缀返回 false。 */
    async handleAgentRoute(req, res, url) {
      if (!url.pathname.startsWith("/agent/v1/")) return false;
      await handler(req, res);
      return true;
    },
    async info() {
      const standaloneRunning = await probeStandalone();
      return {
        address: `http://${AGENT_HOST}:${port}/agent/v1`,
        port,
        token: currentToken(),
        tokenFile,
        standaloneRunning,
        managedRunning: Boolean(managedChild && !managedChild.killed),
        sameOriginAvailable: true,
        adbPath: service.adbPath,
        agentDir: AGENT_DIR,
        skillPath: SKILL_PATH,
      };
    },
    resetToken() {
      if (fixedToken) {
        return { ok: false, error: "token 由环境变量 TWINLINK_AGENT_TOKEN 固定，改它需改环境变量" };
      }
      return { ok: true, token: resetToken(tokenFile) };
    },
    /** 启动独立服务（49323）。已在跑（无论谁起的）直接报 running。 */
    async startStandalone() {
      if (await probeStandalone()) return { ok: true, running: true, alreadyRunning: true };
      const child = spawn(
        process.execPath,
        [path.join(AGENT_DIR, "server.mjs"), "--port", String(port)],
        { stdio: "ignore", env, windowsHide: true },
      );
      managedChild = child;
      child.once("exit", () => {
        if (managedChild === child) managedChild = null;
      });
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 100));
        if (await probeStandalone()) return { ok: true, running: true, pid: child.pid };
      }
      return { ok: false, running: false, error: `独立服务启动超时（端口 ${port}）` };
    },
    /** 停独立服务：只停本后端拉起的；外部进程如实说明不停。 */
    async stopStandalone() {
      if (managedChild && !managedChild.killed) {
        managedChild.kill("SIGTERM");
        managedChild = null;
        return { ok: true, running: false };
      }
      const running = await probeStandalone();
      return running
        ? { ok: false, running: true, error: "独立服务不是网页后端启动的，请在启动它的终端停（Ctrl+C）" }
        : { ok: true, running: false };
    },
  };
}
