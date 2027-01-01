/// <reference types="vitest/config" />
import { defineConfig } from "vite";

// Tauri 期望固定端口且不清空终端输出（保留 Rust 编译日志）。
export default defineConfig({
  clearScreen: false,
  server: { port: 1420, strictPort: true },
  envPrefix: ["VITE_", "TAURI_ENV_*"],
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
      // 含 app.ts 全量统计（不藏未覆盖的 UI 层）；Rust 侧覆盖率见 docs/testing.md。
      include: ["src/**/*.ts"],
      reporter: ["text", "json-summary", "html"],
      reportsDirectory: "coverage",
    },
  },
});
