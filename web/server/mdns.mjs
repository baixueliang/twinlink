/**
 * mDNS 浏览 _twinlink._tcp（零依赖，自实现最小 DNS-SD 查询/解析）。
 *
 * 为什么不用系统命令：Windows 没有内置 dns-sd/avahi，macOS 的 dns-sd 是流式
 * 输出不好收口。直接发 UDP 组播 PTR 查询（带 QU 位请对方单播回复），
 * 解析 PTR/SRV/A 记录拼出 {name, host, port}，三平台同一套代码。
 * 限制：防火墙/路由器 AP 隔离/组播被禁时发现不到，UI 提供手动输入 IP 兜底，
 * 走同一个 connect-request 协议。
 */
import dgram from "node:dgram";
import net from "node:net";
import { lanCandidates } from "./companion.mjs";

export const TWINLINK_SERVICE = "_twinlink._tcp.local";
const MDNS_ADDR = "224.0.0.251";
const MDNS_PORT = 5353;

/** 构造 PTR 查询包（QU 位：请单播回复到本机临时端口）。 */
export function buildMdnsQuery(service = TWINLINK_SERVICE) {
  const labels = service.split(".").filter(Boolean);
  const nameLen = labels.reduce((sum, l) => sum + 1 + Buffer.byteLength(l), 1);
  const buf = Buffer.alloc(12 + nameLen + 4);
  buf.writeUInt16BE(0, 0); // id
  buf.writeUInt16BE(0, 2); // flags: 标准查询
  buf.writeUInt16BE(1, 4); // qdcount
  let offset = 12;
  for (const label of labels) {
    const bytes = Buffer.from(label, "utf8");
    buf[offset++] = bytes.length;
    bytes.copy(buf, offset);
    offset += bytes.length;
  }
  buf[offset++] = 0;
  buf.writeUInt16BE(12, offset); // QTYPE PTR
  buf.writeUInt16BE(0x8001, offset + 2); // QCLASS IN + QU 位
  return buf;
}

/** 读压缩域名，返回 {name, next}（next 为原位置之后偏移）。坏包返回空名。 */
export function readDnsName(buf, start) {
  const labels = [];
  let offset = start;
  let next = null;
  let guard = 0;
  while (offset < buf.length && guard++ < 64) {
    const len = buf[offset];
    if (len === 0) {
      if (next === null) next = offset + 1;
      break;
    }
    if ((len & 0xc0) === 0xc0) {
      if (offset + 1 >= buf.length) break;
      const pointer = ((len & 0x3f) << 8) | buf[offset + 1];
      if (next === null) next = offset + 2;
      offset = pointer;
      continue;
    }
    if (offset + 1 + len > buf.length) break;
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString("utf8"));
    offset += 1 + len;
  }
  return { name: labels.join("."), next: next ?? offset };
}

/**
 * 解析一个 mDNS 响应包，提取 _twinlink._tcp 实例。
 * 返回 [{name, host, port}]；host 可能为空（只有 SRV 没等到 A 记录时），
 * 调用方在浏览窗口内合并多个包补齐。
 */
