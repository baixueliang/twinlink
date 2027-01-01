//! 用户可配置代理（设置页，默认关）。
//!
//! - 只影响 TwinLink 自己的联网（桌面→手机伴侣请求，见 companion::http_request
//!   经 connect_stream 建连），不改系统代理；改系统代理是 lib.rs 里单独命令，
//!   前端弹确认后才调用。
//! - 配置存 %APPDATA%\TwinLink\proxy.json（不含密码）；密码存 Windows
//!   凭据管理器（CredWriteW/CredReadW，目标 TwinLink/proxy），明文不回前端，
//!   只回 hasPassword。非 Windows 开发机回退到同目录 0600 文件。
//! - 局域网默认直连：绕过列表命中（CIDR/通配/<local>）的目标不走代理，
//!   与前端 lib/proxy、网页后端 user-proxy.mjs 同规则。
//! - 测试是真握手：HTTP 走 CONNECT、SOCKS5 走 greeting+auth+connect。

use serde::{Deserialize, Serialize};
use std::io::{Read, Write};
use std::net::{TcpStream, ToSocketAddrs};
use std::path::PathBuf;
use std::time::Duration;

pub fn default_bypass() -> Vec<String> {
    [
        "localhost",
        "127.0.0.0/8",
        "192.168.0.0/16",
        "10.0.0.0/8",
        "172.16.0.0/12",
        "*.local",
        "<local>",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect()
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProxyConfig {
    pub enabled: bool,
    #[serde(rename = "type")]
    pub proxy_type: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    #[serde(default)]
    pub bypass: Vec<String>,
}

impl Default for UserProxyConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            proxy_type: "http".to_string(),
            host: String::new(),
            port: 7897,
            username: String::new(),
            bypass: default_bypass(),
        }
    }
}

/// 前端保存/测试入参：password None=不改已存密码，Some("")=清除，Some(p)=设置。
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProxyInput {
    pub enabled: bool,
    #[serde(rename = "type")]
    pub proxy_type: String,
    pub host: String,
    pub port: u16,
    #[serde(default)]
    pub username: String,
    #[serde(default)]
    pub bypass: Vec<String>,
    #[serde(default)]
    pub password: Option<String>,
}

impl UserProxyInput {
    pub fn config(&self) -> UserProxyConfig {
        normalize(UserProxyConfig {
            enabled: self.enabled,
            proxy_type: self.proxy_type.clone(),
            host: self.host.clone(),
            port: self.port,
            username: self.username.clone(),
            bypass: self.bypass.clone(),
        })
    }
}

/// 回前端的形状：无密码明文，只留 hasPassword。
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UserProxyPublic {
    pub enabled: bool,
    #[serde(rename = "type")]
    pub proxy_type: String,
    pub host: String,
    pub port: u16,
    pub username: String,
    pub has_password: bool,
    pub bypass: Vec<String>,
}

pub fn normalize(mut cfg: UserProxyConfig) -> UserProxyConfig {
    cfg.host = cfg.host.trim().to_string();
    if cfg.proxy_type != "socks5" {
        cfg.proxy_type = "http".to_string();
    }
    if cfg.port == 0 {
        cfg.port = 7897;
    }
    let mut seen: Vec<String> = Vec::new();
    cfg.bypass = cfg
        .bypass
        .iter()
        .map(|s| s.trim().to_string())
        .filter(|s| {
            if s.is_empty() || seen.iter().any(|x| x.eq_ignore_ascii_case(s)) {
                false
            } else {
                seen.push(s.clone());
                true
            }
        })
        .take(100)
        .collect();
    if cfg.bypass.is_empty() {
        cfg.bypass = default_bypass();
    }
    cfg
}

pub fn validate(cfg: &UserProxyConfig) -> Option<String> {
    if !cfg.enabled {
        return None;
    }
    if cfg.host.is_empty() {
        return Some("先填代理地址（例如 127.0.0.1）".to_string());
    }
    if !cfg
        .host
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
    {
        return Some("代理地址格式不对（只填主机名或 IP）".to_string());
    }
    None
}

fn config_dir() -> PathBuf {
    if let Ok(appdata) = std::env::var("APPDATA") {
        if !appdata.is_empty() {
            return PathBuf::from(appdata).join("TwinLink");
        }
    }
    std::env::temp_dir().join("TwinLink")
}

