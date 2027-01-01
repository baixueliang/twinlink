//! TwinLink 双生（Windows 版）Rust 后端。
//!
//! 职责刻意保持薄：只做前端做不了的事——
//! 1. 解析 adb/scrcpy 工具路径（用户配置 > 随包 resources/tools > 系统 PATH）；
//! 2. 以参数数组方式运行外部命令（白名单校验、隐藏控制台窗口、超时强杀）；
//! 3. 管理 scrcpy 长驻进程（启动 / 优雅停止以便录屏正常收尾）；
//! 4. 在资源管理器中定位文件、建目录、通知 WinInet 刷新代理设置。
//!    所有命令拼接与输出解析都在前端纯逻辑模块（src/lib）里，可单测。

mod agent;
mod companion;
mod mirror_embed;
mod user_proxy;

use companion::CompanionState;
use serde::Serialize;
use std::collections::HashMap;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Manager, State};

/// Windows: 不给子进程弹控制台窗口（adb/reg 每次调用都闪黑框很烦）。
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub(crate) fn hide_console(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(not(windows))]
    {
        let _ = cmd;
    }
}

/* ---------------- 工具路径解析 ---------------- */

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ToolStatus {
    adb: Option<String>,
    scrcpy: Option<String>,
    adb_source: String,
    scrcpy_source: String,
}

fn exe_name(tool: &str) -> String {
    if cfg!(windows) {
        format!("{tool}.exe")
    } else {
        tool.to_string()
    }
}

/// 在 PATH 里找可执行文件（不依赖 where.exe，行为可预期）。
pub(crate) fn find_in_path(tool: &str) -> Option<PathBuf> {
    let name = exe_name(tool);
    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

pub(crate) fn resolve_tool(app: &AppHandle, tool: &str, configured: &str) -> (Option<String>, &'static str) {
    let configured = configured.trim();
    if !configured.is_empty() {
        let p = PathBuf::from(configured);
        if p.is_file() {
            return (Some(configured.to_string()), "configured");
        }
        // 配置了但文件不存在：继续走自动解析，前端会显示实际来源。
    }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("tools").join(exe_name(tool));
        if bundled.is_file() {
            return (Some(bundled.to_string_lossy().into_owned()), "bundled");
        }
    }
    // 开发模式：resources/tools 就在 src-tauri 下。
    let dev_bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("tools")
        .join(exe_name(tool));
    if dev_bundled.is_file() {
        return (Some(dev_bundled.to_string_lossy().into_owned()), "bundled");
    }
    match find_in_path(tool) {
        Some(p) => (Some(p.to_string_lossy().into_owned()), "path"),
        None => (None, "missing"),
    }
}

#[tauri::command]
fn tool_status(app: AppHandle, adb_configured: String, scrcpy_configured: String) -> ToolStatus {
    let (adb, adb_source) = resolve_tool(&app, "adb", &adb_configured);
    let (scrcpy, scrcpy_source) = resolve_tool(&app, "scrcpy", &scrcpy_configured);
    ToolStatus {
        adb,
        scrcpy,
        adb_source: adb_source.to_string(),
        scrcpy_source: scrcpy_source.to_string(),
    }
}

/* ---------------- 通用命令执行 ---------------- */

#[derive(Serialize)]
struct CommandResult {
    code: i32,
    stdout: String,
    stderr: String,
}

/// 只允许跑这三个程序，挡住前端被注入时任意执行。
pub(crate) fn program_allowed(program: &str) -> bool {
    let base = Path::new(program)
        .file_name()
        .map(|s| s.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    matches!(
        base.as_str(),
        "adb.exe" | "adb" | "scrcpy.exe" | "scrcpy" | "reg.exe" | "reg"
    )
}

pub(crate) fn run_with_timeout(
    program: &str,
    args: &[String],
    timeout: Duration,
) -> Result<CommandResult, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 {program} 失败：{e}"))?;

    // 双线程读管道，避免输出量大时子进程写满管道死锁。
    let mut out_pipe = child.stdout.take().expect("stdout piped");
    let mut err_pipe = child.stderr.take().expect("stderr piped");
    let out_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = out_pipe.read_to_end(&mut buf);
        buf
    });
    let err_thread = std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = err_pipe.read_to_end(&mut buf);
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!(
                        "命令超时（{} 秒）：{program} {}",
                        timeout.as_secs(),
                        args.join(" ")
                    ));
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(e) => return Err(format!("等待命令结束失败：{e}")),
        }
    };
    let stdout = String::from_utf8_lossy(&out_thread.join().unwrap_or_default()).into_owned();
    let stderr = String::from_utf8_lossy(&err_thread.join().unwrap_or_default()).into_owned();
    Ok(CommandResult {
        code: status.code().unwrap_or(-1),
        stdout,
        stderr,
    })
}

