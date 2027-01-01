//! 伴侣通道（Windows 桌面端）：与手机 TwinLink 的 /v1 协议，std 网络零新依赖
//! （仅 serde_json，本就是 Tauri 的传递依赖）。
//!
//! 桌面监听 49321（局域网），手机监听 49322：
//! - POST 手机 /v1/connect-request {desktopName,desktopHost,desktopPort}
//!   -> 200 {token,phoneName,phonePort} / 403 拒绝 / 408 超时
//! - GET/POST /v1/settings（需 token）{clipboardDesktopToPhone,
//!   clipboardPhoneToDesktop, notificationSync,
//!   notificationMode:"all"|"code"|"important", importantApps:[]}
//!   默认全开 mode=all；任一端改动推送对方、各自持久化。
//! - POST /v1/pair {code,phoneName,phoneHost,phonePort}：手机扫电脑二维码配对，
//!   码 6 位/5 分钟/一次性/失败 5 次作废/仅局域网/上限 4 台，
//!   成功 200 {token,desktopName}，失败 401/403。
//! - POST /v1/clipboard {text}、POST /v1/notifications {app,title,text,code?}
//!   （需 token）：入队等前端轮询；方向开关/通知过滤在前端把关
//!   （关时不应用剪贴板、不弹通知）。
//! - mDNS 浏览 _twinlink._tcp：自实现 UDP 组播 PTR 查询（QU 位单播回复），
//!   Windows 无内置 dns-sd，这是三平台一致的做法；防火墙/AP 隔离时发现不到，
//!   UI 提供手动输入 IP 走同一 connect-request。
//!   token 校验：Authorization: Bearer <token> 或 x-twinlink-token 头任一匹配；
//!   未配对（无 token 在册）时 /v1/* 一律 401。

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Ipv4Addr, TcpListener, TcpStream, UdpSocket};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PHONE_PORT: u16 = 49322;
pub const DESKTOP_PORT: u16 = 49321;
const SERVICE: &str = "_twinlink._tcp.local";

pub fn default_settings() -> Value {
    json!({
        "clipboardDesktopToPhone": true,
        "clipboardPhoneToDesktop": true,
        "notificationSync": true,
        "notificationMode": "all",
        "importantApps": [],
        "verificationCodeAlways": true,
    })
}

/// 防御式规范化设置 JSON：坏字段回退默认（与前端 normalizeSyncSettings 同规则）。
pub fn normalize_settings(raw: &Value) -> Value {
    let get_bool = |key: &str| raw.get(key).and_then(Value::as_bool).unwrap_or(true);
    let mode = raw
        .get("notificationMode")
        .and_then(Value::as_str)
        .filter(|m| matches!(*m, "all" | "code" | "important"))
        .unwrap_or("all");
    let mut apps: Vec<String> = Vec::new();
    if let Some(list) = raw.get("importantApps").and_then(Value::as_array) {
        for item in list {
            if let Some(s) = item.as_str() {
                let s = s.trim().to_string();
                if !s.is_empty() && !apps.contains(&s) {
                    apps.push(s);
                }
            }
            if apps.len() >= 50 {
                break;
            }
        }
    }
    json!({
        "clipboardDesktopToPhone": get_bool("clipboardDesktopToPhone"),
        "clipboardPhoneToDesktop": get_bool("clipboardPhoneToDesktop"),
        "notificationSync": get_bool("notificationSync"),
        "notificationMode": mode,
        "importantApps": apps,
        "verificationCodeAlways": get_bool("verificationCodeAlways"),
    })
}

#[derive(Serialize, Clone)]
pub struct PhoneNotification {
    pub app: String,
    pub title: String,
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    pub at: u64,
}

#[derive(Clone)]
struct PairingCode {
    code: String,
    expires_at_ms: u64,
    attempts: u32,
    used: bool,
}

#[derive(Serialize, Clone)]
pub struct PairingEvent {
    pub token: String,
    #[serde(rename = "deviceId")]
    pub device_id: String,
    #[serde(rename = "phoneName")]
    pub phone_name: String,
    #[serde(rename = "phoneHost")]
    pub phone_host: String,
    #[serde(rename = "phonePort")]
    pub phone_port: u16,
}

/// 已配对设备记录（落盘 ~/.twinlink/companion-pairings.json，重启恢复）。
#[derive(Serialize, Deserialize, Clone, Default)]
pub struct PairedDeviceRecord {
    pub token: String,
    #[serde(rename = "deviceId", default)]
    pub device_id: String,
    #[serde(rename = "phoneName", default)]
    pub phone_name: String,
    #[serde(rename = "phoneHost", default)]
    pub phone_host: String,
    #[serde(rename = "phonePort", default)]
    pub phone_port: u16,
    #[serde(rename = "updatedAt", default)]
    pub updated_at: u64,
}

/// 配对码状态回读（前端展示以此为准；过期/已用自动换新码，作废如实回 voided）。
#[derive(Serialize, Clone)]
pub struct PairingCodeStatus {
    pub active: bool,
    pub reason: String,
    pub code: Option<String>,
    #[serde(rename = "expiresAt")]
    pub expires_at: Option<u64>,
    #[serde(rename = "remainingMs")]
    pub remaining_ms: u64,
    #[serde(rename = "attemptsLeft")]
    pub attempts_left: u32,
    pub refreshed: bool,
    pub name: String,
    pub host: String,
    pub port: u16,
}

#[derive(Default)]
struct Inner {
    settings: Option<Value>,
    devices: Vec<PairedDeviceRecord>,
    notifications: Vec<PhoneNotification>,
    clipboard: Vec<String>,
    settings_from_phone: Option<String>,
    pairing_code: Option<PairingCode>,
    pairings: Vec<PairingEvent>,
    desktop_name: String,
}

pub const PAIRING_CODE_TTL_MS: u64 = 5 * 60 * 1000;
pub const PAIRING_MAX_ATTEMPTS: u32 = 5;
pub const PAIRING_MAX_DEVICES: usize = 4;
/// 配对 token 定死 32 字节随机数 -> 64 位小写 hex，与安卓 isValidTokenFormat 一致。
pub const PAIRING_TOKEN_BYTES: usize = 32;

pub fn is_valid_pairing_token(token: &str) -> bool {
    token.len() == 64
        && token
            .chars()
            .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
}

/// 手机稳定身份（安卓持久化 UUID）；非法/缺失返回空串走 host 兜底。
pub fn normalize_device_id(raw: &str) -> String {
    let s = raw.trim().to_lowercase();
    if (8..=64).contains(&s.len())
        && s.chars().all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase() || c == '-')
    {
        s
    } else {
        String::new()
    }
}

fn normalize_host(raw: &str) -> String {
    let s = raw.trim().to_lowercase();
    let s = s.trim_end_matches('.');
    s.strip_suffix(".local").unwrap_or(s).to_string()
}

/// 两条记录是否同一台手机：deviceId 都在只认 deviceId（IP 复用不误并）；
/// 任一缺 deviceId（旧版）退回 host 相同判定，同机重配不占名额。
pub fn same_device_identity(a: &PairedDeviceRecord, b: &PairedDeviceRecord) -> bool {
    let (id_a, id_b) = (
        normalize_device_id(&a.device_id),
        normalize_device_id(&b.device_id),
    );
    if !id_a.is_empty() && !id_b.is_empty() {
        return id_a == id_b;
    }
    let (host_a, host_b) = (normalize_host(&a.phone_host), normalize_host(&b.phone_host));
    !host_a.is_empty() && host_a == host_b
}

fn sanitize_device(mut entry: PairedDeviceRecord) -> Option<PairedDeviceRecord> {
    entry.token = entry.token.trim().to_string();
    if entry.token.is_empty() {
        return None;
    }
    entry.device_id = normalize_device_id(&entry.device_id);
    entry.phone_name = {
        let name = entry.phone_name.trim().chars().take(64).collect::<String>();
        if name.is_empty() { "Android 手机".to_string() } else { name }
    };
    entry.phone_host = normalize_host(&entry.phone_host);
    if entry.phone_port == 0 {
        entry.phone_port = PHONE_PORT;
    }
    if entry.updated_at == 0 {
        entry.updated_at = now_ms();
    }
    Some(entry)
}

