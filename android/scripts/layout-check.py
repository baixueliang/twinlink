#!/usr/bin/env python3
"""TwinLink 安卓布局检查 + 四页预览渲染（简约化 2026-12-31）。

核对真实 activity_main.xml / themes.xml / strings.xml / MainActivity.kt /
HomeTabs.kt：
  - 四 tab 连接/发送/同步/设置，无投屏页（投屏只在连接页顶部一行说明）
  - S 首屏、B 折叠（默认收起）、C 隐藏（诊断一行/广播异常才显/IP 进诊断）
  - 每页一个彩色主按钮（高 40），其余中性钮高 ≥36，导航高 40
  - 按钮撑满：单钮占满整行/双钮等分/三钮三等分/标签旁等分剩余宽，无定宽留空
  - 热区整颗可点（弹窗等分、开关整行、单选整行宽、折叠整行、状态提示 ≥36）
  - 输入框圆角胶囊无边框；图标无边框直接展示（刷新/⋯ 无框、标题图标间距收窄）
  - 去重：同电脑多广播/多网卡只显一条，解除配对整组删不复活
  - 扫码入口全 App = 1，红色常驻按钮 = 0（断开进 ⋯/高级折叠+确认）
  - 同步开关每项只出现一次；术语 当前电脑/已连接/未连接/重新连接
  - 对齐居中保持上一轮修复（includeFontPadding/gravity/等分/缩进）
任一不通过退出码非 0。--render 渲染四页预览到 /tmp/twinlink-android-preview/
（393dp 等效宽 @2x，布局渲染非真机，图内已标注；不写 docs，截图由协调者统一做）。
"""
import re, sys, pathlib
from PIL import Image, ImageDraw, ImageFont

ROOT = pathlib.Path(__file__).resolve().parents[2]
RES = ROOT / "android/app/src/main/res"
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
FONTB = "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc"
_cache = {}
def text_w(text, sp, bold=False):
    key = (round(sp, 2), bold)
    if key not in _cache:
        _cache[key] = ImageFont.truetype(FONTB if bold else FONT, int(sp * 10))
    return _cache[key].getlength(text) / 10.0

strings = dict(re.findall(r'<string name="(\w+)">(.*?)</string>',
                          (RES / "values/strings.xml").read_text(), re.S))
main_xml = (RES / "layout/activity_main.xml").read_text()
scan_xml = (RES / "layout/activity_scan.xml").read_text()
themes = (RES / "values/themes.xml").read_text()
main_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/ui/MainActivity.kt").read_text()
tabs_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/protocol/HomeTabs.kt").read_text()
scan_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/ui/ScanActivity.kt").read_text()
dialog_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/ui/DialogButtons.kt").read_text()
paired_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/protocol/PairedDesktops.kt").read_text()
settings_kt = (ROOT / "android/app/src/main/java/com/twinlink/companion/data/Settings.kt").read_text()

fails = []
def check(cond, msg):
    print(("  ✓ " if cond else "  ✗ ") + msg)
    if not cond: fails.append(msg)
def pos(needle, hay=main_xml):
    i = hay.find(needle)
    assert i >= 0, needle
    return i
def ordered(needles, hay=main_xml):
    ps = [pos(n, hay) for n in needles]
    return ps == sorted(ps)
def style_block(name):
    m = re.search(rf'name="{name}"[^>]*>(.*?)</style>', themes, re.S)
    return m.group(1) if m else ""

print("== 四 tab 骨架（无投屏页） ==")
check(ordered(['android:textSize="32sp"', 'android:textSize="15sp"',
               "@+id/currentDeviceText", "@+id/navConnect", "@+id/navSend",
               "@+id/navSync", "@+id/navSettings", "@+id/syncChannelButton",
               "@+id/statusActionButton", "@+id/pageConnectScroll"]),
      "头部顺序：TwinLink 32 + 双生 15 → 当前电脑 → 四类导航 → 同步状态条 → 页内容")
check("navMirror" not in main_xml and "pageMirrorScroll" not in main_xml
      and "MIRROR" not in main_kt and "MIRROR" not in tabs_kt
      and "nav_mirror" not in strings,
      "投屏页已去掉：无导航格/页面/枚举/文案残留")
check([strings[k] for k in ("nav_connect", "nav_send", "nav_sync", "nav_settings")]
      == ["连接", "发送", "同步", "设置"], "四类导航文案：连接/发送/同步/设置")
