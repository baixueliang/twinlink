import { describe, expect, it } from "vitest";

import {
  collapseSameNameBroadcasts,
  hideStaleSameNameEntries,
  mergeScanList,
  type ScanEntry,
} from "../src/lib/connect";
import {
  decodeMirrorWindowState,
  encodeMirrorWindowState,
  isMirrorWindowPage,
  MIRROR_RAIL_WIDTH,
} from "../src/lib/controls";
import { dedupeDiscovered } from "../src/lib/discovery";
import { clipboardFiles, planPastedFiles } from "../src/lib/paste";
import { parseSettings } from "../src/lib/settings";
import { DEFAULT_SETTINGS } from "../src/lib/types";

const readSrc = async (rel: string): Promise<string> => {
  const { readFileSync } = await import("node:fs");
  return readFileSync(new URL(rel, import.meta.url), "utf8");
};

describe("第七批 1：投屏自建/原生自选并记住", () => {
  it("默认自建一体窗；存了原生读原生；坏值回自建", () => {
    expect(DEFAULT_SETTINGS.mirror.windowMode).toBe("custom");
    expect(parseSettings('{"mirror":{"windowMode":"native"}}').mirror.windowMode).toBe("native");
    expect(parseSettings('{"mirror":{"windowMode":"custom"}}').mirror.windowMode).toBe("custom");
    expect(parseSettings('{"mirror":{"windowMode":"乱填"}}').mirror.windowMode).toBe("custom");
    expect(parseSettings(null).mirror.windowMode).toBe("custom");
  });

  it("独立窗状态编解码往返；坏数据回 null；?mirror=1 识别", () => {
    const state = {
      serial: "192.168.1.10:40001",
      name: "vivo Y500",
      quality: "流畅",
      recording: true,
      current: true,
      embedded: true,
      devices: [{ serial: "192.168.1.10:40001", name: "vivo Y500" }],
    };
    expect(decodeMirrorWindowState(encodeMirrorWindowState(state))).toEqual(state);
    expect(decodeMirrorWindowState("不是json")).toBeNull();
    expect(decodeMirrorWindowState(null)).toBeNull();
    expect(isMirrorWindowPage("?mirror=1&state=x")).toBe(true);
    expect(isMirrorWindowPage("")).toBe(false);
    expect(MIRROR_RAIL_WIDTH).toBe(36);
  });

  it("源码：原生不加控制栏、自建开独立窗、选择持久化", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain('state.settings.mirror.windowMode === "native"');
    expect(app).toContain("bridge.openMirrorWindow(winState)");
    expect(app).toContain("bridge.closeMirrorWindow()");
    expect(app).toContain('"自建一体窗"');
    expect(app).toContain('"原生窗口"');
    expect(app).toContain("选择记住，下次投屏照此形态");
    const win = await readSrc("../src/mirror-window.ts");
    expect(win).toContain("data-tauri-drag-region");
    expect(win).toContain("关闭窗口（投屏继续，画面回主页面）");
    expect(win).toContain("createMirrorPlayer");
    const bridge = await readSrc("../src/lib/bridge.ts");
    expect(
      bridge.includes("WebviewWindow") || bridge.includes("window.open"),
    ).toBe(true);
  });
});

describe("第七批 2/3：按钮撑满、整钮热区、胶囊输入、粘贴图片/文件", () => {
  it("CSS：设备行双钮等分单钮跨满、发送撑满三等分、热区整格、输入胶囊", async () => {
    const css = await readSrc("../src/styles.css");
    const tail = css.slice(css.indexOf("第七批：独立投屏窗"));
    expect(tail).toContain(".device-btn-grid {");
    expect(tail).toContain("flex: 1.15 1 0");
    expect(tail).toContain("grid-template-columns: 1fr 1fr");
    expect(tail).toContain(".send-main-btn {");
    expect(tail).toContain("width: 100%; height: 38px; border-radius: 999px;");
    expect(tail).toContain(".toolbar.fill-row.send-actions > .btn { flex: 1 1 0;");
    expect(tail).toContain("button > * { pointer-events: none; }");
    expect(tail).toContain("input.field, select.field {");
    expect(tail).toContain("border-radius: 999px");
    expect(tail).toContain("textarea.field {");
    expect(tail).toContain("border-radius: 20px");
  });

  it("粘贴文件提取：files 优先、items 兜底、非文件忽略", () => {
    const img = { name: "a.png", type: "image/png" };
    const doc = { name: "b.pdf", type: "application/pdf" };
    expect(clipboardFiles({ files: [img, doc] })).toEqual([img, doc]);
    expect(
      clipboardFiles({
        files: [],
        items: [
          { kind: "string", type: "text/plain", getAsFile: () => null },
          { kind: "file", type: "application/pdf", getAsFile: () => doc },
        ],
      }),
    ).toEqual([doc]);
    expect(clipboardFiles(null)).toEqual([]);
    expect(clipboardFiles({ files: [], items: [] })).toEqual([]);
  });

  it("粘贴处置：单图走相册/二维码，多文件与非图片走文件发送", () => {
    expect(planPastedFiles([])).toEqual({ kind: "none" });
    expect(planPastedFiles([{ name: "x.png", type: "image/png" }])).toEqual({
      kind: "image",
      fileIndex: 0,
    });
    expect(planPastedFiles([{ name: "x.pdf", type: "application/pdf" }])).toEqual({
      kind: "files",
    });
    expect(
      planPastedFiles([
        { name: "x.png", type: "image/png" },
        { name: "y.png", type: "image/png" },
      ]),
    ).toEqual({ kind: "files" });
    expect(planPastedFiles([{ name: "app.apk", type: "" }])).toEqual({ kind: "files" });
  });

  it("源码：全局 paste 与发送框 paste 都接文件", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain("clipboardFiles<File>(ev.clipboardData)");
    expect(app).toContain("clipboardFiles<File>((ev as ClipboardEvent).clipboardData)");
    expect(app).toContain("handlePastedFiles");
  });
});

