# Windows / Mac UI 一致性核对（2026-12-31）

核对方式：Mac 逐页截图（docs/screenshots/macos-batch4-*.jpg、
macos-batch5-connection.png）+ Windows 真机 UIA 树/截图逐页
（连接/投屏/发送/同步/设置）+ 两端源码卡片清单。
令牌统一见 docs/design-tokens.md。

## 已一致

- 五类导航顺序与文案：连接 / 投屏 / 发送 / 同步 / 设置，胶囊轨道黑 6%、
  选中白胶囊。安卓四格（无投屏，手机端不发起投屏）。
- 双通道状态条：投屏● 同步● + 断开/重新连接，缺哪个点哪个补。
- 连接页：扫描手机主入口 + 手动 IP 折叠 + 装手机 App（可选）+
  连接方式五宫格（原生扫码/App 扫码/输入投屏码/USB/热点，每格标通道）
  + 连接诊断（含 TUN 规则复制）。
- 投屏页：投屏主按钮 + 画质/熄屏/常亮/录屏 + 打开手机应用 + 高级控制；
  投屏一体控制条底栏三键只图标 + 侧边工具。
- 发送页：统一发送框 + 粘贴发送/发图片/发文件 + 文件管理/相册。
- 同步页：通知+剪贴板总开关 + 同步细项（方向/模式/白名单/验证码放行）。
- 设置页：新手引导重看 + Agent 入口 + 代理 + 工具路径 + 运行记录。
- 视觉：浅蓝绿三段渐变背景、白 62% 磨玻璃卡、16 圆角、胶囊按钮、
  滚动条四端隐藏保留滚动。

## 本轮修齐的差异

1. Mac 大标题旧名「手机助手」→「TwinLink 双生」，窗口标题同步。
2. Windows/网页状态条在导航上方 → 移到导航下方，与 Mac 顺序一致；
   状态条底改卡片令牌（白 62% + #C9D9EC 边）。
3. Windows/网页卡片标题对齐 Mac：「其他连接方式」→「连接方式」、
   「手机 App（可选）」→「装手机 App（可选）」、
   「我的设备」→「设备列表」。
4. Windows/网页颜色令牌偏离 Mac/Android（ink/muted/accent/green/danger/
   card/border/chip/背景渐变/应用色板）→ 全部对齐统一令牌；
   大标题字号 26→30。

## 仍有差异（平台形态，非令牌）

- ~~Mac 合并卡 vs Win 两卡、Mac 状态胶囊 vs Win 设备名电量~~
  2026-12-31 已按 Mac 标准拉齐（规范 docs/mac-ui-standard.md，
  截图 docs/screenshots/mac-standard-*.png）：Win/网页合并为
  「扫描手机 · 设备列表」一张卡、状态条改双通道胶囊、设备名移标题下、
  窗宽对齐 Mac 460、同步码进入/跳转 App 扫码区自动刷新新码。
- 安卓标题 30sp、桌面 30–32；安卓导航带图标，桌面纯文字胶囊。
- Mac 本轮已构建装机（/Applications/手机助手.app 新二进制，含录屏分流）
  并出预览截图 ui-unified-mac-connection/settings.png；网页截图
  ui-unified-web-connection.png（新档案有三步引导弹窗遮挡中段）。
  安卓手机离线 + 本机无 Android 工具链：只做 layout-check 全过 +
  布局渲染图 android-v8-*.png，APK 重打与真机截图待手机在线。
