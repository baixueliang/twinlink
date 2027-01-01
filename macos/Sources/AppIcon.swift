import SwiftUI
import AppKit

// MARK: - 四端共用语义图标（Iconoir 为主，缺失才 Lucide 补位）
//
// 老板 2026-12-31 定：Mac 不再独用 SF Symbols，改与 Win/Web/安卓共用
// 同一套语义名（connect/mirror/send/sync/settings/scan/qr/code/usb/
// hotspot/phone/...，全表见 docs/icon-mapping.md）。主选 Iconoir
// （MIT，官方 iconoir-icons/iconoir，24 网格 1.5px 细描边，比 Lucide
// 默认 2px 更接近 SF 精细感）；Iconoir 缺失的 mirror/stethoscope/
// power/record/stop/stop-circle 用 Lucide（ISC，官方
// lucide-icons/lucide）补位，描边统一压到 1.5 与 Iconoir 对齐。
// 图形数据为官方 SVG 的 path/circle/rect 元素原样内嵌（24 viewBox、
// round cap/join），许可证全文见 docs/LICENSE-iconoir.txt 与
// docs/LICENSE-lucide.txt。尺寸/位置沿用原 SF Symbol 的字号与 frame，
// 不改 Mac 标准布局；调用方传 size（原字号）与 color（原前景色）。