export function parseMdnsResponse(buf, service = TWINLINK_SERVICE) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return [];
  const qd = buf.readUInt16BE(4);
  const counts = [buf.readUInt16BE(6), buf.readUInt16BE(8), buf.readUInt16BE(10)];
  let offset = 12;
  for (let i = 0; i < qd; i++) {
    const { next } = readDnsName(buf, offset);
    offset = next + 4;
    if (offset > buf.length) return [];
  }
  const instances = new Map(); // instanceName -> {name, target, port}
  const addresses = new Map(); // targetHost -> ip
  const total = counts.reduce((a, b) => a + b, 0);
  for (let i = 0; i < total; i++) {
    if (offset >= buf.length) break;
    const { name, next } = readDnsName(buf, offset);
    if (next + 10 > buf.length) break;
    const type = buf.readUInt16BE(next);
    const rdlen = buf.readUInt16BE(next + 8);
    const rdata = next + 10;
    if (rdata + rdlen > buf.length) break;
    if (type === 12 && name.toLowerCase() === service.toLowerCase()) {
      // PTR: 服务 -> 实例名
      const instance = readDnsName(buf, rdata).name;
      if (instance && !instances.has(instance)) {
        instances.set(instance, { name: instanceLabel(instance, service), target: "", port: 49322 });
      }
    } else if (type === 33 && rdlen >= 7) {
      // SRV: priority/weight/port/target
      const port = buf.readUInt16BE(rdata + 4);
      const target = readDnsName(buf, rdata + 6).name;
      const prev = instances.get(name) ?? { name: instanceLabel(name, service), target: "", port };
      prev.target = target;
      prev.port = port;
      instances.set(name, prev);
    } else if (type === 1 && rdlen === 4) {
      addresses.set(name, [...buf.subarray(rdata, rdata + 4)].join("."));
    }
    offset = rdata + rdlen;
  }
  return [...instances.values()].map((inst) => ({
    name: inst.name,
    host: addresses.get(inst.target) ?? "",
    port: inst.port,
    target: inst.target,
  }));
}

function instanceLabel(instance, service) {
  const suffix = `.${service}`;
  const label = instance.toLowerCase().endsWith(suffix.toLowerCase())
    ? instance.slice(0, -suffix.length)
    : instance.split(".")[0];
  return label || "Android 手机";
}

/** 合并多个响应包的结果：同 target/host 合并补齐，丢掉没 IP 的。 */
export function mergeDiscovered(batches) {
  const byKey = new Map();
  for (const phone of batches.flat()) {
    const key = phone.host ? `${phone.host}:${phone.port}` : `target:${phone.target}`;
    const prev = byKey.get(key) ?? byKey.get(`target:${phone.target}`);
    const merged = { ...(prev ?? {}), ...phone, host: phone.host || prev?.host || "" };
    byKey.set(merged.host ? `${merged.host}:${merged.port}` : key, merged);
    if (merged.host) byKey.delete(`target:${phone.target}`);
  }
  return [...byKey.values()]
    .filter((p) => p.host)
    .map(({ name, host, port }) => ({ name, host, port }));
}


/* ---------------- 子网探活兜底（mDNS 不应答时） ----------------
 * 真机实测 vivo 手机伴侣 HTTP 在线（49322 /v1/ping 通）但 NSD 广播
 * 不应答 _twinlink 查询（同机 _adb-tls-connect 却应答），只靠 mDNS
 * 扫描永远为空。mDNS 无果时对局域网 /24 并行探活（约 0.6 秒），
 * 认 app=twinlink&role=phone 才算找到。与 Windows Rust 版同规则。 */
export const PHONE_PORT = 49322;

export function subnetProbeTargets(ifaces) {
  const targets = [];
  const seenNets = new Set();
  for (const iface of ifaces ?? []) {
    const parts = String(iface).split(".").map(Number);
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) continue;
    const netKey = parts.slice(0, 3).join(".");
    if (seenNets.has(netKey)) continue;
    if (seenNets.size >= 2) break;
    seenNets.add(netKey);
    for (let last = 1; last <= 254; last += 1) {
      const ip = `${netKey}.${last}`;
      if (ip !== iface && !targets.includes(ip)) targets.push(ip);
    }
  }
  return targets;
}

export function parsePingPhone(host, body) {
  let v;
  try {
    v = typeof body === "string" ? JSON.parse(body) : body;
  } catch {
    return null;
  }
  if (!v || v.app !== "twinlink" || v.role !== "phone") return null;
  const name = typeof v.name === "string" && v.name.trim() ? v.name.trim() : "Android 手机";
  return { name, host, port: PHONE_PORT };
}

function probeOnePhone(ip, fetchImpl) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: ip, port: PHONE_PORT, timeout: 600 });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      socket.destroy();
      resolve(v);
    };
    socket.on("timeout", () => finish(null));
    socket.on("error", () => finish(null));
    socket.on("connect", async () => {
      socket.destroy();
      try {
        const resp = await fetchImpl(`http://${ip}:${PHONE_PORT}/v1/ping`, {
          signal: AbortSignal.timeout(1200),
        });
        if (!resp.ok) return finish(null);
        finish(parsePingPhone(ip, await resp.text()));
      } catch {
        finish(null);
      }
    });
  });
}