/// 记录清理：同 token/同身份只留最新，上限 4 台留最近更新的。
fn prune_devices(entries: Vec<PairedDeviceRecord>) -> Vec<PairedDeviceRecord> {
    let mut clean: Vec<_> = entries.into_iter().filter_map(sanitize_device).collect();
    clean.sort_by_key(|e| std::cmp::Reverse(e.updated_at));
    let mut kept: Vec<PairedDeviceRecord> = Vec::new();
    for entry in clean {
        if kept
            .iter()
            .any(|k| k.token == entry.token || same_device_identity(k, &entry))
        {
            continue;
        }
        kept.push(entry);
        if kept.len() >= PAIRING_MAX_DEVICES {
            break;
        }
    }
    kept.reverse();
    kept
}

/// 已配对记录落盘位置：~/.twinlink/companion-pairings.json（env 可覆盖）。
pub fn default_store_path() -> Option<std::path::PathBuf> {
    if let Ok(path) = std::env::var("TWINLINK_COMPANION_STORE") {
        if !path.trim().is_empty() {
            return Some(std::path::PathBuf::from(path.trim()));
        }
    }
    let home = std::env::var_os("USERPROFILE").or_else(|| std::env::var_os("HOME"))?;
    Some(
        std::path::PathBuf::from(home)
            .join(".twinlink")
            .join("companion-pairings.json"),
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// OS 随机字节（配对码/token）：Windows BCryptGenRandom，其余 /dev/urandom，
/// 都不可用时退回时间混合（仅兜底，正常系统不会走到）。
pub(crate) fn random_bytes(len: usize) -> Vec<u8> {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Security::Cryptography::{
            BCryptGenRandom, BCRYPT_USE_SYSTEM_PREFERRED_RNG,
        };
        let mut buf = vec![0u8; len];
        let status = unsafe {
            BCryptGenRandom(
                std::ptr::null_mut(),
                buf.as_mut_ptr(),
                len as u32,
                BCRYPT_USE_SYSTEM_PREFERRED_RNG,
            )
        };
        if status == 0 {
            return buf;
        }
    }
    #[cfg(not(windows))]
    {
        use std::io::Read as _;
        let mut buf = vec![0u8; len];
        if let Ok(mut file) = std::fs::File::open("/dev/urandom") {
            if file.read_exact(&mut buf).is_ok() {
                return buf;
            }
        }
    }
    let mut seed = now_ms() ^ (std::process::id() as u64) << 32;
    (0..len)
        .map(|_| {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            (seed & 0xff) as u8
        })
        .collect()
}

/// 仅局域网地址（私有/回环/链路本地），与前端 lib/pairing 同规则。
pub fn is_lan_address(ip: &str) -> bool {
    let s = ip.trim().to_lowercase();
    let s = s.strip_prefix("::ffff:").unwrap_or(&s);
    if s.contains(':') {
        return s == "::1" || s.starts_with("fe80:") || s.starts_with("fc") || s.starts_with("fd");
    }
    let parts: Vec<&str> = s.split('.').collect();
    if parts.len() != 4 {
        return false;
    }
    let nums: Vec<u32> = match parts
        .iter()
        .map(|p| p.parse::<u32>())
        .collect::<Result<Vec<u32>, _>>()
    {
        Ok(n) if n.iter().all(|v| *v <= 255) => n,
        _ => return false,
    };
    let (a, b) = (nums[0], nums[1]);
    a == 10
        || a == 127
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 168)
        || (a == 169 && b == 254)
}

/// 伴侣状态（Tauri managed state）：设置副本、已配对设备记录、待前端消费的事件队列。
/// 生产用 persistent() 落盘恢复；default() 只存内存（单测）。
#[derive(Default, Clone)]
pub struct CompanionState {
    inner: Arc<Mutex<Inner>>,
    store_path: Option<std::path::PathBuf>,
}

impl CompanionState {
    /// 生产构造：启动即从落盘文件恢复已配对记录，手机回连不必等前端登记。
    pub fn persistent() -> Self {
        Self::with_store_path(default_store_path())
    }

    pub fn with_store_path(store_path: Option<std::path::PathBuf>) -> Self {
        let state = CompanionState {
            inner: Arc::new(Mutex::new(Inner::default())),
            store_path,
        };
        if let Some(path) = &state.store_path {
            match std::fs::read_to_string(path) {
                Ok(text) => match serde_json::from_str::<Value>(&text) {
                    Ok(parsed) => {
                        let list = parsed
                            .get("devices")
                            .cloned()
                            .unwrap_or_else(|| parsed.clone());
                        let records: Vec<PairedDeviceRecord> =
                            serde_json::from_value(list).unwrap_or_default();
                        state.lock().devices = prune_devices(records);
                    }
                    Err(err) => {
                        let backup = format!("{}.corrupt-{}", path.display(), now_ms());
                        let _ = std::fs::rename(path, &backup);
                        eprintln!("已配对记录文件读不了（{err}），已改名留证，按无记录启动");
                    }
                },
                Err(err) if err.kind() != std::io::ErrorKind::NotFound => {
                    // 坏文件改名留证后按无记录启动，前端登记可重建。
                    let backup = format!("{}.corrupt-{}", path.display(), now_ms());
                    let _ = std::fs::rename(path, &backup);
                    eprintln!("已配对记录文件读不了（{err}），已改名留证，按无记录启动");
                }
                _ => {}
            }
        }
        state
    }

    fn persist_devices(&self, devices: &[PairedDeviceRecord]) {
        let Some(path) = &self.store_path else { return };
        let body = json!({ "v": 1, "devices": devices }).to_string();
        let write = (|| -> std::io::Result<()> {
            if let Some(dir) = path.parent() {
                std::fs::create_dir_all(dir)?;
            }
            let tmp = path.with_extension(format!("json.tmp-{}", std::process::id()));
            std::fs::write(&tmp, body)?;
            std::fs::rename(&tmp, path)
        })();
        if let Err(err) = write {
            eprintln!("已配对记录落盘失败（{err}），重启后需前端重新登记");
        }
    }

