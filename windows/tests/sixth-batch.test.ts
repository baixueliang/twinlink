import { describe, expect, it } from "vitest";

import { NAV_CONTROL_IDS, SIDE_CONTROL_IDS } from "../src/lib/controls";
import { buildScrcpyArgs, QUALITY_PRESETS } from "../src/lib/mirror";
import { parseSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS } from "../src/lib/types";

const readSrc = async (rel: string): Promise<string> => {
  const { readFileSync } = await import("node:fs");
  return readFileSync(new URL(rel, import.meta.url), "utf8");
};

describe("第六批 1：投屏一体窗口（标题栏+舞台+侧栏+底栏，无折叠）", () => {
  it("源码结构：mirror-window 内含标题栏/舞台/侧栏/底栏，停投屏在标题栏", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain("mirror-window${isCurrent");
    expect(app).toContain('class: "mirror-titlebar"');
    expect(app).toContain('class: "mirror-window-title"');
    expect(app).toContain("mirror-window-status${");
    expect(app).toContain('class: "mirror-stage"');
    expect(app).toContain('class: "mirror-body"');
    expect(app).toContain('class: "mirror-side"');
    expect(app).toContain('class: "mirror-bar"');
    // 无折叠：状态、按钮、持久化键全删
    expect(app).not.toContain("mirrorBarCollapsed");
    expect(app).not.toContain("mirror-expand");
    expect(app).not.toContain("mirror-collapse");
    const controls = await readSrc("../src/lib/controls.ts");
    expect(controls).not.toContain("COLLAPSE");
    expect(controls).not.toContain("EXPAND");
    expect(controls).not.toContain("parseBarCollapsed");
  });

  it("底栏三键 + 侧边七键不重不漏，名称走悬停提示", async () => {
    expect(NAV_CONTROL_IDS).toHaveLength(3);
    expect(SIDE_CONTROL_IDS).toHaveLength(7);
    const app = await readSrc("../src/app.ts");
    expect(app).toContain('"data-tip": `${c.label} · ${name}（${c.shortcut}）`');
    expect(app).toContain('"data-tip": label + (c.shortcut ? `（${c.shortcut}）` : "")');
    expect(app).toContain('"data-tip": `停投屏 · ${name}`');
  });

  it("CSS 严格对齐：标题栏定宽列、底栏三等分、侧栏等距、窗宽定死", async () => {
    const css = await readSrc("../src/styles.css");
    const tail = css.slice(css.indexOf("第六批：投屏一体窗口"));
    expect(tail).toContain("width: min(360px, calc(100vw - 16px))");
    expect(tail).toContain("grid-template-columns: 32px minmax(0, 1fr) auto 32px 32px");
    expect(tail).toContain("height: 40px");
    expect(tail).toContain("grid-template-columns: minmax(0, 1fr) 36px");
    expect(tail).toContain("grid-template-columns: repeat(3, 1fr)");
    expect(tail).toContain("height: 44px");
    expect(tail).toContain("gap: 6px");
    expect(tail).toContain("width: 36px; min-width: 36px; height: auto; min-height: 36px; flex: 1 1 0;");
    // 旧折叠样式不得在第六批层复活
    expect(tail).not.toContain(".collapsed");
    expect(tail).not.toContain("mirror-expand");
    expect(tail).not.toContain("mirror-collapse");
  });
});

describe("第六批 2：scrcpy 低延迟（默认流畅 + 零视频缓冲）", () => {
  it("默认画质流畅；已存均衡/清晰不被覆盖，坏值回流畅", () => {
    expect(DEFAULT_SETTINGS.mirror.quality).toBe("流畅");
    expect(parseSettings('{"mirror":{"quality":"均衡"}}').mirror.quality).toBe("均衡");
    expect(parseSettings('{"mirror":{"quality":"清晰"}}').mirror.quality).toBe("清晰");
    expect(parseSettings('{"mirror":{"quality":"不存在"}}').mirror.quality).toBe("流畅");
    expect(parseSettings(null).mirror.quality).toBe("流畅");
  });

  it("三档都带 --video-buffer 0，流畅档 1024/2M/30fps", () => {
    for (const quality of ["流畅", "均衡", "清晰"] as const) {
      const args = buildScrcpyArgs("S", {
        quality, screenOff: false, stayAwake: true, clipboardSync: true,
        windowMode: "custom" as const,
      });
      const i = args.indexOf("--video-buffer");
      expect(i).toBeGreaterThan(-1);
      expect(args[i + 1]).toBe("0");
      // 不乱加未核实参数：音频缓冲不动（默认 50ms，降了易爆音）
      expect(args).not.toContain("--audio-buffer");
      expect(args).not.toContain("--audio-output-buffer");
    }
    expect(QUALITY_PRESETS["流畅"]).toEqual({ maxSize: 1024, bitRate: "2M", maxFps: 30 });
    const smooth = buildScrcpyArgs("S", DEFAULT_SETTINGS.mirror);
    expect(smooth).toContain("1024");
    expect(smooth).toContain("2M");
    expect(smooth[smooth.indexOf("--max-fps") + 1]).toBe("30");
  });

  it("画质区写明默认流畅低延迟参数", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain("默认流畅（低延迟）");
    expect(app).toContain("无视频缓冲");
  });
});