export async function probeSubnetPhones(ifaces, { fetchImpl = fetch } = {}) {
  const targets = subnetProbeTargets(ifaces);
  const found = await Promise.all(targets.map((ip) => probeOnePhone(ip, fetchImpl)));
  return found.filter(Boolean);
}

/**
 * 浏览局域网 _twinlink._tcp：每个局域网接口各发一份查询（绑接口 +
 * setMulticastInterface），窗口内收集响应。开着代理 TUN 时默认接口是
 * 虚拟网卡，组播进不去真实 Wi-Fi，手机在广播也扫不到（真机实测：
 * 绑 WLAN 立刻收到、默认接口零回复）。没有候选接口回退默认接口。
 * socketImpl / interfaces 可注入以便单测；失败返回 {phones:[], note} 不抛。
 */
export function browseTwinlink({ timeoutMs = 2500, socketImpl = dgram, interfaces, probeImpl } = {}) {
  return new Promise((resolve) => {
    const candidates = interfaces === undefined ? lanCandidates() : lanCandidates(interfaces);
    const ifaces = candidates.length ? candidates.slice(0, 6) : [null];
    const sockets = [];
    const batches = [];
    let settled = false;
    const finish = (note) => {
      if (settled) return;
      settled = true;
      for (const s of sockets) {
        try {
          s.close();
        } catch {
          /* 已关 */
        }
      }
      const phones = mergeDiscovered(batches);
      const done = (list) =>
        resolve({
          phones: list,
          note: list.length
            ? ""
            : (note ??
              "没发现手机：确认手机 TwinLink 已打开、与电脑同一 Wi-Fi；也可以手动输入手机 IP"),
        });
      if (phones.length) {
        done(phones);
        return;
      }
      // mDNS 无果 -> 子网探活兜底（手机 NSD 不应答的真机形态）。
      const probe = probeImpl ?? ((ifaces) => probeSubnetPhones(ifaces));
      Promise.resolve()
        .then(() => probe(candidates))
        .then((found) => done(Array.isArray(found) ? found : []))
        .catch(() => done([]));
    };
    const query = buildMdnsQuery();
    let opened = 0;
    for (const iface of ifaces) {
      let socket;
      try {
        socket = socketImpl.createSocket({ type: "udp4", reuseAddr: true });
      } catch (err) {
        if (!sockets.length && iface === ifaces[ifaces.length - 1]) {
          finish(`mDNS 不可用（${err.message}），请手动输入手机 IP`);
          return;
        }
        continue;
      }
      sockets.push(socket);
      socket.on("message", (msg) => {
        try {
          batches.push(parseMdnsResponse(msg));
        } catch {
          /* 坏包忽略 */
        }
      });
      socket.on("error", () => {
        /* 单个接口失败不拖垮整轮扫描，等超时给提示 */
      });
      const onBound = () => {
        opened += 1;
        try {
          socket.setMulticastTTL(255);
        } catch {
          /* 部分平台不支持，忽略 */
        }
        if (iface) {
          try {
            socket.setMulticastInterface(iface);
          } catch {
            /* 绑不上就靠 bind 地址 */
          }
          try {
            socket.addMembership(MDNS_ADDR, iface);
          } catch {
            /* QU 单播回复仍可达 */
          }
        }
        const send = () => {
          try {
            socket.send(query, MDNS_PORT, MDNS_ADDR, () => {});
          } catch {
            /* 发送失败等超时给提示 */
          }
        };
        send();
        setTimeout(send, Math.min(800, timeoutMs / 2)).unref?.();
      };
      if (iface) socket.bind(0, iface, onBound);
      else socket.bind(0, onBound);
    }
    if (!sockets.length) {
      finish("mDNS 不可用，请手动输入手机 IP");
      return;
    }
    void opened;
    setTimeout(() => finish(), timeoutMs).unref?.();
  });
}