    /// 登记/替换一条记录：同身份旧 token 先清掉，再入册并落盘。
    fn upsert_device(&self, entry: PairedDeviceRecord) {
        let devices = {
            let mut inner = self.lock();
            inner
                .devices
                .retain(|d| d.token != entry.token && !same_device_identity(d, &entry));
            inner.devices.push(entry);
            inner.devices = prune_devices(std::mem::take(&mut inner.devices));
            inner.devices.clone()
        };
        self.persist_devices(&devices);
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        // 锁中毒时取回内部数据继续用，不让伴侣通道整体瘫痪。
        self.inner.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn settings(&self) -> Value {
        self.lock()
            .settings
            .clone()
            .unwrap_or_else(default_settings)
    }

    pub fn set_settings_from_desktop(&self, settings: &Value) -> Value {
        let normalized = normalize_settings(settings);
        self.lock().settings = Some(normalized.clone());
        normalized
    }

    fn set_settings_from_phone(&self, settings: &Value) -> Value {
        let normalized = normalize_settings(settings);
        let mut inner = self.lock();
        inner.settings = Some(normalized.clone());
        inner.settings_from_phone = Some(normalized.to_string());
        normalized
    }

    /// 已配对记录回读（前端启动合并恢复用；含 token，只走本地 invoke）。
    pub fn list_devices(&self) -> Vec<PairedDeviceRecord> {
        self.lock().devices.clone()
    }

    /// 前端登记已配对设备：默认合并（同身份替换旧 token、不清服务端已有记录，
    /// 前端本地记录丢了时启动登记空列表不能把恢复记录清掉）；
    /// authoritative=true 以该列表为准撤销（解除配对）。
    pub fn set_devices(&self, devices: Vec<PairedDeviceRecord>, authoritative: bool) {
        if authoritative {
            let devices = prune_devices(devices);
            self.lock().devices = devices.clone();
            self.persist_devices(&devices);
            return;
        }
        for entry in devices.into_iter().filter_map(sanitize_device) {
            let known = {
                let inner = self.lock();
                inner
                    .devices
                    .iter()
                    .any(|d| d.token == entry.token || same_device_identity(d, &entry))
            };
            // 满员时新身份不静默踢掉旧设备（前端上限判定先行，这里兜底不登记）。
            if !known && self.lock().devices.len() >= PAIRING_MAX_DEVICES {
                continue;
            }
            self.upsert_device(entry);
        }
    }

    /// 旧版只登记 token 字符串（身份未知；已有记录身份信息保留）。
    pub fn set_tokens(&self, tokens: Vec<String>) {
        let devices = tokens
            .into_iter()
            .filter(|t| !t.is_empty())
            .map(|token| {
                let mut entry = self
                    .lock()
                    .devices
                    .iter()
                    .find(|d| d.token == token)
                    .cloned()
                    .unwrap_or_default();
                entry.token = token;
                entry
            })
            .collect();
        self.set_devices(devices, false);
    }

    fn token_accepted(&self, provided: Option<&str>) -> bool {
        match provided {
            Some(token) if !token.is_empty() => {
                self.lock().devices.iter().any(|d| d.token == token)
            }
            _ => false,
        }
    }

    fn push_notification(&self, n: PhoneNotification) {
        let mut inner = self.lock();
        inner.notifications.push(n);
        let overflow = inner.notifications.len().saturating_sub(50);
        if overflow > 0 {
            inner.notifications.drain(0..overflow);
        }
    }

    fn push_clipboard(&self, text: String) {
        let mut inner = self.lock();
        inner.clipboard.push(text);
        let overflow = inner.clipboard.len().saturating_sub(20);
        if overflow > 0 {
            inner.clipboard.drain(0..overflow);
        }
    }

    fn pairing_status_locked(&self, inner: &Inner, refreshed: bool) -> PairingCodeStatus {
        let name = if inner.desktop_name.is_empty() {
            "TwinLink 电脑".to_string()
        } else {
            inner.desktop_name.clone()
        };
        match &inner.pairing_code {
            None => PairingCodeStatus {
                active: false,
                reason: "none".to_string(),
                code: None,
                expires_at: None,
                remaining_ms: 0,
                attempts_left: PAIRING_MAX_ATTEMPTS,
                refreshed,
                name,
                host: lan_address(),
                port: DESKTOP_PORT,
            },
            Some(pairing) => {
                let remaining_ms = pairing.expires_at_ms.saturating_sub(now_ms());
                let voided = pairing.attempts >= PAIRING_MAX_ATTEMPTS;
                let reason = if pairing.used {
                    "used"
                } else if voided {
                    "voided"
                } else if remaining_ms == 0 {
                    "expired"
                } else {
                    "active"
                };
                PairingCodeStatus {
                    active: reason == "active",
                    reason: reason.to_string(),
                    code: Some(pairing.code.clone()),
                    expires_at: Some(pairing.expires_at_ms),
                    remaining_ms,
                    attempts_left: PAIRING_MAX_ATTEMPTS.saturating_sub(pairing.attempts),
                    refreshed,
                    name,
                    host: lan_address(),
                    port: DESKTOP_PORT,
                }
            }
        }
    }

    fn issue_code_locked(&self, inner: &mut Inner) {
        let bytes = random_bytes(4);
        let num = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]) % 1_000_000;
        inner.pairing_code = Some(PairingCode {
            code: format!("{num:06}"),
            expires_at_ms: now_ms() + PAIRING_CODE_TTL_MS,
            attempts: 0,
            used: false,
        });
        if inner.desktop_name.is_empty() {
            inner.desktop_name = "TwinLink 电脑".to_string();
        }
        // 过期自动换新码（后台线程到点检查；手动刷新换了码则旧线程自动失效）。
        // 已用/失败作废不自动换：作废须手动刷新，防绕过限次爆破。
        let expires_at = inner.pairing_code.as_ref().unwrap().expires_at_ms;
        let state = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(PAIRING_CODE_TTL_MS + 50));
            let mut inner = state.lock();
            let should_refresh = matches!(
                &inner.pairing_code,
                Some(pc) if pc.expires_at_ms == expires_at
                    && !pc.used
                    && pc.attempts < PAIRING_MAX_ATTEMPTS
                    && now_ms() > pc.expires_at_ms
            );
            if should_refresh {
                state.issue_code_locked(&mut inner);
            }
        });
    }

    /// 生成/刷新配对码（6 位，5 分钟，一次性）；旧码立即作废。
    pub fn issue_pairing_code(&self, desktop_name: &str) -> (String, u64, String) {
        let mut inner = self.lock();
        if !desktop_name.trim().is_empty() {
            inner.desktop_name = desktop_name.trim().to_string();
        }
        self.issue_code_locked(&mut inner);
        let pairing = inner.pairing_code.clone().unwrap();
        (pairing.code, pairing.expires_at_ms, inner.desktop_name.clone())
    }

    /// 配对码状态回读：无码/已用/已过期服务端自动换新码（refreshed=true）；
    /// 失败作废如实回 voided、不自动换码，须用户手动刷新。
    pub fn pairing_code_status(&self) -> PairingCodeStatus {
        let mut inner = self.lock();
        let status = self.pairing_status_locked(&inner, false);
        if status.reason == "voided" || status.active {
            return status;
        }
        self.issue_code_locked(&mut inner);
        self.pairing_status_locked(&inner, true)
    }

    /// 手机扫码配对校验：仅局域网 403；码过期/已用/失败超限/不对 401；
    /// 码对但新设备且已满 4 台 403（同机重配认 deviceId/host，不占名额、
    /// 替换旧 token）。成功发 32 字节 token 并登记落盘、入队 pairing 事件。
    pub fn attempt_pair(
        &self,
        code: Option<&str>,
        phone_name: &str,
        phone_host: &str,
        phone_port: u16,
        device_id: &str,
        remote_ip: &str,
    ) -> (u16, String) {
        if !is_lan_address(remote_ip) {
            return (403, json!({"error": "仅局域网内可配对"}).to_string());
        }
        let mut inner = self.lock();
        let Some(pairing) = inner.pairing_code.clone() else {
            return (
                401,
                json!({"error": "配对码已过期或已使用，请刷新二维码"}).to_string(),
            );
        };
        if pairing.used || now_ms() > pairing.expires_at_ms {
            return (
                401,
                json!({"error": "配对码已过期或已使用，请刷新二维码"}).to_string(),
            );
        }
        if pairing.attempts >= PAIRING_MAX_ATTEMPTS {
            return (
                401,
                json!({"error": "配对码失败次数过多，已作废，请刷新二维码"}).to_string(),
            );
        }
        if code != Some(pairing.code.as_str()) {
            let attempts = pairing.attempts + 1;
            if let Some(current) = inner.pairing_code.as_mut() {
                current.attempts = attempts;
            }
            let message = if attempts >= PAIRING_MAX_ATTEMPTS {
                "配对码失败次数过多，已作废，请刷新二维码"
            } else {
                "配对码不对"
            };
            return (401, json!({"error": message}).to_string());
        }
        let entry = PairedDeviceRecord {
            token: "pending".to_string(),
            device_id: normalize_device_id(device_id),
            phone_name: phone_name.to_string(),
            phone_host: if phone_host.is_empty() {
                remote_ip.to_string()
            } else {
                phone_host.to_string()
            },
            phone_port,
            updated_at: now_ms(),
        };
        let known = inner
            .devices
            .iter()
            .any(|d| same_device_identity(d, &entry));
        if !known && inner.devices.len() >= PAIRING_MAX_DEVICES {
            return (403, json!({"error": "配对已满 4 台"}).to_string());
        }
        if let Some(current) = inner.pairing_code.as_mut() {
            current.used = true;
        }
        let token: String = random_bytes(PAIRING_TOKEN_BYTES)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let desktop_name = if inner.desktop_name.is_empty() {
            "TwinLink 电脑".to_string()
        } else {
            inner.desktop_name.clone()
        };
        let mut entry = sanitize_device(PairedDeviceRecord {
            token: token.clone(),
            ..entry
        })
        .unwrap();
        entry.updated_at = now_ms();
        inner.pairings.push(PairingEvent {
            token: token.clone(),
            device_id: entry.device_id.clone(),
            phone_name: entry.phone_name.clone(),
            phone_host: entry.phone_host.clone(),
            phone_port: entry.phone_port,
        });
        drop(inner);
        self.upsert_device(entry);
        (
            200,
            json!({"token": token, "desktopName": desktop_name}).to_string(),
        )
    }

    /// 前端轮询取走事件（drain 语义）。
    pub fn drain_events(&self) -> CompanionEvents {
        let mut inner = self.lock();
        CompanionEvents {
            notifications: std::mem::take(&mut inner.notifications),
            clipboard: std::mem::take(&mut inner.clipboard),
            settings: inner.settings_from_phone.take(),
            pairings: std::mem::take(&mut inner.pairings),
        }
    }
}

