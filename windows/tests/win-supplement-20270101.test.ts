import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// 2027-01-01 Windows 真机补测发现的两个 bug 的回归钉子。
const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");

describe("发送钮随输入启停", () => {
  it("oninput 就地更新发送钮禁用态，不等下一次渲染", () => {
    expect(app).toContain("sendBtn.disabled = !state.sendText.trim()");
  });
});

describe("停录屏恢复投屏", () => {
  it("开始录屏前记下是否在投屏", () => {
    expect(app).toContain("state.recordWasMirroring = isMirroring()");
  });
  it("停录屏后录前在投屏则恢复普通投屏", () => {
    expect(app).toContain("const resumeMirror = state.recordWasMirroring");
    expect(app).toContain("录屏已停止，恢复投屏。");
  });
});
