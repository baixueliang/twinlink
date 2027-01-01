import { describe, expect, it } from "vitest";
import {
  buildDiagnostics,
  classifyTunBlock,
  CLASH_LAN_RULES,
  GENERIC_LAN_RULES,
  LAN_DIRECT_CIDRS,
  LAN_RULE_FORMATS,
  normalizeTunProbe,
  parseWindowsTunProbe,
  SURGE_LAN_RULES,
  TUN_GUIDE_STEPS,
  tunDiagnosisItem,
  joinOverride,
  LAN_BYPASS,
  mergeLanBypass,
  missingLanBypass,
  parseRegProxy,
  proxyDescription,
  regSetOverrideArgs,
} from "../src/lib/proxy";

const REG_SAMPLE = [
  "",
  "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
  "    ProxyEnable    REG_DWORD    0x1",
  "    ProxyServer    REG_SZ    127.0.0.1:7897",
  "    ProxyOverride    REG_SZ    localhost;127.*;<local>",
  "    AutoConfigURL    REG_SZ    ",
].join("\r\n");

describe("注册表代理解析", () => {
  it("解析开启状态、地址与绕过列表", () => {
    const proxy = parseRegProxy(REG_SAMPLE);
    expect(proxy.enabled).toBe(true);
    expect(proxy.server).toBe("127.0.0.1:7897");
    expect(proxy.override).toEqual(["localhost", "127.*", "<local>"]);
    expect(proxyDescription(proxy)).toContain("127.0.0.1:7897");
  });
  it("未开启/缺失键", () => {
    const proxy = parseRegProxy("    ProxyEnable    REG_DWORD    0x0\r\n");
    expect(proxy).toEqual({ enabled: false, server: "", override: [] });
    expect(parseRegProxy("").enabled).toBe(false);
  });
});

describe("局域网直连绕过列表", () => {
  it("包含全部私网段通配（172.16–172.31）", () => {
    expect(LAN_BYPASS).toContain("192.168.*");
    expect(LAN_BYPASS).toContain("10.*");
    expect(LAN_BYPASS).toContain("172.16.*");
    expect(LAN_BYPASS).toContain("172.31.*");
    expect(LAN_BYPASS).not.toContain("172.32.*");
    expect(LAN_BYPASS).toContain("<local>");
  });
  it("缺项计算大小写不敏感，合并保留用户条目", () => {
    const existing = ["LOCALHOST", "example.com"];
    const missing = missingLanBypass(existing);
    expect(missing).not.toContain("localhost");
    const merged = mergeLanBypass(existing);
    expect(merged.slice(0, 2)).toEqual(existing);
    expect(missingLanBypass(merged)).toEqual([]);
    // 已齐全时合并是幂等的
    expect(mergeLanBypass(merged)).toEqual(merged);
  });
  it("reg add 参数", () => {
    const args = regSetOverrideArgs(joinOverride(["localhost", "<local>"]));
    expect(args).toContain("ProxyOverride");
    expect(args).toContain("localhost;<local>");
    expect(args).toContain("/f");
  });
});

describe("连接诊断", () => {
  it("全绿场景", () => {
    const items = buildDiagnostics({
      adbFound: true,
      scrcpyFound: true,
      deviceConnected: true,
      deviceUnauthorized: false,
      proxy: { enabled: false, server: "", override: [] },
    });
    expect(items.every((i) => i.ok)).toBe(true);
  });
  it("代理缺绕过项与未授权分别给出动作", () => {
    const items = buildDiagnostics({
      adbFound: true,
      scrcpyFound: false,
      deviceConnected: false,
      deviceUnauthorized: true,
      proxy: { enabled: true, server: "127.0.0.1:7897", override: ["localhost"] },
    });
    expect(items.filter((i) => !i.ok)).toHaveLength(3);
    expect(items.some((i) => i.text.includes("允许 USB 调试"))).toBe(true);
    expect(items.some((i) => i.text.includes("局域网直连"))).toBe(true);
  });
});

