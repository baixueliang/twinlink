/**
 * 静态文件服务：托管前端构建产物 web/dist/。
 * dist 不存在（前端还没构建）时给友好提示页，API 仍然可用。
 * SPA 路由回退到 index.html；路径穿越与点文件一律挡掉。
 */
import fs from "node:fs";
import path from "node:path";
import { isUnderDir } from "./dirs.mjs";

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

export function mimeType(filePath) {
  return MIME[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

const FRIENDLY_PAGE = `<!doctype html>
<html lang="zh-CN">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>TwinLink 双生 · 本地服务</title>
<style>body{font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;margin:0;min-height:100vh;display:grid;place-items:center;background:#0b1220;color:#e6edf7}main{max-width:560px;padding:32px;line-height:1.7}h1{font-size:22px}code{background:#16233c;padding:2px 6px;border-radius:4px}a{color:#7cc4ff}</style>
</head>
<body><main>
<h1>TwinLink 本地服务已启动，前端还没构建</h1>
<p>后端 API 正常运行，但 <code>web/dist/</code> 里还没有前端构建产物，所以暂时没有界面。</p>
<p>在 <code>web/</code> 目录构建前端后刷新本页即可（构建命令见 web/README.md）。</p>
<p>可以先打开 <a href="/api/dirs">/api/dirs</a> 确认后端活着（局域网模式需带访问码）。</p>
</main></body></html>`;

function sendFile(req, res, filePath) {
  const stat = fs.statSync(filePath);
  const isHtml = filePath.endsWith(".html");
  res.writeHead(200, {
    "content-type": mimeType(filePath),
    "content-length": stat.size,
    // index.html 不缓存，刷新就能拿到新构建；带哈希的静态资源可短缓存。
    "cache-control": isHtml ? "no-cache" : "public, max-age=3600",
  });
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  fs.createReadStream(filePath).pipe(res);
}

/**
 * 处理一个静态请求。urlPath 为已解码的 pathname。
 * 返回 true 表示已响应（包括 404），调用方不用再处理。
 */
export function serveStatic(req, res, { distDir, urlPath }) {
  const indexFile = path.join(distDir, "index.html");
  const distReady = fs.existsSync(indexFile);

  // 规范化并挡穿越/点文件。
  const segments = urlPath.split("/").filter((s) => s && s !== ".");
  if (segments.some((s) => s === ".." || s.startsWith("."))) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return true;
  }
  const candidate = path.join(distDir, ...segments);
  const looksLikeFile = segments.length > 0 && path.extname(segments[segments.length - 1]);

  if (distReady && segments.length > 0 && isUnderDir(candidate, distDir)) {
    try {
      if (fs.statSync(candidate).isFile()) {
        sendFile(req, res, candidate);
        return true;
      }
    } catch {
      // 不存在则走下面的回退逻辑。
    }
  }

  if (looksLikeFile) {
    res.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    res.end("Not Found");
    return true;
  }

  // SPA 路由 / 根路径。
  if (distReady) {
    sendFile(req, res, indexFile);
  } else {
    res.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-cache",
    });
    res.end(req.method === "HEAD" ? undefined : FRIENDLY_PAGE);
  }
  return true;
}