#[tauri::command]
async fn run_command(
    program: String,
    args: Vec<String>,
    timeout_ms: u64,
) -> Result<CommandResult, String> {
    if !program_allowed(&program) {
        return Err(format!("不允许运行该程序：{program}"));
    }
    let timeout = Duration::from_millis(timeout_ms.clamp(1_000, 600_000));
    tauri::async_runtime::spawn_blocking(move || run_with_timeout(&program, &args, timeout))
        .await
        .map_err(|e| format!("命令任务失败：{e}"))?
}

/* ---------------- scrcpy 长驻进程 ---------------- */

/// 多设备投屏：每台手机一个 scrcpy 进程（scrcpy -s <serial>），按 serial 分键。
#[derive(Default)]
struct ScrcpyState {
    children: Mutex<HashMap<String, Child>>,
}

/// 从 scrcpy 参数里取 -s 后的 serial（分键兜底）。
fn serial_from_args(args: &[String]) -> Option<String> {
    args.windows(2).find(|w| w[0] == "-s").map(|w| w[1].clone())
}

#[tauri::command]
fn start_scrcpy(
    state: State<'_, ScrcpyState>,
    program: String,
    args: Vec<String>,
    adb_path: Option<String>,
    serial: Option<String>,
) -> Result<(), String> {
    if !program_allowed(&program) {
        return Err(format!("不允许运行该程序：{program}"));
    }
    let key = serial
        .filter(|s| !s.is_empty())
        .or_else(|| serial_from_args(&args))
        .unwrap_or_else(|| "default".to_string());
    // 多开上限 4 台（与前端/网页后端一致）：新开第 5 台拒绝，重启已开的不占名额。
    {
        let mut guard = state.children.lock().map_err(|_| "状态锁损坏")?;
        guard.retain(|_, child| matches!(child.try_wait(), Ok(None)));
        if !guard.contains_key(&key) && guard.len() >= 4 {
            return Err("最多同时投屏 4 台，先停掉一台再开这台".to_string());
        }
    }
    stop_child(&state, &key);
    let mut cmd = Command::new(&program);
    cmd.args(&args)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // scrcpy 找 adb：ADB 环境变量优先，其次把 adb 目录并入 PATH。
    if let Some(adb) = adb_path.as_deref().filter(|s| !s.is_empty()) {
        cmd.env("ADB", adb);
        if let Some(dir) = Path::new(adb).parent() {
            let old_path = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{};{}", dir.display(), old_path));
        }
    }
    hide_console(&mut cmd);
    let child = cmd.spawn().map_err(|e| format!("启动 scrcpy 失败：{e}"))?;
    state
        .children
        .lock()
        .map_err(|_| "状态锁损坏")?
        .insert(key, child);
    Ok(())
}

/// 优雅停止：Windows 上 taskkill 不带 /F 会给窗口发 WM_CLOSE，
/// scrcpy 收到后正常退出、录屏 MP4 正常收尾；超时再强杀兜底。
fn stop_child(state: &State<'_, ScrcpyState>, serial: &str) {
    let child = {
        let mut guard = match state.children.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        guard.remove(serial)
    };
    let Some(mut child) = child else { return };
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }
    #[cfg(windows)]
    {
        let pid = child.id().to_string();
        let mut kill_cmd = Command::new("taskkill.exe");
        kill_cmd.args(["/PID", &pid]);
        hide_console(&mut kill_cmd);
        let _ = kill_cmd
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(not(windows))]
    {
        // 非 Windows（仅开发机）：直接 terminate 语义的 kill。
        let _ = child.kill();
    }
    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => return,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(50));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return;
            }
        }
    }
}