#[derive(Serialize)]
pub struct CompanionEvents {
    pub notifications: Vec<PhoneNotification>,
    pub clipboard: Vec<String>,
    pub settings: Option<String>,
    pub pairings: Vec<PairingEvent>,
}

/* ---------------- 本机局域网地址 ---------------- */

/// 私有局域网 IPv4 排序分：192.168 最优先（家用 Wi-Fi），10 次之，
/// 172.16/12 最后（常是 Hyper-V/虚拟网卡）。非私有返回 None：
/// TUN 的 198.18/15、Tailscale 的 100.64/10、链路本地都不算局域网。
pub fn lan_candidate_rank(ip: &Ipv4Addr) -> Option<u8> {
    let o = ip.octets();
    match (o[0], o[1]) {
        (192, 168) => Some(0),
        (10, _) => Some(1),
        (172, 16..=31) => Some(2),
        _ => None,
    }
}

/// 从 ipconfig 输出里挑局域网 IPv4 候选（纯函数可单测）。
/// 只认带 IPv4 字样的行（各语言 Windows 该行都含 IPv4），
/// 按 rank 排序去重。真机教训：开着代理 TUN 时默认路由走虚拟网卡，
/// UDP connect 8.8.8.8 选出来的是 198.18.x，手机回连不到；
/// 组播查询不绑接口同样被 TUN 吞掉，扫描永远扫不到手机。
pub fn parse_lan_candidates(ipconfig_out: &str) -> Vec<Ipv4Addr> {
    let mut found: Vec<(u8, Ipv4Addr)> = Vec::new();
    for line in ipconfig_out.lines() {
        if !line.contains("IPv4") {
            continue;
        }
        for token in line.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
            if let Ok(ip) = token.parse::<Ipv4Addr>() {
                if let Some(rank) = lan_candidate_rank(&ip) {
                    if !found.iter().any(|(_, x)| *x == ip) {
                        found.push((rank, ip));
                    }
                }
            }
        }
    }
    found.sort_by_key(|(rank, _)| *rank);
    found.into_iter().map(|(_, ip)| ip).collect()
}

/// 本机局域网接口 IPv4 候选（Windows 跑 ipconfig 枚举；其他平台返回空，
/// 调用方回退默认接口行为）。上限 6 个防虚拟网卡太多拖慢扫描。
pub fn lan_candidates() -> Vec<Ipv4Addr> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        if let Ok(out) = std::process::Command::new("ipconfig")
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        {
            let mut list = parse_lan_candidates(&String::from_utf8_lossy(&out.stdout));
            list.truncate(6);
            return list;
        }
    }
    Vec::new()
}

/// 本机局域网 IPv4：优先真实局域网接口（192.168 优先），
/// 没有候选才回退 UDP connect 选路由（可能选到 TUN，仅兜底）。
pub fn lan_address() -> String {
    if let Some(ip) = lan_candidates().first() {
        return ip.to_string();
    }
    let socket = match UdpSocket::bind("0.0.0.0:0") {
        Ok(s) => s,
        Err(_) => return String::new(),
    };
    if socket.connect("8.8.8.8:80").is_err() {
        return String::new();
    }
    match socket.local_addr() {
        Ok(addr) => addr.ip().to_string(),
        Err(_) => String::new(),
    }
}

/// 朝目标手机的本机地址：UDP connect 只选路由不发包，
/// 到局域网手机选出的必然是同网段接口，TUN 也绕不过去。
/// 结果不是私有地址时回退 lan_address()。
pub fn lan_address_for(host: &str) -> String {
    if let Ok(socket) = UdpSocket::bind("0.0.0.0:0") {
        if socket.connect(format!("{host}:49322")).is_ok() {
            if let Ok(addr) = socket.local_addr() {
                if let std::net::IpAddr::V4(ip) = addr.ip() {
                    if lan_candidate_rank(&ip).is_some() {
                        return ip.to_string();
                    }
                }
            }
        }
    }
    lan_address()
}

/// 给 UDP socket 指定组播出口接口（IP_MULTICAST_IF）。
/// Rust std 没有 set_multicast_if_v4，Windows 直调 ws2_32 setsockopt；
/// 只 bind 接口 IP 不够（真机实测组播仍走默认 TUN 接口、无回复）。
#[cfg(windows)]
fn set_multicast_if(socket: &UdpSocket, iface: &Ipv4Addr) {
    use std::os::windows::io::AsRawSocket;
    #[link(name = "ws2_32")]
    extern "system" {
        fn setsockopt(
            s: usize,
            level: i32,
            optname: i32,
            optval: *const u8,
            optlen: i32,
        ) -> i32;
    }
    const IPPROTO_IP: i32 = 0;
    const IP_MULTICAST_IF: i32 = 9;
    let octets = iface.octets();
    unsafe {
        setsockopt(
            socket.as_raw_socket() as usize,
            IPPROTO_IP,
            IP_MULTICAST_IF,
            octets.as_ptr(),
            4,
        );
    }
}

#[cfg(not(windows))]
fn set_multicast_if(_socket: &UdpSocket, _iface: &Ipv4Addr) {}

/* ---------------- HTTP 客户端（桌面 -> 手机） ---------------- */

pub struct HttpResponse {
    pub status: u16,
    pub body: String,
}

/// 最小 HTTP/1.1 客户端：够 /v1 JSON 往返用，支持 Content-Length 与 chunked。
pub fn http_request(
    host: &str,
    port: u16,
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<&str>,
    timeout: Duration,
) -> Result<HttpResponse, String> {
    let addr = format!("{host}:{port}");
    // 用户代理（默认关、局域网默认直连）在这里生效：只影响 TwinLink 联网。
    let mut stream = crate::user_proxy::connect_stream(host, port, timeout)?;
    stream
        .set_read_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    stream
        .set_write_timeout(Some(timeout))
        .map_err(|e| e.to_string())?;
    let body = body.unwrap_or("");
    let mut request = format!(
        "{method} {path} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n",
        body.len()
    );
    if let Some(token) = token {
        request.push_str(&format!(
            "Authorization: Bearer {token}\r\nx-twinlink-token: {token}\r\n"
        ));
    }
    request.push_str("\r\n");
    request.push_str(body);
    stream
        .write_all(request.as_bytes())
        .map_err(|e| format!("发送请求失败：{e}"))?;
    let mut raw = Vec::new();
    stream
        .read_to_end(&mut raw)
        .map_err(|e| format!("读取手机响应失败：{e}"))?;
    parse_http_response(&raw)
}

pub fn parse_http_response(raw: &[u8]) -> Result<HttpResponse, String> {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = text
        .split_once("\r\n\r\n")
        .ok_or_else(|| "手机响应格式不对".to_string())?;
    let status: u16 = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| "手机响应没有状态码".to_string())?;
    let chunked = head.to_lowercase().contains("transfer-encoding: chunked");
    let body = if chunked {
        decode_chunked(body)
    } else {
        body.to_string()
    };
    Ok(HttpResponse { status, body })
}

fn decode_chunked(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    while let Some((size_line, after)) = rest.split_once("\r\n") {
        let Ok(size) = usize::from_str_radix(size_line.trim(), 16) else {
            break;
        };
        if size == 0 {
            break;
        }
        let take = size.min(after.len());
        out.push_str(&after[..take]);
        rest = after[take..].strip_prefix("\r\n").unwrap_or(&after[take..]);
    }
    out
}

/* ---------------- HTTP 服务端（手机 -> 桌面 /v1） ---------------- */

