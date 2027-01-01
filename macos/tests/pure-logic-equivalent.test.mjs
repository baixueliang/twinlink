/**
 * macOS 纯逻辑的等价测试（Node 版）：node --test macos/tests/pure-logic-equivalent.test.mjs
 *
 * 本机（Linux CI）没有 swiftc，无法直接编译 Swift；这里做两件事：
 * 1. 静态断言抽取结果：PureLogic.swift 只依赖 Foundation、调用点确实走纯函数、
 *    build.sh 的 Sources/*.swift 通配会带上新文件；
 * 2. 用 JS 等价复刻关键拼接/解析规则，断言与 PureLogicTests.swift 相同的期望值，
 *    防止规则本身写错。Swift 本体请在 Mac 上跑 macos/tests/run-tests.sh。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const MACOS = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (relative) => fs.readFileSync(path.join(MACOS, relative), "utf8");

test("静态：PureLogic 只依赖 Foundation，调用点走纯函数", () => {
  const pure = read("Sources/PureLogic.swift");
  assert.match(pure, /^import Foundation$/m);
  assert.doesNotMatch(pure, /import (SwiftUI|AppKit|Network|CoreImage|Vision)/);
  for (const fn of [
    "qrPayload",
    "shellQuoted",
    "statScript",
    "parseStatOutput",
    "twinLinkMirrorArgs",
    "parseDevicesOutput",
    "batteryLevel",
    "dfGB",
    "pairSucceeded",
    "parseProxyOutput",
    "mergeBypass",
    "agentSkillSentence",
    "agentMcpConfig",
    "agentCliExamples",
    "agentHttpExamples",
  ]) {
    assert.ok(pure.includes(`func ${fn}`), `PureLogic 缺 ${fn}`);
  }
  const phoneLink = read("Sources/PhoneLink.swift");
  for (const call of [
    "parseDevicesOutput(out)",
    "batteryLevel(from: bout)",
    "dfGB(from: dout)",
    "pairSucceeded(rc: rc, out: out)",
    "parseProxyOutput(out)",
    "mergeBypass(existing: existing, required: LAN_BYPASS)",
    "devicePresence(in: dout)",
  ]) {
    assert.ok(phoneLink.includes(call), `PhoneLink.swift 未调用 ${call}`);
  }
  const features = read("Sources/Features.swift");
  for (const call of [
    "twinLinkMirrorArgs(",
    "statScript(dir: dir)",
    "parseStatOutput(out)",
    "escapeSingleQuotes(",
    "recordFileName(date: Date())",
    "refreshAgentAccess()",
    "startAgentService()",
  ]) {
    assert.ok(features.includes(call), `Features.swift 未调用 ${call}`);
  }
  const views = read("Sources/Views.swift");
  for (const call of ["agentSkillSentence(", "agentMcpConfig(", "agentCliExamples("]) {
    assert.ok(views.includes(call), `Views.swift 未调用 ${call}`);
  }
  // build.sh 用 Sources/*.swift 通配编译，新文件自动进 App。
  assert.match(read("build.sh"), /Sources\/\*\.swift/);
  // Swift 测试入口存在。
  assert.match(read("tests/PureLogicTests.swift"), /@main/);
});

/* ---- 等价复刻（与 PureLogic.swift 同规则、同期望值） ---- */

