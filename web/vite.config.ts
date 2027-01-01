/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// 本地网页版：构建产物 dist/ 由本地 Node 服务托管，API 走同源 /api/*。
// 开发时用 `npm run dev` 起 Vite，若本地服务在别的端口，
// 设 TWINLINK_API=http://127.0.0.1:<端口> 把 /api 代理过去。
const apiOrigin = process.env.TWINLINK_API;

export default defineConfig({
  server: apiOrigin ? { proxy: { "/api": apiOrigin } } : {},
  build: {
    target: "es2022",
    outDir: "dist",
    emptyOutDir: true,
  },
  test: {
    include: ["tests/**/*.test.ts"],
    environment: "node",
    coverage: {
      provider: "v8",
      // 含 app.ts 全量统计（不藏未覆盖的 UI 层）；后端 server/ 由
      // npm run coverage:server（node --experimental-test-coverage）单独统计。
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary", "html"],
      reportsDirectory: "coverage",
    },
  },
});