/// 启动伴侣监听线程（49321）。端口被占返回 Err，调用方只记日志不拦主程序。
pub fn start_server(state: CompanionState) -> Result<(), String> {
    let listener = TcpListener::bind(("0.0.0.0", DESKTOP_PORT))
        .map_err(|e| format!("伴侣通道监听 {DESKTOP_PORT} 失败：{e}"))?;
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            match stream {
                Ok(stream) => {
                    let state = state.clone();
                    std::thread::spawn(move || handle_connection(&state, stream));
                }
                Err(_) => break,
            }
        }
    });
    Ok(())
}

fn handle_connection(state: &CompanionState, mut stream: TcpStream) {
    let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
    let mut raw = Vec::new();
    let mut buf = [0u8; 8192];
    // 先读到请求头结束，再按 Content-Length 补齐请求体（上限 256KB）。
    let mut content_length: Option<usize> = None;
    loop {
        match stream.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                raw.extend_from_slice(&buf[..n]);
                if raw.len() > 512 * 1024 {
                    break;
                }
                if content_length.is_none() {
                    if let Some(pos) = find_subslice(&raw, b"\r\n\r\n") {
                        let head = String::from_utf8_lossy(&raw[..pos]).to_lowercase();
                        content_length = head
                            .lines()
                            .find_map(|l| l.strip_prefix("content-length:"))
                            .and_then(|v| v.trim().parse().ok());
                        if content_length.is_none() {
                            break;
                        }
                    }
                }
                if let (Some(len), Some(pos)) = (content_length, find_subslice(&raw, b"\r\n\r\n")) {
                    if raw.len() >= pos + 4 + len {
                        break;
                    }
                }
            }
            Err(_) => break,
        }
    }
    let remote_ip = stream
        .peer_addr()
        .map(|addr| addr.ip().to_string())
        .unwrap_or_default();
    let (status, body) = route_request(state, &raw, &remote_ip);
    let response = format!(
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        status_text(status),
        body.len()
    );
    let _ = stream.write_all(response.as_bytes());
}

fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
    haystack
        .windows(needle.len())
        .position(|window| window == needle)
}

fn status_text(status: u16) -> &'static str {
    match status {
        200 => "OK",
        400 => "Bad Request",
        401 => "Unauthorized",
        404 => "Not Found",
        _ => "Error",
    }
}

/// 路由 /v1/*（纯函数式入口，方便单测）：返回 (状态码, JSON 体)。
pub fn route_request(state: &CompanionState, raw: &[u8], remote_ip: &str) -> (u16, String) {
    let text = String::from_utf8_lossy(raw);
    let (head, body) = match text.split_once("\r\n\r\n") {
        Some(parts) => parts,
        None => return (400, json!({"error": "请求格式不对"}).to_string()),
    };
    let mut lines = head.lines();
    let request_line = lines.next().unwrap_or("");
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("").split('?').next().unwrap_or("");
    let mut token: Option<String> = None;
    for line in lines {
        if let Some((name, value)) = line.split_once(':') {
            let value = value.trim();
            match name.trim().to_lowercase().as_str() {
                "authorization" => {
                    if let Some(bearer) = value.strip_prefix("Bearer ") {
                        token = Some(bearer.trim().to_string());
                    }
                }
                "x-twinlink-token" => token = Some(value.to_string()),
                _ => {}
            }
        }
    }
    let route = format!("{method} {path}");
    if route == "POST /v1/pair" {
        let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
        let get_str = |key: &str| parsed.get(key).and_then(Value::as_str).unwrap_or("");
        let phone_port = parsed
            .get("phonePort")
            .and_then(Value::as_u64)
            .filter(|p| (1..=65535).contains(p))
            .unwrap_or(0) as u16;
        return state.attempt_pair(
            parsed.get("code").and_then(Value::as_str),
            get_str("phoneName"),
            get_str("phoneHost"),
            phone_port,
            get_str("deviceId"),
            remote_ip,
        );
    }
    let known = matches!(
        route.as_str(),
        "GET /v1/settings" | "POST /v1/settings" | "POST /v1/clipboard" | "POST /v1/notifications"
    );
    if !known {
        return (
            404,
            json!({"error": format!("接口不存在：{path}")}).to_string(),
        );
    }
    if !state.token_accepted(token.as_deref()) {
        return (401, json!({"error": "token 不对或未配对"}).to_string());
    }
    match route.as_str() {
        "GET /v1/settings" => (200, state.settings().to_string()),
        "POST /v1/settings" => {
            let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            if !parsed.is_object() {
                return (
                    400,
                    json!({"error": "请求体不是合法的 JSON 对象"}).to_string(),
                );
            }
            (200, state.set_settings_from_phone(&parsed).to_string())
        }
        "POST /v1/clipboard" => {
            let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            if let Some(text) = parsed.get("text").and_then(Value::as_str) {
                if !text.is_empty() {
                    state.push_clipboard(text.to_string());
                }
            }
            (200, json!({"ok": true}).to_string())
        }
        _ => {
            // POST /v1/notifications
            let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
            let get = |key: &str| {
                parsed
                    .get(key)
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string()
            };
            let n = PhoneNotification {
                app: get("app"),
                title: get("title"),
                text: get("text"),
                code: parsed
                    .get("code")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string),
                at: SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0),
            };
            if !n.app.is_empty() || !n.title.is_empty() || !n.text.is_empty() {
                state.push_notification(n);
            }
            (200, json!({"ok": true}).to_string())
        }
    }
}

/* ---------------- mDNS 浏览 ---------------- */

#[derive(Serialize, Clone)]
pub struct DiscoveredPhone {
    pub name: String,
    pub host: String,
    pub port: u16,
}

/// 构造 PTR 查询包（QU 位：请单播回复）。
pub fn build_mdns_query(service: &str) -> Vec<u8> {
    let mut buf = vec![0u8; 12];
    buf[5] = 1; // qdcount = 1
    for label in service.split('.').filter(|l| !l.is_empty()) {
        buf.push(label.len() as u8);
        buf.extend_from_slice(label.as_bytes());
    }
    buf.push(0);
    buf.extend_from_slice(&12u16.to_be_bytes()); // QTYPE PTR
    buf.extend_from_slice(&0x8001u16.to_be_bytes()); // QCLASS IN + QU
    buf
}

/// 读压缩域名，返回 (域名, 原位置之后偏移)。
pub fn read_dns_name(buf: &[u8], start: usize) -> (String, usize) {
    let mut labels: Vec<String> = Vec::new();
    let mut offset = start;
    let mut next: Option<usize> = None;
    for _ in 0..64 {
        if offset >= buf.len() {
            break;
        }
        let len = buf[offset] as usize;
        if len == 0 {
            if next.is_none() {
                next = Some(offset + 1);
            }
            break;
        }
        if len & 0xc0 == 0xc0 {
            if offset + 1 >= buf.len() {
                break;
            }
            let pointer = ((len & 0x3f) << 8) | buf[offset + 1] as usize;
            if next.is_none() {
                next = Some(offset + 2);
            }
            offset = pointer;
            continue;
        }
        if offset + 1 + len > buf.len() {
            break;
        }
        labels.push(String::from_utf8_lossy(&buf[offset + 1..offset + 1 + len]).into_owned());
        offset += 1 + len;
    }
    (labels.join("."), next.unwrap_or(offset))
}

fn instance_label(instance: &str, service: &str) -> String {
    let suffix = format!(".{service}");
    let label = if instance.to_lowercase().ends_with(&suffix.to_lowercase()) {
        &instance[..instance.len() - suffix.len()]
    } else {
        instance.split('.').next().unwrap_or(instance)
    };
    if label.is_empty() {
        "Android 手机".to_string()
    } else {
        label.to_string()
    }
}