check(main_xml.count('style="@style/NavButton"') == 4
      and 'android:layout_height">40dp' in style_block("NavButton"),
      "导航四格等分、高 40（手指尺寸）")
check(strings["mirror_one_line"].startswith("投屏在电脑端发起")
      and main_xml.count("@string/mirror_one_line") == 1
      and pos("@string/mirror_one_line") < pos("@+id/desktopList"),
      "投屏只在连接页顶部一行说明")
pages = re.findall(r'<ScrollView android:id="@\+id/(page\w+Scroll)"(.*?)/?>', main_xml, re.S)
check([p[0] for p in pages] == ["pageConnectScroll", "pageSendScroll",
                                "pageSyncScroll", "pageSettingsScroll"],
      f"四页各一个独立 ScrollView（{[p[0] for p in pages]}）")
check(all('android:saveEnabled="false"' in a and 'android:scrollbars="none"' in a
          for _, a in pages)
      and "visibility=\"gone\"" not in pages[0][1]
      and all('visibility="gone"' in a for _, a in pages[1:]),
      "默认只显示连接页；隐藏滚动条、切页回顶（saveEnabled=false）")
check("target.scrollTo(0, 0)" in main_kt, "切页回顶")

print("== 每页模块（S 首屏 / B 折叠 / C 隐藏） ==")
check(ordered(["@string/mirror_one_line", "@+id/desktopList", "@+id/entryScanButton",
               "@+id/syncCodeToggleRow", "@string/native_usb_one_line",
               "@+id/otherMethodsToggleRow", "@+id/diagButton"]),
      "连接：投屏一行 → 当前电脑 → 扫码主钮 → 同步码折叠 → 原生/USB 一行 → 其他方式折叠 → 诊断一行")
check(ordered(["@+id/sendInput", "@+id/pasteClipboardButton", "@+id/pickImagesButton",
               "@+id/pickFilesButton", "@+id/sendButton", "@+id/sendStatusText",
               "@+id/filesToggleRow"]),
      "发送：一张卡（输入+粘贴/图片/文件等宽+发送主钮+回执）→ 文件与相册折叠")
check(ordered(["@+id/switchNotificationSync", "@+id/notifDetailToggleRow",
               "@+id/switchClipboardMaster", "@+id/clipDetailToggleRow",
               "@+id/syncKeepaliveText"]),
      "同步：一张清单（通知开关+范围折叠、剪贴板开关+方向折叠）+ 保活授权状态")
check(ordered(["@string/section_keepalive", "@+id/notificationSettingsButton",
               "@string/connect_hotspot", "@+id/hotspotStartButton",
               "@+id/proxyToggleRow", "@+id/advancedToggleRow",
               "@+id/settingsDisconnectButton"]),
      "设置：保活置顶 → 热点 → 代理/VPN 折叠 → 高级折叠（全部断开在内）")
for body in ("panelCode", "otherMethodsBody", "filesBody", "notifDetailBody",
             "clipDetailBody", "proxyBody", "advancedBody"):
    m = re.search(rf'android:id="@\+id/{body}"[^>]*', main_xml, re.S)
    check(m is not None and 'android:visibility="gone"' in main_xml[m.start():m.start()+400],
          f"折叠区 {body} 默认收起")
check("wireFold" in main_kt and main_kt.count("wireFold(R.id.") == 7,
      "7 个折叠行整行可点展开/收起")
check('android:id="@+id/broadcastStatusText" style="@style/HintText"\n                        android:layout_marginTop="10dp" android:visibility="gone"' in main_xml
      and "problem == null" in main_kt,
      "广播状态 C 档：正常隐藏，出事才显")
check("desktopHost}:${d.desktopPort}" not in main_kt.split("rebuildDesktopList")[1].split("showDesktopMenu")[0]
      and "desktopHost}:${current.desktopPort}" in main_kt,
      "设备行不摆 IP:端口，技术细节只在连接诊断")

print("== 一主钮 / 扫码唯一 / 红色常驻为 0 ==")
buttons = re.findall(r'<Button android:id="@\+id/(\w+)"([^>]*)>', main_xml)
main_btns = [bid for bid, attrs in buttons if "PillButtonMain\"" in attrs]
check(sorted(main_btns) == ["entryScanButton", "hotspotStartButton",
                            "sendButton", "syncGoScanButton"],
      f"彩色主钮每页一个（连接扫码/发送/同步去扫码/设置热点）：{main_btns}")
colored = [bid for bid, attrs in buttons
           if re.search(r'PillButton(Green|Red|Purple)|btn_primary_(green|red|orange|purple)', attrs)]