const escapeSingleQuotes = (text) => text.replace(/'/g, "'\\''");
const shellQuoted = (p) => `'${escapeSingleQuotes(p)}'`;
const statScript = (dir) =>
  `for f in ${shellQuoted(dir)}/*; do [ -e "$f" ] && stat -c '%F|%Y|%s|%n' "$f"; done`;

function twinLinkMirrorArgs({ serial, quality, stayAwake, screenOff, clipboardSync, recordPath }) {
  const args = ["-s", serial, "--window-title", "手机投屏"];
  if (quality === "流畅") args.push("--max-size", "1024", "--video-bit-rate", "2M", "--max-fps", "30");
  else if (quality === "清晰") args.push("--max-size", "1920", "--video-bit-rate", "16M", "--max-fps", "60");
  else args.push("--max-size", "1440", "--video-bit-rate", "8M", "--max-fps", "60");
  if (stayAwake) args.push("--stay-awake");
  if (screenOff) args.push("--turn-screen-off");
  if (!clipboardSync) args.push("--no-clipboard-autosync");
  if (recordPath) args.push("--record", recordPath);
  return args;
}

function parseDevicesOutput(out) {
  let serial = null;
  let model = "";
  let unauthorized = false;
  for (const s of out.split("\n")) {
    if (!s || s.startsWith("List of") || s.startsWith("*")) continue;
    if (s.includes(" unauthorized") || s.includes("\tunauthorized")) {
      unauthorized = true;
      continue;
    }
    let found = null;
    const tab = s.indexOf("\tdevice");
    const spaced = s.indexOf(" device ");
    if (tab >= 0) found = s.slice(0, tab);
    else if (spaced >= 0) found = s.slice(0, spaced);
    if (found !== null && serial === null) {
      serial = found.trim();
      const modelAt = s.indexOf("model:");
      if (modelAt >= 0) model = s.slice(modelAt + 6).split(" ")[0] ?? "";
    }
  }
  return { serial, model, unauthorized };
}

test("等价：shellQuoted / statScript 拼接", () => {
  assert.equal(shellQuoted("/sdcard/Download/my file.txt"), "'/sdcard/Download/my file.txt'");
  assert.equal(shellQuoted("/sdcard/it's.txt"), "'/sdcard/it'\\''s.txt'");
  assert.ok(statScript("/sdcard/My Folder").includes("'/sdcard/My Folder'/*"));
  assert.ok(statScript("/sdcard/Download").includes("stat -c '%F|%Y|%s|%n'"));
});

test("等价：mirrorArgs 三档与开关", () => {
  assert.deepEqual(
    twinLinkMirrorArgs({
      serial: "192.168.1.10:37123", quality: "均衡",
      stayAwake: true, screenOff: false, clipboardSync: true, recordPath: null,
    }),
    ["-s", "192.168.1.10:37123", "--window-title", "手机投屏",
     "--max-size", "1440", "--video-bit-rate", "8M", "--max-fps", "60", "--stay-awake"],
  );
  const smooth = twinLinkMirrorArgs({
    serial: "S", quality: "流畅",
    stayAwake: false, screenOff: true, clipboardSync: false, recordPath: null,
  });
  assert.ok(smooth.includes("--turn-screen-off"));
  assert.ok(smooth.includes("--no-clipboard-autosync"));
  assert.ok(!smooth.includes("--stay-awake"));
});

test("等价：parseDevicesOutput 在线/掉线/unauthorized/offline/多设备/乱码", () => {
  assert.deepEqual(
    parseDevicesOutput(
      "List of devices attached\n192.168.1.10:37123\tdevice product:demo model:Demo_Phone device:demo transport_id:1\n",
    ),
    { serial: "192.168.1.10:37123", model: "Demo_Phone", unauthorized: false },
  );
  assert.deepEqual(parseDevicesOutput("List of devices attached\n\n"), {
    serial: null, model: "", unauthorized: false,
  });
  assert.equal(
    parseDevicesOutput("List of devices attached\nXYZ987\tunauthorized transport_id:3\n").unauthorized,
    true,
  );
  assert.equal(
    parseDevicesOutput("List of devices attached\n192.168.1.10:37123\toffline transport_id:2\n").serial,
    null,
  );
  const multi = parseDevicesOutput(
    "List of devices attached\nXYZ987\tunauthorized transport_id:1\n" +
      "R5CX123ABC\tdevice product:panther model:Pixel_8 device:panther transport_id:2\n",
  );
  assert.equal(multi.serial, "R5CX123ABC");
  assert.equal(multi.unauthorized, true);
  assert.equal(parseDevicesOutput("乱码\uFFFD\n???\t???\n").serial, null);
});

test("静态：体验优化纯逻辑与调用点存在", () => {
  const pure = read("Sources/PureLogic.swift");
  for (const fn of [
    "parseImportantApps", "upsertPairedPhone", "parseAllDevicesOutput",
    "connectRequestBody", "connectOutcome", "isPrivateLANHost",
    "parseHTTPRequestHead", "httpRequestComplete", "bearerToken",
    "sanitizeReceiverFilename", "mirrorWindowTitle", "clipboardTextKind",
    "latencyText", "parsePingMs",
  ]) {
    assert.ok(pure.includes(`func ${fn}`), `PureLogic 缺 ${fn}`);
  }
  assert.ok(pure.includes("struct TwinSettings"), "PureLogic 缺 TwinSettings");
  assert.ok(pure.includes("let mirrorBarKeyActions"), "PureLogic 缺 mirrorBarKeyActions");
  const plus = read("Sources/TwinLinkPlus.swift");
  for (const call of [
    "_twinlink._tcp", "/v1/connect-request", "/v1/settings",
    "NWListener", "shouldShowNotification", "clipboardPhoneToDesktop",
    "clipboardDesktopToPhone", "CGWindowListCopyWindowInfo",
    "scheduleAutoReconnect",
  ]) {
    assert.ok(plus.includes(call), `TwinLinkPlus.swift 未实现 ${call}`);
  }
  const build = read("build.sh");
  assert.ok(build.includes("NSAllowsLocalNetworking"), "build.sh 缺 ATS 本地网络键");
  assert.ok(build.includes("_twinlink._tcp"), "build.sh 缺 Bonjour 服务声明");
});

/* ---- 等价复刻：同步设置合并/通知过滤、配对上限、connect 判定 ---- */

const defaultSettings = () => ({
  clipboardDesktopToPhone: true, clipboardPhoneToDesktop: true,
  notificationSync: true, notificationMode: "all", importantApps: [],
});
function mergeSettings(base, partial) {
  const s = { ...base };
  for (const k of ["clipboardDesktopToPhone", "clipboardPhoneToDesktop", "notificationSync"]) {
    if (typeof partial[k] === "boolean") s[k] = partial[k];
  }
  if (["all", "code", "important"].includes(partial.notificationMode)) {
    s.notificationMode = partial.notificationMode;
  }
  if (Array.isArray(partial.importantApps)) s.importantApps = [...new Set(partial.importantApps)];
  return s;
}
function shouldShow(s, pkg, isCode) {
  if (!s.notificationSync) return false;
  if (s.notificationMode === "code") return isCode;
  if (s.notificationMode === "important") return isCode || s.importantApps.includes(pkg);
  return true;
}

test("等价：settings 默认/部分合并/通知过滤", () => {
  const def = defaultSettings();
  const merged = mergeSettings(def, { clipboardDesktopToPhone: false });
  assert.equal(merged.clipboardDesktopToPhone, false);
  assert.equal(merged.clipboardPhoneToDesktop, true);
  assert.equal(mergeSettings(def, { notificationMode: "bogus" }).notificationMode, "all");
  assert.equal(shouldShow(def, "com.x", false), true);
  assert.equal(shouldShow({ ...def, notificationSync: false }, "com.x", true), false);
  const code = { ...def, notificationMode: "code" };
  assert.equal(shouldShow(code, "com.x", true), true);
  assert.equal(shouldShow(code, "com.x", false), false);
  const imp = { ...def, notificationMode: "important", importantApps: ["com.tencent.mm"] };
  assert.equal(shouldShow(imp, "com.tencent.mm", false), true);
  assert.equal(shouldShow(imp, "com.other", false), false);
  assert.equal(shouldShow(imp, "com.bank", true), true);
});

test("等价：配对列表上限 4 与 connect 判定", () => {
  const upsert = (list, phone, cap = 4) =>
    [phone, ...list.filter((p) => p.phoneHost !== phone.phoneHost)].slice(0, cap);
  let list = [];
  for (let i = 1; i <= 5; i++) {
    list = upsert(list, { phoneHost: `192.168.1.${i}`, phoneName: `P${i}` });
  }
  assert.equal(list.length, 4);
  assert.equal(list[0].phoneName, "P5");
  assert.ok(!list.some((p) => p.phoneName === "P1"));
  const outcome = (status, data) =>
    status === 200 && data.token ? "paired"
      : status === 403 ? "rejected"
      : status === 408 ? "timedOut" : "failed";
  assert.equal(outcome(200, { token: "abc" }), "paired");
  assert.equal(outcome(200, {}), "failed");
  assert.equal(outcome(403, {}), "rejected");
  assert.equal(outcome(408, {}), "timedOut");
});

/* ---- 第三批：任务导航/双通道/控制条落点/人话错误/多设备 ---- */

test("静态：导航/双通道/底部栏纯逻辑与调用点存在", () => {
  const pure = read("Sources/PureLogic.swift");
  for (const fn of [
    "initialTaskTab", "makeChannelState", "mirrorBarLayout",
    "mirrorBarCoversWindowCenter", "humanErrorText", "canStartMirror",
    "effectiveMirrorQuality", "mergeDeviceRows",
  ]) {
    assert.ok(pure.includes(`func ${fn}`), `PureLogic 缺 ${fn}`);
  }
  assert.ok(pure.includes("enum TaskTab"), "PureLogic 缺 TaskTab");
  assert.ok(pure.includes("MAX_MIRROR_COUNT = 4"), "多开上限应为 4");
  const phoneLink = read("Sources/PhoneLink.swift");
  for (const call of [
    "TaskTab.allCases", "channelState", "DeviceListCard",
    "disconnectDevice", "reconnectAll", "selectDevice",
    "checkSyncReachable", "currentDeviceName",
  ]) {
    assert.ok(phoneLink.includes(call), `PhoneLink.swift 未实现 ${call}`);
  }
  const plus = read("Sources/TwinLinkPlus.swift");
  for (const call of [
    "syncMirrorBars", "mirrorBarPanels", "updateMirrorBars",
    "toggleMirrorBarCollapsed", "toggleMirrorFullscreen",
    "addGlobalMonitorForEvents",
  ]) {
    assert.ok(plus.includes(call), `TwinLinkPlus.swift 未实现 ${call}`);
  }
  // 底部栏与窗口一体：不再有独立可拖悬浮条
  assert.ok(!plus.includes("beginOverlayDrag"), "不应再有可拖悬浮条");
  assert.ok(!plus.includes("persistOverlayOrigin"), "不应再记悬浮条位置");
  // 补同步提示写清需手机 App 扫码连接 + 跳转滚动定位二维码
  assert.ok(pure.includes("需手机 App 扫码连接"), "补同步提示文案缺失");
  assert.ok(phoneLink.includes("appQRPanel"), "缺 App 扫码面板滚动锚点");
  assert.ok(phoneLink.includes("scrollTo"), "缺滚动定位到二维码");
  // 投屏页快捷控制与底部栏重复项已删，只留高级项
  const viewsSrc = read("Sources/Views.swift");
  assert.ok(!viewsSrc.includes("QuickBarCard"), "快捷控制卡应已删除");
  assert.ok(viewsSrc.includes("重新看引导"), "设置页缺重新看引导入口");
  assert.ok(!viewsSrc.includes('Text("新手引导")'),
            "同步页不应再挂新手引导入口");
  const batch2 = read("Sources/TwinLinkBatch2.swift");
  for (const call of ["pickAndSendImages", "pickAndSendFiles",
                      "NSOpenPanel", "allowedContentTypes = [.image]",
                      "VNDetectBarcodesRequest"]) {
    assert.ok(batch2.includes(call), `TwinLinkBatch2.swift 未实现 ${call}`);
  }
  const views = read("Sources/Views.swift");
  for (const call of ["DeviceListCard", "发图片", "发文件", "当前"]) {
    assert.ok(views.includes(call), `Views.swift 未实现 ${call}`);
  }
  // 错误提示不透传英文：用户可见处不得直接拼 localizedDescription/原始输出
  for (const file of ["Sources/PhoneLink.swift", "Sources/Features.swift",
                      "Sources/TwinLinkPlus.swift",
                      "Sources/TwinLinkBatch2.swift"]) {
    const src = read(file);
    for (const line of src.split("\n")) {
      if (line.includes("localizedDescription")
          && !line.includes("humanErrorText")
          && !line.includes("errText =")
          && !line.includes("failure =")
          && !line.includes("QR-TEST")
          && !line.includes("return (-1,")) {
        assert.fail(`${file} 透传英文错误: ${line.trim()}`);
      }
    }
  }
});

test("等价：多开降档与上限", () => {
  const quality = (base, total) =>
    total >= 3 ? "流畅" : total === 2 ? (base === "清晰" ? "均衡" : "流畅") : base;
  assert.equal(quality("清晰", 1), "清晰");
  assert.equal(quality("清晰", 2), "均衡");
  assert.equal(quality("均衡", 2), "流畅");
  assert.equal(quality("清晰", 4), "流畅");
  const can = (count, already) => already || count < 4;
  assert.equal(can(3, false), true);
  assert.equal(can(4, false), false);
  assert.equal(can(4, true), true);
});

test("等价：一体控制 L 形面板布局（底栏+侧栏）", () => {
  const layout = (win, collapsed, screen) => {
    const bh = collapsed ? 22 : 40;
    const sw = collapsed ? 0 : 56;
    const sideOutside = !collapsed && win.x + win.w + sw <= screen.x + screen.w;
    const bottomBelow = win.y - bh >= screen.y;
    return {
      frame: { x: win.x, y: bottomBelow ? win.y - bh : win.y,
               w: win.w + (sideOutside ? sw : 0),
               h: win.h + (bottomBelow ? bh : 0) },
      sideOutside, bottomBelow, bh, sw,
    };
  };
  const screen = { x: 0, y: 0, w: 1440, h: 900 };
  const win = { x: 559, y: 111, w: 321, h: 743 };
  assert.deepEqual(layout(win, false, screen).frame,
                   { x: 559, y: 71, w: 377, h: 783 });
  assert.deepEqual(layout(win, true, screen).frame,
                   { x: 559, y: 89, w: 321, h: 765 });
  assert.equal(layout({ x: 1100, y: 111, w: 321, h: 743 }, false,
                      screen).sideOutside, false);
  assert.deepEqual(layout(screen, false, screen).frame, screen);
});

test("等价：双通道状态缺哪个补哪个", () => {
  const state = ({ mirror, paired, reachable }) => ({
    mirrorFix: mirror ? null : "补投屏",
    syncOn: paired && reachable === true,
    syncFix: paired && reachable === true ? null
      : paired ? "重新连接" : "补同步",
    syncHint: !paired
      ? "同步还没连上：需手机 App 扫码连接，点这里去扫码" : null,
  });
  assert.deepEqual(state({ mirror: true, paired: true, reachable: true }),
                   { mirrorFix: null, syncOn: true, syncFix: null,
                     syncHint: null });
  assert.equal(state({ mirror: false, paired: true, reachable: true }).mirrorFix,
               "补投屏");
  assert.equal(state({ mirror: true, paired: false, reachable: null }).syncFix,
               "补同步");
  assert.ok(state({ mirror: true, paired: false, reachable: null })
    .syncHint.includes("需手机 App 扫码连接"));
  const dead = state({ mirror: true, paired: true, reachable: false });
  assert.equal(dead.syncOn, false);
  assert.equal(dead.syncFix, "重新连接");
});

test("TUN 挡路区分：Swift 纯逻辑与界面接线静态断言（等价测）", () => {
  const pure = read("Sources/PureLogic.swift");
  for (const fn of [
    "classifyTunBlock",
    "tunDiagnosisText",
    "isTunInterfaceName",
    "parseIfconfig",
    "lanProbeTarget",
    "parseRouteGetInterface",
  ]) {
    assert.ok(pure.includes(`func ${fn}`), `PureLogic 缺 ${fn}`);
  }
  // 三份规则文本与小白步骤都在纯逻辑里（界面只负责复制/展示）
  for (const needle of [
    "CLASH_LAN_RULES",
    "SURGE_LAN_RULES",
    "GENERIC_LAN_RULES",
    "TUN_GUIDE_STEPS",
    "IP-CIDR,\\($0),DIRECT,no-resolve",
    "192.168.0.0/16",
    "DOMAIN-SUFFIX,local,DIRECT",
    "*.local",
    "不用关 TUN",
    "隐私与安全性 > 本地网络",
  ]) {
    assert.ok(pure.includes(needle), `PureLogic 缺 ${needle}`);
  }
  // 诊断接线：只读探针 + 判定项进诊断列表；界面有复制按钮与重新检测
  const model = read("Sources/PhoneLink.swift");
  assert.ok(model.includes("tunProbe()"), "Model 缺 TUN 探针");
  assert.ok(model.includes("classifyTunBlock"), "诊断没走分类器");
  assert.ok(model.includes("copyLanRules"), "Model 缺复制规则");
  assert.ok(model.includes("/sbin/route"), "探针应只查路由表");
  const views = read("Sources/Views.swift");
  assert.ok(views.includes("TunGuideView"), "Views 缺 TUN 引导视图");
  assert.ok(views.includes("重新检测"), "引导视图缺重新检测");
  // Swift 本体测试覆盖同一判定表（Mac 上 run-tests.sh 跑）
  const swiftTests = read("tests/PureLogicTests.swift");
  assert.ok(swiftTests.includes("testTunBlockDiagnosis"), "Swift 测试缺 TUN 用例");
});

test("静态：语义图标 Iconoir 为主/Lucide 补位，无 SF Symbols 残留", () => {
  const fs2 = fs;
  const sources = fs2.readdirSync(path.join(MACOS, "Sources"))
    .filter((f) => f.endsWith(".swift"));
  assert.ok(sources.includes("AppIcon.swift"), "缺 AppIcon.swift");
  const appIcon = read("Sources/AppIcon.swift");
  for (const name of ["connect", "mirror", "send", "sync", "settings",
                      "scan", "qr", "code", "usb", "hotspot", "phone",
                      "stethoscope", "power", "record", "stop-circle"]) {
    assert.ok(appIcon.includes(`"${name}": [`), `AppIcon 缺语义名 ${name}`);
  }
  assert.ok(appIcon.includes("appIconStrokeWidth: CGFloat = 1.5"),
            "描边须统一 1.5");
  for (const f of sources) {
    const txt = read(`Sources/${f}`);
    assert.ok(!txt.includes("Image(systemName:"),
              `${f} 仍有 Image(systemName:)`);
    assert.ok(!txt.includes("NSImage(systemSymbolName:"),
              `${f} 仍有 NSImage(systemSymbolName:)`);
  }
  const pure = read("Sources/PureLogic.swift");
  for (const needle of ['"volume-2"', '"volume-1"', '"maximize"',
                        '"clipboard"', '"connect"', '"mirror"', '"send"']) {
    assert.ok(pure.includes(needle), `PureLogic 缺语义名 ${needle}`);
  }
  assert.ok(!pure.includes("speaker.wave"), "PureLogic 仍有 SF 图标名");
});

test("静态：简约化分层（折叠/去重/红色常驻清零/术语）", () => {
  const phoneLink = read("Sources/PhoneLink.swift");
  const views = read("Sources/Views.swift");
  const pure = read("Sources/PureLogic.swift");
  // 折叠组件与各页折叠入口存在
  assert.ok(phoneLink.includes("struct FoldCard"), "缺 FoldCard 折叠卡");
  for (const title of ["其他连接方式", "连接诊断", "画质与屏幕",
                       "文件与相册"]) {
    assert.ok(phoneLink.includes(`title: "${title}"`),
              `缺折叠入口 ${title}`);
  }
  for (const title of ["Agent", "代理", "高级"]) {
    assert.ok(views.includes(`title: "${title}"`),
              `设置缺三行入口 ${title}`);
  }
  // 已双通不摆扫码宫格、缺通道只展开缺的码
  assert.ok(phoneLink.includes("if !bothChannelsOn"),
            "连接页缺已双通显隐");
  assert.ok(phoneLink.includes("connPanel(missingQRMode)"),
            "连接页缺只展开缺的码");
  // 同一功能一个入口：同步细项卡/第二拖放卡/齿轮弹窗已删
  assert.ok(!views.includes("SyncSettingsCard"), "同步细项重复卡未删");
  assert.ok(!views.includes("把文件拖到这里"), "第二拖放卡未删");
  assert.ok(!phoneLink.includes("showMirrorSettings"), "齿轮弹窗未删");
  // TUN 只留连接诊断一处
  assert.equal((phoneLink.match(/TunGuideView\(m: m\)/g) || []).length, 1,
               "TUN 入口须只在连接诊断一处");
  assert.ok(!views.includes("TunGuideView(m: m)"),
            "设置代理仍重复 TUN 块");
  // 红色常驻按钮清零：状态条/设备行无红色断开钮，断开进菜单带确认
  assert.ok(!phoneLink.includes('PillButton(title: "断开"'),
            "状态条仍有常驻断开钮");
  assert.ok(!views.includes('color: accentRed'),
            "设备行/设置仍有红色按钮");
  assert.ok(views.includes("disconnectMenu"), "断开未收进设备行菜单");
  assert.ok(views.includes("confirmDisconnect"), "断开缺确认");
  // 术语：已连接/未连接/重新连接
  assert.ok(pure.includes('syncDetail = "已连接"'), "同步状态术语未统一");
  assert.ok(pure.includes('syncDetail = "未连接"'), "同步状态术语未统一");
  assert.ok(!pure.includes('"重连同步"'), "仍有重连同步旧术语");
  assert.ok(!phoneLink.includes('"已通"'), "仍有已通旧术语");
});

test("静态+等价：粘贴图/文件、广播去重、按钮撑开", () => {
  const pure = read("Sources/PureLogic.swift");
  const batch2 = read("Sources/TwinLinkBatch2.swift");
  const views = read("Sources/Views.swift");
  const phoneLink = read("Sources/PhoneLink.swift");
  const plus = read("Sources/TwinLinkPlus.swift");
  // 纯逻辑判定存在且调用点走它
  for (const fn of ["pasteboardSendKind", "deviceBroadcastKey",
                    "dedupeDiscoveredInputs", "hideStaleSameNameRows"]) {
    assert.ok(pure.includes(`func ${fn}`), `PureLogic 缺 ${fn}`);
  }
  assert.ok(batch2.includes("pasteboardSendKind("), "粘贴未走纯判定");
  assert.ok(batch2.includes('PasteboardType("public.jpeg")'),
            "粘贴缺 JPEG 类型");
  assert.ok(batch2.includes("handleDropped(valid)"),
            "粘贴文件未走现有文件通道");
  assert.ok(batch2.includes("pasteImageFailed()"),
            "粘贴图片失败缺 toast 路径");
  // 发送框拦截图/文件、文字放行
  assert.ok(views.includes("struct SendField"), "缺发送框拦截组件");
  assert.ok(views.includes("pasteboardHasFileOrImage()"),
            "发送框未按剪贴板内容拦截");
  assert.ok(views.includes("onPasteCommand(of: [.fileURL, .image])"),
            "发送框缺菜单粘贴兜底");
  // 发现去重走广播键
  assert.ok(plus.includes("deviceBroadcastKey(item.name)"),
            "自动发现未按广播键去重");
  // 按钮始终撑开：最小一格宽 + fixedSize + layoutPriority
  assert.ok(phoneLink.includes("?? (fillWidth ? nil : deviceButtonWidth)"),
            "PillButton 缺最小一格宽");
  assert.ok(phoneLink.includes(".fixedSize(horizontal: !fillWidth"),
            "PillButton 缺防塌陷 fixedSize");
  assert.ok(views.includes(".fixedSize(horizontal: true, vertical: false)"),
            "设备行操作区缺定宽防塌");
  // 等价复刻：粘贴优先级
  const kind = ({ f = false, png = false, jpg = false, img = false,
                  txt = false }) =>
    f ? "files" : png ? "png" : jpg ? "jpeg" : img ? "other"
      : txt ? "text" : "none";
  assert.equal(kind({ f: true, png: true, txt: true }), "files");
  assert.equal(kind({ png: true, txt: true }), "png");
  assert.equal(kind({ jpg: true, img: true }), "jpeg");
  assert.equal(kind({ img: true, txt: true }), "other");
  assert.equal(kind({ txt: true }), "text");
  assert.equal(kind({}), "none");
  // 等价复刻：广播键剥冲突后缀、不剥型号尾数
  const key = (name) => name.trim()
    .replace(/\s*[(（]\d+[)）]$/, "").replace(/\s*#\d+$/, "")
    .toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  assert.equal(key("V2506A (2)"), key("V2506A"));
  assert.equal(key("V2506A（3）"), key("v2506a"));
  assert.equal(key("Pixel 8 #2"), key("Pixel 8"));
  assert.notEqual(key("V2506A"), key("V2506B"));
});
