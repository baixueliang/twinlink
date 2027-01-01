import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

// Mac 标准拉齐（docs/mac-ui-standard.md）：合并卡 / 状态胶囊 / 同步码自动刷新。
const app = readFileSync(new URL("../src/app.ts", import.meta.url), "utf8");
const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");

describe("Mac 标准：扫描手机 · 设备列表合并卡", () => {
  it("连接页只有一张合并卡，不再设备列表+扫描两张卡", () => {
    expect(app).toContain("scanDeviceCard(),");
    expect(app).not.toContain("deviceListCard(),");
    expect(app).not.toContain("scanCard(),");
    expect(app).toContain('"扫描手机 · 设备列表"');
    expect(app).toContain("同一 Wi-Fi 自动找到手机，点一行设为当前设备");
  });
  it("轮询只换合并卡且不打断手动 IP 输入", () => {
    expect(app).toContain('old.replaceWith(scanDeviceCard())');
    expect(app).toContain("old.contains(document.activeElement)");
  });
});

describe("Mac 标准：状态胶囊（非设备名+电量）", () => {
  it("标题下常驻当前设备，状态条是投屏/同步双胶囊", () => {
    expect(app).toContain('id: "current-device-line"');
    expect(app).toContain("当前设备：${name}");
    expect(app).toContain('chanBtn("投屏", mirrorOn, mirrorDetail');
    expect(app).toContain('"同步",');
    expect(app).toContain('"已连接"');
    expect(app).toContain('"未配对"');
  });
  it("状态条不再挤设备名/电量/延迟", () => {
    const bar = app.slice(app.indexOf("function updateStatusBar"), app.indexOf("断开一台"));
    expect(bar).not.toContain("battery");
    expect(bar).not.toContain("formatLatency");
    expect(bar).not.toContain("status-device");
    expect(bar).not.toContain("status-meta");
  });
  it("胶囊与定宽按钮尺寸对齐 Mac（28 高 / 74 宽）", () => {
    expect(css).toContain(".status-bar .status-action { flex: 0 0 74px; width: 74px; height: 28px;");
    expect(css).toContain(".btn.small { height: 28px;");
    expect(css).toContain("header.app-head h1 { font-size: 32px;");
  });
});

describe("同步码跳转自动刷新", () => {
  it("进入/跳转 App 扫码区无条件刷新新码，不等过期", () => {
    expect(app).not.toContain(
      "if (!state.pairingQr || Date.now() > state.pairingQr.expiresAt) void refreshPairingQr()",
    );
    // 选方式进入、切回连接页、切同步码段三处入口都刷新
    expect(app).toContain("进入 App 扫码/同步码区自动刷新新码");
    expect(app).toContain("切到同步码段自动刷新新码");
    expect(app).toContain('state.connectMethod === "app-qr"');
  });
  it("并发进入合并成一次刷新，不连刷两张码", () => {
    expect(app).toContain("pairingQrRefreshInFlight");
  });
});

describe("Mac 标准：滚动条隐藏保留", () => {
  it("全局隐藏横竖滚动条", () => {
    expect(css).toContain("* { scrollbar-width: none; -ms-overflow-style: none; }");
    expect(css).toContain("*::-webkit-scrollbar { width: 0; height: 0; display: none; }");
  });
});