/// 解析一个 mDNS 响应包，提取实例（host 可能待后续包补齐）。
pub fn parse_mdns_response(buf: &[u8], service: &str) -> Vec<(String, String, u16, String)> {
    // 返回 (name, host, port, target)
    if buf.len() < 12 {
        return Vec::new();
    }
    let u16_at = |i: usize| u16::from_be_bytes([buf[i], buf[i + 1]]) as usize;
    let qd = u16_at(4);
    let total = u16_at(6) + u16_at(8) + u16_at(10);
    let mut offset = 12;
    for _ in 0..qd {
        let (_, next) = read_dns_name(buf, offset);
        offset = next + 4;
        if offset > buf.len() {
            return Vec::new();
        }
    }
    let mut instances: HashMap<String, (String, String, u16)> = HashMap::new();
    let mut addresses: HashMap<String, String> = HashMap::new();
    for _ in 0..total {
        if offset >= buf.len() {
            break;
        }
        let (name, next) = read_dns_name(buf, offset);
        if next + 10 > buf.len() {
            break;
        }
        let rtype = u16::from_be_bytes([buf[next], buf[next + 1]]);
        let rdlen = u16::from_be_bytes([buf[next + 8], buf[next + 9]]) as usize;
        let rdata = next + 10;
        if rdata + rdlen > buf.len() {
            break;
        }
        match rtype {
            12 if name.eq_ignore_ascii_case(service) => {
                let (instance, _) = read_dns_name(buf, rdata);
                if !instance.is_empty() {
                    instances.entry(instance.clone()).or_insert_with(|| {
                        (
                            instance_label(&instance, service),
                            String::new(),
                            PHONE_PORT,
                        )
                    });
                }
            }
            33 if rdlen >= 7 => {
                let port = u16::from_be_bytes([buf[rdata + 4], buf[rdata + 5]]);
                let (target, _) = read_dns_name(buf, rdata + 6);
                let entry = instances
                    .entry(name.clone())
                    .or_insert_with(|| (instance_label(&name, service), String::new(), port));
                entry.1 = target;
                entry.2 = port;
            }
            1 if rdlen == 4 => {
                addresses.insert(
                    name,
                    format!(
                        "{}.{}.{}.{}",
                        buf[rdata],
                        buf[rdata + 1],
                        buf[rdata + 2],
                        buf[rdata + 3]
                    ),
                );
            }
            _ => {}
        }
        offset = rdata + rdlen;
    }
    instances
        .into_values()
        .map(|(name, target, port)| {
            let host = addresses.get(&target).cloned().unwrap_or_default();
            (name, host, port, target)
        })
        .collect()
}

/// 浏览局域网 _twinlink._tcp（约 2.5 秒）。失败返回空列表 + 中文说明，不抛。
/// 每个局域网接口各发一份查询并绑组播出口：开着代理 TUN 时默认接口
/// 是虚拟网卡，组播进不去真实 Wi-Fi，手机明明在广播也扫不到（真机实测）。
/// 没有候选接口时回退单 socket 默认接口（旧行为）。
pub fn browse_twinlink() -> (Vec<DiscoveredPhone>, String) {
    let query = build_mdns_query(SERVICE);
    let dest = "224.0.0.251:5353";
    let group = Ipv4Addr::new(224, 0, 0, 251);
    let candidates = lan_candidates();
    let mut sockets: Vec<UdpSocket> = Vec::new();
    if candidates.is_empty() {
        match UdpSocket::bind("0.0.0.0:0") {
            Ok(s) => {
                let _ = s.join_multicast_v4(&group, &Ipv4Addr::UNSPECIFIED);
                sockets.push(s);
            }
            Err(e) => return (Vec::new(), format!("mDNS 不可用（{e}），请手动输入手机 IP")),
        }
    } else {
        for iface in &candidates {
            if let Ok(s) = UdpSocket::bind((*iface, 0)) {
                set_multicast_if(&s, iface);
                let _ = s.join_multicast_v4(&group, iface);
                sockets.push(s);
            }
        }
        if sockets.is_empty() {
            return (Vec::new(), "mDNS 不可用，请手动输入手机 IP".to_string());
        }
    }
    for s in &sockets {
        let _ = s.set_read_timeout(Some(Duration::from_millis(200)));
        let _ = s.send_to(&query, dest);
    }
    let deadline = Instant::now() + Duration::from_millis(2500);
    let mut resent = false;
    let mut found: HashMap<String, DiscoveredPhone> = HashMap::new();
    let mut buf = [0u8; 4096];
    while Instant::now() < deadline {
        if !resent && Instant::now() > deadline - Duration::from_millis(1700) {
            for s in &sockets {
                let _ = s.send_to(&query, dest);
            }
            resent = true;
        }
        for s in &sockets {
            if let Ok((n, _)) = s.recv_from(&mut buf) {
                for (name, host, port, _target) in parse_mdns_response(&buf[..n], SERVICE) {
                    if !host.is_empty() {
                        found
                            .entry(format!("{host}:{port}"))
                            .or_insert(DiscoveredPhone { name, host, port });
                    }
                }
            }
        }
    }
    // mDNS 兜底：真机实测 vivo 手机伴侣 HTTP 在线（49322 /v1/ping 通）但
    // NSD 广播不应答 _twinlink 查询（同机 _adb-tls-connect 却应答），
    // 只靠 mDNS 扫描永远为空。mDNS 无果时对局域网 /24 并行探活
    // 49322 + /v1/ping（约 0.6 秒），认 app=twinlink&role=phone 才算找到。
    if found.is_empty() {
        for phone in probe_subnet_phones(&candidates) {
            found
                .entry(format!("{}:{}", phone.host, phone.port))
                .or_insert(phone);
        }
    }
    let mut phones: Vec<DiscoveredPhone> = found.into_values().collect();
    phones.sort_by(|a, b| a.name.cmp(&b.name));
    let note = if phones.is_empty() {
        "没发现手机：确认手机 TwinLink 已打开、与电脑同一 Wi-Fi；也可以手动输入手机 IP".to_string()
    } else {
        String::new()
    };
    (phones, note)
}


/* ---------------- 子网探活兜底（mDNS 不应答时） ---------------- */

/// 探活目标：每个候选接口所在 /24 的 1..=254（除本机），去重，
/// 上限 2 个网段防虚拟网卡太多把扫描拖长。纯函数可单测。
pub fn subnet_probe_targets(ifaces: &[Ipv4Addr]) -> Vec<Ipv4Addr> {
    let mut targets: Vec<Ipv4Addr> = Vec::new();
    let mut seen_nets: Vec<[u8; 3]> = Vec::new();
    for iface in ifaces {
        let o = iface.octets();
        let net = [o[0], o[1], o[2]];
        if seen_nets.contains(&net) {
            continue;
        }
        if seen_nets.len() >= 2 {
            break;
        }
        seen_nets.push(net);
        for last in 1..=254u8 {
            let ip = Ipv4Addr::new(o[0], o[1], o[2], last);
            if ip != *iface && !targets.contains(&ip) {
                targets.push(ip);
            }
        }
    }
    targets
}

/// 解析 /v1/ping 响应体：认 app=twinlink 且 role=phone，取 name。
/// 不是 TwinLink 手机返回 None（同网段其他开 49322 的服务不误认）。
pub fn parse_ping_phone(host: &str, body: &str) -> Option<DiscoveredPhone> {
    let v: Value = serde_json::from_str(body).ok()?;
    if v.get("app").and_then(Value::as_str) != Some("twinlink") {
        return None;
    }
    if v.get("role").and_then(Value::as_str) != Some("phone") {
        return None;
    }
    let name = v
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|n| !n.is_empty())
        .unwrap_or("Android 手机")
        .to_string();
    Some(DiscoveredPhone {
        name,
        host: host.to_string(),
        port: PHONE_PORT,
    })
}

fn probe_one_phone(ip: Ipv4Addr) -> Option<DiscoveredPhone> {
    let addr = std::net::SocketAddr::from((ip, PHONE_PORT));
    let mut stream = TcpStream::connect_timeout(&addr, Duration::from_millis(600)).ok()?;
    stream
        .set_read_timeout(Some(Duration::from_millis(1200)))
        .ok()?;
    stream
        .set_write_timeout(Some(Duration::from_millis(600)))
        .ok()?;
    let req = format!(
        "GET /v1/ping HTTP/1.1\r\nHost: {ip}:{PHONE_PORT}\r\nConnection: close\r\n\r\n"
    );
    stream.write_all(req.as_bytes()).ok()?;
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).ok()?;
    let resp = parse_http_response(&raw).ok()?;
    if resp.status != 200 {
        return None;
    }
    parse_ping_phone(&ip.to_string(), &resp.body)
}

