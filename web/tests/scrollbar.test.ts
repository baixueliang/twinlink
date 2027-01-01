import { describe, expect, it } from "vitest";

// 老板要求：横竖滚动条全部隐藏，但保留滚动功能。
// UI 层无 DOM 测试环境，用源码回归守住关键规则（与 styles.css 全局层对应）。
describe("滚动条隐藏（保留滚动）", () => {
  it("全局隐藏横竖滚动条：Firefox/旧 Edge + WebKit", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    expect(css).toContain("* { scrollbar-width: none; -ms-overflow-style: none; }");
    expect(css).toContain("*::-webkit-scrollbar { width: 0; height: 0; display: none; }");
    // 不得再出现可见的细滚动条
    expect(css).not.toContain("scrollbar-width: thin");
    expect(css).not.toContain("scrollbar-width: auto");
  });

  it("主滚动区仍可滚动（overflow 保留，只藏条）", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    expect(css).toContain("overflow-y: auto");
    expect(css).toContain("scrollbar-width: none");
  });
});
