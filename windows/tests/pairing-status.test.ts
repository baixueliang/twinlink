import { describe, expect, it } from "vitest";
import { parsePairedDevices, upsertPairedDevice, type PairedDevice } from "../src/lib/devices";
import {
  isValidPairingToken,
  pairingStatusAction,
  verifyPairingAttempt,
} from "../src/lib/pairing";
import { parseConnectResponse } from "../src/lib/discovery";

const dev = (over: Partial<PairedDevice>): PairedDevice => ({
  id: "x",
  name: "手机",
  serial: "",
  host: "192.168.1.10",
  port: 49322,
  token: "a".repeat(64),
  deviceId: "",
  lastSeen: 1,
  ...over,
});

describe("配对 token 格式锁死 32 字节 64hex", () => {
  it("64hex 通过，旧 48hex 与大写/非 hex 不通过", () => {
    expect(isValidPairingToken("0123456789abcdef".repeat(4))).toBe(true);
    expect(isValidPairingToken("a".repeat(48))).toBe(false);
    expect(isValidPairingToken("A".repeat(64))).toBe(false);
    expect(isValidPairingToken("g".repeat(64))).toBe(false);
  });
});

describe("同机身份：deviceId 优先，满 4 台重配不占名额", () => {
  const idA = "123e4567-e89b-12d3-a456-426614174001";
  const idB = "123e4567-e89b-12d3-a456-426614174002";
  it("同 deviceId 换 IP 合并成一台并换 token", () => {
    const before = [dev({ id: idA, deviceId: idA })];
    const result = upsertPairedDevice(
      before,
      dev({ id: idA, deviceId: idA, host: "192.168.1.55", token: "b".repeat(64) }),
    );
    expect(result.rejected).toBe(false);
    expect(result.devices).toHaveLength(1);
    expect(result.devices[0]!.host).toBe("192.168.1.55");
    expect(result.devices[0]!.token).toBe("b".repeat(64));
  });
  it("不同 deviceId 同 IP 不误并（IP 复用）", () => {
    const before = [dev({ id: idA, deviceId: idA })];
    const result = upsertPairedDevice(before, dev({ id: idB, deviceId: idB }));
    expect(result.devices).toHaveLength(2);
  });
  it("满 4 台同机重配不拒绝，新机拒绝", () => {
    const four = [1, 2, 3, 4].map((i) =>
      dev({
        id: `id-${i}`,
        deviceId: `123e4567-e89b-12d3-a456-42661417400${i}`,
        host: `192.168.1.${10 + i}`,
      }),
    );
    const again = upsertPairedDevice(
      four,
      dev({ id: "id-1", deviceId: "123e4567-e89b-12d3-a456-426614174001", host: "192.168.1.99" }),
    );
    expect(again.rejected).toBe(false);
    expect(again.devices).toHaveLength(4);
    const fresh = upsertPairedDevice(
      four,
      dev({ id: "id-9", deviceId: "123e4567-e89b-12d3-a456-426614174009", host: "192.168.1.99" }),
    );
    expect(fresh.rejected).toBe(true);
  });
  it("deviceId 持久化往返不丢", () => {
    const parsed = parsePairedDevices([dev({ id: idA, deviceId: idA })]);
    expect(parsed[0]!.deviceId).toBe(idA);
  });
  it("verifyPairingAttempt：knownDevice 满员放行", () => {
    const state = { code: "123456", expiresAt: 2000, attempts: 0, used: false };
    const known = verifyPairingAttempt(state, {
      code: "123456", remoteIp: "192.168.1.10", pairedCount: 4, now: 1000, knownDevice: true,
    });
    expect(known.verdict.ok).toBe(true);
    const fresh = verifyPairingAttempt(state, {
      code: "123456", remoteIp: "192.168.1.10", pairedCount: 4, now: 1000,
    });
    expect(fresh.verdict.ok).toBe(false);
  });
  it("connect-request 响应带 deviceId", () => {
    const outcome = parseConnectResponse(200, {
      token: "a".repeat(64), phoneName: "vivo", phonePort: 49322, deviceId: idA.toUpperCase(),
    });
    expect(outcome.ok && outcome.deviceId).toBe(idA);
  });
});

describe("配对码状态回读决定展示", () => {
  const base = { name: "电脑", host: "192.168.1.5", port: 49321 };
  it("active 显示服务端码（自动刷新后的新码也以服务端为准）", () => {
    expect(
      pairingStatusAction({ ...base, active: true, reason: "active", code: "654321", expiresAt: 9999, refreshed: true }),
    ).toEqual({ kind: "show", code: "654321", expiresAt: 9999 });
  });
  it("voided 如实提示手动刷新，不展示旧码", () => {
    const action = pairingStatusAction({ ...base, active: false, reason: "voided", code: "111111", attemptsLeft: 0 });
    expect(action.kind).toBe("voided");
  });
  it("expired/none 不冒充可用", () => {
    expect(pairingStatusAction({ ...base, active: false, reason: "expired" }).kind).toBe("none");
  });
});
