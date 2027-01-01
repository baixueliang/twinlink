/**
 * 2027-01-01 网页真机补测回归（与 Windows 同构修复同步）：
 * 发送钮打字后就地启用、停录屏恢复投屏。源码断言式（同 mac-standard 风格）。
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");

describe("winweb supplement 20270101", () => {
  it("发送输入 oninput 就地启停发送钮", () => {
    expect(app).toContain("let sendBtn: HTMLButtonElement | null = null;");
    expect(app).toContain(
      'if (sendBtn) sendBtn.disabled = !state.sendText.trim() || isBusy("send");',
    );
  });

  it("停录屏恢复录前投屏", () => {
    expect(app).toContain("recordWasMirroring: boolean;");
    expect(app).toContain("state.recordWasMirroring = isMirroring();");
    expect(app).toContain("const resumeMirror = state.recordWasMirroring;");
    expect(app).toMatch(/if \(resumeMirror\) \{\s+log\("录屏已停止，恢复投屏。"\);/);
  });
});

describe("winweb supplement clipboard/record-popup", () => {
  it("发送文字经播放器直送手机剪贴板，不只复制到电脑假报送达", () => {
    expect(app).toContain("inPagePlayer.setClipboard(text)");
    expect(app).toContain('bridge.sendMirrorAction({ type: "clipboard", serial: target, text })');
    expect(app).toContain("文字只复制到了电脑剪贴板，未直达手机。");
  });

  it("停录恢复投屏前不刷一体窗关弹窗", () => {
    expect(app).toContain("if (!resumeMirror) updateMirrorBar();");
  });
});

describe("winweb supplement resume-pending", () => {
  it("停录恢复间隙轮询与一体窗不关弹窗", () => {
    expect(app).toContain("mirrorResumePending = resumeMirror;");
    expect(app).toContain("if (!target && mirrorResumePending) return;");
    expect(app).toContain("state.mirroringSerials.size > 0 && !mirrorResumePending");
  });
});