check(not colored, f"无绿/红/紫/橙彩虹钮：{colored or '无'}")
check("btn_primary_red" not in main_xml and "btn_primary_red" not in main_kt
      and "PillButtonRed" not in themes,
      "红色常驻按钮 = 0（布局/代码/样式均无红钮）")
check(main_xml.count("@string/btn_scan") == 1
      and main_xml.count("@+id/entryScanButton") == 1
      and "ScanActivity::class.java" in main_kt
      and main_kt.count("REQUEST_SCAN") >= 1,
      "扫码入口 = 1（连接页扫码主钮；相册选图是同一入口的备选）")
check('"⋯"' in main_kt and "showDesktopMenu" in main_kt
      and "解除配对" in main_kt and "之后需重新扫码配对" in main_kt,
      "断开进设备行 ⋯ 菜单 → 解除配对确认（写明恢复方式）")
check("disconnectAll()" in main_kt
      and main_kt.count("disconnectAll()") == 2,  # 定义处不算：设置高级一处调用 + 函数名
      "全部断开只在设置高级折叠一处")
for sw in ("switchNotificationSync", "switchClipboardMaster",
           "switchClipboardToPhone", "switchClipboardToDesktop",
           "switchVerificationAlways"):
    check(main_xml.count(f"@+id/{sw}") == 1, f"开关 {sw} 只出现一次")

print("== 触控尺寸与令牌 ==")
check('android:layout_height">36dp' in style_block("PillButton")
      and 'android:layout_width">match_parent' in style_block("PillButton")
      and 'android:layout_width">match_parent' in style_block("PillButtonSpan")
      and 'android:layout_height">40dp' in style_block("PillButtonMain"),
      "胶囊钮高 36 默认占满整行、主钮高 40（无 84/174 定宽）")
check('android:minHeight">36dp' in style_block("SettingSwitch")
      and 'android:minHeight">36dp' in style_block("SettingRadio")
      and 'android:layout_width">match_parent' in style_block("SettingRadio")
      and 'android:minHeight">40dp' in style_block("DialogButton")
      and 'android:layout_height">40dp' in style_block("FieldInput")
      and 'android:minHeight">40dp' in style_block("FoldRow"),
      "开关/单选 ≥36（单选整行宽）、弹窗钮 40、输入框与折叠行 40")
small = [bid for bid, attrs in buttons
         if re.search(r'layout_height="(2[0-9]|3[0-5])dp"', attrs)]
check(not small, f"无 <36dp 高的按钮：{small or '无'}")
check('android:layout_width="36dp" android:layout_height="36dp"' in main_xml
      and "LinearLayout.LayoutParams(0, dp(36), 1f)" in main_kt
      and 'rowButton("设为当前")' in main_kt
      and "LinearLayout.LayoutParams(dp(36), dp(36))" in main_kt,
      "刷新/⋯ 图标钮 36x36 热区、设备行「设为当前」撑满剩余宽高 36")
def radius(drawable):
    m = re.search(r'radius="(\d+)dp"', (RES / f"drawable/{drawable}").read_text())
    return int(m.group(1)) if m else None
check(radius("glass_card.xml") == 16 and "#9EFFFFFF" in (RES / "drawable/glass_card.xml").read_text()
      and re.search(r'name="GlassCard">.*?<item name="android:padding">14dp</item>', themes, re.S),
      "卡片白 62% 圆角 16 内边距 14")
check(main_xml.count('android:paddingHorizontal="18dp"') == 5,
      "左右边距 18（头部+四页）")
sizes = [float(x) for x in re.findall(r'textSize="([\d.]+)sp"', main_xml + scan_xml)]
check(all(x <= 16 or x == 32 for x in sizes),
      f"正文字号 ≤16sp，仅大标题/同步码 32sp（{sorted(set(sizes))}）")

print("== 输入框圆角胶囊无边框 ==")
check(radius("input_bg.xml") == 999
      and "<stroke" not in (RES / "drawable/input_bg.xml").read_text()
      and 'android:paddingHorizontal">16dp' in style_block("FieldInput"),
      "单行输入框胶囊 999 无描边、横内边距 16")
check(radius("input_bg_multiline.xml") == 24
      and "<stroke" not in (RES / "drawable/input_bg_multiline.xml").read_text()
      and "@drawable/input_bg_multiline" in main_xml
      and 'android:paddingHorizontal="16dp"' in main_xml,
      "多行发送框大圆角 24 无描边、横内边距 16（字不贴弯角）")