describe("第七批 4：同手机多广播收拢、任一通道连上藏旧广播", () => {
  it("同 host 多端口广播只留一条，优先默认端口", () => {
    const phones = dedupeDiscovered([
      { name: "vivo Y500", host: "192.168.1.10", port: 40001 },
      { name: "vivo Y500", host: "192.168.1.10", port: 49322 },
      { name: "另一台", host: "192.168.1.11", port: 49322 },
    ]);
    expect(phones).toHaveLength(2);
    expect(phones.find((p) => p.host === "192.168.1.10")?.port).toBe(49322);
  });

  it("同名多广播收拢一台，优先已配对/已连接的 host", () => {
    const collapsed = collapseSameNameBroadcasts(
      [
        { name: "vivo Y500", host: "192.168.1.99", port: 49322 },
        { name: "VIVO_Y500", host: "192.168.1.10", port: 49322 },
        { name: "另一台", host: "192.168.1.11", port: 49322 },
      ],
      new Set(["192.168.1.10"]),
    );
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0]?.host).toBe("192.168.1.10");
  });

  it("换 IP：新广播活着时旧 host 配对行隐藏，只显示一台", () => {
    const entries = mergeScanList({
      discovered: [{ name: "vivo Y500", host: "192.168.1.10", port: 49322 }],
      adbDevices: [],
      paired: [
        {
          id: "old",
          name: "vivo Y500",
          serial: "",
          host: "192.168.1.99",
          port: 49322,
          token: "t",
          lastSeen: 0,
        },
      ],
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ host: "192.168.1.10", syncOn: true });
  });

  it("同名两条未配对广播在合并列表只出一行；异名不误收", () => {
    const entries = mergeScanList({
      discovered: [
        { name: "vivo Y500", host: "192.168.1.99", port: 49322 },
        { name: "vivo Y500", host: "192.168.1.10", port: 49322 },
        { name: "另一台", host: "192.168.1.11", port: 49322 },
      ],
      adbDevices: [],
      paired: [],
    });
    expect(entries).toHaveLength(2);
  });

  it("hideStale：活广播藏同名离线旧行，活广播本身保留", () => {
    const entry = (patch: Partial<ScanEntry>): ScanEntry => ({
      key: "k",
      name: "vivo Y500",
      host: "",
      port: 49322,
      serial: "",
      serials: [],
      mirrorOn: false,
      syncOn: false,
      paired: false,
      battery: null,
      connType: "Wi-Fi",
      ...patch,
    });
    const kept = hideStaleSameNameEntries([
      entry({ key: "live", syncOn: true }),
      entry({ key: "old", paired: true }),
      entry({ key: "other", name: "另一台", paired: true }),
    ]);
    expect(kept.map((e) => e.key)).toEqual(["live", "other"]);
  });
});

describe("第七批 5：同步码跳转自动刷新保留", () => {
  it("选方式进入、切回连接页、切同步码段、补同步跳转都刷新新码", async () => {
    const app = await readSrc("../src/app.ts");
    expect(app).toContain("进入 App 扫码/同步码区自动刷新新码");
    expect(app).toContain("切到同步码段自动刷新新码");
    expect(app).toContain('selectConnectMethod(channel === "mirror" ? "native-qr" : "app-qr")');
    expect(app).toContain("refreshPairingQr()");
  });
});
