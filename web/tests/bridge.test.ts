/**
 * 网页版 bridge（HTTP 版）单测：mock fetch，验证请求形状与响应归一化。
 * 纯逻辑测试源自 windows/tests 复用；本文件只测网页版新增的 HTTP 桥，
 * 不测 Tauri 部分。pickFiles / 拖放依赖浏览器 DOM，不在此覆盖。
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as bridge from "../src/lib/bridge";

interface FetchCall {
  url: string;
  init: RequestInit;
}

function mockFetch(handler: (url: string, init: RequestInit) => unknown): FetchCall[] {
  const calls: FetchCall[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      const data = handler(url, init);
      const res = {
        ok: true,
        status: 200,
        json: async () => data,
        clone: () => res,
      };
      return res;
    }),
  );
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("bridge 基础", () => {
  it("isTauri 为 false", () => {
    expect(bridge.isTauri()).toBe(false);
  });

  it("fileSrc 编码路径", () => {
    expect(bridge.fileSrc("/Users/you/照片 a.jpg")).toBe(
      `/api/file?path=${encodeURIComponent("/Users/you/照片 a.jpg")}`,
    );
  });

  it("joinPath 按路径风格选分隔符（POSIX）", async () => {
    await expect(bridge.joinPath("/Users/you/Downloads/", "/a.txt")).resolves.toBe(
      "/Users/you/Downloads/a.txt",
    );
  });
});

describe("bridge HTTP 请求形状", () => {
  it("toolStatus 带 adb/scrcpy 查询参数", async () => {
    const calls = mockFetch(() => ({
      adb: "/usr/local/bin/adb",
      scrcpy: null,
      adbSource: "path",
      scrcpySource: "missing",
    }));
    const status = await bridge.toolStatus("/opt/adb", "");
    expect(status.adb).toBe("/usr/local/bin/adb");
    expect(calls[0]?.url).toBe("/api/tool-status?adb=%2Fopt%2Fadb&scrcpy=");
  });

  it("runCommand POST JSON", async () => {
    const calls = mockFetch(() => ({ code: 0, stdout: "ok", stderr: "" }));
    await expect(bridge.runCommand("adb", ["devices"], 5_000)).resolves.toEqual({
      code: 0,
      stdout: "ok",
      stderr: "",
    });
    expect(calls[0]?.url).toBe("/api/run");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({
      program: "adb",
      args: ["devices"],
      timeoutMs: 5_000,
    });
  });

  it("knownDirs 后 joinPath 用后端路径风格（Windows 反斜杠）", async () => {
    mockFetch(() => ({
      desktop: "C:\\Users\\you\\Desktop",
      downloads: "C:\\Users\\you\\Downloads",
      cache: "C:\\cache",
    }));
    const dirs = await bridge.knownDirs();
    await expect(bridge.joinPath(dirs.downloads, "a.txt")).resolves.toBe(
      "C:\\Users\\you\\Downloads\\a.txt",
    );
  });

  it("scrcpyRunning 兼容 {running} 与裸布尔", async () => {
    mockFetch(() => ({ running: true }));
    await expect(bridge.scrcpyRunning()).resolves.toBe(true);
    mockFetch(() => false);
    await expect(bridge.scrcpyRunning()).resolves.toBe(false);
  });

  it("uploadFile 用 x-filename 头传编码后的文件名", async () => {
    const calls = mockFetch(() => ({ path: "/tmp/up/照片.jpg" }));
    const file = new File(["x"], "照片.jpg");
    await expect(bridge.uploadFile(file)).resolves.toBe("/tmp/up/照片.jpg");
    const headers = new Headers(calls[0]?.init.headers);
    expect(headers.get("x-filename")).toBe(encodeURIComponent("照片.jpg"));
    expect(calls[0]?.init.body).toBe(file);
  });
});

describe("bridge 代理", () => {
  it("proxyState 把字符串 override 归一化为数组", async () => {
    mockFetch(() => ({ enabled: true, server: "127.0.0.1:7897", override: "localhost;127.*" }));
    await expect(bridge.proxyState()).resolves.toEqual({
      enabled: true,
      server: "127.0.0.1:7897",
      override: ["localhost", "127.*"],
    });
  });

  it("proxyState 请求失败返回 null", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    await expect(bridge.proxyState()).resolves.toBeNull();
  });

  it("applyLanBypass 透传 ok/proxy/missing，失败带 error", async () => {
    mockFetch(() => ({
      ok: true,
      proxy: { enabled: true, server: "127.0.0.1:7897", override: ["localhost"] },
      missing: [],
    }));
    await expect(bridge.applyLanBypass()).resolves.toEqual({
      ok: true,
      proxy: { enabled: true, server: "127.0.0.1:7897", override: ["localhost"] },
      missing: [],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("down");
      }),
    );
    const failed = await bridge.applyLanBypass();
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("down");
  });
});

describe("bridge 剪贴板", () => {
  it("copyText 走 navigator.clipboard", async () => {
    const writeText = vi.fn(async (_text: string) => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    await bridge.copyText("你好");
    expect(writeText).toHaveBeenCalledWith("你好");
  });
});