check("setPadding(dp(16), dp(8), dp(16), dp(8))" in main_kt
      and "MATCH_PARENT, dp(40))" in main_kt,
      "白名单搜索框同胶囊口径：横内边距 16、高 40")

print("== 按钮撑满（单钮占满/双钮等分/三钮三等分/标签旁等分剩余） ==")
btn = dict(buttons)
scan_buttons = dict(re.findall(r'<Button android:id="@\+id/(\w+)"([^>]*)>', scan_xml))
all_btn = {**btn, **scan_buttons}
FULL = ["refreshCodeButton", "scanPhonePingButton", "openWirelessDebugButton",
        "copyQrButton", "chooseWhitelistButton", "copyHotspotButton",
        "hotspotManualToggleButton", "openHotspotSettingsButton",
        "manualHotspotShowButton", "sendButton"]
check(all('layout_width="match_parent"' in btn[bid] for bid in FULL),
      f"单钮占满整行共 {len(FULL)} 个（含发送撑满）：{FULL}")
FLEX = ["statusActionButton", "diagButton", "syncGoScanButton",
        "notificationSettingsButton", "autostartButton", "batteryButton",
        "replayGuideButton", "settingsReconnectButton", "ringTestButton",
        "settingsDisconnectButton"]
check(all('layout_width="0dp"' in btn[bid] and 'layout_weight="1"' in btn[bid]
          and 'android:minWidth="0dp"' in btn[bid] for bid in FLEX),
      f"标签旁按钮等分剩余宽共 {len(FLEX)} 个（连接/主钮占满行剩余宽度）")
GROUPS = [("扫码双钮", ["albumQrButton", "entryScanButton"]),
          ("发送三钮", ["pasteClipboardButton", "pickImagesButton", "pickFilesButton"]),
          ("暂存双钮", ["clearOutboxButton", "retryOutboxButton"]),
          ("热点双钮", ["hotspotStopButton", "hotspotStartButton"]),
          ("VPN 双钮", ["vpnRecheckButton", "vpnSettingsButton"]),
          ("扫码页双钮", ["scanAlbumButton", "scanCancelButton"])]
for name, ids in GROUPS:
    check(all('layout_width="0dp"' in all_btn[i] and 'layout_weight="1"' in all_btn[i]
              and 'android:minWidth="0dp"' in all_btn[i] for i in ids),
          f"{name}等分撑满整行：{ids}")
check('android:layout_weight="2"' in main_xml.split("syncChannelButton")[1][:200],
      "状态条通道胶囊与重新连接按 2:1 分剩余宽（隐藏时通道占满）")
fixed = [bid for bid, attrs in all_btn.items()
         if re.search(r'layout_width="(84|174)dp"', attrs)]
check(not fixed and 'android:layout_width">84dp' not in themes
      and 'android:layout_width">174dp' not in themes
      and 'android:minWidth">84dp' not in themes
      and 'android:minWidth">174dp' not in themes,
      f"无 84/174 定宽按钮/样式：{fixed or '无'}")
wrap_btns = [bid for bid, attrs in all_btn.items() if 'layout_width="wrap_content"' in attrs]
check(not wrap_btns, f"无 wrap_content 按钮（不留空不塌陷）：{wrap_btns or '无'}")
check('android:gravity="end"' not in main_xml and 'android:layout_gravity="end"' not in scan_xml,
      "无右对齐定宽按钮行（gravity=end 已清零）")
# 窄屏模拟：320/360/393dp 卡内宽下等分格仍装得下文案（12.5sp）
for screen in (320, 360, 393):
    inner = screen - 2 * 18 - 2 * 14
    check((inner - 6) / 2 >= 70 and (inner - 12) / 3 >= 62 and inner / 2 - 8 >= 62,
          f"{screen}dp 屏卡内宽 {inner}dp：双钮格 {(inner-6)/2:.0f}、三钮格 {(inner-12)/3:.0f}、标签旁钮 {inner/2-8:.0f}dp 均装得下文案")
for label in ("设为当前", "重新连接", "去扫码", "粘贴剪贴板", "从相册选图识别"):
    check(text_w(label, 12.5) <= 92, f"钮文案「{label}」宽 {text_w(label, 12.5):.0f}dp ≤ 窄屏等分格可用宽")