#[tauri::command]
async fn stop_scrcpy(state: State<'_, ScrcpyState>, serial: Option<String>) -> Result<(), String> {
    // 带 serial 只停那台（多设备独立投屏）；不带停全部。
    match serial.filter(|s| !s.is_empty()) {
        Some(serial) => stop_child(&state, &serial),
        None => {
            let keys: Vec<String> = match state.children.lock() {
                Ok(guard) => guard.keys().cloned().collect(),
                Err(_) => Vec::new(),
            };
            for key in keys {
                stop_child(&state, &key);
            }
        }
    }
    Ok(())
}

#[tauri::command]
fn scrcpy_running(state: State<'_, ScrcpyState>, serial: Option<String>) -> bool {
    let mut guard = match state.children.lock() {
        Ok(g) => g,
        Err(_) => return false,
    };
    // 清掉已退出的，顺带回答查询。
    guard.retain(|_, child| matches!(child.try_wait(), Ok(None)));
    match serial.filter(|s| !s.is_empty()) {
        Some(serial) => guard.contains_key(&serial),
        None => !guard.is_empty(),
    }
}

#[tauri::command]
fn scrcpy_running_serials(state: State<'_, ScrcpyState>) -> Vec<String> {
    let mut guard = match state.children.lock() {
        Ok(g) => g,
        Err(_) => return Vec::new(),
    };
    guard.retain(|_, child| matches!(child.try_wait(), Ok(None)));
    guard.keys().cloned().collect()
}

/* ---------------- 杂项 ---------------- */

#[tauri::command]
fn reveal_in_explorer(path: String) -> Result<(), String> {
    #[cfg(windows)]
    {
        let mut cmd = Command::new("explorer.exe");
        // /select, 后面紧跟路径；目录则直接打开。
        if Path::new(&path).is_dir() {
            cmd.arg(&path);
        } else {
            cmd.arg(format!("/select,{path}"));
        }
        cmd.spawn()
            .map_err(|e| format!("打开资源管理器失败：{e}"))?;
    }
    #[cfg(not(windows))]
    {
        let _ = path;
    }
    Ok(())
}

#[tauri::command]
fn prepare_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| format!("创建目录 {path} 失败：{e}"))
}

/// 通知 WinInet 代理设置已变更，让新连接立即读到新绕过列表。
#[tauri::command]
fn refresh_proxy_settings() {
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::Networking::WinInet::{
            InternetSetOptionW, INTERNET_OPTION_REFRESH, INTERNET_OPTION_SETTINGS_CHANGED,
        };
        let _ = InternetSetOptionW(
            std::ptr::null_mut(),
            INTERNET_OPTION_SETTINGS_CHANGED,
            std::ptr::null_mut(),
            0,
        );
        let _ = InternetSetOptionW(
            std::ptr::null_mut(),
            INTERNET_OPTION_REFRESH,
            std::ptr::null_mut(),
            0,
        );
    }
}

/* ---------------- 手机 App 随包 APK：一键推送安装 ----------------
 * APK 随安装包带（resources/companion/TwinLink-companion.apk，fetch-tools.ps1
 * 从仓库根安卓构建产物拷入）。只装这一个随包文件：前端只给 serial 与
 * 已解析的 adb 路径，不接受任意 APK 路径。 */

const COMPANION_APK_FILE_NAME: &str = "TwinLink-companion.apk";

/// 解析随包 APK 路径：安装包资源目录优先，开发模式回退 src-tauri/resources。
fn resolve_companion_apk(app: &AppHandle) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("companion").join(COMPANION_APK_FILE_NAME);
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let dev_bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("companion")
        .join(COMPANION_APK_FILE_NAME);
    if dev_bundled.is_file() {
        return Some(dev_bundled);
    }
    None
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CompanionApkInfo {
    available: bool,
    path: Option<String>,
    size: Option<u64>,
    file_name: String,
}

/// 展示用路径：去掉 Windows 扩展长度前缀 \\?\（resource_dir 会带，
/// 直接给用户看像乱码）；实际安装仍用原始 PathBuf。
fn display_path(path: &std::path::Path) -> String {
    let s = path.to_string_lossy().into_owned();
    s.strip_prefix(r"\\?\").map(|x| x.to_string()).unwrap_or(s)
}

#[tauri::command]
fn companion_apk_info(app: AppHandle) -> CompanionApkInfo {
    match resolve_companion_apk(&app) {
        Some(path) => CompanionApkInfo {
            available: true,
            size: std::fs::metadata(&path).ok().map(|m| m.len()),
            path: Some(display_path(&path)),
            file_name: COMPANION_APK_FILE_NAME.to_string(),
        },
        None => CompanionApkInfo {
            available: false,
            path: None,
            size: None,
            file_name: COMPANION_APK_FILE_NAME.to_string(),
        },
    }
}

/// serial 校验：adb serial 字符集（IP:端口 / USB 序列号），挡参数注入。
pub(crate) fn valid_serial(serial: &str) -> bool {
    !serial.is_empty()
        && !serial.starts_with('-')
        && serial.len() <= 128
        && serial
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | ':' | '-' | '[' | ']'))
}