fn config_path() -> PathBuf {
    config_dir().join("proxy.json")
}

pub fn load() -> UserProxyConfig {
    let raw = std::fs::read_to_string(config_path()).unwrap_or_default();
    let cfg: UserProxyConfig = serde_json::from_str(&raw).unwrap_or_default();
    normalize(cfg)
}

pub fn public(cfg: &UserProxyConfig) -> UserProxyPublic {
    UserProxyPublic {
        enabled: cfg.enabled,
        proxy_type: cfg.proxy_type.clone(),
        host: cfg.host.clone(),
        port: cfg.port,
        username: cfg.username.clone(),
        has_password: stored_password().is_some(),
        bypass: cfg.bypass.clone(),
    }
}

pub fn save(input: &UserProxyInput) -> Result<UserProxyPublic, String> {
    let cfg = input.config();
    if let Some(err) = validate(&cfg) {
        return Err(err);
    }
    std::fs::create_dir_all(config_dir()).map_err(|e| format!("创建配置目录失败：{e}"))?;
    let json = serde_json::to_string_pretty(&cfg).map_err(|e| e.to_string())?;
    std::fs::write(config_path(), json).map_err(|e| format!("保存代理配置失败：{e}"))?;
    match &input.password {
        None => {}
        Some(p) if p.is_empty() => delete_password()?,
        Some(p) => store_password(&cfg.username, p)?,
    }
    Ok(public(&cfg))
}

/* ---------------- 密码存储：Windows 凭据管理器 ---------------- */

#[cfg(windows)]
const CRED_TARGET: &str = "TwinLink/proxy";

#[cfg(windows)]
fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

#[cfg(windows)]
fn store_password(username: &str, password: &str) -> Result<(), String> {
    use windows_sys::Win32::Security::Credentials::{
        CredWriteW, CREDENTIALW, CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC,
    };
    let mut target = wide(CRED_TARGET);
    let mut user = wide(if username.is_empty() { "TwinLink" } else { username });
    let mut blob = password.as_bytes().to_vec();
    let mut cred: CREDENTIALW = unsafe { std::mem::zeroed() };
    cred.Type = CRED_TYPE_GENERIC;
    cred.TargetName = target.as_mut_ptr();
    cred.CredentialBlobSize = blob.len() as u32;
    cred.CredentialBlob = blob.as_mut_ptr();
    cred.Persist = CRED_PERSIST_LOCAL_MACHINE;
    cred.UserName = user.as_mut_ptr();
    let ok = unsafe { CredWriteW(&cred, 0) };
    if ok != 0 {
        Ok(())
    } else {
        Err("写入 Windows 凭据管理器失败".to_string())
    }
}

#[cfg(windows)]
fn stored_password() -> Option<String> {
    use windows_sys::Win32::Security::Credentials::{
        CredFree, CredReadW, CREDENTIALW, CRED_TYPE_GENERIC,
    };
    let target = wide(CRED_TARGET);
    let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
    let ok = unsafe { CredReadW(target.as_ptr(), CRED_TYPE_GENERIC, 0, &mut cred_ptr) };
    if ok == 0 || cred_ptr.is_null() {
        return None;
    }
    let password = unsafe {
        let cred = &*cred_ptr;
        let blob = std::slice::from_raw_parts(
            cred.CredentialBlob,
            cred.CredentialBlobSize as usize,
        );
        String::from_utf8_lossy(blob).into_owned()
    };
    unsafe { CredFree(cred_ptr as *const std::ffi::c_void) };
    if password.is_empty() {
        None
    } else {
        Some(password)
    }
}

#[cfg(windows)]
fn delete_password() -> Result<(), String> {
    use windows_sys::Win32::Security::Credentials::{CredDeleteW, CRED_TYPE_GENERIC};
    let target = wide(CRED_TARGET);
    let ok = unsafe { CredDeleteW(target.as_ptr(), CRED_TYPE_GENERIC, 0) };
    // 本来就没有也算清除成功。
    let _ = ok;
    Ok(())
}

#[cfg(not(windows))]
fn password_path() -> PathBuf {
    config_dir().join("proxy-password.txt")
}