/// 语义名 -> SVG 元素串（"path:<d>" / "circle:cx,cy,r" /
/// "rect:x,y,w,h,rx" / "line:x1,y1,x2,y2" / "polyline:<points>"）。
let appIconElements: [String: [String]] = [
        "connect": ["path:M17.5 8C17.5 8 19 9.5 19 12C19 14.5 17.5 16 17.5 16", "path:M20.5 5C20.5 5 23 7.5 23 12C23 16.5 20.5 19 20.5 19", "path:M6.5 8C6.5 8 5 9.5 5 12C5 14.5 6.5 16 6.5 16", "path:M3.5 5C3.5 5 1 7.5 1 12C1 16.5 3.5 19 3.5 19", "path:M12 13C12.5523 13 13 12.5523 13 12C13 11.4477 12.5523 11 12 11C11.4477 11 11 11.4477 11 12C11 12.5523 11.4477 13 12 13Z"],  // iconoir antenna-signal
        "wifi": ["path:M12 19.51L12.01 19.4989", "path:M2 8C8 3.5 16 3.5 22 8", "path:M5 12C9 9 15 9 19 12", "path:M8.5 15.5C10.7504 14.1 13.2498 14.0996 15.5001 15.5"],  // iconoir wifi
        "mirror": ["path:M10 14v4", "path:M18 5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h7", "path:M7 18h4", "rect:15,9,7,12,2"],  // lucide monitor-smartphone
        "send": ["path:M22.1525 3.55321L11.1772 21.0044L9.50686 12.4078L2.00002 7.89795L22.1525 3.55321Z", "path:M9.45557 12.4436L22.1524 3.55321"],  // iconoir send-diagonal
        "sync": ["path:M21.1679 8C19.6247 4.46819 16.1006 2 11.9999 2C6.81459 2 2.55104 5.94668 2.04932 11", "path:M17 8H21.4C21.7314 8 22 7.73137 22 7.4V3", "path:M2.88146 16C4.42458 19.5318 7.94874 22 12.0494 22C17.2347 22 21.4983 18.0533 22 13", "path:M7.04932 16H2.64932C2.31795 16 2.04932 16.2686 2.04932 16.6V21"],  // iconoir refresh-double
        "settings": ["path:M6.75469 17.2828L5.32612 7.28284C5.154 6.07798 6.08892 5 7.30602 5H10.694C11.9111 5 12.846 6.07797 12.6739 7.28284L11.2453 17.2828C11.1046 18.2681 10.2607 19 9.26541 19H8.73459C7.73929 19 6.89545 18.2681 6.75469 17.2828Z", "path:M2 12L6 12M22 12L12 12"],  // iconoir control-slider
        "scan": ["path:M6 3H3V6", "path:M2 12H12L22 12", "path:M9 19V17V15", "path:M12 16V15.5V15", "path:M15 17V16V15", "path:M12 21V19.5V18", "path:M18 3H21V6", "path:M6 21H3V18", "path:M18 21H21V18"],  // iconoir scanning
        "qr": ["path:M15 12L15 15", "path:M12 3V6", "path:M18 12L18 15", "path:M12 18L21 18", "path:M18 21H21", "path:M6 12H9", "path:M6 6.01111L6.01 6", "path:M12 12.0111L12.01 12", "path:M3 12.0111L3.01 12", "path:M12 9.01111L12.01 9", "path:M12 15.0111L12.01 15", "path:M15 21.0111L15.01 21", "path:M12 21.0111L12.01 21", "path:M21 12.0111L21.01 12", "path:M21 15.0111L21.01 15", "path:M18 6.01111L18.01 6", "path:M9 3.6V8.4C9 8.73137 8.73137 9 8.4 9H3.6C3.26863 9 3 8.73137 3 8.4V3.6C3 3.26863 3.26863 3 3.6 3H8.4C8.73137 3 9 3.26863 9 3.6Z", "path:M21 3.6V8.4C21 8.73137 20.7314 9 20.4 9H15.6C15.2686 9 15 8.73137 15 8.4V3.6C15 3.26863 15.2686 3 15.6 3H20.4C20.7314 3 21 3.26863 21 3.6Z", "path:M6 18.0111L6.01 18", "path:M9 15.6V20.4C9 20.7314 8.73137 21 8.4 21H3.6C3.26863 21 3 20.7314 3 20.4V15.6C3 15.2686 3.26863 15 3.6 15H8.4C8.73137 15 9 15.2686 9 15.6Z"],  // iconoir qr-code
        "code": ["path:M10 3L6 21", "path:M20.5 16H2.5", "path:M22 7H4", "path:M18 3L14 21"],  // iconoir hashtag
        "usb": ["path:M12.5 2V17", "path:M12.5 14L18 12V8.5", "path:M12.5 16L7 14.5V11.5", "path:M12.5 22C13.8807 22 15 20.8807 15 19.5C15 18.1193 13.8807 17 12.5 17C11.1193 17 10 18.1193 10 19.5C10 20.8807 11.1193 22 12.5 22Z", "path:M16.5 5.5V8.5H19.5V5.5H16.5Z", "path:M10.5 4L12.5 2L14.5 4", "path:M7 11C8.10457 11 9 10.1046 9 9C9 7.89543 8.10457 7 7 7C5.89543 7 5 7.89543 5 9C5 10.1046 5.89543 11 7 11Z"],  // iconoir usb
        "hotspot": ["path:M12 19.51L12.01 19.4989", "path:M2 8C8 3.5 16 3.5 22 8", "path:M5 12C9 9 15 9 19 12", "path:M8.5 15.5C10.7504 14.1 13.2498 14.0996 15.5001 15.5"],  // iconoir wifi
        "phone": ["path:M12 16.01L12.01 15.9989", "path:M7 19.4V4.6C7 4.26863 7.26863 4 7.6 4H16.4C16.7314 4 17 4.26863 17 4.6V19.4C17 19.7314 16.7314 20 16.4 20H7.6C7.26863 20 7 19.7314 7 19.4Z"],  // iconoir smartphone-device
        "bell": ["path:M18 8.4C18 6.70261 17.3679 5.07475 16.2426 3.87452C15.1174 2.67428 13.5913 2 12 2C10.4087 2 8.88258 2.67428 7.75736 3.87452C6.63214 5.07475 6 6.70261 6 8.4C6 15.8667 3 18 3 18H21C21 18 18 15.8667 18 8.4Z", "path:M13.73 21C13.5542 21.3031 13.3019 21.5547 12.9982 21.7295C12.6946 21.9044 12.3504 21.9965 12 21.9965C11.6496 21.9965 11.3054 21.9044 11.0018 21.7295C10.6982 21.5547 10.4458 21.3031 10.27 21"],  // iconoir bell
        "camera": ["path:M2 19V9C2 7.89543 2.89543 7 4 7H4.5C5.12951 7 5.72229 6.70361 6.1 6.2L8.32 3.24C8.43331 3.08892 8.61115 3 8.8 3H15.2C15.3889 3 15.5667 3.08892 15.68 3.24L17.9 6.2C18.2777 6.70361 18.8705 7 19.5 7H20C21.1046 7 22 7.89543 22 9V19C22 20.1046 21.1046 21 20 21H4C2.89543 21 2 20.1046 2 19Z", "path:M12 17C14.2091 17 16 15.2091 16 13C16 10.7909 14.2091 9 12 9C9.79086 9 8 10.7909 8 13C8 15.2091 9.79086 17 12 17Z"],  // iconoir camera
        "refresh": ["path:M21.8883 13.5C21.1645 18.3113 17.013 22 12 22C6.47715 22 2 17.5228 2 12C2 6.47715 6.47715 2 12 2C16.1006 2 19.6248 4.46819 21.1679 8", "path:M17 8H21.4C21.7314 8 22 7.73137 22 7.4V3"],  // iconoir refresh
        "chevron-right": ["path:M9 6L15 12L9 18"],  // iconoir nav-arrow-right
        "chevron-up": ["path:M6 15L12 9L18 15"],  // iconoir nav-arrow-up
        "chevron-down": ["path:M6 9L12 15L18 9"],  // iconoir nav-arrow-down
        "check": ["path:M7 12.5L10 15.5L17 8.5", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir check-circle
        "x": ["path:M9.17218 14.8284L12.0006 12M14.829 9.17157L12.0006 12M12.0006 12L9.17218 9.17157M12.0006 12L14.829 14.8284", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir xmark-circle
        "folder": ["path:M2 11V4.6C2 4.26863 2.26863 4 2.6 4H8.77805C8.92127 4 9.05977 4.05124 9.16852 4.14445L12.3315 6.85555C12.4402 6.94876 12.5787 7 12.722 7H21.4C21.7314 7 22 7.26863 22 7.6V11M2 11V19.4C2 19.7314 2.26863 20 2.6 20H21.4C21.7314 20 22 19.7314 22 19.4V11M2 11H22"],  // iconoir folder
        "file": ["path:M4 21.4V2.6C4 2.26863 4.26863 2 4.6 2H16.2515C16.4106 2 16.5632 2.06321 16.6757 2.17574L19.8243 5.32426C19.9368 5.43679 20 5.5894 20 5.74853V21.4C20 21.7314 19.7314 22 19.4 22H4.6C4.26863 22 4 21.7314 4 21.4Z", "path:M8 10L16 10", "path:M8 18L16 18", "path:M8 14L12 14", "path:M16 2V5.4C16 5.73137 16.2686 6 16.6 6H20"],  // iconoir page
        "image": ["path:M21 3.6V20.4C21 20.7314 20.7314 21 20.4 21H3.6C3.26863 21 3 20.7314 3 20.4V3.6C3 3.26863 3.26863 3 3.6 3H20.4C20.7314 3 21 3.26863 21 3.6Z", "path:M3 16L10 13L21 18", "path:M16 10C14.8954 10 14 9.10457 14 8C14 6.89543 14.8954 6 16 6C17.1046 6 18 6.89543 18 8C18 9.10457 17.1046 10 16 10Z"],  // iconoir media-image
        "clipboard": ["path:M8.5 4H6C4.89543 4 4 4.89543 4 6V20C4 21.1046 4.89543 22 6 22H18C19.1046 22 20 21.1046 20 20V6C20 4.89543 19.1046 4 18 4H15.5", "path:M8 6.4V4.5C8 4.22386 8.22386 4 8.5 4C8.77614 4 9.00422 3.77604 9.05152 3.50398C9.19968 2.65171 9.77399 1 12 1C14.226 1 14.8003 2.65171 14.9485 3.50398C14.9958 3.77604 15.2239 4 15.5 4C15.7761 4 16 4.22386 16 4.5V6.4C16 6.73137 15.7314 7 15.4 7H8.6C8.26863 7 8 6.73137 8 6.4Z"],  // iconoir paste-clipboard
        "book-open": ["path:M12 21V7C12 5.89543 12.8954 5 14 5H21.4C21.7314 5 22 5.26863 22 5.6V18.7143", "path:M12 21V7C12 5.89543 11.1046 5 10 5H2.6C2.26863 5 2 5.26863 2 5.6V18.7143", "path:M14 19L22 19", "path:M10 19L2 19", "path:M12 21C12 19.8954 12.8954 19 14 19", "path:M12 21C12 19.8954 11.1046 19 10 19"],  // iconoir open-book
        "globe": ["path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z", "path:M2.5 12.5L8 14.5L7 18L8 21", "path:M17 20.5L16.5 18L14 17V13.5L17 12.5L21.5 13", "path:M19 5.5L18.5 7L15 7.5V10.5L17.5 9.5H19.5L21.5 10.5", "path:M2.5 10.5L5 8.5L7.5 8L9.5 5L8.5 3"],  // iconoir globe
        "shield": ["path:M5 18L3.13036 4.91253C3.05646 4.39524 3.39389 3.91247 3.90398 3.79912L11.5661 2.09641C11.8519 2.03291 12.1481 2.03291 12.4339 2.09641L20.096 3.79912C20.6061 3.91247 20.9435 4.39524 20.8696 4.91252L19 18C18.9293 18.495 18.5 21.5 12 21.5C5.5 21.5 5.07071 18.495 5 18Z"],  // iconoir shield
        "network": ["rect:3,2,7,5,0.6", "rect:8.5,17,7,5,0.6", "rect:14,2,7,5,0.6", "path:M6.5 7V10.5C6.5 11.6046 7.39543 12.5 8.5 12.5H15.5C16.6046 12.5 17.5 11.6046 17.5 10.5V7", "path:M12 12.5V17"],  // iconoir network
        "sparkles": ["path:M8 15C12.8747 15 15 12.949 15 8C15 12.949 17.1104 15 22 15C17.1104 15 15 17.1104 15 22C15 17.1104 12.8747 15 8 15Z", "path:M2 6.5C5.13376 6.5 6.5 5.18153 6.5 2C6.5 5.18153 7.85669 6.5 11 6.5C7.85669 6.5 6.5 7.85669 6.5 11C6.5 7.85669 5.13376 6.5 2 6.5Z"],  // iconoir sparks
        "wrench": ["path:M10.0503 10.6066L2.97923 17.6777C2.19818 18.4587 2.19818 19.725 2.97923 20.5061V20.5061C3.76027 21.2871 5.0266 21.2871 5.80765 20.5061L12.8787 13.435", "path:M10.0502 10.6066C9.20638 8.45358 9.37134 5.6286 11.1109 3.88909C12.8504 2.14957 16.0606 1.76777 17.8284 2.82843L14.7877 5.8691L14.5051 8.98014L17.6161 8.69753L20.6568 5.65685C21.7175 7.42462 21.3357 10.6349 19.5961 12.3744C17.8566 14.1139 15.0316 14.2789 12.8786 13.435"],  // iconoir wrench
        "stethoscope": ["path:M11 2v2", "path:M5 2v2", "path:M5 3H4a2 2 0 0 0-2 2v4a6 6 0 0 0 12 0V5a2 2 0 0 0-2-2h-1", "path:M8 15a6 6 0 0 0 12 0v-3", "circle:20,10,2"],  // lucide stethoscope
        "power": ["path:M12 2v10", "path:M18.4 6.6a9 9 0 1 1-12.77.04"],  // lucide power
        "volume-2": ["path:M1 13.8571V10.1429C1 9.03829 1.89543 8.14286 3 8.14286H5.9C6.09569 8.14286 6.28708 8.08544 6.45046 7.97772L12.4495 4.02228C13.1144 3.5839 14 4.06075 14 4.85714V19.1429C14 19.9392 13.1144 20.4161 12.4495 19.9777L6.45046 16.0223C6.28708 15.9146 6.09569 15.8571 5.9 15.8571H3C1.89543 15.8571 1 14.9617 1 13.8571Z", "path:M17.5 7.5C17.5 7.5 19 9 19 11.5C19 14 17.5 15.5 17.5 15.5", "path:M20.5 4.5C20.5 4.5 23 7 23 11.5C23 16 20.5 18.5 20.5 18.5"],  // iconoir sound-high
        "volume-1": ["path:M19.5 7.5C19.5 7.5 21 9 21 11.5C21 14 19.5 15.5 19.5 15.5", "path:M2 13.8571V10.1429C2 9.03829 2.89543 8.14286 4 8.14286H6.9C7.09569 8.14286 7.28708 8.08544 7.45046 7.97772L13.4495 4.02228C14.1144 3.5839 15 4.06075 15 4.85714V19.1429C15 19.9392 14.1144 20.4161 13.4495 19.9777L7.45046 16.0223C7.28708 15.9146 7.09569 15.8571 6.9 15.8571H4C2.89543 15.8571 2 14.9617 2 13.8571Z"],  // iconoir sound-low
        "volume-x": ["path:M11 5 6 9H2v6h4l5 4V5Z", "path:M22 9l-6 6", "path:M16 9l6 6"],  // lucide volume-x
        "download": ["path:M6 20L18 20", "path:M12 4V16M12 16L15.5 12.5M12 16L8.5 12.5"],  // iconoir download
        "trash": ["path:M20 9L18.005 20.3463C17.8369 21.3026 17.0062 22 16.0353 22H7.96474C6.99379 22 6.1631 21.3026 5.99496 20.3463L4 9", "path:M21 6L15.375 6M3 6L8.625 6M8.625 6V4C8.625 2.89543 9.52043 2 10.625 2H13.375C14.4796 2 15.375 2.89543 15.375 4V6M8.625 6L15.375 6"],  // iconoir trash
        "pencil": ["path:M14.3632 5.65156L15.8431 4.17157C16.6242 3.39052 17.8905 3.39052 18.6716 4.17157L20.0858 5.58579C20.8668 6.36683 20.8668 7.63316 20.0858 8.41421L18.6058 9.8942M14.3632 5.65156L4.74749 15.2672C4.41542 15.5993 4.21079 16.0376 4.16947 16.5054L3.92738 19.2459C3.87261 19.8659 4.39148 20.3848 5.0115 20.33L7.75191 20.0879C8.21972 20.0466 8.65806 19.8419 8.99013 19.5099L18.6058 9.8942M14.3632 5.65156L18.6058 9.8942"],  // iconoir edit-pencil
        "clock": ["path:M12 6L12 12L18 12", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir clock
        "info": ["path:M12 11.5V16.5", "path:M12 7.51L12.01 7.49889", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir info-circle
        "minus-circle": ["path:M8 12H16", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir minus-circle
        "copy": ["path:M19.4 20H9.6C9.26863 20 9 19.7314 9 19.4V9.6C9 9.26863 9.26863 9 9.6 9H19.4C19.7314 9 20 9.26863 20 9.6V19.4C20 19.7314 19.7314 20 19.4 20Z", "path:M15 9V4.6C15 4.26863 14.7314 4 14.4 4H4.6C4.26863 4 4 4.26863 4 4.6V14.4C4 14.7314 4.26863 15 4.6 15H9"],  // iconoir copy
        "alert": ["path:M12 7L12 13", "path:M12 17.01L12.01 16.9989", "path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir warning-circle
        "circle": ["path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z"],  // iconoir circle
        "play": ["path:M6.90588 4.53682C6.50592 4.2998 6 4.58808 6 5.05299V18.947C6 19.4119 6.50592 19.7002 6.90588 19.4632L18.629 12.5162C19.0211 12.2838 19.0211 11.7162 18.629 11.4838L6.90588 4.53682Z"],  // iconoir play
        "maximize": ["path:M9 9L4 4M4 4V8M4 4H8", "path:M15 9L20 4M20 4V8M20 4H16", "path:M9 15L4 20M4 20V16M4 20H8", "path:M15 15L20 20M20 20V16M20 20H16"],  // iconoir expand
        "home": ["path:M2 8L11.7317 3.13416C11.9006 3.04971 12.0994 3.0497 12.2683 3.13416L22 8", "path:M20 11V19C20 20.1046 19.1046 21 18 21H6C4.89543 21 4 20.1046 4 19V11"],  // iconoir home
        "menu": ["path:M3 5H21", "path:M3 12H21", "path:M3 19H21"],  // iconoir menu
        "undo": ["path:M4.5 8C8.5 8 11 8 15 8C15 8 15 8 15 8C15 8 20 8 20 12.7059C20 18 15 18 15 18C11.5714 18 9.71429 18 6.28571 18", "path:M7.5 11.5C6.13317 10.1332 5.36683 9.36683 4 8C5.36683 6.63317 6.13317 5.86683 7.5 4.5"],  // iconoir undo
        "help": ["path:M12 22C17.5228 22 22 17.5228 22 12C22 6.47715 17.5228 2 12 2C6.47715 2 2 6.47715 2 12C2 17.5228 6.47715 22 12 22Z", "path:M9 9C9 5.49997 14.5 5.5 14.5 9C14.5 11.5 12 10.9999 12 13.9999", "path:M12 18.01L12.01 17.9989"],  // iconoir help-circle
        "record": ["circle:12,12,1", "circle:12,12,10"],  // lucide circle-dot
        "stop": ["rect:3,3,18,18,2"],  // lucide square
        "grid": ["rect:3,3,7,7,1.5", "rect:14,3,7,7,1.5", "rect:3,14,7,7,1.5", "rect:14,14,7,7,1.5"],  // iconoir view-grid
        "stop-circle": ["circle:12,12,10", "rect:9,9,6,6,1"],  // lucide circle-stop
]

/// 图标描边宽（24 网格坐标系）：Iconoir 原生 1.5，Lucide 补位同值。
let appIconStrokeWidth: CGFloat = 1.5

/// 一条子路径：折线点列（曲线/圆弧已采样）+ 是否闭合。
struct AppIconSubpath {
    var points: [CGPoint]
    var closed: Bool
}

/// 把语义图标解析成 24×24 坐标系子路径；未知语义名回退 help。
func appIconSubpaths(_ name: String) -> [AppIconSubpath] {
    let elements = appIconElements[name] ?? appIconElements["help"] ?? []
    var result: [AppIconSubpath] = []
    for element in elements {
        if element.hasPrefix("path:") {
            result += parseSVGPath(String(element.dropFirst(5)))
        } else if element.hasPrefix("circle:") {
            let v = element.dropFirst(7).split(separator: ",")
                .map { CGFloat(Double($0) ?? 0) }
            if v.count == 3 {
                result.append(ellipseSubpath(cx: v[0], cy: v[1],
                                             rx: v[2], ry: v[2]))
            }
        } else if element.hasPrefix("rect:") {
            let v = element.dropFirst(5).split(separator: ",")
                .map { CGFloat(Double($0) ?? 0) }
            if v.count == 5 {
                result.append(roundedRectSubpath(x: v[0], y: v[1],
                                                 w: v[2], h: v[3], r: v[4]))
            }
        } else if element.hasPrefix("line:") {
            let v = element.dropFirst(5).split(separator: ",")
                .map { CGFloat(Double($0) ?? 0) }
            if v.count == 4 {
                result.append(AppIconSubpath(
                    points: [CGPoint(x: v[0], y: v[1]),
                             CGPoint(x: v[2], y: v[3])], closed: false))
            }
        } else if element.hasPrefix("polyline:")
                    || element.hasPrefix("polygon:") {
            let closed = element.hasPrefix("polygon:")
            let body = element.dropFirst(closed ? 8 : 9)
            let nums = body.split(whereSeparator: { $0 == " " || $0 == "," })
                .map { CGFloat(Double($0) ?? 0) }
            var pts: [CGPoint] = []
            var i = 0
            while i + 1 < nums.count {
                pts.append(CGPoint(x: nums[i], y: nums[i + 1])); i += 2
            }
            if pts.count > 1 {
                result.append(AppIconSubpath(points: pts, closed: closed))
            }
        }
    }
    return result
}

func ellipseSubpath(cx: CGFloat, cy: CGFloat,
                    rx: CGFloat, ry: CGFloat) -> AppIconSubpath {
    var pts: [CGPoint] = []
    let steps = 40
    for i in 0...steps {
        let t = CGFloat(i) / CGFloat(steps) * 2 * CGFloat.pi
        pts.append(CGPoint(x: cx + rx * cos(t), y: cy + ry * sin(t)))
    }
    return AppIconSubpath(points: pts, closed: true)
}

func roundedRectSubpath(x: CGFloat, y: CGFloat, w: CGFloat,
                        h: CGFloat, r: CGFloat) -> AppIconSubpath {
    let radius = min(r, min(w, h) / 2)
    if radius <= 0 {
        return AppIconSubpath(points: [
            CGPoint(x: x, y: y), CGPoint(x: x + w, y: y),
            CGPoint(x: x + w, y: y + h), CGPoint(x: x, y: y + h)],
            closed: true)
    }
    var pts: [CGPoint] = []
    let corners: [(CGFloat, CGFloat, CGFloat)] = [
        (x + w - radius, y + radius, -CGFloat.pi / 2),
        (x + w - radius, y + h - radius, 0),
        (x + radius, y + h - radius, CGFloat.pi / 2),
        (x + radius, y + radius, CGFloat.pi),
    ]
    for (cx, cy, start) in corners {
        for i in 0...8 {
            let t = start + CGFloat(i) / 8 * CGFloat.pi / 2
            pts.append(CGPoint(x: cx + radius * cos(t),
                               y: cy + radius * sin(t)))
        }
    }
    return AppIconSubpath(points: pts, closed: true)
}

/// SVG path 解析（M/L/H/V/C/S/Q/T/A/Z 及相对形式），曲线采样成折线。
func parseSVGPath(_ d: String) -> [AppIconSubpath] {
    // 分词：命令字母与数字（符号/小数点可粘连，如 "0 0 0-2-2"）
    var tokens: [String] = []
    var current = ""
    func flush() {
        if !current.isEmpty { tokens.append(current); current = "" }
    }
    for ch in d {
        if ch.isLetter {
            if ch == "e" || ch == "E" {
                current.append(ch)  // 科学计数法（本表未用，防粘连误切）
            } else {
                flush(); tokens.append(String(ch))
            }
        } else if ch == " " || ch == "," || ch == "\t" || ch == "\n" {
            flush()
        } else if ch == "-" || ch == "+" {
            if current.hasSuffix("e") || current.hasSuffix("E") {
                current.append(ch)
            } else {
                flush(); current = String(ch)
            }
        } else if ch == "." && current.contains(".") {
            flush(); current = "."
        } else {
            current.append(ch)
        }
    }
    flush()

    var subpaths: [AppIconSubpath] = []
    var points: [CGPoint] = []
    var closed = false
    var pos = CGPoint.zero          // 当前点
    var start = CGPoint.zero        // 子路径起点
    var prevControl: CGPoint? = nil // S/T 反射用
    var prevCommand: Character = "M"
    var i = 0

    func finishSubpath() {
        if points.count > 1 {
            subpaths.append(AppIconSubpath(points: points, closed: closed))
        } else if points.count == 1 {
            // 单点（如 wifi 的圆点短线两端重合）补一个同点，靠 round cap 成点
            subpaths.append(AppIconSubpath(
                points: [points[0], points[0]], closed: false))
        }
        points = []; closed = false
    }
    func num() -> CGFloat {
        defer { i += 1 }
        return i < tokens.count ? CGFloat(Double(tokens[i]) ?? 0) : 0
    }
    func hasNum() -> Bool {
        i < tokens.count && Double(tokens[i]) != nil
    }
    func lineTo(_ p: CGPoint) {
        if points.isEmpty { points.append(pos) }
        points.append(p); pos = p
    }
    func cubicTo(_ c1: CGPoint, _ c2: CGPoint, _ end: CGPoint) {
        if points.isEmpty { points.append(pos) }
        let p0 = pos
        let steps = 24
        for s in 1...steps {
            let t = CGFloat(s) / CGFloat(steps)
            let u = 1 - t
            let x = u*u*u*p0.x + 3*u*u*t*c1.x + 3*u*t*t*c2.x + t*t*t*end.x
            let y = u*u*u*p0.y + 3*u*u*t*c1.y + 3*u*t*t*c2.y + t*t*t*end.y
            points.append(CGPoint(x: x, y: y))
        }
        pos = end
    }
    func arcTo(rxIn: CGFloat, ryIn: CGFloat, rotation: CGFloat,
               largeArc: Bool, sweep: Bool, end: CGPoint) {
        // SVG 椭圆弧端点参数化 -> 中心参数化后采样（F.6.5）
        if points.isEmpty { points.append(pos) }
        var rx = abs(rxIn), ry = abs(ryIn)
        if rx == 0 || ry == 0 || pos == end { lineTo(end); return }
        let phi = rotation * CGFloat.pi / 180
        let cosPhi = cos(phi), sinPhi = sin(phi)
        let dx = (pos.x - end.x) / 2, dy = (pos.y - end.y) / 2
        let x1p = cosPhi * dx + sinPhi * dy
        let y1p = -sinPhi * dx + cosPhi * dy
        let lambda = x1p*x1p / (rx*rx) + y1p*y1p / (ry*ry)
        if lambda > 1 {
            let s = sqrt(lambda); rx *= s; ry *= s
        }
        let numr = rx*rx*ry*ry - rx*rx*y1p*y1p - ry*ry*x1p*x1p
        let den = rx*rx*y1p*y1p + ry*ry*x1p*x1p
        var co = den == 0 ? 0 : sqrt(max(0, numr / den))
        if largeArc == sweep { co = -co }
        let cxp = co * rx * y1p / ry
        let cyp = -co * ry * x1p / rx
        let cx = cosPhi * cxp - sinPhi * cyp + (pos.x + end.x) / 2
        let cy = sinPhi * cxp + cosPhi * cyp + (pos.y + end.y) / 2
        func angle(_ ux: CGFloat, _ uy: CGFloat,
                   _ vx: CGFloat, _ vy: CGFloat) -> CGFloat {
            let dot = ux*vx + uy*vy
            let len = sqrt((ux*ux + uy*uy) * (vx*vx + vy*vy))
            var a = len == 0 ? 0 : acos(min(1, max(-1, dot / len)))
            if ux*vy - uy*vx < 0 { a = -a }
            return a
        }
        let theta1 = angle(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry)
        var dTheta = angle((x1p - cxp) / rx, (y1p - cyp) / ry,
                           (-x1p - cxp) / rx, (-y1p - cyp) / ry)
        if !sweep && dTheta > 0 { dTheta -= 2 * CGFloat.pi }
        if sweep && dTheta < 0 { dTheta += 2 * CGFloat.pi }
        let steps = max(8, Int(abs(dTheta) / (CGFloat.pi / 24)))
        for s in 1...steps {
            let t = theta1 + dTheta * CGFloat(s) / CGFloat(steps)
            let ex = rx * cos(t), ey = ry * sin(t)
            points.append(CGPoint(
                x: cosPhi * ex - sinPhi * ey + cx,
                y: sinPhi * ex + cosPhi * ey + cy))
        }
        pos = end
    }

    while i < tokens.count {
        let token = tokens[i]
        var command: Character
        if token.count == 1, let ch = token.first, ch.isLetter {
            command = ch; i += 1
        } else {
            // 隐式重复上一命令（M 后续坐标按 L 处理）
            command = prevCommand == "M" ? "L"
                : (prevCommand == "m" ? "l" : prevCommand)
        }
        let relative = command.isLowercase
        func pt() -> CGPoint {
            let x = num(), y = num()
            return relative ? CGPoint(x: pos.x + x, y: pos.y + y)
                            : CGPoint(x: x, y: y)
        }
        switch command {
        case "M", "m":
            finishSubpath()
            pos = pt(); start = pos
            points = [pos]
            prevControl = nil
        case "L", "l":
            lineTo(pt()); prevControl = nil
        case "H", "h":
            let x = num()
            lineTo(CGPoint(x: relative ? pos.x + x : x, y: pos.y))
            prevControl = nil
        case "V", "v":
            let y = num()
            lineTo(CGPoint(x: pos.x, y: relative ? pos.y + y : y))
            prevControl = nil
        case "C", "c":
            let c1 = pt(), c2 = pt(), end = pt()
            cubicTo(c1, c2, end); prevControl = c2
        case "S", "s":
            let c1 = prevControl.map {
                CGPoint(x: 2 * pos.x - $0.x, y: 2 * pos.y - $0.y)
            } ?? pos
            let c2 = pt(), end = pt()
            cubicTo(c1, c2, end); prevControl = c2
        case "Q", "q":
            let q = pt(), end = pt()
            let c1 = CGPoint(x: pos.x + 2.0/3.0 * (q.x - pos.x),
                             y: pos.y + 2.0/3.0 * (q.y - pos.y))
            let c2 = CGPoint(x: end.x + 2.0/3.0 * (q.x - end.x),
                             y: end.y + 2.0/3.0 * (q.y - end.y))
            cubicTo(c1, c2, end); prevControl = q
        case "T", "t":
            let q = prevControl.map {
                CGPoint(x: 2 * pos.x - $0.x, y: 2 * pos.y - $0.y)
            } ?? pos
            let end = pt()
            let c1 = CGPoint(x: pos.x + 2.0/3.0 * (q.x - pos.x),
                             y: pos.y + 2.0/3.0 * (q.y - pos.y))
            let c2 = CGPoint(x: end.x + 2.0/3.0 * (q.x - end.x),
                             y: end.y + 2.0/3.0 * (q.y - end.y))
            cubicTo(c1, c2, end); prevControl = q
        case "A", "a":
            let rx = num(), ry = num(), rotation = num()
            let large = num() != 0, sweep = num() != 0
            let end = pt()
            arcTo(rxIn: rx, ryIn: ry, rotation: rotation,
                  largeArc: large, sweep: sweep, end: end)
            prevControl = nil
        case "Z", "z":
            closed = true
            if !points.isEmpty && points.last != start {
                points.append(start)
            }
            pos = start
            finishSubpath()
            prevControl = nil
        default:
            break
        }
        prevCommand = command
        if !hasNum() { continue }
    }
    finishSubpath()
    return subpaths
}

/// SwiftUI 语义图标：size 为原 SF Symbol 字号，color 为原前景色。
struct AppIcon: View {
    var name: String
    var size: CGFloat = 16
    var color: Color = .primary

    var body: some View {
        let subpaths = appIconSubpaths(name)
        let scale = size / 24
        Canvas { context, _ in
            var path = Path()
            for sub in subpaths {
                guard let first = sub.points.first else { continue }
                path.move(to: CGPoint(x: first.x * scale,
                                      y: first.y * scale))
                for p in sub.points.dropFirst() {
                    path.addLine(to: CGPoint(x: p.x * scale,
                                             y: p.y * scale))
                }
                if sub.closed { path.closeSubpath() }
            }
            context.stroke(path, with: .color(color),
                           style: StrokeStyle(
                               lineWidth: appIconStrokeWidth * scale,
                               lineCap: .round, lineJoin: .round))
        }
        .frame(width: size, height: size)
        .accessibilityHidden(true)
    }
}

/// AppKit 版（MirrorWindow 控制条 NSButton 用）：按 size 点阵绘制，
/// 颜色烘焙进图（contentTintColor 不再二次染色，换色须重生成）。
func appIconNSImage(_ name: String, size: CGFloat,
                    color: NSColor) -> NSImage {
    let subpaths = appIconSubpaths(name)
    let scale = size / 24
    let image = NSImage(size: NSSize(width: size, height: size))
    image.lockFocus()
    // NSImage 坐标原点左下，SVG 左上：翻转 y
    let transform = NSAffineTransform()
    transform.translateX(by: 0, yBy: size)
    transform.scaleX(by: 1, yBy: -1)
    transform.concat()
    color.setStroke()
    for sub in subpaths {
        guard let first = sub.points.first else { continue }
        let path = NSBezierPath()
        path.lineWidth = appIconStrokeWidth * scale
        path.lineCapStyle = .round
        path.lineJoinStyle = .round
        path.move(to: NSPoint(x: first.x * scale, y: first.y * scale))
        for p in sub.points.dropFirst() {
            path.line(to: NSPoint(x: p.x * scale, y: p.y * scale))
        }
        if sub.closed { path.close() }
        path.stroke()
    }
    image.unlockFocus()
    image.isTemplate = false
    return image
}