/// 一键推送安装：adb -s <serial> install -r <随包 APK>（最长 5 分钟）。
#[tauri::command]
async fn companion_install_apk(
    app: AppHandle,
    serial: String,
    adb_path: String,
) -> Result<CommandResult, String> {
    if !valid_serial(serial.trim()) {
        return Err("serial 不合法：先连上手机再推送安装".to_string());
    }
    // adb 路径前端传已解析值；文件名必须是 adb，否则后端自己解析。
    let adb = if program_allowed(&adb_path)
        && Path::new(&adb_path)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .map(|n| n == "adb" || n == "adb.exe")
            .unwrap_or(false)
        && Path::new(&adb_path).is_file()
    {
        adb_path
    } else {
        resolve_tool(&app, "adb", "")
            .0
            .ok_or("没找到 adb：随包工具缺失，可在设置页指定 adb 路径")?
    };
    let apk = resolve_companion_apk(&app)
        .ok_or("随包 APK 没找到（安装包不完整）：先扫二维码下载，或重新安装 TwinLink")?;
    let args = vec![
        "-s".to_string(),
        serial.trim().to_string(),
        "install".to_string(),
        "-r".to_string(),
        apk.to_string_lossy().into_owned(),
    ];
    tauri::async_runtime::spawn_blocking(move || {
        run_with_timeout(&adb, &args, Duration::from_secs(300))
    })
    .await
    .map_err(|e| format!("命令任务失败：{e}"))?
}

/* ---------------- 伴侣通道命令 ---------------- */

#[derive(Serialize)]
struct DiscoverResult {
    phones: Vec<companion::DiscoveredPhone>,
    note: String,
}

#[tauri::command]
async fn discover_phones() -> DiscoverResult {
    // mDNS 浏览约 2.5 秒，放阻塞线程不卡渲染。
    let (phones, note) = tauri::async_runtime::spawn_blocking(companion::browse_twinlink)
        .await
        .unwrap_or_else(|_| {
            (
                Vec::new(),
                "mDNS 浏览任务失败，请手动输入手机 IP".to_string(),
            )
        });
    DiscoverResult { phones, note }
}

#[derive(Serialize)]
struct ConnectRequestResult {
    status: u16,
    body: serde_json::Value,
}

/// 向手机发 connect-request 并等确认（最长 65 秒）；超时按协议记 408。
#[tauri::command]
async fn connect_request(
    host: String,
    port: u16,
    desktop_name: String,
) -> Result<ConnectRequestResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let payload = serde_json::json!({
            "desktopName": desktop_name,
            "desktopHost": companion::lan_address_for(&host),
            "desktopPort": companion::DESKTOP_PORT,
        })
        .to_string();
        match companion::http_request(
            &host,
            port,
            "POST",
            "/v1/connect-request",
            None,
            Some(&payload),
            Duration::from_secs(65),
        ) {
            Ok(res) => ConnectRequestResult {
                status: res.status,
                body: serde_json::from_str(&res.body).unwrap_or(serde_json::Value::Null),
            },
            Err(err) => {
                let timed_out = err.contains("timed out") || err.contains("超时");
                ConnectRequestResult {
                    status: if timed_out { 408 } else { 0 },
                    body: serde_json::json!({ "error": err }),
                }
            }
        }
    })
    .await
    .map_err(|e| format!("连接请求任务失败：{e}"))
}

#[tauri::command]
fn companion_set_tokens(
    state: State<'_, CompanionState>,
    devices: Vec<companion::PairedDeviceRecord>,
    authoritative: bool,
) {
    state.set_devices(devices, authoritative);
}