describe("简约化五页（feature-weight-tab-plan-20261231）：一页一主任务", () => {
  it("设备行按钮撑满剩余宽度：双钮等分、单钮跨满；断开次级+确认", () => {
    expect(app).toContain("deviceBtnGrid");
    expect(app).toContain("需手机 App 扫码连接");
    const tail = css.slice(css.indexOf("第七批：独立投屏窗"));
    expect(tail).toContain("grid-template-columns: 1fr 1fr; gap: 6px;");
    expect(tail).toContain(".device-btn-grid .grid-btn.span2 { width: 100%; grid-column: 1 / -1; }");
    expect(css).toContain(".device-btn-grid .span2 { grid-column: 1 / -1; }");
    expect(app).toContain("confirmDisconnectDevice");
    expect(app).not.toContain('"btn small danger status-action"');
    expect(app).not.toContain('gridBtn("断开", "danger"');
  });
  it("连接页：双通只剩设备列表；缺通道只展开缺的码；其他方式/装App一行/诊断折叠", () => {
    const seg = app.slice(app.indexOf("function connectTab"), app.indexOf("function switchDevice"));
    expect(seg).toContain("if (mirrorOn && syncOn && !diagOpen) return [scanDeviceCard()];");
    expect(seg).toContain("nativeQrPanel()");
    expect(seg).toContain("appQrPanel()");
    expect(seg).toContain('methodGridCard(["code", "usb", "hotspot"])');
    expect(seg).toContain('"其他连接方式"');
    expect(seg).toContain('"连接诊断"');
    expect(app).toContain('"投屏不用装；通知同步、剪贴板、文件快传要装"');
    expect(app).toContain('"一键安装"');
    expect(app).toContain('"扫二维码下载（兜底）"');
    expect(app).not.toContain("扫描是主入口；连不上换一种");
  });
  it("投屏页：主卡同卡主钮→截图/找手机→录屏行→画质折叠→应用折叠；无说明文/存储/延迟/齿轮", () => {
    const seg = app.slice(app.indexOf("function mirrorTab"), app.indexOf("function syncCard"));
    const order = ["deviceCardEl()", "commonPairRow()", "recordRowCard()", '"画质与屏幕"', '"应用"'];
    const idx = order.map((x) => seg.indexOf(x));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    expect(app).toContain('"画质与屏幕"');
    expect(app).toContain("熄屏投屏（手机屏幕关着照样操作）");
    expect(app).not.toContain("mirror-gear-btn");
    expect(app).not.toContain("自建投屏窗口：画面、标题栏");
    const hero = app.slice(app.indexOf("function deviceCardEl"), app.indexOf("function updateDeviceCard"));
    expect(hero).toContain("mirrorMainRow()");
    expect(hero).not.toContain("storage");
    expect(hero).not.toContain("formatLatency");
    expect(app).toContain("record-dot");
  });
  it("发送页：一张发送卡+回执，文件相册折叠默认收起，无第二拖放卡", () => {
    const seg = app.slice(app.indexOf("function sendTab"), app.indexOf("function syncTab"));
    expect(seg.indexOf("sendCard()")).toBeLessThan(seg.indexOf('"文件与相册"'));
    expect(seg).toContain("filesOpen");
    expect(app).not.toContain("current-strip");
    expect(app).not.toContain('"把文件拖到这里"');
    expect(app).not.toContain("drop-card");
    // 第七批：粘贴/发图片/发文件三等分，APK 走发文件自动安装
    expect(app).toContain("send-main-btn");
    expect(app).toContain("send-actions");
    expect(app).not.toContain('"装 APK"');
  });
  it("同步页：一张清单卡每开关一次，未配对去扫码主卡", () => {
    const seg = app.slice(app.indexOf("function syncTab"), app.indexOf("function settingsTab"));
    expect(seg).toContain("return [syncCard()];");
    expect(app).not.toContain("syncTotalsCard");
    expect(app).not.toContain("syncSettingsCard");
    expect(app).not.toContain('"同步总开关"');
    expect(app).toContain("通知同步（手机通知弹到电脑）");
    expect(app).toContain('"去扫码"');
    expect(app.match(/通知同步（手机通知弹到电脑）/g)).toHaveLength(1);
  });
  it("设置页：三行入口 Agent/代理/高级；TUN 只诊断一处；导航纯文字；底部渐隐", () => {
    const seg = app.slice(app.indexOf("function settingsTab"), app.indexOf("function loadApps"));
    const order = ['row("agent"', 'row("proxy"', 'row("advanced"'];
    const idx = order.map((x) => seg.indexOf(x));
    expect(idx.every((i) => i >= 0)).toBe(true);
    expect(idx).toEqual([...idx].sort((a, b) => a - b));
    expect(app.match(/tunGuideSection\(\)/g)).toHaveLength(2); // 定义 + 诊断一处调用
    expect(app).toContain("工具路径（本端专属）");
    expect(app).toContain("只影响 TwinLink 自己的联网，不改系统代理");
    expect(app).not.toContain("TAB_ICONS");
    expect(css).toContain("mask-image: linear-gradient(to bottom");
  });
});