describe("TUN 挡路区分（TUN vs 本地网络权限）", () => {
  const tunProbe = {
    tunInterfaces: ["utun3"],
    lanRouteViaTun: true,
    lanRouteInterface: "utun3",
    defaultRouteViaTun: true,
  };
  const base = {
    platform: "mac" as const,
    deviceConnected: false,
    mdnsSeesPhone: false,
    bypassComplete: true,
  };

  it("局域网路由走虚拟网卡 = 确定 TUN 挡路，文案给复制规则下一步", () => {
    const input = { ...base, probe: tunProbe };
    expect(classifyTunBlock(input)).toBe("tun");
    const item = tunDiagnosisItem("tun", input);
    expect(item.ok).toBe(false);
    expect(item.text).toContain("代理 TUN 挡路");
    expect(item.text).toContain("不用关 TUN");
    expect(item.text).toContain("复制 Clash 规则");
    expect(item.text).toContain("重新检测");
  });

  it("能发现却连不上 + 绕过列表齐全 + 有虚拟网卡 = 很像 TUN 挡路", () => {
    const input = {
      ...base,
      probe: { ...tunProbe, lanRouteViaTun: null, lanRouteInterface: null },
      mdnsSeesPhone: true,
    };
    expect(classifyTunBlock(input)).toBe("tunLikely");
    expect(tunDiagnosisItem("tunLikely", input).text).toContain("绕过列表管不住 TUN");
  });

  it("没 TUN 却发现不了手机 = 本地网络权限挡路，给系统设置入口", () => {
    const input = {
      ...base,
      probe: {
        tunInterfaces: [],
        lanRouteViaTun: false,
        lanRouteInterface: "en0",
        defaultRouteViaTun: false,
      },
    };
    expect(classifyTunBlock(input)).toBe("localPermission");
    const item = tunDiagnosisItem("localPermission", input);
    expect(item.text).toContain("本地网络权限挡路");
    expect(item.text).toContain("隐私与安全性 > 本地网络");
  });

  it("TUN 开着但局域网走物理网卡却发现不了 = 权限挡路，不误判 TUN", () => {
    const input = {
      ...base,
      probe: { ...tunProbe, lanRouteViaTun: false, lanRouteInterface: "en0" },
    };
    expect(classifyTunBlock(input)).toBe("localPermission");
  });

  it("有虚拟网卡但路由未知又发现不了 = either，先授权再加规则", () => {
    const input = {
      ...base,
      probe: { ...tunProbe, lanRouteViaTun: null, lanRouteInterface: null },
    };
    expect(classifyTunBlock(input)).toBe("either");
    const text = tunDiagnosisItem("either", input).text;
    expect(text.indexOf("本地网络")).toBeLessThan(text.indexOf("复制 Clash 规则"));
  });

  it("已连通 = ok（TUN 开着也不挡）；探针缺失 = unknown 不乱下结论", () => {
    expect(
      classifyTunBlock({ ...base, probe: tunProbe, deviceConnected: true }),
    ).toBe("ok");
    expect(classifyTunBlock({ ...base, probe: null })).toBe("unknown");
    expect(
      tunDiagnosisItem("ok", { ...base, probe: tunProbe, deviceConnected: true })
        .text,
    ).toContain("没挡路");
  });

  it("Windows 权限文案给防火墙/专用网络入口", () => {
    const input = {
      ...base,
      platform: "windows" as const,
      probe: {
        tunInterfaces: [],
        lanRouteViaTun: false,
        lanRouteInterface: "Wi-Fi",
        defaultRouteViaTun: false,
      },
    };
    const text = tunDiagnosisItem(classifyTunBlock(input), input).text;
    expect(text).toContain("防火墙");
    expect(text).toContain("专用网络");
  });

  it("buildDiagnostics 带 tun 输入时追加判定项，不带不回归", () => {
    const withTun = buildDiagnostics({
      adbFound: true,
      scrcpyFound: true,
      deviceConnected: false,
      deviceUnauthorized: false,
      proxy: { enabled: true, server: "127.0.0.1:7897", override: [...LAN_BYPASS] },
      tun: { ...base, probe: tunProbe },
    });
    expect(withTun.some((i) => i.text.includes("代理 TUN 挡路"))).toBe(true);
    const without = buildDiagnostics({
      adbFound: true,
      scrcpyFound: true,
      deviceConnected: true,
      deviceUnauthorized: false,
      proxy: { enabled: false, server: "", override: [] },
    });
    expect(without.every((i) => i.ok)).toBe(true);
  });
});

