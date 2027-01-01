/** 应用列表：包名 → 中文名映射与组装（纯函数）。映射与 Mac 版共用一份口径。 */
import type { PhoneApp } from "./types";

export const KNOWN_APP_NAMES: Record<string, string> = {
  "com.ss.android.article.news": "今日头条",
  "com.tencent.mm": "微信",
  "com.tencent.mobileqq": "QQ",
  "com.xingin.xhs": "小红书",
  "com.ss.android.ugc.aweme": "抖音",
  "com.smile.gifmaker": "快手",
  "tv.danmaku.bili": "哔哩哔哩",
  "com.taobao.taobao": "淘宝",
  "com.jingdong.app.mall": "京东",
  "com.eg.android.AlipayGphone": "支付宝",
  "com.autonavi.minimap": "高德地图",
  "com.baidu.BaiduMap": "百度地图",
  "com.tencent.qqlive": "腾讯视频",
  "com.youku.phone": "优酷",
  "com.qiyi.video": "爱奇艺",
  "com.netease.cloudmusic": "网易云音乐",
  "com.tencent.qqmusic": "QQ音乐",
  "com.android.chrome": "Chrome",
  "com.UCMobile": "UC浏览器",
  "com.vivo.browser": "vivo浏览器",
  "com.android.camera": "相机",
  "com.vivo.gallery": "相册",
  "com.android.settings": "设置",
  "com.tencent.wework": "企业微信",
  "com.alibaba.android.rimet": "钉钉",
  "com.ss.android.lark": "飞书",
  "com.sankuai.meituan": "美团",
  "me.ele": "饿了么",
  "ctrip.android.view": "携程",
  "com.MobileTicket": "铁路12306",
  "com.icbc": "工商银行",
  "com.chinamworld.main": "建设银行",
  "com.android.bankabc": "农业银行",
  "com.tencent.androidqqmail": "QQ邮箱",
  "com.netease.mail": "网易邮箱大师",
  "com.douban.frodo": "豆瓣",
  "com.zhihu.android": "知乎",
  "com.sina.weibo": "微博",
  "com.ss.android.article.video": "西瓜视频",
  "com.kuaishou.nebula": "快手极速版",
  "com.ss.android.ugc.aweme.lite": "抖音极速版",
};

/**
 * 组装应用列表：第三方应用全收，常用系统应用（相机/设置等）装了才显示。
 * 未知包名用最后一段首字母大写兜底。
 */
export function toPhoneApps(thirdParty: string[], all: string[]): PhoneApp[] {
  const pkgs = [...thirdParty];
  const allSet = new Set(all);
  for (const pkg of Object.keys(KNOWN_APP_NAMES)) {
    if (allSet.has(pkg) && !pkgs.includes(pkg)) pkgs.push(pkg);
  }
  return pkgs
    .map((pkg) => {
      const known = KNOWN_APP_NAMES[pkg];
      if (known) return { pkg, name: known };
      const last = pkg.split(".").pop() ?? pkg;
      return { pkg, name: last.charAt(0).toUpperCase() + last.slice(1) };
    })
    .sort((a, b) => a.name.localeCompare(b.name, "zh-Hans-CN"));
}

export function filterApps(apps: PhoneApp[], query: string): PhoneApp[] {
  const q = query.trim().toLowerCase();
  if (!q) return apps;
  return apps.filter(
    (a) => a.name.toLowerCase().includes(q) || a.pkg.toLowerCase().includes(q),
  );
}