#[cfg(not(windows))]
fn store_password(_username: &str, password: &str) -> Result<(), String> {
    std::fs::create_dir_all(config_dir()).map_err(|e| e.to_string())?;
    std::fs::write(password_path(), password).map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(password_path(), std::fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

#[cfg(not(windows))]
fn stored_password() -> Option<String> {
    let p = std::fs::read_to_string(password_path()).ok()?;
    if p.is_empty() {
        None
    } else {
        Some(p)
    }
}

#[cfg(not(windows))]
fn delete_password() -> Result<(), String> {
    let _ = std::fs::remove_file(password_path());
    Ok(())
}

/// 测试/建连用的密码：入参带了用入参的，没带用已存的。
pub fn effective_password(input: &UserProxyInput) -> String {
    match &input.password {
        Some(p) => p.clone(),
        None => stored_password().unwrap_or_default(),
    }
}

/* ---------------- 绕过判断（与前端同规则） ---------------- */

fn ipv4_to_int(ip: &str) -> Option<u32> {
    let parts: Vec<&str> = ip.split('.').collect();
    if parts.len() != 4 {
        return None;
    }
    let mut acc: u32 = 0;
    for p in parts {
        let n: u32 = p.parse().ok()?;
        if n > 255 {
            return None;
        }
        acc = acc * 256 + n;
    }
    Some(acc)
}

fn bypass_entry_matches(entry: &str, host: &str) -> bool {
    let e = entry.trim().to_lowercase();
    let h = host.trim().to_lowercase();
    if e.is_empty() || h.is_empty() {
        return false;
    }
    if e == "<local>" {
        return !h.contains('.');
    }
    if let Some((base, bits_raw)) = e.split_once('/') {
        let bits: u32 = match bits_raw.parse() {
            Ok(b) if b <= 32 => b,
            _ => return false,
        };
        let (Some(base_int), Some(host_int)) = (ipv4_to_int(base), ipv4_to_int(&h)) else {
            return false;
        };
        if bits == 0 {
            return true;
        }
        let mask = u32::MAX << (32 - bits);
        return (base_int & mask) == (host_int & mask);
    }
    if e.contains('*') {
        // 简单通配：* 匹配任意串（够 *.local / 192.168.* 这类规则用）
        let parts: Vec<&str> = e.split('*').collect();
        let mut pos = 0usize;
        for (i, part) in parts.iter().enumerate() {
            if part.is_empty() {
                continue;
            }
            if i == 0 {
                if !h.starts_with(part) {
                    return false;
                }
                pos = part.len();
            } else if i == parts.len() - 1 {
                return h[pos..].ends_with(part);
            } else {
                match h[pos..].find(part) {
                    Some(idx) => pos += idx + part.len(),
                    None => return false,
                }
            }
        }
        return true;
    }
    e == h || h.ends_with(&format!(".{e}"))
}

pub fn should_bypass(host: &str, bypass: &[String]) -> bool {
    bypass.iter().any(|entry| bypass_entry_matches(entry, host))
}

/* ---------------- 建连：直连 / HTTP CONNECT / SOCKS5 ---------------- */

fn connect_tcp(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let addr = format!("{host}:{port}");
    let socket_addr = addr
        .to_socket_addrs()
        .map_err(|e| format!("无法解析地址 {addr}：{e}"))?
        .next()
        .ok_or_else(|| format!("无法解析地址 {addr}"))?;
    let stream = TcpStream::connect_timeout(&socket_addr, timeout.min(Duration::from_secs(10)))
        .map_err(|e| format!("连不上 {addr}：{e}"))?;
    stream.set_read_timeout(Some(timeout)).map_err(|e| e.to_string())?;
    stream.set_write_timeout(Some(timeout)).map_err(|e| e.to_string())?;
    Ok(stream)
}

fn base64_encode(data: &[u8]) -> String {
    const TABLE: &[u8] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::new();
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(TABLE[(b[0] >> 2) as usize] as char);
        out.push(TABLE[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 {
            TABLE[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            TABLE[(b[2] & 63) as usize] as char
        } else {
            '='
        });
    }
    out
}

fn read_some(stream: &mut TcpStream) -> Result<Vec<u8>, String> {
    let mut buf = [0u8; 4096];
    let n = stream
        .read(&mut buf)
        .map_err(|e| format!("等代理响应失败：{e}"))?;
    if n == 0 {
        return Err("代理直接断开了连接".to_string());
    }
    Ok(buf[..n].to_vec())
}

pub fn open_tunnel(
    cfg: &UserProxyConfig,
    password: &str,
    target_host: &str,
    target_port: u16,
    timeout: Duration,
) -> Result<TcpStream, String> {
    let mut stream = connect_tcp(&cfg.host, cfg.port, timeout)
        .map_err(|e| format!("连不上代理 {}:{}（{e}）", cfg.host, cfg.port))?;
    if cfg.proxy_type == "socks5" {
        let methods: &[u8] = if cfg.username.is_empty() { &[0x00] } else { &[0x00, 0x02] };
        let mut greeting = vec![0x05, methods.len() as u8];
        greeting.extend_from_slice(methods);
        stream.write_all(&greeting).map_err(|e| e.to_string())?;
        let res = read_some(&mut stream)?;
        if res.len() < 2 || res[0] != 0x05 || res[1] == 0xff {
            return Err("SOCKS5 代理不接受连接方式".to_string());
        }
        if res[1] == 0x02 {
            let user = cfg.username.as_bytes();
            let pass = password.as_bytes();
            let mut auth = vec![0x01, user.len() as u8];
            auth.extend_from_slice(user);
            auth.push(pass.len() as u8);
            auth.extend_from_slice(pass);
            stream.write_all(&auth).map_err(|e| e.to_string())?;
            let res = read_some(&mut stream)?;
            if res.len() < 2 || res[1] != 0x00 {
                return Err("SOCKS5 账号密码不对".to_string());
            }
        }
        let host_bytes = target_host.as_bytes();
        let mut req = vec![0x05, 0x01, 0x00, 0x03, host_bytes.len() as u8];
        req.extend_from_slice(host_bytes);
        req.extend_from_slice(&target_port.to_be_bytes());
        stream.write_all(&req).map_err(|e| e.to_string())?;
        let res = read_some(&mut stream)?;
        if res.len() < 2 || res[0] != 0x05 || res[1] != 0x00 {
            return Err(format!(
                "SOCKS5 连接目标失败（代码 {}）",
                res.get(1).map(|b| b.to_string()).unwrap_or_else(|| "?".to_string())
            ));
        }
        Ok(stream)
    } else {
        let auth = if cfg.username.is_empty() {
            String::new()
        } else {
            format!(
                "Proxy-Authorization: Basic {}\r\n",
                base64_encode(format!("{}:{}", cfg.username, password).as_bytes())
            )
        };
        let req = format!(
            "CONNECT {target_host}:{target_port} HTTP/1.1\r\nHost: {target_host}:{target_port}\r\n{auth}Proxy-Connection: close\r\n\r\n"
        );
        stream.write_all(req.as_bytes()).map_err(|e| e.to_string())?;
        let res = read_some(&mut stream)?;
        let head = String::from_utf8_lossy(&res);
        let status: u16 = head
            .split_whitespace()
            .nth(1)
            .and_then(|s| s.parse().ok())
            .unwrap_or(0);
        if status != 200 {
            return Err(if status == 407 {
                "代理要求账号密码（407），检查用户名密码".to_string()
            } else {
                format!("代理拒绝 CONNECT（HTTP {status}）")
            });
        }
        Ok(stream)
    }
}

/// 伴侣请求建连：代理关或命中绕过（局域网默认）直连，否则经代理隧道。
pub fn connect_stream(host: &str, port: u16, timeout: Duration) -> Result<TcpStream, String> {
    let cfg = load();
    if !cfg.enabled || should_bypass(host, &cfg.bypass) {
        return connect_tcp(host, port, timeout)
            .map_err(|e| format!("连不上手机伴侣通道 {host}:{port}：{e}"));
    }
    let password = stored_password().unwrap_or_default();
    open_tunnel(&cfg, &password, host, port, timeout)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bypass_rules() {
        let bypass = default_bypass();
        assert!(should_bypass("192.168.1.10", &bypass));
        assert!(should_bypass("192.168.43.1", &bypass));
        assert!(should_bypass("10.0.0.5", &bypass));
        assert!(should_bypass("172.20.1.1", &bypass));
        assert!(should_bypass("localhost", &bypass));
        assert!(should_bypass("phone.local", &bypass));
        assert!(!should_bypass("8.8.8.8", &bypass));
        assert!(!should_bypass("example.com", &bypass));
    }

    #[test]
    fn base64_known() {
        assert_eq!(base64_encode(b"user:pass"), "dXNlcjpwYXNz");
        assert_eq!(base64_encode(b"a"), "YQ==");
    }
}