print("== 热区整颗可点 ==")
check(main_kt.count("DialogButtons.fill(it)") == 7 and scan_kt.count("DialogButtons.fill(it)") == 1
      and "LinearLayout.LayoutParams(\n                0, dp(40), 1f," in dialog_kt
      and "child.visibility = View.GONE" in dialog_kt,
      "8 个弹窗按钮等分撑满整行高 40（spacer 隐藏、双钮等分/单钮占满）")
check("sw.isChecked = !sw.isChecked" in main_kt
      and "switchNotification, switchVerificationAlways" in main_kt,
      "5 个开关整行可点切换（不止开关本体/文字）")
check('android:minHeight="36dp" android:gravity="center_vertical"' in main_xml
      and "statusHintText.setOnClickListener" in main_kt,
      "状态提示可点热区 ≥36 且垂直居中")
check("minimumHeight = dp(52)" in main_kt and "isClickable = true" in main_kt
      and "minHeight = dp(40)" in main_kt,
      "设备行整行可点高 ≥52、白名单勾选行整行宽高 ≥40")

print("== 发送粘贴图片/文件 + 设备去重（界面接线） ==")
check("SendBox.planPaste" in main_kt and ".coerceToText(" not in main_kt
      and "copyPastedToCache" in main_kt and "sendFileUris(copied)" in main_kt,
      "粘贴剪贴板图片/文件 Uri 走快传（不 coerceToText 把 Uri 串当文字）")
check("setOnReceiveContentListener" in main_kt and "wireRichContentPaste()" in main_kt,
      "发送框长按粘贴/键盘贴图富内容走同一快传，纯文字默认插入")
check("PairedDesktops.dedupe(app.settings.pairings)" in main_kt
      and "discoveryHandledTokens" in main_kt and "ownName = app.settings.phoneName" in main_kt,
      "设备列表渲染去重只显示一台；发现多地址只认一条、自己手机不认成电脑")
check("传递闭包" in paired_kt and "group.any { sameIdentity(it, entry) }" in paired_kt,
      "解除配对按同身份传递闭包整组删（桥接重复行不留尾巴复活）")
check("findByToken(candidate.token) == null" in main_kt
      and "liveResults" in main_kt
      and "stateByToken.keys.retainAll(aliveTokens)" in main_kt
      and "currentDesktopToken = null" in settings_kt,
      "迟到发现/探活回调不复活已解除组；整组状态缓存与当前标记一并清")

print("== 术语统一 ==")
check(strings["current_device_none"] == "当前电脑：未连接"
      and '"当前电脑：${current?.desktopName' in main_kt
      and "当前设备" not in main_xml and "当前设备" not in main_kt,
      "当前电脑（不再叫当前设备）")
check('"已连接"' in tabs_kt and '"未连接"' in tabs_kt and '"重新连接"' in tabs_kt
      and "补投屏" not in tabs_kt and "补同步" not in tabs_kt
      and "重连同步" not in main_kt and "同步在线" not in main_kt,
      "状态只说已连接/未连接，恢复只说重新连接")
check("actionTitle" in tabs_kt and "View.GONE" in main_kt.split("refreshStatusCard")[1].split("refreshTargetLabels")[0],
      "状态条已连接隐藏右侧钮，未连接显示重新连接")

print("== 图标与对齐居中（保持上一轮修复） ==")
icon_refs = re.findall(r'android:drawable(?:Start|Top)="@drawable/(ic_\w+)"', main_xml)
check(all((RES / f"drawable/{n}.xml").exists() for n in icon_refs),
      f"图标引用 {len(icon_refs)} 处且矢量文件齐全")
icon_files = sorted((RES / "drawable").glob("ic_*.xml"))
bad_icon = [f.name for f in icon_files
            if 'android:viewportWidth="24"' not in f.read_text()
            or set(re.findall(r'android:strokeWidth="([\d.]+)"', f.read_text())) != {"1.5"}
            or 'android:strokeLineCap="round"' not in f.read_text()
            or 'android:strokeLineJoin="round"' not in f.read_text()
            or ("Iconoir" not in f.read_text() and "Lucide" not in f.read_text())]
check(not bad_icon, f"{len(icon_files)} 个 ic_* 图标描边统一（异常：{bad_icon or '无'}）")
for name in ("CardTitle", "PillButton", "NavButton", "FieldInput",
             "SettingSwitch", "DialogButton", "FoldChevron"):
    check('android:includeFontPadding">false' in style_block(name),
          f"{name} includeFontPadding=false")
