# TwinLink 四端语义图标映射（Iconoir 为主，Lucide 补位）

2026-12-31 老板定：Mac 不再独用 SF Symbols，四端（Mac / Windows /
网页 / 安卓）共用同一套**语义名**。主选 **Iconoir**（MIT，官方
`iconoir-icons/iconoir`，24 网格 1.5px 细描边，比 Lucide 默认 2px
更接近 SF 精细感）；Iconoir 缺失的语义才用 **Lucide**（ISC，官方
`lucide-icons/lucide`）补位，描边统一压到 **1.5** 与 Iconoir 对齐。
许可证全文：`docs/LICENSE-iconoir.txt`（MIT）、
`docs/LICENSE-lucide.txt`（ISC + Feather 衍生图标 MIT 说明）。

## 渲染约定（四端一致）

- viewBox `0 0 24 24`，描边宽 1.5（按显示尺寸等比缩放：
  `lineWidth = 1.5 × size/24`），`stroke-linecap/linejoin = round`，
  `fill = none`，颜色 = 调用处前景色（currentColor 语义）。
- 尺寸/位置以 Mac 标准为准（`docs/mac-module-spec.md`）：图标显示
  尺寸 = 原 SF Symbol 字号，frame/间距不变；其他端同语义同尺寸层级。
- Mac 实现：`macos/Sources/AppIcon.swift` 内嵌官方 SVG 元素数据，
  SwiftUI 用 `AppIcon(name:size:color:)`，MirrorWindow 控制条
  （AppKit NSButton）用 `appIconNSImage(_:size:color:)`。
  PureLogic 只存语义名（`mirrorSideIcons`、`mirrorBarKeyActions`、
  `onboardingSteps`），不存平台图形名。
- Win/Web/安卓接入时按本表语义名取同源 SVG（Iconoir regular /
  Lucide），不要再各自找近似图标；新增语义先加本表再落四端。

## 映射表

| 语义名 | 来源 | 源图标名 | 用途（Mac 现状） |
|---|---|---|---|
| connect | Iconoir | antenna-signal | 连接/扫描手机、未连投屏主钮、引导第 1 步 |
| wifi | Iconoir | wifi | Wi-Fi 通道（预留） |
| mirror | Lucide | monitor-smartphone | 投屏/开始投屏、引导第 2 步（Iconoir 无电脑+手机组合图） |
| send | Iconoir | send-diagonal | 发送页标题、引导第 3 步 |
| sync | Iconoir | refresh-double | 同步总开关/细项标题 |
| settings | Iconoir | control-slider | 投屏设置钮、画质与屏幕标题 |
| scan | Iconoir | scanning | 手机原生扫码、配对失效/补同步提示行 |
| qr | Iconoir | qr-code | App 扫码方式与同步码卡标题 |
| code | Iconoir | hashtag | 输入投屏码方式 |
| usb | Iconoir | usb | USB 插线方式 |
| hotspot | Iconoir | wifi | 热点直连方式 |
| phone | Iconoir | smartphone-device | 设备行、投屏页设备卡 |
| bell | Iconoir | bell | 找手机 |
| camera | Iconoir | camera | 截图（常用钮/侧栏/控制条） |
| refresh | Iconoir | refresh | 刷新/重新扫描/重新连接 |
| chevron-right | Iconoir | nav-arrow-right | 提示行右箭头 |
| chevron-up | Iconoir | nav-arrow-up | 控制条折叠细栏展开 |
| chevron-down | Iconoir | nav-arrow-down | 控制条折叠钮 |
| check | Iconoir | check-circle | 成功/已选/诊断通过/代理已开 |
| x | Iconoir | xmark-circle | 诊断失败、全部断开、停投屏 |
| folder | Iconoir | folder | 文件列表文件夹 |
| file | Iconoir | page | 文件列表文件 |
| image | Iconoir | media-image | 相册无缩略图占位 |
| clipboard | Iconoir | paste-clipboard | 粘贴发送（侧栏/控制条） |
| book-open | Iconoir | open-book | 重新看引导 |
| globe | Iconoir | globe | 代理/网络（预留） |
| shield | Iconoir | shield | 安全/权限（预留） |
| network | Iconoir | network | 代理卡标题 |
| sparkles | Iconoir | sparks | Agent 卡标题 |
| wrench | Iconoir | wrench | 高级卡标题 |
| stethoscope | Lucide | stethoscope | 连接诊断（Iconoir 无听诊器） |
| power | Lucide | power | 电源键（Iconoir 无电源符号，switch-on 是开关态不用） |
| volume-2 | Iconoir | sound-high | 音量+ |
| volume-1 | Iconoir | sound-low | 音量− |
| download | Iconoir | download | 拖放区、取文件到本机、装手机 App |
| trash | Iconoir | trash | 删除（预留，删除钮现为文字钮） |
| pencil | Iconoir | edit-pencil | 文件重命名 |
| clock | Iconoir | clock | 发送回执暂存中 |
| info | Iconoir | info-circle | 代理提示 |
| minus-circle | Iconoir | minus-circle | 删除代理绕过规则 |
| copy | Iconoir | copy | 复制给 Agent 的一句话 |
| alert | Iconoir | warning-circle | 回执失败、Toast 失败、绕过未含局域网段 |
| circle | Iconoir | circle | 未选中/未开启状态圈 |
| play | Iconoir | play | 相册视频占位 |
| maximize | Iconoir | expand | 全屏（侧栏/控制条） |
| home | Iconoir | home | 底部导航主页键 |
| menu | Iconoir | menu | 底部导航多任务键 |
| undo | Iconoir | undo | 底部导航返回键 |
| help | Iconoir | help-circle | 未知语义名回退 |
| record | Lucide | circle-dot | 录屏（Iconoir 无录制点） |
| stop | Lucide | square | 停止投屏主钮（Iconoir 无停止方块） |
| stop-circle | Lucide | circle-stop | 停录屏（侧栏/控制条录制中） |

注：底部导航三键在 TwinLinkPlus 一体控制条里仍是字形
「≡ 多任务 / ⌂ 主页 / ↩ 返回」（手机导航样式，Mac 标准不变）；
menu/home/undo 语义供 MirrorWindow 自建窗口底栏与四端对齐使用。