/// 服务端已配对记录回读（重启恢复/前端本地记录丢失时合并回列表）。
#[tauri::command]
fn companion_devices(state: State<'_, CompanionState>) -> Vec<companion::PairedDeviceRecord> {
    state.list_devices()
}

/// 配对码状态回读：过期/已用服务端自动换新码，作废如实回 voided。
#[tauri::command]
fn companion_pairing_status(state: State<'_, CompanionState>) -> companion::PairingCodeStatus {
    state.pairing_code_status()
}

#[tauri::command]
fn companion_set_settings(state: State<'_, CompanionState>, settings: String) {
    if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&settings) {
        state.set_settings_from_desktop(&parsed);
    }
}

#[tauri::command]
async fn companion_push_settings(
    state: State<'_, CompanionState>,
    host: String,
    port: u16,
    token: String,
    settings: String,
) -> Result<String, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&settings).map_err(|e| format!("设置 JSON 不合法：{e}"))?;
    let normalized = companion::normalize_settings(&parsed);
    let payload = normalized.to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        companion::http_request(
            &host,
            port,
            "POST",
            "/v1/settings",
            Some(&token),
            Some(&payload),
            Duration::from_secs(8),
        )
    })
    .await
    .map_err(|e| format!("推送设置任务失败：{e}"))??;
    if res.status != 200 {
        return Err(format!("推送设置到手机失败（HTTP {}）", res.status));
    }
    state.set_settings_from_desktop(&normalized);
    Ok(res.body)
}

#[tauri::command]
async fn companion_fetch_settings(
    host: String,
    port: u16,
    token: String,
) -> Result<String, String> {
    let res = tauri::async_runtime::spawn_blocking(move || {
        companion::http_request(
            &host,
            port,
            "GET",
            "/v1/settings",
            Some(&token),
            None,
            Duration::from_secs(8),
        )
    })
    .await
    .map_err(|e| format!("读取设置任务失败：{e}"))??;
    if res.status != 200 {
        return Err(format!("读取手机设置失败（HTTP {}）", res.status));
    }
    Ok(res.body)
}

#[tauri::command]
async fn companion_push_clipboard(
    host: String,
    port: u16,
    token: String,
    text: String,
) -> Result<(), String> {
    let payload = serde_json::json!({ "text": text }).to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        companion::http_request(
            &host,
            port,
            "POST",
            "/v1/clipboard",
            Some(&token),
            Some(&payload),
            Duration::from_secs(8),
        )
    })
    .await
    .map_err(|e| format!("发送剪贴板任务失败：{e}"))??;
    if res.status != 200 {
        return Err(format!("发送剪贴板到手机失败（HTTP {}）", res.status));
    }
    Ok(())
}

/// 找手机响铃：POST 手机 /v1/ring，手机端闹钟通道真播放（静音也出声）。
#[tauri::command]
async fn companion_ring(
    host: String,
    port: u16,
    token: String,
    action: String,
    seconds: u32,
) -> Result<String, String> {
    let payload = serde_json::json!({ "action": action, "seconds": seconds }).to_string();
    let res = tauri::async_runtime::spawn_blocking(move || {
        companion::http_request(
            &host,
            port,
            "POST",
            "/v1/ring",
            Some(&token),
            Some(&payload),
            Duration::from_secs(8),
        )
    })
    .await
    .map_err(|e| format!("响铃任务失败：{e}"))??;
    if res.status != 200 {
        return Err(format!("让手机响铃失败（HTTP {}）", res.status));
    }
    Ok(res.body)
}

#[tauri::command]
fn companion_poll_events(state: State<'_, CompanionState>) -> companion::CompanionEvents {
    state.drain_events()
}

#[derive(Serialize)]
struct PairingCodeResult {
    code: String,
    #[serde(rename = "expiresAt")]
    expires_at: u64,
    name: String,
    host: String,
    port: u16,
}

/// 生成/刷新配对二维码的码（6 位/5 分钟/一次性），前端拼二维码 JSON 展示。
#[tauri::command]
fn companion_pairing_code(
    state: State<'_, CompanionState>,
    desktop_name: String,
) -> PairingCodeResult {
    let (code, expires_at, name) = state.issue_pairing_code(&desktop_name);
    PairingCodeResult {
        code,
        expires_at,
        name,
        host: companion::lan_address(),
        port: companion::DESKTOP_PORT,
    }
}

