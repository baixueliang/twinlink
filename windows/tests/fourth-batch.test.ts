import { describe, expect, it } from "vitest";

import { missingChannelHint } from "../src/lib/connect";
import {
  controlForKey,
  MIRROR_NAV_ICONS,
  NAV_CONTROL_IDS,
  SIDE_CONTROL_IDS,
  MIRROR_CONTROLS,
  pickBarTarget,
} from "../src/lib/controls";
import { ONBOARD_STEPS } from "../src/lib/onboarding";

describe("第四批：补同步提示写清需手机 App 扫码", () => {
  it("投屏通同步缺：明说打开手机 TwinLink App 扫电脑二维码、不是系统相机、可点跳转", () => {
    const hint = missingChannelHint({ mirrorOn: true, syncOn: false })!;
    expect(hint).toContain("手机 TwinLink App");
    expect(hint).toContain("扫一扫");
    expect(hint).toContain("不是手机系统相机");
    expect(hint).toContain("点这里去扫码");
  });
  it("同步通投屏缺：明说手机系统无线调试扫码", () => {
    const hint = missingChannelHint({ mirrorOn: false, syncOn: true })!;
    expect(hint).toContain("无线调试");
    expect(hint).toContain("点这里去扫码");
  });
  it("两条都通不提示", () => {
    expect(missingChannelHint({ mirrorOn: true, syncOn: true })).toBeNull();
  });
});

describe("第四批：投屏一体窗口控件（第六批改无折叠）", () => {
  it("一条装下全部 10 个控件，顺序与设计一致", () => {
    expect(MIRROR_CONTROLS.map((c) => c.label)).toEqual([
      "返回",
      "主页",
      "多任务",
      "音量+",
      "音量−",
      "电源",
      "截图",
      "录屏",
      "全屏",
      "粘贴",
    ]);
  });
  it("底部导航只图标（Iconoir 语义名），其余七键在侧边栏", () => {
    expect(NAV_CONTROL_IDS.map((id) => MIRROR_NAV_ICONS[id])).toEqual(["recents", "home", "back"]);
    expect([...SIDE_CONTROL_IDS]).toEqual([
      "volume-up", "volume-down", "power",
      "screenshot", "record", "fullscreen", "paste",
    ]);
    // 导航+侧边恰好覆盖全部控件、不重不漏
    expect([...NAV_CONTROL_IDS, ...SIDE_CONTROL_IDS].sort()).toEqual(
      MIRROR_CONTROLS.map((c) => c.id).sort(),
    );
  });
  it("新快捷键 R/F 生效，录屏/粘贴不绑单键也不误触发", () => {
    expect(controlForKey({ key: "r" }, false)).toBeNull();
    expect(controlForKey({ key: "F" }, false)?.id).toBe("fullscreen");
    expect(controlForKey({ key: "v" }, false)).toBeNull();
    expect(controlForKey({ key: "" }, false)).toBeNull();
    for (const id of ["record", "paste"] as const) {
      const c = MIRROR_CONTROLS.find((x) => x.id === id)!;
      expect(c.shortcut).toBe("");
      expect(c.code).toBeNull();
    }
  });
  it("作用设备：选过的优先，其次当前台，再次第一台，没投屏为 null", () => {
    expect(pickBarTarget(["a", "b"], "a", "b")).toBe("b");
    expect(pickBarTarget(["a", "b"], "b", "gone")).toBe("b");
    expect(pickBarTarget(["a", "b"], null, "")).toBe("a");
    expect(pickBarTarget(["a"], "not-mirroring", "")).toBe("a");
    expect(pickBarTarget([], "a", "a")).toBeNull();
  });
});

describe("第四批：新手引导三步", () => {
  it("恰好三步，装 App 可选写进第 2 步，设置重看写进第 3 步", () => {
    expect(ONBOARD_STEPS).toHaveLength(3);
    expect(ONBOARD_STEPS[0]!.body).toContain("手机 TwinLink App 扫");
    expect(ONBOARD_STEPS[1]!.body).toContain("一体窗口（标题栏拖动、无折叠）");
    expect(ONBOARD_STEPS[1]!.body).toContain("可跳过");
    expect(ONBOARD_STEPS[2]!.body).toContain("设置页点「新手引导」");
  });
});

describe("控件修正：展开按不了 + 底部三键/侧边工具简约小一点", () => {
  // UI 层无 DOM 测试环境，用源码回归守住这次修复的关键点（与 styles.css 末尾修正层对应）。
  const readSrc = async (rel: string): Promise<string> => {
    const { readFileSync } = await import("node:fs");
    // Windows 检出可能是 CRLF，归一化后再做源码断言
    return readFileSync(new URL(rel, import.meta.url), "utf8").replace(/\r\n/g, "\n");
  };
  /** 取某选择器最后一条规则体（修正层在文件末尾，后写覆盖先写）。 */
  const lastRule = (css: string, selector: string): string => {
    const idx = css.lastIndexOf(selector);
    expect(idx, `找不到选择器 ${selector}`).toBeGreaterThan(-1);
    const open = css.indexOf("{", idx);
    const close = css.indexOf("}", open);
    return css.slice(open + 1, close);
  };

  it("Toast 栈不吃点击、投屏时上移到一体窗口上方", async () => {
    const css = await readSrc("../src/styles.css");
    expect(lastRule(css, "\n.toast-stack {")).toContain("pointer-events: none");
    expect(css).toContain(".toast-stack .toast-action, .toast-stack .toast-close { pointer-events: auto; }");
    expect(css).toContain("body.has-mirror-bar .toast-stack { bottom: min(452px");
    expect(css).toContain(".mirror-unit > * { pointer-events: auto; }");
  });

  it("无折叠：没有折叠状态/展开收起按钮，标题栏整栏拖动（按钮除外）", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).not.toContain("mirrorBarCollapsed");
    expect(app).not.toContain("setBarCollapsed");
    expect(app).not.toContain("mirror-expand");
    expect(app).not.toContain("mirror-collapse");
    expect(app).toContain("attachMirrorDrag(titlebar, unit, target)");
    expect(app).toContain('closest("button")');
  });

  it("底部三键等宽铺满、侧边图标等距（第六批一体窗口规格）", async () => {
    const css = await readSrc("../src/styles.css");
    // 第七批：底栏三键简约无边框高 44，右侧图标栏收窄到 36 无边框整格热区
    expect(css).toContain("grid-template-columns: repeat(3, 1fr)");
    const bar = lastRule(css, ".mirror-window .mirror-bar {");
    expect(bar).toContain("height: 44px");
    const tail = css.slice(css.indexOf("第七批：独立投屏窗"));
    expect(tail).toContain("grid-template-columns: minmax(0, 1fr) 36px");
    expect(tail).toContain("width: 36px; padding: 4px 0; gap: 0");
    expect(tail).toContain("border: 0; border-radius: 0; background: transparent");
    expect(css).toContain(".mirror-side {\n  position: static;");
  });
});