for name in ("PillButton", "NavButton", "DialogButton", "FoldChevron"):
    check('android:gravity">center<' in style_block(name), f"{name} gravity=center")
check('android:gravity">center_vertical' in style_block("CardTitle")
      and 'android:gravity">center_vertical' in style_block("FoldRow")
      and 'android:gravity">center_vertical' in style_block("SettingRow"),
      "标题/折叠行/设置行垂直居中")
check(main_xml.count('android:paddingStart="26dp"') >= 6
      and 'android:paddingStart="28dp"' not in main_xml
      and main_xml.count('android:drawablePadding="6dp"') >= 10
      and 'android:drawablePadding="8dp"' not in main_xml,
      f"图标无边框收窄间距：标题图标间距 6、副题缩进 26 与标题文字左对齐共 {main_xml.count(chr(34).join(['android:paddingStart=','26dp','']))} 处")
check('android:gravity="center" android:drawablePadding="0dp"' in main_xml
      and 'android:letterSpacing="0.2"' in main_xml
      and 'android:scaleType="fitCenter"' in main_xml,
      "刷新钮图标正中/同步码视觉居中/热点二维码居中")
check("@drawable/icon_borderless" in main_xml
      and "R.drawable.icon_borderless" in main_kt
      and not (RES / "drawable/refresh_round.xml").exists()
      and not (RES / "drawable/method_cell_idle.xml").exists()
      and not (RES / "drawable/method_cell_selected.xml").exists()
      and "refresh_round" not in main_xml and "method_cell" not in main_xml,
      "图标无边框：刷新/⋯ 透明底直接展示，圆形框/宫格框 drawable 已删无残留")
check("#00000000" in (RES / "drawable/icon_borderless.xml").read_text(),
      "无边框图标平时透明、仅按下浅色反馈")
check(main_xml.count('android:layout_weight="1"') >= 8
      and 'android:id="@+id/pasteClipboardButton"' in main_xml,
      "发送三钮等宽、扫码两钮等分（对齐居中保持）")
check(main_kt.count("includeFontPadding = false") >= 5
      and "Gravity.CENTER_VERTICAL" in main_kt and "Gravity.CENTER" in main_kt
      and "setPadding(dp(26), 0, 0, 0)" in main_kt,
      "动态设备行居中对齐保持")

print(f"\n{'全部通过' if not fails else f'{len(fails)} 项不通过'}")
if "--render" not in sys.argv:
    sys.exit(1 if fails else 0)

# ---------- 四页预览渲染（393dp 等效宽 @2x，布局渲染非真机） ----------
S = 2; WDP = 393; W = WDP * S; PAD = 18
OUT = pathlib.Path("/tmp/twinlink-android-preview"); OUT.mkdir(parents=True, exist_ok=True)
INK, DIM, BLUE, GREEN, AMBER = (33,36,41),(115,120,127),(26,115,242),(41,184,97),(185,122,15)
def font(sp, bold=False): return ImageFont.truetype(FONTB if bold else FONT, int(sp*S))

