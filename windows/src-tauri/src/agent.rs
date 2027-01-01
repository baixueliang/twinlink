//! Agent 协议接入（Windows Tauri 侧）：token 文件、独立服务（49323）启停与状态。
//!
//! 协议服务本身是随包的 Node 服务（agent/server.mjs，四端共用同一份，
//! 见 docs/agent-protocol.md）；这里只做前端做不了的事：
//! 读/生成 ~/.twinlink/agent-token、找随包 agent 目录、拉起/停止 node 服务、
//! 探活 127.0.0.1:49323。打包时需把仓库 agent/ 与 skills/ 放进 resources
//! （tauri.conf.json resources 增加 "agent/" 与 "skills/"，由打包流程负责）；
//! 没随包时回退找 %USERPROFILE%\phone-link-agent 等常见位置，找不到如实报错。

use serde::Serialize;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Manager};

pub const AGENT_PORT: u16 = 49323;

#[derive(Default)]
pub struct AgentState {
    child: Mutex<Option<Child>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentAccessInfo {
    pub address: String,
    pub token: String,
    pub standalone_running: bool,
    pub agent_dir: Option<String>,
    pub skill_path: Option<String>,
}

#[derive(Serialize)]
pub struct AgentActionResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub running: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
}

fn token_file() -> Option<PathBuf> {
    if let Ok(p) = std::env::var("TWINLINK_AGENT_TOKEN_FILE") {
        if !p.trim().is_empty() {
            return Some(PathBuf::from(p));
        }
    }
    home_dir().map(|h| h.join(".twinlink").join("agent-token"))
}

fn generate_token() -> String {
    crate::companion::random_bytes(32)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// 读 token；没有则生成落盘（与 agent/core.mjs 同一文件、同一格式）。
fn load_or_create_token() -> Result<String, String> {
    if let Ok(t) = std::env::var("TWINLINK_AGENT_TOKEN") {
        if !t.trim().is_empty() {
            return Ok(t.trim().to_string());
        }
    }
    let file = token_file().ok_or("找不到用户目录，无法定位 token 文件")?;
    if let Ok(existing) = std::fs::read_to_string(&file) {
        let trimmed = existing.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    reset_token_file(&file)
}

fn reset_token_file(file: &PathBuf) -> Result<String, String> {
    let token = generate_token();
    if let Some(dir) = file.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("建 token 目录失败：{e}"))?;
    }
    std::fs::write(file, format!("{token}\n")).map_err(|e| format!("写 token 文件失败：{e}"))?;
    Ok(token)
}

/// 找 agent/ 目录：随包 resources 优先，其次用户目录常见位置。
fn find_agent_dir(app: &AppHandle) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(resource_dir.join("agent"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(dir) = exe.parent() {
            candidates.push(dir.join("agent"));
        }
    }
    if let Some(home) = home_dir() {
        candidates.push(home.join("phone-link-agent"));
        candidates.push(home.join("TwinLink").join("agent"));
    }
    candidates
        .into_iter()
        .find(|dir| dir.join("server.mjs").is_file())
}

fn find_skill_path(app: &AppHandle, agent_dir: &Option<PathBuf>) -> Option<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(resource_dir) = app.path().resource_dir() {
        candidates.push(
            resource_dir
                .join("skills")
                .join("twinlink")
                .join("SKILL.md"),
        );
    }
    if let Some(dir) = agent_dir {
        if let Some(parent) = dir.parent() {
            candidates.push(parent.join("skills").join("twinlink").join("SKILL.md"));
        }
    }
    candidates.into_iter().find(|p| p.is_file())
}

/// 探活：HTTP GET /agent/v1/health 带 token，200 才算我们的服务在跑。
fn probe_running(token: &str) -> bool {
    let addr: SocketAddr = ([127, 0, 0, 1], AGENT_PORT).into();
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(400)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let request = format!(
        "GET /agent/v1/health HTTP/1.1\r\nHost: 127.0.0.1:{AGENT_PORT}\r\nAuthorization: Bearer {token}\r\nConnection: close\r\n\r\n"
    );
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut buf = [0u8; 512];
    match stream.read(&mut buf) {
        Ok(n) => String::from_utf8_lossy(&buf[..n]).contains(" 200 "),
        Err(_) => false,
    }
}

pub fn agent_info(app: &AppHandle) -> Result<AgentAccessInfo, String> {
    let token = load_or_create_token()?;
    let agent_dir = find_agent_dir(app);
    let skill_path = find_skill_path(app, &agent_dir);
    Ok(AgentAccessInfo {
        address: format!("http://127.0.0.1:{AGENT_PORT}/agent/v1"),
        standalone_running: probe_running(&token),
        token,
        agent_dir: agent_dir.map(|p| p.to_string_lossy().into_owned()),
        skill_path: skill_path.map(|p| p.to_string_lossy().into_owned()),
    })
}

