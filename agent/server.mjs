#!/usr/bin/env node
/**
 * TwinLink Agent 本地协议服务：HTTP 127.0.0.1:49323，Bearer token 鉴权。
 * 零依赖，四端共用（Mac/Windows/网页随包或独立运行同一份）。
 *
 * 启动：node agent/server.mjs [--port 49323]
 * 环境变量：
 *   TWINLINK_AGENT_PORT        端口（默认 49323，避开伴侣通道 49321/49322）
 *   TWINLINK_AGENT_TOKEN       直接指定 token（优先于 token 文件）
 *   TWINLINK_AGENT_TOKEN_FILE  token 文件（默认 ~/.twinlink/agent-token，权限 600）
 *   TWINLINK_ADB               adb 路径（默认 /opt/homebrew/bin/adb 或 PATH 查找）
 *   TWINLINK_SERIAL            默认设备序列号
 * 只绑回环地址，局域网访问不到；token 只在本机文件里。
 */
import http from "node:http";
import { pathToFileURL } from "node:url";
import {
  AGENT_HOST,
  AGENT_PORT,
  createAgentService,
  defaultTokenFile,
  errorBody,
  errorStatus,
  loadOrCreateToken,
  tokenMatches,
} from "./core.mjs";

const JSON_LIMIT_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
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

/**
 * 创建 HTTP 服务（不监听）。options: {service, token, tokenFile, env, logger}
 * token 未给时从 token 文件读/生成；每次请求现读文件，重置 token 立即生效
 * （除非显式传了 token 或设了 TWINLINK_AGENT_TOKEN）。
 */
export function createAgentHttpServer(options = {}) {
  const env = options.env ?? process.env;
  const service = options.service ?? createAgentService({ env });
  const tokenFile = options.tokenFile ?? defaultTokenFile(env);
  const fixedToken = options.token ?? env.TWINLINK_AGENT_TOKEN ?? null;
  if (!fixedToken) loadOrCreateToken(tokenFile);
  const logger = options.logger ?? console;

  const currentToken = () => fixedToken ?? loadOrCreateToken(tokenFile);

  const server = http.createServer(
    createAgentRequestHandler({ service, currentToken, logger }),
  );

  return {
    server,
    service,
    tokenFile,
    token: () => currentToken(),
    listen(port = AGENT_PORT, host = AGENT_HOST) {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          server.removeListener("error", reject);
          resolve(server.address());
        });
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * /agent/v1/* 请求处理（Bearer 鉴权+路由），独立服务与网页后端共用。
 * 网页后端把它挂到自己的端口上，逻辑与 49323 独立服务完全一致。
 */
export function createAgentRequestHandler({ service, currentToken, logger = console }) {
  return async (req, res) => {
    const startedAt = Date.now();
    res.setHeader("x-content-type-options", "nosniff");
    res.on("finish", () => {
      const pathname = (req.url ?? "").split("?")[0];
      logger.log?.(`${req.method} ${pathname} ${res.statusCode} ${Date.now() - startedAt}ms`);
    });
    try {
      const url = new URL(req.url ?? "/", "http://twinlink.local");
      const hostName = String(req.headers.host ?? "")
        .replace(/:\d+$/, "")
        .toLowerCase();
      if (!LOOPBACK_HOSTS.has(hostName)) {
        return sendJson(res, 403, {
          error: { code: "forbidden_host", message: "只接受本机回环访问" },
        });
      }
      if (!url.pathname.startsWith("/agent/v1/")) {
        return sendJson(res, 404, {
          error: { code: "not_found", message: `接口不存在：${url.pathname}` },
        });
      }
      const auth = String(req.headers.authorization ?? "");
      const provided = auth.toLowerCase().startsWith("bearer ")
        ? auth.slice(7).trim()
        : null;
      if (!tokenMatches(provided, currentToken())) {
        return sendJson(res, 401, {
          error: {
            code: "unauthorized",
            message: "需要 Bearer token：Authorization: Bearer <token>（token 在 ~/.twinlink/agent-token，或 twinlink token 查看）",
          },
        });
      }
      const body = req.method === "POST" ? await readJsonBody(req) : {};
      // 截图 Accept: image/png 时直接回 PNG 二进制
      if (
        url.pathname === "/agent/v1/screenshot" &&
        String(req.headers.accept ?? "").includes("image/png") &&
        body.format === undefined
      ) {
        body.format = "png";
      }
      const result = await service.handle(req.method, url.pathname, body);
      if (result.binary) {
        res.writeHead(result.status, {
          "content-type": result.contentType ?? "application/octet-stream",
          "content-length": result.binary.length,
          "cache-control": "no-store",
        });
        return res.end(result.binary);
      }
      return sendJson(res, result.status, result.json);
    } catch (err) {
      if (!res.headersSent && !res.destroyed) {
        const status = err.statusCode ?? errorStatus(err);
        const body = err.statusCode
          ? { error: { code: "bad_request", message: err.message } }
          : errorBody(err);
        return sendJson(res, status, body);
      }
      res.destroy();
      return undefined;
    }
  };
}

async function main() {
  const args = process.argv.slice(2);
  const portIdx = args.indexOf("--port");
  const port = Number(
    portIdx >= 0 ? args[portIdx + 1] : (process.env.TWINLINK_AGENT_PORT ?? AGENT_PORT),
  );
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    console.error(`端口不合法：${port}`);
    process.exit(1);
  }
  const app = createAgentHttpServer();
  try {
    await app.listen(port);
  } catch (err) {
    if (err.code === "EADDRINUSE") {
      console.error(`端口 ${port} 已被占用，TwinLink Agent 服务可能已经在跑。`);
    } else {
      console.error(`启动失败：${err.message}`);
    }
    process.exit(1);
  }
  console.log("TwinLink Agent 协议服务已启动");
  console.log(`  API 地址：http://${AGENT_HOST}:${port}/agent/v1`);
  console.log(`  Token：${app.token()}（文件 ${app.tokenFile}，权限 600；别发给别人）`);
  console.log(`  adb：${app.service.adbPath ?? "没找到（设 TWINLINK_ADB 指定）"}`);
  console.log("  只绑本机回环地址。按 Ctrl+C 停止。");
  const shutdown = () => void app.close().then(() => process.exit(0));
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
