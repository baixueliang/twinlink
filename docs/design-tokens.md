# TwinLink 四端统一设计令牌（老板 2026-12-31 定）

四端 UI 一致：同一套令牌，平台只换实现方式（SwiftUI / CSS 变量 / Android 资源），
不换值。改令牌先改本文，再四端同步。

## 颜色

| 令牌 | 值 | 用途 |
|---|---|---|
| ink | `#212429` | 主文字 |
| muted / subInk | `#73787F` | 次级文字、未选中导航 |
| accent（蓝） | `#1A73F2` | 主按钮、链接、选中强调 |
| green | `#29B861` | 成功/在线/绿色主按钮底 |
| green-text | `#1E9E52` | 白底上的绿色文字（对比度） |
| danger / red | `#E0423D` | 危险、断开、错误 |
| amber | `#B97A0F` | 警告文字 |
| orange | `#F29E26` | 次级强调（应用色板等） |
| purple | `#8C66F2` | Agent 等次级强调 |
| pink | `#EB5973` | 次级强调 |
| teal | `#1AA6B3` | 次级强调 |
| card | 白 62% `rgba(255,255,255,0.62)` | 磨玻璃卡底 |
| card-border | `#C9D9EC` | 卡片细边 |
| chip / nav-track | 黑 6% `rgba(0,0,0,0.06)` | 胶囊导航轨道、芯片底 |
| bg-1 / bg-2 / bg-3 | `#EDF5FC` → `#DBEBFA` → `#E6F2F0` | 背景三段渐变（左上→右下） |

各端落点：Mac `PhoneLink.swift` ink/subInk/accentBlue/accentGreen/accentRed；
Android `themes.xml` + `MainActivity` COLOR_* + drawable；
Windows/网页 `styles.css` `:root` CSS 变量（变量名与上表对应）。

## 形状与间距

- 卡片圆角 16，卡内元素/输入框圆角 14，按钮与导航胶囊 999。
- 卡片内边距 14（桌面）/ 18（安卓 GlassCard），卡间距 12。
- 页面左右边距：桌面 16–18，安卓 20；内容宽桌面约 420–424 竖窗。
- 设备行按钮网格：单格宽 74、高 28、列距 6，跨两格 154（四端统一）。

## 字号

- 大标题：Mac 32 / 安卓 30 / Windows·网页 30，粗体；副标题「双生」15 半粗 muted。
- 导航：13–14，选中半粗 ink + 白胶囊，未选中 muted。
- 卡片标题 14.5–15 半粗；正文 13–14；提示 12.5 muted，行高约 1.55。
- 胶囊按钮文字 12.5 半粗（桌面）。

## 导航与页面（桌面三端一致，安卓四格）

连接 / 投屏 / 发送 / 同步 / 设置（安卓无投屏页：连接 / 发送 / 同步 / 设置，
投屏在电脑端发起）。顶部常驻双通道状态条：投屏● 同步●，缺哪个点哪个补。

## 滚动条

横竖滚动条四端全部隐藏，但保留滚动功能（滚轮/触控板/触摸拖动照常）：
CSS `scrollbar-width:none` + `::-webkit-scrollbar{display:none}`；
SwiftUI `ScrollView(showsIndicators:false)`；
Android `android:scrollbars="none"` / `isVerticalScrollBarEnabled=false`。