pub fn agent_reset_token() -> AgentActionResult {
    if std::env::var("TWINLINK_AGENT_TOKEN")
        .map(|t| !t.trim().is_empty())
        .unwrap_or(false)
    {
        return AgentActionResult {
            ok: false,
            running: None,
            token: None,
            error: Some("token 由环境变量 TWINLINK_AGENT_TOKEN 固定，改它需改环境变量".into()),
        };
    }
    let Some(file) = token_file() else {
        return AgentActionResult {
            ok: false,
            running: None,
            token: None,
            error: Some("找不到用户目录，无法定位 token 文件".into()),
        };
    };
    match reset_token_file(&file) {
        Ok(token) => AgentActionResult {
            ok: true,
            running: None,
            token: Some(token),
            error: None,
        },
        Err(error) => AgentActionResult {
            ok: false,
            running: None,
            token: None,
            error: Some(error),
        },
    }
}

pub fn agent_start(app: &AppHandle, state: &AgentState) -> AgentActionResult {
    let token = match load_or_create_token() {
        Ok(t) => t,
        Err(error) => {
            return AgentActionResult {
                ok: false,
                running: Some(false),
                token: None,
                error: Some(error),
            }
        }
    };
    if probe_running(&token) {
        return AgentActionResult {
            ok: true,
            running: Some(true),
            token: None,
            error: None,
        };
    }
    let Some(agent_dir) = find_agent_dir(app) else {
        return AgentActionResult {
            ok: false,
            running: Some(false),
            token: None,
            error: Some(
                "没找到随包 agent 服务（agent/server.mjs）：打包需把 agent/ 放进 resources，\
                 或把 agent 目录放到 %USERPROFILE%\\phone-link-agent"
                    .into(),
            ),
        };
    };
    // node 优先用随包 tools/node.exe（装一个 App 就能用），其次 PATH。
    let bundled_node = app
        .path()
        .resource_dir()
        .ok()
        .map(|d| d.join("tools").join("node.exe"))
        .filter(|p| p.is_file());
    let Some(node) = bundled_node.or_else(|| crate::find_in_path("node")) else {
        return AgentActionResult {
            ok: false,
            running: Some(false),
            token: None,
            error: Some("没找到 node 运行时：随包 node.exe 缺失且系统未装 Node >= 18，请重装 TwinLink".into()),
        };
    };
    let mut cmd = Command::new(node);
    cmd.arg(agent_dir.join("server.mjs"))
        .arg("--port")
        .arg(AGENT_PORT.to_string())
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    // 把已解析的 adb 路径传给服务，免得它在 PATH 里找不到随包 adb。
    let (adb, _) = crate::resolve_tool(app, "adb", "");
    if let Some(adb) = adb {
        cmd.env("TWINLINK_ADB", adb);
    }
    crate::hide_console(&mut cmd);
    match cmd.spawn() {
        Ok(child) => {
            if let Ok(mut guard) = state.child.lock() {
                *guard = Some(child);
            }
            for _ in 0..50 {
                std::thread::sleep(Duration::from_millis(100));
                if probe_running(&token) {
                    return AgentActionResult {
                        ok: true,
                        running: Some(true),
                        token: None,
                        error: None,
                    };
                }
            }
            AgentActionResult {
                ok: false,
                running: Some(false),
                token: None,
                error: Some(format!("独立服务启动超时（端口 {AGENT_PORT}）")),
            }
        }
        Err(e) => AgentActionResult {
            ok: false,
            running: Some(false),
            token: None,
            error: Some(format!("启动 Agent 服务失败：{e}")),
        },
    }
}

pub fn agent_stop(state: &AgentState) -> AgentActionResult {
    let child = state.child.lock().ok().and_then(|mut g| g.take());
    if let Some(mut child) = child {
        let _ = child.kill();
        let _ = child.wait();
        return AgentActionResult {
            ok: true,
            running: Some(false),
            token: None,
            error: None,
        };
    }
    let token = load_or_create_token().unwrap_or_default();
    if probe_running(&token) {
        AgentActionResult {
            ok: false,
            running: Some(true),
            token: None,
            error: Some("独立服务不是本 App 启动的，请在启动它的终端停（Ctrl+C）".into()),
        }
    } else {
        AgentActionResult {
            ok: true,
            running: Some(false),
            token: None,
            error: None,
        }
    }
}
