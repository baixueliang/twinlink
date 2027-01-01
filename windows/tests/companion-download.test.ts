import { describe, expect, it } from "vitest";
import { packagePathArgs } from "../src/lib/adb";
import {
  COMPANION_PACKAGE,
  companionInstallPlan,
  companionPromptPlan,
  DEFAULT_COMPANION_DOWNLOAD_URL,
  isPlaceholderDownloadUrl,
  normalizeCompanionDownloadUrl,
  parseCompanionInstalled,
  parseCompanionInstallResult,
} from "../src/lib/companion-download";
import { parseSettings } from "../src/lib/settings";

describe("手机 App 下载链接（统一配置项）", () => {
  it("默认占位是官网下载页，可改", () => {
    expect(DEFAULT_COMPANION_DOWNLOAD_URL).toBe("https://twinlink.example.com/download");
    expect(normalizeCompanionDownloadUrl("")).toBe(DEFAULT_COMPANION_DOWNLOAD_URL);
    expect(normalizeCompanionDownloadUrl(null)).toBe(DEFAULT_COMPANION_DOWNLOAD_URL);
    expect(normalizeCompanionDownloadUrl(" https://example.org/app.apk ")).toBe(
      "https://example.org/app.apk",
    );
  });
  it("只接受 https，坏链接返回 null 不生成坏二维码", () => {
    expect(normalizeCompanionDownloadUrl("http://example.org/app.apk")).toBeNull();
    expect(normalizeCompanionDownloadUrl("不是链接")).toBeNull();
    expect(normalizeCompanionDownloadUrl("javascript:alert(1)")).toBeNull();
  });
  it("占位链接如实识别，真实链接不误报", () => {
    expect(isPlaceholderDownloadUrl(DEFAULT_COMPANION_DOWNLOAD_URL)).toBe(true);
    expect(isPlaceholderDownloadUrl("https://github.com/a/b/releases/latest")).toBe(false);
  });
  it("设置持久化：旧数据缺字段回退空（=占位），新值保留", () => {
    expect(parseSettings("{}").companionDownloadUrl).toBe("");
    expect(
      parseSettings(JSON.stringify({ companionDownloadUrl: "https://x.example/a" }))
        .companionDownloadUrl,
    ).toBe("https://x.example/a");
    expect(parseSettings(JSON.stringify({ companionDownloadUrl: 42 })).companionDownloadUrl).toBe("");
  });
});

describe("一键推送安装计划（投屏通道为主）", () => {
  it("没连手机：禁用，指向先连通道或扫码兜底", () => {
    const plan = companionInstallPlan({ deviceLabel: null, apkAvailable: true });
    expect(plan.canInstall).toBe(false);
    expect(plan.hint).toContain("扫");
  });
  it("已连但 APK 还没查到：禁用且不误报缺失", () => {
    const plan = companionInstallPlan({ deviceLabel: "Demo Phone", apkAvailable: null });
    expect(plan.canInstall).toBe(false);
    expect(plan.hint).toContain("正在确认");
  });
  it("随包 APK 缺失：禁用并如实说缺失", () => {
    const plan = companionInstallPlan({ deviceLabel: "Demo Phone", apkAvailable: false });
    expect(plan.canInstall).toBe(false);
    expect(plan.hint).toContain("没找到");
  });
  it("通道通 + APK 在：可点，标签带手机名", () => {
    const plan = companionInstallPlan({ deviceLabel: "Demo Phone", apkAvailable: true });
    expect(plan.canInstall).toBe(true);
    expect(plan.primaryLabel).toContain("Demo Phone");
  });
});