/// 并行探活（64 线程分片），返回找到的手机。无候选接口返回空。
pub fn probe_subnet_phones(ifaces: &[Ipv4Addr]) -> Vec<DiscoveredPhone> {
    let targets = subnet_probe_targets(ifaces);
    if targets.is_empty() {
        return Vec::new();
    }
    let workers = 64usize.min(targets.len());
    let chunk = targets.len().div_ceil(workers);
    let mut handles = Vec::new();
    for part in targets.chunks(chunk) {
        let part: Vec<Ipv4Addr> = part.to_vec();
        handles.push(std::thread::spawn(move || {
            part.into_iter().filter_map(probe_one_phone).collect::<Vec<_>>()
        }));
    }
    let mut phones = Vec::new();
    for h in handles {
        if let Ok(mut found) = h.join() {
            phones.append(&mut found);
        }
    }
    phones
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_candidates_skip_tun_and_prefer_wifi() {
        // 真机 ipconfig 形态：TUN 198.18、Tailscale 100.124、Hyper-V 172.21、
        // WLAN 192.168.1.122 —— 只能挑私有网段且 192.168 在最前。
        let out = "   IPv4 Address. . . . . . . . . . . : 172.21.224.1\r\n   IPv4 Address. . . . . . . . . . . : 100.124.17.30\r\n   IPv4 Address. . . . . . . . . . . : 198.18.0.1\r\n   IPv4 Address. . . . . . . . . . . : 192.168.1.122\r\n   Subnet Mask . . . . . . . . . . . : 255.255.255.0\r\n   IPv4 Address. . . . . . . . . . . : 169.254.218.8\r\n";
        let list = parse_lan_candidates(out);
        assert_eq!(
            list,
            vec![
                Ipv4Addr::new(192, 168, 1, 122),
                Ipv4Addr::new(172, 21, 224, 1)
            ]
        );
        assert!(parse_lan_candidates("no addresses here").is_empty());
    }

    #[test]
    fn normalize_settings_defaults_and_filters() {
        let s = normalize_settings(
            &json!({"notificationMode": "bogus", "importantApps": ["微信", "微信", ""]}),
        );
        assert_eq!(s["clipboardDesktopToPhone"], true);
        assert_eq!(s["notificationMode"], "all");
        assert_eq!(s["importantApps"], json!(["微信"]));
        let off =
            normalize_settings(&json!({"notificationSync": false, "notificationMode": "code"}));
        assert_eq!(off["notificationSync"], false);
        assert_eq!(off["notificationMode"], "code");
    }

    #[test]
    fn route_settings_requires_token() {
        let state = CompanionState::default();
        let (status, _) = route_request(
            &state,
            b"GET /v1/settings HTTP/1.1\r\nHost: x\r\n\r\n",
            "192.168.1.10",
        );
        assert_eq!(status, 401);
        state.set_tokens(vec!["secret".to_string()]);
        let (status, body) = route_request(
            &state,
            b"GET /v1/settings HTTP/1.1\r\nAuthorization: Bearer secret\r\n\r\n",
            "192.168.1.10",
        );
        assert_eq!(status, 200);
        assert!(body.contains("\"notificationMode\":\"all\""));
    }

    #[test]
    fn route_post_settings_and_events_drain() {
        let state = CompanionState::default();
        state.set_tokens(vec!["t".to_string()]);
        let payload = "{\"notificationMode\":\"important\",\"importantApps\":[\"com.tencent.mm\"]}";
        let req = format!(
            "POST /v1/settings HTTP/1.1\r\nx-twinlink-token: t\r\nContent-Length: {}\r\n\r\n{payload}",
            payload.len()
        );
        let (status, _) = route_request(&state, req.as_bytes(), "192.168.1.10");
        assert_eq!(status, 200);
        let events = state.drain_events();
        assert!(events.settings.unwrap().contains("important"));
        assert!(state.drain_events().settings.is_none());
    }

    #[test]
    fn parse_http_response_chunked() {
        let raw = b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n0\r\n\r\n";
        let res = parse_http_response(raw).unwrap();
        assert_eq!(res.status, 200);
        assert_eq!(res.body, "hello");
    }

    #[test]
    fn pairing_code_flow() {
        let state = CompanionState::default();
        let (code, _expires, name) = state.issue_pairing_code("测试电脑");
        assert_eq!(code.len(), 6);
        assert_eq!(name, "测试电脑");
        // 非局域网 403
        let (status, _) = state.attempt_pair(Some(&code), "手机", "8.8.8.8", 49322, "", "8.8.8.8");
        assert_eq!(status, 403);
        // 码不对 401，失败 5 次作废后对码也 401
        for _ in 0..5 {
            let (status, _) = state.attempt_pair(
                Some("000000"),
                "手机",
                "192.168.1.10",
                49322,
                "",
                "192.168.1.10",
            );
            assert_eq!(status, 401);
        }
        if code != "000000" {
            let (status, _) =
                state.attempt_pair(Some(&code), "手机", "192.168.1.10", 49322, "", "192.168.1.10");
            assert_eq!(status, 401);
        }
        // 刷新后成功且一次性
        let (code2, _, _) = state.issue_pairing_code("测试电脑");
        let (status, body) = state.attempt_pair(
            Some(&code2),
            "假手机",
            "192.168.1.10",
            49322,
            "",
            "192.168.1.10",
        );
        assert_eq!(status, 200);
        assert!(body.contains("\"desktopName\":\"测试电脑\""));
        let (status, _) = state.attempt_pair(
            Some(&code2),
            "假手机",
            "192.168.1.10",
            49322,
            "",
            "192.168.1.10",
        );
        assert_eq!(status, 401);
        let events = state.drain_events();
        assert_eq!(events.pairings.len(), 1);
        assert_eq!(events.pairings[0].phone_name, "假手机");
        assert!(is_lan_address("192.168.1.10"));
        assert!(is_lan_address("10.0.0.5"));
        assert!(!is_lan_address("8.8.8.8"));
    }

    #[test]
    fn pairing_token_is_32_bytes_64hex() {
        assert_eq!(PAIRING_TOKEN_BYTES, 32);
        assert!(is_valid_pairing_token(&"a".repeat(64)));
        assert!(!is_valid_pairing_token(&"a".repeat(48)));
        let state = CompanionState::default();
        let (code, _, _) = state.issue_pairing_code("测试电脑");
        let (status, body) = state.attempt_pair(
            Some(&code),
            "假手机",
            "192.168.1.10",
            49322,
            "123e4567-e89b-12d3-a456-426614174000",
            "192.168.1.10",
        );
        assert_eq!(status, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert!(is_valid_pairing_token(parsed["token"].as_str().unwrap()));
    }

    #[test]
    fn pairing_persistence_restart_and_authoritative_revoke() {
        let dir = std::env::temp_dir().join(format!(
            "twinlink-companion-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        let store = dir.join("companion-pairings.json");
        let device_id = "123e4567-e89b-12d3-a456-426614174000";
        let first = CompanionState::with_store_path(Some(store.clone()));
        let (code, _, _) = first.issue_pairing_code("测试电脑");
        let (status, body) = first.attempt_pair(
            Some(&code),
            "假手机",
            "192.168.1.10",
            49322,
            device_id,
            "192.168.1.10",
        );
        assert_eq!(status, 200);
        let token = serde_json::from_str::<Value>(&body).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();
        // 重启恢复：新状态读落盘，token 直接可用、身份在册
        let restarted = CompanionState::with_store_path(Some(store.clone()));
        assert!(restarted.token_accepted(Some(&token)));
        assert_eq!(restarted.list_devices()[0].device_id, device_id);
        // 合并登记空列表不清恢复记录；权威同步才撤销
        restarted.set_devices(vec![], false);
        assert!(restarted.token_accepted(Some(&token)));
        restarted.set_devices(vec![], true);
        assert!(!restarted.token_accepted(Some(&token)));
        assert!(CompanionState::with_store_path(Some(store.clone()))
            .list_devices()
            .is_empty());
        // 坏文件改名留证、按无记录启动
        std::fs::write(&store, "not json").unwrap();
        assert!(CompanionState::with_store_path(Some(store.clone()))
            .list_devices()
            .is_empty());
        assert!(std::fs::read_dir(&dir)
            .unwrap()
            .any(|e| e.unwrap().file_name().to_string_lossy().contains(".corrupt-")));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn pairing_full_same_device_repair_not_blocked() {
        let state = CompanionState::default();
        let ids: Vec<String> = (1..=4)
            .map(|i| format!("123e4567-e89b-12d3-a456-42661417400{i}"))
            .collect();
        state.set_devices(
            ids.iter()
                .enumerate()
                .map(|(i, id)| PairedDeviceRecord {
                    token: format!("{}", i).repeat(64),
                    device_id: id.clone(),
                    phone_name: format!("手机{i}"),
                    phone_host: format!("192.168.1.{}", 10 + i),
                    phone_port: 49322,
                    updated_at: 1,
                })
                .collect(),
            true,
        );
        let pair = |device_id: &str, host: &str| {
            let (code, _, _) = state.issue_pairing_code("测试电脑");
            state.attempt_pair(Some(&code), "手机", host, 49322, device_id, host)
        };
        // 新机满员 403
        assert_eq!(
            pair("123e4567-e89b-12d3-a456-426614174099", "192.168.1.99").0,
            403
        );
        // 同 deviceId 换 IP 重配成功、旧 token 失效、总数仍 4
        let (status, body) = pair(&ids[0], "192.168.1.55");
        assert_eq!(status, 200);
        assert!(!state.token_accepted(Some(&"0".repeat(64))));
        let token = serde_json::from_str::<Value>(&body).unwrap()["token"]
            .as_str()
            .unwrap()
            .to_string();
        assert!(state.token_accepted(Some(&token)));
        assert_eq!(state.list_devices().len(), 4);
        // 别的 deviceId 占同 IP 不误并，满员 403
        assert_eq!(
            pair("123e4567-e89b-12d3-a456-426614174098", "192.168.1.55").0,
            403
        );
        // 旧版无 deviceId 同 host 重配 host 兜底认同机
        assert_eq!(pair("", "192.168.1.11").0, 200);
        assert_eq!(state.list_devices().len(), 4);
    }

    #[test]
    fn pairing_code_status_auto_refresh_and_voided() {
        let state = CompanionState::default();
        // 无码回读自动发码
        let first = state.pairing_code_status();
        assert!(first.active && first.refreshed);
        // 未过期回读同码不刷新
        let again = state.pairing_code_status();
        assert_eq!(again.code, first.code);
        assert!(!again.refreshed && again.attempts_left == 5);
        // 失败 5 次作废：回读 voided 且不自动换码
        let code = first.code.clone().unwrap();
        let wrong = if code == "000000" { "111111" } else { "000000" };
        for _ in 0..5 {
            state.attempt_pair(Some(wrong), "手机", "192.168.1.10", 49322, "", "192.168.1.10");
        }
        let voided = state.pairing_code_status();
        assert!(!voided.active && voided.reason == "voided" && voided.attempts_left == 0);
        assert_eq!(state.pairing_code_status().code, voided.code);
        // 手动刷新可用；用掉后回读自动换新
        let (manual, _, _) = state.issue_pairing_code("测试电脑");
        let (status, _) = state.attempt_pair(
            Some(&manual),
            "手机",
            "192.168.1.10",
            49322,
            "123e4567-e89b-12d3-a456-426614174000",
            "192.168.1.10",
        );
        assert_eq!(status, 200);
        let after_use = state.pairing_code_status();
        assert!(after_use.active && after_use.refreshed);
    }

    #[test]
    fn mdns_query_and_response_roundtrip() {
        let query = build_mdns_query(SERVICE);
        assert_eq!(query[5], 1);
        // 构造响应：PTR -> 实例，SRV -> target:49322，A -> 192.168.1.10（域名用压缩指针）
        let mut pkt = vec![0u8; 12];
        pkt[7] = 3; // ancount = 3
        let name_bytes = |name: &str| {
            let mut out = Vec::new();
            for label in name.split('.') {
                out.push(label.len() as u8);
                out.extend_from_slice(label.as_bytes());
            }
            out.push(0);
            out
        };
        // PTR 记录（服务名在偏移 12）
        pkt.extend_from_slice(&name_bytes(SERVICE));
        pkt.extend_from_slice(&12u16.to_be_bytes());
        pkt.extend_from_slice(&1u16.to_be_bytes());
        pkt.extend_from_slice(&120u32.to_be_bytes());
        let instance = format!("Demo Phone.{SERVICE}");
        let instance_bytes = name_bytes(&instance);
        pkt.extend_from_slice(&(instance_bytes.len() as u16).to_be_bytes());
        let instance_offset = pkt.len();
        pkt.extend_from_slice(&instance_bytes);
        // SRV 记录（实例名用指针）
        pkt.extend_from_slice(&[
            0xc0 | ((instance_offset >> 8) as u8),
            (instance_offset & 0xff) as u8,
        ]);
        pkt.extend_from_slice(&33u16.to_be_bytes());
        pkt.extend_from_slice(&1u16.to_be_bytes());
        pkt.extend_from_slice(&120u32.to_be_bytes());
        let target_bytes = name_bytes("demo-phone.local");
        pkt.extend_from_slice(&((6 + target_bytes.len()) as u16).to_be_bytes());
        pkt.extend_from_slice(&0u16.to_be_bytes());
        pkt.extend_from_slice(&0u16.to_be_bytes());
        pkt.extend_from_slice(&PHONE_PORT.to_be_bytes());
        let target_offset = pkt.len();
        pkt.extend_from_slice(&target_bytes);
        // A 记录（target 用指针）
        pkt.extend_from_slice(&[
            0xc0 | ((target_offset >> 8) as u8),
            (target_offset & 0xff) as u8,
        ]);
        pkt.extend_from_slice(&1u16.to_be_bytes());
        pkt.extend_from_slice(&1u16.to_be_bytes());
        pkt.extend_from_slice(&120u32.to_be_bytes());
        pkt.extend_from_slice(&4u16.to_be_bytes());
        pkt.extend_from_slice(&[192, 168, 1, 10]);

        let found = parse_mdns_response(&pkt, SERVICE);
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].0, "Demo Phone");
        assert_eq!(found[0].1, "192.168.1.10");
        assert_eq!(found[0].2, PHONE_PORT);
    }

    #[test]
    fn subnet_probe_targets_cover_slash24_without_self() {
        let targets = subnet_probe_targets(&[Ipv4Addr::new(192, 168, 5, 122)]);
        assert_eq!(targets.len(), 253);
        assert!(targets.contains(&Ipv4Addr::new(192, 168, 5, 115)));
        assert!(!targets.contains(&Ipv4Addr::new(192, 168, 5, 122)));
        assert!(!targets.contains(&Ipv4Addr::new(192, 168, 5, 0)));
        assert!(!targets.contains(&Ipv4Addr::new(192, 168, 5, 255)));
        // 同网段第二接口不重复扫；第三个网段被上限截断。
        let multi = subnet_probe_targets(&[
            Ipv4Addr::new(192, 168, 5, 122),
            Ipv4Addr::new(192, 168, 5, 123),
            Ipv4Addr::new(10, 0, 0, 2),
            Ipv4Addr::new(172, 21, 224, 1),
        ]);
        assert_eq!(multi.len(), 253 + 253);
        assert!(subnet_probe_targets(&[]).is_empty());
    }

    #[test]
    fn parse_ping_phone_only_accepts_twinlink_phone() {
        let ok = parse_ping_phone(
            "192.168.1.115",
            r#"{"app":"twinlink","v":1,"name":"V2506A","role":"phone","time":1}"#,
        )
        .expect("twinlink phone");
        assert_eq!(ok.name, "V2506A");
        assert_eq!(ok.host, "192.168.1.115");
        assert_eq!(ok.port, PHONE_PORT);
        assert!(parse_ping_phone("192.168.5.9", r#"{"app":"other","role":"phone"}"#).is_none());
        assert!(
            parse_ping_phone("192.168.5.9", r#"{"app":"twinlink","role":"desktop"}"#).is_none()
        );
        assert!(parse_ping_phone("192.168.5.9", "not json").is_none());
    }
}
