import { describe, expect, it } from "vitest";

// 四端统一设计令牌（docs/design-tokens.md）：Windows/网页与 Mac/Android 同值。
describe("四端统一设计令牌", () => {
  it(":root 令牌与 Mac/Android 一致", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    for (const token of [
      "--ink: #212429",
      "--muted: #73787f",
      "--accent: #1a73f2",
      "--green: #29b861",
      "--green-text: #1e9e52",
      "--danger: #e0423d",
      "--amber: #b97a0f",
      "--card: rgba(255, 255, 255, 0.62)",
      "--card-border: #c9d9ec",
      "--chip: rgba(0, 0, 0, 0.06)",
      "--radius: 16px",
      "--radius-inner: 14px",
      "--bg-1: #edf5fc",
      "--bg-2: #dbebfa",
      "--bg-3: #e6f2f0",
    ]) {
      expect(css).toContain(token);
    }
  });

  it("旧版偏色不得复活", async () => {
    const { readFileSync } = await import("node:fs");
    const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
    const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
    for (const old of ["#0a84ff", "#1d9e57", "#d92d20", "#1c2430", "#6b7686", "#34c759", "#f5a623"]) {
      expect(css.toLowerCase()).not.toContain(old);
      expect(app.toLowerCase()).not.toContain(old);
    }
    expect(css).not.toContain("217,45,32");
    expect(css).not.toContain("10,132,255");
    expect(css).not.toContain("10, 132, 255");
  });
});
