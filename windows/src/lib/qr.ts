/**
 * Android 无线调试扫码配对的二维码内容。
 * 格式：WIFI:T:ADB;S:<服务名>;P:<配对码>;;
 * 手机扫码后会以该服务名广播 _adb-tls-pairing._tcp，电脑端用
 * `adb mdns services` 找到它，再 `adb pair <地址> <配对码>`。
 */

export function qrPayload(service: string, code: string): string {
  return `WIFI:T:ADB;S:${service};P:${code};;`;
}

const TOKEN_CHARS = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";

/** 生成随机 token；rng 可注入以便单测（默认 Math.random，仅作配对码非安全用途）。 */
export function randomToken(length: number, rng: () => number = Math.random): string {
  let out = "";
  for (let i = 0; i < length; i++) {
    const idx = Math.min(TOKEN_CHARS.length - 1, Math.floor(rng() * TOKEN_CHARS.length));
    out += TOKEN_CHARS[idx];
  }
  return out;
}

export interface PairingCredentials {
  service: string;
  code: string;
  payload: string;
}

export function generatePairingCredentials(
  rng: () => number = Math.random,
): PairingCredentials {
  const service = `adb-${randomToken(6, rng)}`;
  const code = randomToken(8, rng);
  return { service, code, payload: qrPayload(service, code) };
}