describe("adb install 结果判定", () => {
  it("Success 才算装上", () => {
    expect(
      parseCompanionInstallResult({ code: 0, stdout: "Performing Streamed Install\nSuccess", stderr: "" }).ok,
    ).toBe(true);
    expect(parseCompanionInstallResult({ code: 0, stdout: "", stderr: "" }).ok).toBe(false);
  });
  it("常见失败给人话下一步", () => {
    const sig = parseCompanionInstallResult({
      code: 1,
      stdout: "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: signatures do not match]",
      stderr: "",
    });
    expect(sig.ok).toBe(false);
    expect(sig.message).toContain("卸载旧版");
    expect(
      parseCompanionInstallResult({ code: 1, stdout: "Failure [INSTALL_FAILED_INSUFFICIENT_STORAGE]", stderr: "" })
        .message,
    ).toContain("存储空间");
    expect(
      parseCompanionInstallResult({ code: 1, stdout: "", stderr: "adb: device 'x' not found" }).message,
    ).toContain("重新连上");
  });
});

describe("首次引导（第四批三步弹窗）", () => {
  it("装 App 可选并入第 2 步：明说可跳过、不装不影响投屏", async () => {
    const { ONBOARD_STEPS } = await import("../src/lib/onboarding");
    expect(ONBOARD_STEPS).toHaveLength(3);
    expect(ONBOARD_STEPS[1]!.body).toContain("投屏不用装手机 App");
    expect(ONBOARD_STEPS[1]!.body).toContain("可跳过");
  });
});

describe("配对成功后自动检测伴侣 App", () => {
  it("pm path 判定：装了/没装/查不清", () => {
    expect(COMPANION_PACKAGE).toBe("com.twinlink.companion");
    expect(packagePathArgs("192.168.1.10:40001", COMPANION_PACKAGE)).toEqual([
      "-s",
      "192.168.1.10:40001",
      "shell",
      "pm",
      "path",
      "com.twinlink.companion",
    ]);
    expect(
      parseCompanionInstalled({
        code: 0,
        stdout: "package:/data/app/~~x/com.twinlink.companion-y/base.apk\n",
        stderr: "",
      }),
    ).toBe(true);
    expect(parseCompanionInstalled({ code: 0, stdout: "", stderr: "" })).toBe(false);
    expect(parseCompanionInstalled({ code: 0, stdout: "  \n", stderr: "" })).toBe(false);
    // 查不清不误报没装：非零退出/离线/未知输出都回 null，不弹窗打扰。
    expect(
      parseCompanionInstalled({ code: 1, stdout: "", stderr: "error: device offline" }),
    ).toBeNull();
    expect(
      parseCompanionInstalled({ code: 0, stdout: "something unexpected", stderr: "" }),
    ).toBeNull();
  });

  it("没装弹窗一键推送，APK 缺失如实引导扫码", () => {
    const plan = companionPromptPlan({
      installed: false,
      syncOn: false,
      apkAvailable: true,
      deviceLabel: "vivo Y500",
    });
    expect(plan.action).toBe("prompt-install");
    expect(plan.canInstall).toBe(true);
    expect(plan.okLabel).toContain("一键推送安装");
    expect(plan.body).toContain("vivo Y500");
    expect(plan.body).toContain("不装也不影响投屏");

    const missing = companionPromptPlan({
      installed: false,
      syncOn: false,
      apkAvailable: false,
      deviceLabel: "vivo Y500",
    });
    expect(missing.action).toBe("prompt-install");
    expect(missing.canInstall).toBe(false);
    expect(missing.body).toContain("随包 APK 没找到");
    expect(missing.body).toContain("扫二维码");
  });

  it("已装未同步引导补同步；已装同步通/查不清不打扰", () => {
    const guide = companionPromptPlan({
      installed: true,
      syncOn: false,
      apkAvailable: true,
      deviceLabel: "vivo Y500",
    });
    expect(guide.action).toBe("guide-sync");
    expect(guide.okLabel).toContain("补同步");
    expect(guide.body).toContain("扫");

    expect(
      companionPromptPlan({
        installed: true,
        syncOn: true,
        apkAvailable: true,
        deviceLabel: "vivo Y500",
      }).action,
    ).toBe("none");
    expect(
      companionPromptPlan({
        installed: null,
        syncOn: false,
        apkAvailable: true,
        deviceLabel: "vivo Y500",
      }).action,
    ).toBe("none");
  });
});