class Page:
    def __init__(self, tab):
        self.img = Image.new("RGB", (W, 2400), (237,245,252))
        d = ImageDraw.Draw(self.img)
        for yy in range(2400):
            t = yy / 1600
            c = tuple(int(a+(b-a)*min(t,1)) for a,b in zip((237,245,252),(219,235,250)))
            d.line([(0,yy),(W,yy)], fill=c)
        self.d = ImageDraw.Draw(self.img, "RGBA")
        self.y = 12
        self.text("布局渲染，非真机截图 · 393dp 等效宽", 11, DIM, x=PAD); self.y += 10
        self.d.text((PAD*S, self.y*S), "TwinLink", font=font(32, True), fill=INK)
        tw = self.d.textlength("TwinLink", font=font(32, True)) / S
        self.d.text(((PAD+tw+8)*S, (self.y+16)*S), "双生", font=font(15, True), fill=DIM)
        self.y += 41
        self.text("当前电脑：MacBook Pro", 13, DIM, x=PAD, bold=True); self.y += 12
        nav = ["连接", "发送", "同步", "设置"]
        self.d.rounded_rectangle([PAD*S, self.y*S, (WDP-PAD)*S, (self.y+46)*S], 23*S, fill=(0,0,0,15))
        cell = (WDP-2*PAD-6-6)/4
        for i, name in enumerate(nav):
            x = PAD+3+i*(cell+2)
            if i == tab:
                self.d.rounded_rectangle([x*S, (self.y+3)*S, (x+cell)*S, (self.y+43)*S], 20*S, fill=(255,255,255,255))
            self.d.text(((x+cell/2)*S, (self.y+23)*S), name, font=font(13, i == tab),
                        fill=INK if i == tab else DIM, anchor="mm")
        self.y += 46+12
        # 同步状态条：已连接，无右侧钮
        self.d.rounded_rectangle([PAD*S, self.y*S, (WDP-PAD)*S, (self.y+52)*S], 16*S,
                                 fill=(255,255,255,140), outline=(255,255,255,191), width=S)
        self.d.rounded_rectangle([(PAD+12)*S, (self.y+8)*S, (WDP-PAD-12)*S, (self.y+44)*S], 18*S, fill=(0,0,0,10))
        cy = self.y+26
        self.d.ellipse([(PAD+22)*S, (cy-4)*S, (PAD+30)*S, (cy+4)*S], fill=GREEN)
        self.d.text(((WDP/2)*S, cy*S), "同步 已连接", font=font(12.5, True), fill=INK, anchor="mm")
        self.y += 52+12
        self.card_top = None
    def text(self, t, sp, color, x=None, bold=False, max_w=None, align="left"):
        x = PAD+14 if x is None else x
        max_w = max_w or (WDP-2*PAD-28)
        line = ""
        for ch in t:
            if self.d.textlength(line+ch, font=font(sp, bold))/S > max_w and line:
                self._line(line, sp, color, x, bold, align); line = ch
            else: line += ch
        if line: self._line(line, sp, color, x, bold, align)
    def _line(self, t, sp, color, x, bold, align):
        if align == "center":
            self.d.text(((WDP/2)*S, self.y*S), t, font=font(sp, bold), fill=color, anchor="ma")
        else:
            self.d.text((x*S, self.y*S), t, font=font(sp, bold), fill=color)
        self.y += sp*1.45
    def card(self):
        self.y += 12; self.card_top = self.y; self.y += 14
    def card_end(self):
        self.y += 14
        self.d.rounded_rectangle([PAD*S, self.card_top*S, (WDP-PAD)*S, self.y*S], 16*S,
                                 fill=(255,255,255,70), outline=(255,255,255,191), width=S)
        # 重绘内容在卡片之上不可行（已画），故卡片底用半透明叠加近似；标题等已在上层文字保留
    def title(self, t, sp=14.5):
        self.text(t, sp, INK, bold=True); self.y += 2
    def pill(self, label, x, w, primary=False, h=36):
        fill = BLUE if primary else (0,0,0,13)
        self.d.rounded_rectangle([x*S, self.y*S, (x+w)*S, (self.y+h)*S], h//2*S, fill=fill)
        self.d.text(((x+w/2)*S, (self.y+h/2)*S), label, font=font(12.5, True),
                    fill=(255,255,255) if primary else INK, anchor="mm")
    def fold_row(self, label):
        self.d.text(((PAD+14)*S, (self.y+20)*S), label, font=font(13), fill=INK, anchor="lm")
        self.d.text(((WDP-PAD-14)*S, (self.y+20)*S), "展开", font=font(11.5, True), fill=DIM, anchor="rm")
        self.y += 40
    def divider(self):
        self.d.line([(PAD+14)*S, self.y*S, (WDP-PAD-14)*S, self.y*S], fill=(220,230,241), width=S)
        self.y += 1
    def switch_row(self, label, hint, on=True):
        self.text(label, 13, INK); self.text(hint, 11.5, DIM)
        x = WDP-PAD-14-52; cy = self.y-28
        self.d.rounded_rectangle([x*S, (cy-14)*S, (x+52)*S, (cy+14)*S], 14*S,
                                 fill=GREEN if on else (0,0,0,40))
        self.d.ellipse([(x+(26 if on else 4))*S, (cy-11)*S, (x+(48 if on else 26))*S, (cy+11)*S],
                       fill=(255,255,255))
        self.y += 8
    def save(self, name):
        self.img.crop((0, 0, W, int((self.y+16)*S))).save(OUT/name)
        print("render", OUT/name)

# 连接页
p = Page(0)
p.text("投屏在电脑端发起，画面和应用在电脑窗口里操作", 11.5, DIM, align="center")
p.card(); p.title("当前电脑", 16); p.text("同一 Wi-Fi 自动找到电脑，点一行设为当前电脑", 11.5, DIM, x=PAD+40)
p.y += 8; row_y = p.y; p.text("MacBook Pro", 14, INK, bold=True); p.text("同步 ● 已连接", 11.5, (30,158,82), x=PAD+40)
p.d.text(((WDP-PAD-14-18)*S, (row_y+18)*S), "⋯", font=font(16, True), fill=DIM, anchor="mm"); p.y += 12; p.card_end()
p.card(); p.title("App 扫码"); p.text("扫电脑端 TwinLink 的配对二维码，扫完通知/剪贴板开始同步", 11.5, DIM, x=PAD+40)
p.y += 8; w = (WDP-2*PAD-28-6)/2
p.pill("从相册选图识别", PAD+14, w, h=40); p.pill("扫码连接电脑", PAD+14+w+6, w, primary=True, h=40); p.y += 48
p.divider(); p.fold_row("输入同步码")
p.text("投屏连不上？在电脑端选「手机原生扫码」或插 USB，细节在下方「其他连接方式」", 11.5, DIM)
p.card_end()
p.card(); p.fold_row("其他连接方式"); p.card_end()
p.card(); row_y = p.y; p.title("连接诊断"); p.text("连不上时查一遍卡在哪一步", 11.5, DIM, x=PAD+40)
inner = WDP-2*PAD-28; save_y = p.y; p.y = row_y + 4
p.pill("开始诊断", PAD+14+inner/2+4, inner/2-4); p.y = max(save_y, row_y + 44); p.card_end()
p.save("simple-android-connect.png")

# 发送页
p = Page(1)
p.card(); p.title("发送到电脑"); p.text("发送到「MacBook Pro」", 11.5, DIM, x=PAD+40)
p.y += 8
p.d.rounded_rectangle([(PAD+14)*S, p.y*S, (WDP-PAD-14)*S, (p.y+72)*S], 24*S, fill=(255,255,255,190))
p.d.text(((PAD+30)*S, (p.y+12)*S), "粘贴链接或文字，自动识别…", font=font(13), fill=DIM)
p.y += 82; w = (WDP-2*PAD-28-12)/3
for i, label in enumerate(["粘贴剪贴板", "发图片", "发文件"]):
    p.pill(label, PAD+14+i*(w+6), w)
p.y += 44; p.pill("发送", PAD+14, WDP-2*PAD-28, primary=True, h=40); p.y += 48
p.text("回执：MacBook Pro 已收到", 11.5, DIM); p.card_end()
p.card(); p.fold_row("文件与相册"); p.card_end()
p.save("simple-android-send.png")

# 同步页
p = Page(2)
p.card(); p.title("同步"); p.text("同步到「MacBook Pro」", 11.5, DIM, x=PAD+40); p.y += 6
p.switch_row("通知同步到电脑", "微信、验证码等通知出现在电脑上")
p.fold_row("通知范围"); p.divider()
p.switch_row("剪贴板双向同步", "手机和电脑复制的内容互通")
p.fold_row("剪贴板方向"); p.divider()
p.text("保活引导", 13, INK); p.text("通知授权已开 · 电池白名单已加", 11.5, (30,158,82))
p.d.text(((WDP-PAD-14)*S, (p.y-28)*S), "去设置 ›", font=font(11.5, True), fill=DIM, anchor="rm")
p.y += 8; p.card_end()
p.save("simple-android-sync.png")

# 设置页
p = Page(3)
p.card(); p.title("保活引导"); p.y += 4
for label, state in [("通知读取授权", "已授权"), ("开机自启动", "需手动确认"), ("电池白名单（忽略优化）", "已加入白名单")]:
    row_y = p.y; inner = WDP-2*PAD-28; p.text(label, 13, INK, max_w=inner/2-8); p.text(state, 11.5, DIM, max_w=inner/2-8)
    save_y = p.y; p.y = row_y + 2
    p.pill("去设置", PAD+14+inner/2+4, inner/2-4); p.y = max(save_y, row_y + 40)
    p.divider(); p.y += 6
p.card_end()
p.card(); p.title("热点直连"); p.text("无路由器时用：手机开热点，电脑连上后照常扫码连接", 11.5, DIM, x=PAD+40)
p.y += 8; p.pill("开启热点直连", PAD+14, WDP-2*PAD-28, primary=True, h=40); p.y += 48
p.pill("手动开热点", PAD+14, WDP-2*PAD-28); p.y += 44; p.card_end()
p.card(); p.fold_row("代理 / VPN 诊断"); p.card_end()
p.card(); p.fold_row("高级"); p.card_end()
p.save("simple-android-settings.png")
sys.exit(1 if fails else 0)
