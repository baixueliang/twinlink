import { describe, expect, it } from "vitest";
import {
  connReducer,
  connStatusText,
  INITIAL_CONN_STATE,
  isBusyConnecting,
} from "../src/lib/connection";

describe("连接状态机", () => {
  it("扫码完整链：idle → discovering → pairing → connecting → connected", () => {
    let s = connReducer(INITIAL_CONN_STATE, { type: "START", mode: "qr" });
    expect(s.status).toBe("discovering");
    s = connReducer(s, { type: "PAIRING" });
    expect(s.status).toBe("pairing");
    s = connReducer(s, { type: "CONNECTING" });
    expect(s.status).toBe("connecting");
    s = connReducer(s, { type: "CONNECTED", serial: "192.168.1.10:1", model: "Demo" });
    expect(s).toMatchObject({ status: "connected", serial: "192.168.1.10:1", mode: "qr" });
  });

  it("Wi-Fi 自动链可跳过 pairing", () => {
    let s = connReducer(INITIAL_CONN_STATE, { type: "START", mode: "wifi" });
    s = connReducer(s, { type: "CONNECTING" });
    expect(s.status).toBe("connecting");
  });

  it("非法转移被忽略：idle 不能 PAIRING，connected 不能 START/FAIL", () => {
    expect(connReducer(INITIAL_CONN_STATE, { type: "PAIRING" })).toBe(INITIAL_CONN_STATE);
    const connected = connReducer(INITIAL_CONN_STATE, {
      type: "CONNECTED",
      serial: "S",
      model: "M",
    });
    expect(connReducer(connected, { type: "START", mode: "usb" })).toBe(connected);
    expect(connReducer(connected, { type: "FAIL", message: "x" })).toBe(connected);
    expect(connReducer(connected, { type: "UNAUTHORIZED" })).toBe(connected);
  });

  it("失败后可重试，断开回 idle 并保留 mode", () => {
    let s = connReducer(INITIAL_CONN_STATE, { type: "START", mode: "code" });
    s = connReducer(s, { type: "FAIL", message: "配对失败" });
    expect(s).toMatchObject({ status: "error", message: "配对失败" });
    s = connReducer(s, { type: "START", mode: "code" });
    expect(s.status).toBe("discovering");
    s = connReducer(s, { type: "CONNECTED", serial: "S", model: "" });
    s = connReducer(s, { type: "DISCONNECTED" });
    expect(s).toMatchObject({ status: "idle", serial: null, mode: "code" });
  });

  it("unauthorized 提示与 busy 判断", () => {
    const s = connReducer(INITIAL_CONN_STATE, { type: "UNAUTHORIZED" });
    expect(connStatusText(s)).toContain("允许 USB 调试");
    expect(isBusyConnecting(connReducer(INITIAL_CONN_STATE, { type: "START", mode: "wifi" }))).toBe(true);
    expect(isBusyConnecting(INITIAL_CONN_STATE)).toBe(false);
  });
});