describe("局域网直连规则文本（一键复制）", () => {
  it("Clash：rules 头 + 私网段 DIRECT no-resolve + *.local", () => {
    expect(CLASH_LAN_RULES.startsWith("rules:\n")).toBe(true);
    for (const cidr of LAN_DIRECT_CIDRS) {
      expect(CLASH_LAN_RULES).toContain(`- IP-CIDR,${cidr},DIRECT,no-resolve`);
    }
    expect(CLASH_LAN_RULES).toContain("DOMAIN-SUFFIX,local,DIRECT");
    expect(LAN_DIRECT_CIDRS).toContain("192.168.0.0/16");
    expect(LAN_DIRECT_CIDRS).toContain("172.16.0.0/12");
  });
  it("Surge：[Rule] 段 + 同网段；通用版一行一段含 *.local", () => {
    expect(SURGE_LAN_RULES.startsWith("[Rule]\n")).toBe(true);
    expect(SURGE_LAN_RULES).toContain("IP-CIDR,192.168.0.0/16,DIRECT,no-resolve");
    expect(GENERIC_LAN_RULES.split("\n")).toContain("*.local");
    expect(GENERIC_LAN_RULES.split("\n")).toContain("10.0.0.0/8");
    expect(LAN_RULE_FORMATS.map((f) => f.id)).toEqual(["clash", "surge", "generic"]);
  });
  it("小白步骤说清复制/粘贴位置/重载/验证", () => {
    const all = TUN_GUIDE_STEPS.join("\n");
    expect(all).toContain("复制 Clash 规则");
    expect(all).toContain("最前面");
    expect(all).toContain("重载");
    expect(all).toContain("重新检测");
    expect(all).toContain("扫到手机");
  });
});

describe("Windows TUN 探针解析（route print + ipconfig）", () => {
  const ipconfig = [
    "Windows IP Configuration",
    "",
    "Ethernet adapter Ethernet:",
    "   IPv4 Address. . . . . . . . . . . : 192.168.1.5",
    "",
    "Unknown adapter Clash TUN:",
    "   IPv4 Address. . . . . . . . . . . : 198.18.0.1",
  ].join("\r\n");

  it("局域网网段路由走 Clash TUN = lanRouteViaTun", () => {
    const route = [
      "IPv4 Route Table",
      "===========================================================================",
      "Active Routes:",
      "Network Destination        Netmask          Gateway       Interface  Metric",
      "          0.0.0.0          0.0.0.0       198.18.0.2     198.18.0.1     10",
      "      192.168.1.0    255.255.255.0         On-link      198.18.0.1    261",
      "      192.168.1.5  255.255.255.255         On-link      192.168.1.5    261",
    ].join("\r\n");
    const probe = parseWindowsTunProbe(route, ipconfig);
    expect(probe.tunInterfaces).toEqual(["Clash TUN"]);
    expect(probe.lanRouteViaTun).toBe(true);
    expect(probe.lanRouteInterface).toBe("Clash TUN");
    expect(probe.defaultRouteViaTun).toBe(true);
  });

  it("局域网走物理网卡、默认走 TUN = 不挡路（旁证不误判）", () => {
    const route = [
      "          0.0.0.0        128.0.0.0       198.18.0.2     198.18.0.1     10",
      "        128.0.0.0        128.0.0.0       198.18.0.2     198.18.0.1     10",
      "      192.168.1.0    255.255.255.0         On-link      192.168.1.5    261",
    ].join("\r\n");
    const probe = parseWindowsTunProbe(route, ipconfig);
    expect(probe.lanRouteViaTun).toBe(false);
    expect(probe.defaultRouteViaTun).toBe(true);
    expect(
      classifyTunBlock({
        platform: "windows",
        probe,
        deviceConnected: false,
        mdnsSeesPhone: false,
        bypassComplete: true,
      }),
    ).toBe("localPermission");
  });

  it("normalizeTunProbe 坏输入回退 null/空，不抛错", () => {
    expect(normalizeTunProbe(null)).toBeNull();
    expect(normalizeTunProbe("x")).toBeNull();
    expect(normalizeTunProbe({ tunInterfaces: ["utun3"], lanRouteViaTun: "yes" })).toEqual({
      tunInterfaces: ["utun3"],
      lanRouteViaTun: null,
      lanRouteInterface: null,
      defaultRouteViaTun: null,
    });
  });
});