/// 把前端内存文件（粘贴图片等）写到 app cache/incoming，返回路径供 adb push。
/* ---------------- Agent 接入（协议服务管理） ---------------- */

#[tauri::command]
fn agent_info(app: AppHandle) -> Result<agent::AgentAccessInfo, String> {
    agent::agent_info(&app)
}

#[tauri::command]
fn agent_reset_token() -> agent::AgentActionResult {
    agent::agent_reset_token()
}

#[tauri::command]
fn agent_start(app: AppHandle, state: State<'_, agent::AgentState>) -> agent::AgentActionResult {
    agent::agent_start(&app, &state)
}

#[tauri::command]
fn agent_stop(state: State<'_, agent::AgentState>) -> agent::AgentActionResult {
    agent::agent_stop(&state)
}

#[tauri::command]
fn write_temp_file(app: AppHandle, name: String, data: Vec<u8>) -> Result<String, String> {
    // 空文件不落盘（第五批传图完整性）：0 字节直接拒绝，不产生坏图。
    if data.is_empty() {
        return Err(format!("「{name}」是空文件（0 字节），没有发送"));
    }
    let cache = app.path().app_cache_dir().map_err(|e| e.to_string())?;
    let dir = cache.join("incoming");
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建临时目录失败：{e}"))?;
    // 只取文件名部分，挡路径穿越；重名加时间戳前缀。
    let base = Path::new(&name)
        .file_name()
        .map(|s| s.to_string_lossy().into_owned())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "粘贴图片.png".to_string());
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let path = dir.join(format!("{stamp}-{base}"));
    std::fs::write(&path, &data).map_err(|e| format!("写临时文件失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

/// 本机文件字节数（传图完整性对账）：只回大小不回内容；
/// 文件不存在/不是普通文件回 None，前端按未知大小处理（仍查手机端 >0）。
#[tauri::command]
fn local_file_size(path: String) -> Option<u64> {
    let meta = std::fs::metadata(&path).ok()?;
    if meta.is_file() {
        Some(meta.len())
    } else {
        None
    }
}


/* ---------------- 用户代理配置 / 热点直连 ---------------- */

#[tauri::command]
fn user_proxy_get() -> user_proxy::UserProxyPublic {
    user_proxy::public(&user_proxy::load())
}

#[tauri::command]
fn user_proxy_save(
    config: user_proxy::UserProxyInput,
) -> Result<user_proxy::UserProxyPublic, String> {
    user_proxy::save(&config)
}

#[derive(Serialize)]
struct UserProxyTestResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// 真握手测试：经代理 CONNECT example.com:80 通了才算 ok。
#[tauri::command]
async fn user_proxy_test(config: user_proxy::UserProxyInput) -> UserProxyTestResult {
    tauri::async_runtime::spawn_blocking(move || {
        let mut cfg = config.config();
        cfg.enabled = true;
        if let Some(err) = user_proxy::validate(&cfg) {
            return UserProxyTestResult { ok: false, ms: None, error: Some(err) };
        }
        let password = user_proxy::effective_password(&config);
        let started = Instant::now();
        match user_proxy::open_tunnel(&cfg, &password, "example.com", 80, Duration::from_secs(8)) {
            Ok(_stream) => UserProxyTestResult {
                ok: true,
                ms: Some(started.elapsed().as_millis()),
                error: None,
            },
            Err(err) => UserProxyTestResult { ok: false, ms: None, error: Some(err) },
        }
    })
    .await
    .unwrap_or(UserProxyTestResult {
        ok: false,
        ms: None,
        error: Some("测试任务失败，请重试".to_string()),
    })
}

#[derive(Serialize)]
struct ActionResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TunProbeRaw {
    route_print: String,
    ipconfig: String,
}

/// TUN 探针（只读）：固定跑 route print -4 + ipconfig，原文回前端纯函数
/// 解析，区分代理 TUN 挡局域网 vs 防火墙挡路。不接受前端传程序/参数，
/// 不扩大 run_command 的白名单。失败回空串，前端如实说信号不足。
#[tauri::command]
async fn tun_probe() -> TunProbeRaw {
    tauri::async_runtime::spawn_blocking(|| {
        let route = run_with_timeout(
            "route.exe",
            &["print".to_string(), "-4".to_string()],
            Duration::from_secs(10),
        )
        .map(|r| r.stdout)
        .unwrap_or_default();
        let ipconfig =
            run_with_timeout("ipconfig.exe", &[], Duration::from_secs(10))
                .map(|r| r.stdout)
                .unwrap_or_default();
        TunProbeRaw {
            route_print: route,
            ipconfig,
        }
    })
    .await
    .unwrap_or(TunProbeRaw {
        route_print: String::new(),
        ipconfig: String::new(),
    })
}

/// 把已保存的用户代理写进系统代理（单独动作，前端弹确认后才调用）。
#[tauri::command]
fn user_proxy_apply_system() -> ActionResult {
    let cfg = user_proxy::load();
    if let Some(err) = user_proxy::validate(&cfg) {
        return ActionResult { ok: false, error: Some(err) };
    }
    #[cfg(windows)]
    {
        let server = if cfg.proxy_type == "socks5" {
            format!("socks={}:{}", cfg.host, cfg.port)
        } else {
            format!("{}:{}", cfg.host, cfg.port)
        };
        let override_value = cfg
            .bypass
            .iter()
            .map(|e| match e.as_str() {
                "192.168.0.0/16" => "192.168.*".to_string(),
                "10.0.0.0/8" => "10.*".to_string(),
                "127.0.0.0/8" => "127.*".to_string(),
                "172.16.0.0/12" => "172.16.*".to_string(),
                other => other.to_string(),
            })
            .collect::<Vec<_>>()
            .join(";");
        let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
        for (name, kind, value) in [
            ("ProxyEnable", "REG_DWORD", if cfg.enabled { "1" } else { "0" }),
            ("ProxyServer", "REG_SZ", server.as_str()),
            ("ProxyOverride", "REG_SZ", override_value.as_str()),
        ] {
            let args: Vec<String> = [
                "add", key, "/v", name, "/t", kind, "/d", value, "/f",
            ]
            .iter()
            .map(|s| s.to_string())
            .collect();
            match run_with_timeout("reg.exe", &args, Duration::from_secs(10)) {
                Ok(r) if r.code == 0 => {}
                Ok(r) => {
                    return ActionResult {
                        ok: false,
                        error: Some(format!(
                            "没改成功（{}）。请在「设置 > 网络和 Internet > 代理」里手动填。",
                            r.stderr.trim()
                        )),
                    }
                }
                Err(err) => return ActionResult { ok: false, error: Some(err) },
            }
        }
        refresh_proxy_settings();
        ActionResult { ok: true, error: None }
    }
    #[cfg(not(windows))]
    {
        let _ = cfg;
        ActionResult {
            ok: false,
            error: Some("这个系统暂不支持由 TwinLink 改系统代理".to_string()),
        }
    }
}

#[derive(Serialize)]
struct HotspotResult {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error: Option<String>,
}

/// 加入手机热点：写 WLAN 配置文件 XML（前端纯逻辑生成）-> netsh add profile
/// -> netsh wlan connect。系统可能弹加入确认；连上后前端自动扫描手机。
/// 注意连热点期间原 Wi-Fi 不可用，界面已明说。
#[tauri::command]
async fn join_hotspot(ssid: String, profile_xml: String) -> HotspotResult {
    tauri::async_runtime::spawn_blocking(move || {
        let ssid = ssid.trim().to_string();
        if ssid.is_empty() || ssid.len() > 32 {
            return HotspotResult {
                ok: false,
                message: None,
                error: Some("热点名不对（1–32 字节）".to_string()),
            };
        }
        #[cfg(not(windows))]
        {
            let _ = profile_xml;
            return HotspotResult {
                ok: false,
                message: None,
                error: Some("这个系统不能由 TwinLink 加入热点，请手动连接".to_string()),
            };
        }
        #[cfg(windows)]
        {
            let profile_path = std::env::temp_dir().join("twinlink-hotspot-profile.xml");
            if let Err(err) = std::fs::write(&profile_path, &profile_xml) {
                return HotspotResult {
                    ok: false,
                    message: None,
                    error: Some(format!("写热点配置文件失败：{err}")),
                };
            }
            let add_args: Vec<String> = vec![
                "wlan".to_string(),
                "add".to_string(),
                "profile".to_string(),
                format!("filename={}", profile_path.display()),
                "user=current".to_string(),
            ];
            let add = run_with_timeout("netsh.exe", &add_args, Duration::from_secs(20));
            let _ = std::fs::remove_file(&profile_path);
            match add {
                Ok(r) if r.code == 0 => {}
                Ok(r) => {
                    return HotspotResult {
                        ok: false,
                        message: None,
                        error: Some(format!(
                            "添加热点配置失败：{}。下一步：手动在系统 Wi-Fi 列表里选这个热点",
                            (r.stdout + &r.stderr).trim()
                        )),
                    }
                }
                Err(err) => {
                    return HotspotResult { ok: false, message: None, error: Some(err) };
                }
            }
            let connect_args: Vec<String> = vec![
                "wlan".to_string(),
                "connect".to_string(),
                format!("name={ssid}"),
                format!("ssid={ssid}"),
            ];
            match run_with_timeout("netsh.exe", &connect_args, Duration::from_secs(30)) {
                Ok(r) if r.code == 0 => HotspotResult {
                    ok: true,
                    message: Some("已请求加入热点，系统弹确认时点连接".to_string()),
                    error: None,
                },
                Ok(r) => HotspotResult {
                    ok: false,
                    message: None,
                    error: Some(format!(
                        "加入热点失败：{}。下一步：确认热点已开、密码无误，或手动选网络",
                        (r.stdout + &r.stderr).trim()
                    )),
                },
                Err(err) => HotspotResult { ok: false, message: None, error: Some(err) },
            }
        }
    })
    .await
    .unwrap_or(HotspotResult {
        ok: false,
        message: None,
        error: Some("加入热点任务失败，请重试".to_string()),
    })
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(ScrcpyState::default())
        .manage(mirror_embed::EmbeddedState::default())
        .manage(CompanionState::persistent())
        .manage(agent::AgentState::default())
        .setup(|app| {
            // 伴侣监听（手机回连 /v1/settings 等）；端口被占只记日志，投屏/文件照常用。
            let state = app.state::<CompanionState>().inner().clone();
            if let Err(err) = companion::start_server(state) {
                eprintln!("{err}（设置同步/通知回连不可用，其余功能正常）");
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            tool_status,
            run_command,
            start_scrcpy,
            stop_scrcpy,
            scrcpy_running,
            scrcpy_running_serials,
            reveal_in_explorer,
            prepare_dir,
            refresh_proxy_settings,
            discover_phones,
            connect_request,
            companion_set_tokens,
            companion_devices,
            companion_pairing_status,
            companion_set_settings,
            companion_push_settings,
            companion_fetch_settings,
            companion_push_clipboard,
            companion_ring,
            companion_poll_events,
            companion_pairing_code,
            companion_apk_info,
            companion_install_apk,
            agent_info,
            agent_reset_token,
            agent_start,
            agent_stop,
            write_temp_file,
            local_file_size,
            user_proxy_get,
            user_proxy_save,
            user_proxy_test,
            user_proxy_apply_system,
            join_hotspot,
            tun_probe,
            mirror_embed::mirror_embed_start,
            mirror_embed::mirror_embed_stop,
            mirror_embed::mirror_embed_running_serials,
            mirror_embed::mirror_embed_key,
            mirror_embed::mirror_embed_touch,
            mirror_embed::mirror_embed_scroll,
            mirror_embed::mirror_embed_text,
            mirror_embed::mirror_embed_set_clipboard,
            mirror_embed::mirror_embed_save,
        ])
        .run(tauri::generate_context!())
        .expect("TwinLink 启动失败");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn program_allowlist() {
        assert!(program_allowed(r"C:\tools\adb.exe"));
        assert!(program_allowed("scrcpy.exe"));
        assert!(program_allowed("reg.exe"));
        assert!(!program_allowed(r"C:\Windows\System32\cmd.exe"));
        assert!(!program_allowed("powershell.exe"));
        assert!(!program_allowed(""));
    }

    #[test]
    fn serial_validation() {
        assert!(valid_serial("192.168.1.10:37123"));
        assert!(valid_serial("R5CX123ABC"));
        assert!(!valid_serial(""));
        assert!(!valid_serial("a b"));
        assert!(!valid_serial("-s"));
        assert!(!valid_serial("x;rm"));
    }

    #[test]
    fn exe_name_matches_platform() {
        if cfg!(windows) {
            assert_eq!(exe_name("adb"), "adb.exe");
        } else {
            assert_eq!(exe_name("adb"), "adb");
        }
    }
}
