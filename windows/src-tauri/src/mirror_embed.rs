//! 自建一体投屏窗的真嵌入会话（对齐 macOS MirrorWindow.swift 协议）。
//!
//! 原理：自己拉起手机上的 scrcpy-server（随包 jar，版本钉死见
//! SCRCPY_SERVER_VERSION，与 scripts/fetch-tools.ps1 / THIRD_PARTY_NOTICES
//! 同步），经 `adb forward tcp:0 localabstract:scrcpy_<scid>` 连
//! video/audio/control 三条 TCP socket（顺序固定，server 按接受
//! 顺序分）。video 的 H.264 Annex-B 帧与 audio 的 Opus 包经 Tauri
//! Channel 以二进制（InvokeResponseBody::Raw，不走 JSON/base64）推给
//! 一体窗前端，前端 WebCodecs VideoDecoder 解码上 canvas、
//! AudioDecoder+WebAudio 播放（静音开关在舞台右上角）；鼠标/滚轮/
//! 键盘/按钮经 control socket 注入。音频失败（安卓 <11 禁用、
//! 采集失败）只报状态、绝不断画面。原生模式不走这里，仍是纯
//! scrcpy 进程（lib.rs 的 ScrcpyState），不加任何控件。
//!
//! 帧消息格式（与前端 src/lib/mirror-embed.ts 的 parseEmbedMessage 对齐）：
//! - kind=1 session：u32be 宽 + u32be 高
//! - kind=2 config：Annex-B SPS/PPS 载荷
//! - kind=3 media：u8 关键帧标记 + u64be PTS(微秒) + Annex-B 载荷
//! - kind=4 resync：后端丢过帧，前端等下一个关键帧再喂解码器
//! - kind=5 ended：UTF-8 结束原因（用户主动停不发）
//! - kind=6 device：UTF-8 设备名（握手读到的）
//! - kind=7 clipboard：UTF-8 手机剪贴板文本（clipboard_autosync 时）
//! - kind=8 audio 状态：UTF-8 opus/aac/raw/disabled/error/unknown
//! - kind=9 audio config：OpusHead 载荷
//! - kind=10 audio media：u64be PTS(微秒) + Opus 载荷

use serde::Deserialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::net::{Shutdown, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::ipc::{Channel, InvokeBody, InvokeResponseBody, Request};
use tauri::{AppHandle, Manager, State};

use crate::{hide_console, program_allowed, resolve_tool, run_with_timeout, valid_serial};

/// 随包 scrcpy-server 版本：jar 来自官方 scrcpy-win64-v5.1.zip
/// （scripts/fetch-tools.ps1 钉版本+SHA-256 校验后解压，
/// THIRD_PARTY_NOTICES.md 记来源）。server 主类第一个参数必须与
/// jar 版本一致，升级随包工具时三处一起改。
pub(crate) const SCRCPY_SERVER_VERSION: &str = "5.1";

const MAX_EMBEDDED: usize = 4;
/// 帧队列上限：发送线程只做 Channel 转发，正常远达不到；
/// 满了丢媒体帧并发 resync，避免前端卡住时内存无限涨。
const FRAME_QUEUE_CAP: usize = 240;
const MAX_PACKET_SIZE: usize = 16_000_000;
const MAX_AUDIO_PACKET_SIZE: usize = 1_000_000;

#[derive(Default)]
pub struct EmbeddedState {
    sessions: Arc<Mutex<HashMap<String, Arc<Session>>>>,
}

struct Session {
    serial: String,
    adb: String,
    forward_port: u16,
    generation: u64,
    stopped: AtomicBool,
    control: Mutex<TcpStream>,
    video: Mutex<Option<TcpStream>>,
    audio: Mutex<Option<TcpStream>>,
    child: Mutex<Option<Child>>,
}

impl Session {
    /// 停会话：关 socket（读循环随即退出）、杀 server 进程、撤 forward。
    /// 幂等；forward 撤销放后台线程，不阻塞调用方（adb 可能慢）。
    fn stop(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        if let Ok(control) = self.control.lock() {
            let _ = control.shutdown(Shutdown::Both);
        }
        if let Ok(mut video) = self.video.lock() {
            if let Some(stream) = video.take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
        if let Ok(mut audio) = self.audio.lock() {
            if let Some(stream) = audio.take() {
                let _ = stream.shutdown(Shutdown::Both);
            }
        }
        if let Ok(mut child) = self.child.lock() {
            if let Some(mut child) = child.take() {
                let _ = child.kill();
                let _ = child.wait();
            }
        }
        let adb = self.adb.clone();
        let serial = self.serial.clone();
        let port = self.forward_port;
        std::thread::spawn(move || {
            let args = vec![
                "-s".to_string(),
                serial,
                "forward".to_string(),
                "--remove".to_string(),
                format!("tcp:{port}"),
            ];
            let _ = run_with_timeout(&adb, &args, Duration::from_secs(10));
        });
    }

    fn send_control(&self, data: &[u8]) -> Result<(), String> {
        let mut control = self
            .control
            .lock()
            .map_err(|_| "投屏控制通道锁损坏".to_string())?;
        control
            .write_all(data)
            .map_err(|e| format!("控制注入失败（投屏可能已断开）：{e}"))
    }
}

/* ---------------- 纯逻辑：协议编解码（可单测） ---------------- */

/// scid：8 位十六进制（server 要求），由随机数生成。
fn format_scid(value: u32) -> String {
    format!("{:08x}", value & 0x7fff_ffff)
}

fn random_scid() -> String {
    // 无第三方随机库：系统时间纳秒异或进程号足够区分并发会话。
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0);
    let mixed = nanos ^ ((std::process::id() as u64) << 32) ^ (nanos >> 32);
    format_scid((mixed as u32) | 1)
}

/// 画质参数钳制：前端传什么都先收进安全范围再拼 server 参数。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct EmbedParams {
    max_size: u32,
    bit_rate: u32,
    max_fps: u32,
    stay_awake: bool,
    clipboard_autosync: bool,
    screen_off: bool,
}

impl EmbedParams {
    fn clamped(
        max_size: u32,
        bit_rate: u32,
        max_fps: u32,
        stay_awake: bool,
        clipboard_autosync: bool,
        screen_off: bool,
    ) -> Self {
        Self {
            max_size: max_size.clamp(320, 3840),
            bit_rate: bit_rate.clamp(100_000, 50_000_000),
            max_fps: max_fps.clamp(1, 120),
            stay_awake,
            clipboard_autosync,
            screen_off,
        }
    }
}

/// server 启动参数串（经 adb shell 执行）。只用随包 5.1 server
/// 确认存在的选项（clipboard_autosync/power_on 等已核 jar 内字符串）。
fn server_args(remote_jar: &str, scid: &str, params: &EmbedParams) -> String {
    format!(
        "CLASSPATH={remote_jar} app_process / com.genymobile.scrcpy.Server \
         {SCRCPY_SERVER_VERSION} log_level=info scid={scid} tunnel_forward=true \
         audio=true audio_codec=opus audio_bit_rate=128000 control=true \
         max_size={} video_bit_rate={} max_fps={} \
         cleanup=false stay_awake={} clipboard_autosync={}",
        params.max_size,
        params.bit_rate,
        params.max_fps,
        params.stay_awake,
        params.clipboard_autosync,
    )
}

/// 媒体包头分类：12 字节 = u64be flags/PTS + u32be 载荷长；
/// session 包 flags 最高位为 1，后 8 字节是宽高（无载荷）。
#[derive(Debug, PartialEq, Eq)]
enum PacketHead {
    Session {
        width: u32,
        height: u32,
    },
    Media {
        config: bool,
        key_frame: bool,
        pts_us: u64,
        size: usize,
    },
}

fn parse_packet_head(header: &[u8; 12]) -> PacketHead {
    let flags = u64::from_be_bytes(header[0..8].try_into().unwrap());
    if flags >> 63 == 1 {
        PacketHead::Session {
            width: u32::from_be_bytes(header[4..8].try_into().unwrap()),
            height: u32::from_be_bytes(header[8..12].try_into().unwrap()),
        }
    } else {
        PacketHead::Media {
            config: (flags >> 62) & 1 == 1,
            key_frame: (flags >> 61) & 1 == 1,
            pts_us: flags & ((1u64 << 61) - 1),
            size: u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize,
        }
    }
}

fn frame_session(width: u32, height: u32) -> Vec<u8> {
    let mut msg = vec![1u8];
    msg.extend_from_slice(&width.to_be_bytes());
    msg.extend_from_slice(&height.to_be_bytes());
    msg
}

fn frame_config(payload: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(1 + payload.len());
    msg.push(2);
    msg.extend_from_slice(payload);
    msg
}

fn frame_media(key_frame: bool, pts_us: u64, payload: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(10 + payload.len());
    msg.push(3);
    msg.push(u8::from(key_frame));
    msg.extend_from_slice(&pts_us.to_be_bytes());
    msg.extend_from_slice(payload);
    msg
}

fn frame_text(kind: u8, text: &str) -> Vec<u8> {
    let mut msg = Vec::with_capacity(1 + text.len());
    msg.push(kind);
    msg.extend_from_slice(text.as_bytes());
    msg
}

/// audio socket 首 4 字节 codec id → 状态：0=禁用（安卓 <11 自动
/// 禁用）、1=采集失败（如安卓 11 未解锁亮屏）、其余为编码名。
/// 禁用/失败时 server 不再发音频包，但 socket 与画面都保持。
fn parse_audio_codec_id(id: u32) -> &'static str {
    match id {
        0 => "disabled",
        1 => "error",
        0x6f70_7573 => "opus",
        0x0061_6163 => "aac",
        0x0072_6177 => "raw",
        _ => "unknown",
    }
}

fn frame_audio_config(payload: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(1 + payload.len());
    msg.push(9);
    msg.extend_from_slice(payload);
    msg
}

fn frame_audio_media(pts_us: u64, payload: &[u8]) -> Vec<u8> {
    let mut msg = Vec::with_capacity(9 + payload.len());
    msg.push(10);
    msg.extend_from_slice(&pts_us.to_be_bytes());
    msg.extend_from_slice(payload);
    msg
}

/* control 消息编码（与 Mac MirrorWindow.swift 逐字节一致） */

fn encode_key(code: i32) -> Vec<u8> {
    // INJECT_KEYCODE(0)：down+up 两条，repeat/metaState 均为 0
    let mut data = Vec::with_capacity(28);
    for action in [0u8, 1] {
        data.push(0);
        data.push(action);
        data.extend_from_slice(&code.to_be_bytes());
        data.extend_from_slice(&0i32.to_be_bytes());
        data.extend_from_slice(&0i32.to_be_bytes());
    }
    data
}

fn encode_touch(action: u8, x: i32, y: i32, width: u16, height: u16) -> Vec<u8> {
    // INJECT_TOUCH_EVENT(2)：pointerId=-1（鼠标），pressure 按下满、抬起 0
    let mut data = Vec::with_capacity(32);
    data.push(2);
    data.push(action);
    data.extend_from_slice(&(-1i64).to_be_bytes());
    data.extend_from_slice(&x.to_be_bytes());
    data.extend_from_slice(&y.to_be_bytes());
    data.extend_from_slice(&width.to_be_bytes());
    data.extend_from_slice(&height.to_be_bytes());
    data.extend_from_slice(&(if action == 1 { 0u16 } else { 0xffff }).to_be_bytes());
    data.extend_from_slice(&1i32.to_be_bytes()); // actionButton=primary
    data.extend_from_slice(&(if action == 1 { 0i32 } else { 1 }).to_be_bytes()); // buttons
    data
}

fn encode_scroll(x: i32, y: i32, width: u16, height: u16, dx: f64, dy: f64) -> Vec<u8> {
    // INJECT_SCROLL_EVENT(3)：滚动量定点数 i16（1.0 = 32767）
    let fp = |v: f64| (v.clamp(-1.0, 1.0) * 32767.0) as i16;
    let mut data = Vec::with_capacity(21);
    data.push(3);
    data.extend_from_slice(&x.to_be_bytes());
    data.extend_from_slice(&y.to_be_bytes());
    data.extend_from_slice(&width.to_be_bytes());
    data.extend_from_slice(&height.to_be_bytes());
    data.extend_from_slice(&fp(dx).to_be_bytes());
    data.extend_from_slice(&fp(dy).to_be_bytes());
    data.extend_from_slice(&0i32.to_be_bytes()); // buttons
    data
}

fn encode_text(text: &str) -> Vec<u8> {
    // INJECT_TEXT(1)：u32be 字节长 + UTF-8（server 上限 300 字节，超长截断到字符边界）
    let mut bytes = text.as_bytes();
    if bytes.len() > 300 {
        let mut end = 300;
        while end > 0 && !text.is_char_boundary(end) {
            end -= 1;
        }
        bytes = &text.as_bytes()[..end];
    }
    let mut data = Vec::with_capacity(5 + bytes.len());
    data.push(1);
    data.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    data.extend_from_slice(bytes);
    data
}

fn encode_set_clipboard(text: &str, paste: bool) -> Vec<u8> {
    // SET_CLIPBOARD(9)：u64be sequence（0=不回 ACK）+ u8 paste + u32be 长 + UTF-8
    let bytes = text.as_bytes();
    let mut data = Vec::with_capacity(14 + bytes.len());
    data.push(9);
    data.extend_from_slice(&0u64.to_be_bytes());
    data.push(u8::from(paste));
    data.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    data.extend_from_slice(bytes);
    data
}

fn encode_display_power(on: bool) -> Vec<u8> {
    // SET_DISPLAY_POWER(10)：熄屏投屏用（server 无 turn_screen_off 选项）
    vec![10, u8::from(on)]
}

/// 设备消息（control socket 回读）：只认剪贴板(0) 与 ACK(1)，
/// 其它类型无法确定长度、流已不可同步，返回 None 停读。
#[derive(Debug, PartialEq, Eq)]
enum DeviceMessage {
    Clipboard(String),
    Ack,
}

fn read_device_message(stream: &mut TcpStream) -> Option<DeviceMessage> {
    let mut kind = [0u8; 1];
    stream.read_exact(&mut kind).ok()?;
    match kind[0] {
        0 => {
            let mut len = [0u8; 4];
            stream.read_exact(&mut len).ok()?;
            let len = u32::from_be_bytes(len) as usize;
            if len > 1_000_000 {
                return None;
            }
            let mut buf = vec![0u8; len];
            stream.read_exact(&mut buf).ok()?;
            Some(DeviceMessage::Clipboard(
                String::from_utf8_lossy(&buf).into_owned(),
            ))
        }
        1 => {
            let mut seq = [0u8; 8];
            stream.read_exact(&mut seq).ok()?;
            Some(DeviceMessage::Ack)
        }
        _ => None,
    }
}

/* ---------------- 随包 jar / adb 解析 ---------------- */

/// 随包 scrcpy-server jar：安装包资源目录优先，开发模式回退
/// src-tauri/resources，再回退到用户配置 scrcpy 同目录的
/// scrcpy-server（版本不符时握手会失败并如实报错）。
fn resolve_server_jar(app: &AppHandle, scrcpy_configured: &str) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let bundled = resource_dir.join("tools").join("scrcpy-server");
        if bundled.is_file() {
            return Some(bundled);
        }
    }
    let dev_bundled = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("resources")
        .join("tools")
        .join("scrcpy-server");
    if dev_bundled.is_file() {
        return Some(dev_bundled);
    }
    let configured = scrcpy_configured.trim();
    if !configured.is_empty() {
        if let Some(dir) = Path::new(configured).parent() {
            let sibling = dir.join("scrcpy-server");
            if sibling.is_file() {
                return Some(sibling);
            }
        }
    }
    None
}

fn resolve_adb(app: &AppHandle, adb_path: &str) -> Result<String, String> {
    let trimmed = adb_path.trim();
    if program_allowed(trimmed)
        && Path::new(trimmed)
            .file_name()
            .map(|n| n.to_string_lossy().to_lowercase())
            .map(|n| n == "adb" || n == "adb.exe")
            .unwrap_or(false)
        && Path::new(trimmed).is_file()
    {
        return Ok(trimmed.to_string());
    }
    resolve_tool(app, "adb", "")
        .0
        .ok_or_else(|| "没找到 adb：随包工具缺失，可在设置页指定 adb 路径".to_string())
}

/* ---------------- 会话启动 ---------------- */

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EmbedStartArgs {
    serial: String,
    adb_path: String,
    scrcpy_path: String,
    max_size: u32,
    bit_rate: u32,
    max_fps: u32,
    stay_awake: bool,
    clipboard_autosync: bool,
    screen_off: bool,
}

static NEXT_GENERATION: AtomicU64 = AtomicU64::new(1);

struct StartedSession {
    session: Arc<Session>,
    video: TcpStream,
    audio: TcpStream,
    device_name: String,
}

/// 推 jar → forward → 拉 server → 握手重试（阻塞，spawn_blocking 里跑）。
/// 握手根因（Mac 真机）：adb forward 在 server 还没监听时就会接受
/// 本机连接随即断开，connect 成功不等于就绪，必须整组重连
/// video+audio+control 并重试读 dummy+设备名+codec；三条先开齐
/// 再读，顺序固定 video→audio→control（server 按接受顺序分）。
/// audio 的 codec id 不在握手里等（采集初始化可能慢），由音频
/// 线程异步读，失败只报状态不断画面。
fn start_session_blocking(
    adb: &str,
    jar: &Path,
    serial: &str,
    params: &EmbedParams,
) -> Result<StartedSession, String> {
    let scid = random_scid();
    let remote_jar = format!("/data/local/tmp/twinlink-server-{scid}.jar");
    let push_args = vec![
        "-s".to_string(),
        serial.to_string(),
        "push".to_string(),
        jar.to_string_lossy().into_owned(),
        remote_jar.clone(),
    ];
    let pushed = run_with_timeout(adb, &push_args, Duration::from_secs(60))?;
    if pushed.code != 0 {
        return Err(format!(
            "推送投屏服务失败：{}。下一步：确认手机已解锁、连接没断，再试一次",
            (pushed.stdout + &pushed.stderr).trim()
        ));
    }
    let forward_args = vec![
        "-s".to_string(),
        serial.to_string(),
        "forward".to_string(),
        "tcp:0".to_string(),
        format!("localabstract:scrcpy_{scid}"),
    ];
    let forwarded = run_with_timeout(adb, &forward_args, Duration::from_secs(15))?;
    let port: u16 = forwarded
        .stdout
        .trim()
        .parse()
        .map_err(|_| format!("建立投屏通道失败：{}", forwarded.stdout.trim()))?;
    let cleanup_forward = |adb: &str, serial: &str, port: u16| {
        let args = vec![
            "-s".to_string(),
            serial.to_string(),
            "forward".to_string(),
            "--remove".to_string(),
            format!("tcp:{port}"),
        ];
        let _ = run_with_timeout(adb, &args, Duration::from_secs(10));
    };

    let mut cmd = Command::new(adb);
    cmd.args([
        "-s",
        serial,
        "shell",
        &server_args(&remote_jar, &scid, params),
    ])
    .stdin(Stdio::null())
    .stdout(Stdio::null())
    .stderr(Stdio::piped());
    hide_console(&mut cmd);
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            cleanup_forward(adb, serial, port);
            return Err(format!("启动投屏服务失败：{e}"));
        }
    };
    // server 日志只留尾部几行，握手失败时拼进报错方便定位。
    let server_log = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let log = Arc::clone(&server_log);
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let _ = stderr.read_to_end(&mut buf);
            let text = String::from_utf8_lossy(&buf);
            if let Ok(mut lines) = log.lock() {
                *lines = text
                    .lines()
                    .rev()
                    .take(5)
                    .map(|l| l.to_string())
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect();
            }
        });
    }

    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let mut established: Option<(TcpStream, TcpStream, TcpStream, String)> = None;
    for attempt in 0..60 {
        if attempt > 0 {
            std::thread::sleep(Duration::from_millis(200));
        }
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        let Ok(video) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
            continue;
        };
        let Ok(audio) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
            let _ = video.shutdown(Shutdown::Both);
            continue;
        };
        let Ok(control) = TcpStream::connect_timeout(&addr, Duration::from_secs(2)) else {
            let _ = video.shutdown(Shutdown::Both);
            let _ = audio.shutdown(Shutdown::Both);
            continue;
        };
        let _ = video.set_nodelay(true);
        let _ = audio.set_nodelay(true);
        let _ = control.set_nodelay(true);
        let _ = video.set_read_timeout(Some(Duration::from_secs(2)));
        let mut reader = match video.try_clone() {
            Ok(clone) => clone,
            Err(_) => continue,
        };
        let mut dummy = [0u8; 1];
        let mut name = [0u8; 64];
        let mut codec = [0u8; 4];
        let ok = reader.read_exact(&mut dummy).is_ok()
            && reader.read_exact(&mut name).is_ok()
            && reader.read_exact(&mut codec).is_ok()
            && &codec == b"h264";
        if ok {
            let _ = video.set_read_timeout(None);
            let device_name = String::from_utf8_lossy(&name)
                .trim_end_matches('\0')
                .trim()
                .to_string();
            established = Some((video, audio, control, device_name));
            break;
        }
        let _ = video.shutdown(Shutdown::Both);
        let _ = audio.shutdown(Shutdown::Both);
        let _ = control.shutdown(Shutdown::Both);
    }

    let Some((video, audio, control, device_name)) = established else {
        let _ = child.kill();
        let _ = child.wait();
        cleanup_forward(adb, serial, port);
        let tail = server_log
            .lock()
            .map(|lines| lines.join("；"))
            .unwrap_or_default();
        return Err(format!(
            "投屏流握手失败（手机端服务没起来）{}。下一步：确认手机已解锁亮屏，再点开始投屏",
            if tail.is_empty() {
                String::new()
            } else {
                format!("：{tail}")
            }
        ));
    };

    let video_clone = video
        .try_clone()
        .map_err(|e| format!("投屏通道复制失败：{e}"))?;
    let audio_clone = audio
        .try_clone()
        .map_err(|e| format!("投屏通道复制失败：{e}"))?;
    let session = Arc::new(Session {
        serial: serial.to_string(),
        adb: adb.to_string(),
        forward_port: port,
        generation: NEXT_GENERATION.fetch_add(1, Ordering::SeqCst),
        stopped: AtomicBool::new(false),
        control: Mutex::new(control),
        video: Mutex::new(Some(video_clone)),
        audio: Mutex::new(Some(audio_clone)),
        child: Mutex::new(Some(child)),
    });
    if params.screen_off {
        let _ = session.send_control(&encode_display_power(false));
    }
    Ok(StartedSession {
        session,
        video,
        audio,
        device_name,
    })
}

/// 读 video 包并转发到前端 Channel；control 回读剪贴板同路转发。
fn spawn_stream_threads(
    state: Arc<Mutex<HashMap<String, Arc<Session>>>>,
    session: Arc<Session>,
    mut video: TcpStream,
    mut audio: TcpStream,
    channel: Channel<InvokeResponseBody>,
    device_name: String,
) {
    let (tx, rx) = std::sync::mpsc::sync_channel::<Vec<u8>>(FRAME_QUEUE_CAP);
    // 发送线程：Channel 断开（窗口关了）就停会话，不空转。
    {
        let session = Arc::clone(&session);
        std::thread::spawn(move || {
            while let Ok(msg) = rx.recv() {
                if channel.send(InvokeResponseBody::Raw(msg)).is_err() {
                    session.stop();
                    break;
                }
            }
        });
    }
    let _ = tx.send(frame_text(6, &device_name));

    // control 回读：手机剪贴板同步到电脑（前端决定是否写系统剪贴板）。
    if let Ok(control) = session.control.lock() {
        if let Ok(mut reader) = control.try_clone() {
            let tx = tx.clone();
            let session = Arc::clone(&session);
            std::thread::spawn(move || {
                while !session.stopped.load(Ordering::SeqCst) {
                    match read_device_message(&mut reader) {
                        Some(DeviceMessage::Clipboard(text)) => {
                            if tx.try_send(frame_text(7, &text)).is_err() {
                                break;
                            }
                        }
                        Some(DeviceMessage::Ack) => {}
                        None => break,
                    }
                }
            });
        }
    }

    // 音频线程：先读 4 字节 codec id（不设超时，采集初始化可能
    // 慢；禁用/失败只报状态），其后同视频格式的 12 字节头包。
    // 任何音频失败只停音频，画面照常；队列满丢音频保画面。
    {
        let tx = tx.clone();
        let session = Arc::clone(&session);
        std::thread::spawn(move || {
            let mut codec_id = [0u8; 4];
            if audio.read_exact(&mut codec_id).is_err() {
                if !session.stopped.load(Ordering::SeqCst) {
                    let _ = tx.send(frame_text(8, "error"));
                }
                return;
            }
            let state = parse_audio_codec_id(u32::from_be_bytes(codec_id));
            if tx.send(frame_text(8, state)).is_err() {
                return;
            }
            if state == "disabled" || state == "error" || state == "unknown" {
                return; // 无音频包，画面照常
            }
            // 真机验收统计（env 指定路径时每 100 包写一次计数）
            let stats_path = std::env::var("TWINLINK_MIRROR_AUDIO_STATS").ok();
            let mut packets: u64 = 0;
            loop {
                let mut header = [0u8; 12];
                if audio.read_exact(&mut header).is_err() {
                    if !session.stopped.load(Ordering::SeqCst) {
                        let _ = tx.try_send(frame_text(8, "error"));
                    }
                    break;
                }
                match parse_packet_head(&header) {
                    PacketHead::Session { .. } => continue,
                    PacketHead::Media {
                        config,
                        pts_us,
                        size,
                        ..
                    } => {
                        if size == 0 || size > MAX_AUDIO_PACKET_SIZE {
                            let _ = tx.try_send(frame_text(8, "error"));
                            break;
                        }
                        let mut payload = vec![0u8; size];
                        if audio.read_exact(&mut payload).is_err() {
                            break;
                        }
                        if config {
                            // config 不能丢：阻塞发送（极少出现）。
                            if tx.send(frame_audio_config(&payload)).is_err() {
                                break;
                            }
                            continue;
                        }
                        packets += 1;
                        if packets % 100 == 0 {
                            if let Some(path) = &stats_path {
                                let _ = std::fs::write(
                                    path,
                                    format!("codec={state} packets={packets}\n"),
                                );
                            }
                        }
                        // 队列满丢音频（帧间独立），不触发画面 resync。
                        let _ = tx.try_send(frame_audio_media(pts_us, &payload));
                    }
                }
            }
        });
    }

    std::thread::spawn(move || {
        let mut resync_pending = false;
        let mut error: Option<String> = None;
        loop {
            let mut header = [0u8; 12];
            if video.read_exact(&mut header).is_err() {
                if !session.stopped.load(Ordering::SeqCst) {
                    error = Some("投屏连接已断开".to_string());
                }
                break;
            }
            match parse_packet_head(&header) {
                PacketHead::Session { width, height } => {
                    if tx.send(frame_session(width, height)).is_err() {
                        break;
                    }
                }
                PacketHead::Media {
                    config,
                    key_frame,
                    pts_us,
                    size,
                } => {
                    if size == 0 || size > MAX_PACKET_SIZE {
                        error = Some("投屏流数据异常，已停止".to_string());
                        break;
                    }
                    let mut payload = vec![0u8; size];
                    if video.read_exact(&mut payload).is_err() {
                        if !session.stopped.load(Ordering::SeqCst) {
                            error = Some("投屏连接已断开".to_string());
                        }
                        break;
                    }
                    if config {
                        // config 不能丢：阻塞发送（极少出现）。
                        if tx.send(frame_config(&payload)).is_err() {
                            break;
                        }
                        continue;
                    }
                    if resync_pending && key_frame && tx.try_send(vec![4u8]).is_ok() {
                        resync_pending = false;
                    }
                    if tx
                        .try_send(frame_media(key_frame, pts_us, &payload))
                        .is_err()
                    {
                        // 队列满：丢帧并标记，前端等下一个关键帧恢复。
                        resync_pending = true;
                    }
                }
            }
        }
        if let Some(message) = error {
            let _ = tx.send(frame_text(5, &message));
        }
        // 从状态表摘掉自己（只摘同代会话，防误摘重启后的新会话）。
        if let Ok(mut sessions) = state.lock() {
            if sessions
                .get(&session.serial)
                .map(|current| current.generation == session.generation)
                .unwrap_or(false)
            {
                sessions.remove(&session.serial);
            }
        }
        session.stop();
    });
}

/* ---------------- Tauri 命令 ---------------- */

#[tauri::command]
pub async fn mirror_embed_start(
    app: AppHandle,
    state: State<'_, EmbeddedState>,
    args: EmbedStartArgs,
    on_frame: Channel<InvokeResponseBody>,
) -> Result<(), String> {
    let serial = args.serial.trim().to_string();
    if !valid_serial(&serial) {
        return Err("serial 不合法：先连上手机再投屏".to_string());
    }
    let adb = resolve_adb(&app, &args.adb_path)?;
    let jar = resolve_server_jar(&app, &args.scrcpy_path).ok_or_else(|| {
        "找不到随包 scrcpy-server（安装包不完整）：重新安装 TwinLink，或在设置页指定 scrcpy 路径"
            .to_string()
    })?;
    let params = EmbedParams::clamped(
        args.max_size,
        args.bit_rate,
        args.max_fps,
        args.stay_awake,
        args.clipboard_autosync,
        args.screen_off,
    );
    // 同台重启先停旧会话；多开上限与原生投屏一致（4 台）。
    {
        let mut sessions = state.sessions.lock().map_err(|_| "状态锁损坏")?;
        sessions.retain(|_, s| !s.stopped.load(Ordering::SeqCst));
        if let Some(old) = sessions.remove(&serial) {
            old.stop();
        } else if sessions.len() >= MAX_EMBEDDED {
            return Err("最多同时投屏 4 台，先停掉一台再开这台".to_string());
        }
    }
    let started = tauri::async_runtime::spawn_blocking(move || {
        start_session_blocking(&adb, &jar, &serial, &params)
    })
    .await
    .map_err(|e| format!("投屏启动任务失败：{e}"))??;
    {
        let mut sessions = state.sessions.lock().map_err(|_| "状态锁损坏")?;
        sessions.insert(started.session.serial.clone(), Arc::clone(&started.session));
    }
    spawn_stream_threads(
        Arc::clone(&state.sessions),
        started.session,
        started.video,
        started.audio,
        on_frame,
        started.device_name,
    );
    Ok(())
}

#[tauri::command]
pub fn mirror_embed_stop(state: State<'_, EmbeddedState>, serial: Option<String>) {
    let mut sessions = match state.sessions.lock() {
        Ok(guard) => guard,
        Err(_) => return,
    };
    match serial.filter(|s| !s.is_empty()) {
        Some(serial) => {
            if let Some(session) = sessions.remove(&serial) {
                session.stop();
            }
        }
        None => {
            for (_, session) in sessions.drain() {
                session.stop();
            }
        }
    }
}

#[tauri::command]
pub fn mirror_embed_running_serials(state: State<'_, EmbeddedState>) -> Vec<String> {
    let mut sessions = match state.sessions.lock() {
        Ok(guard) => guard,
        Err(_) => return Vec::new(),
    };
    sessions.retain(|_, s| !s.stopped.load(Ordering::SeqCst));
    sessions.keys().cloned().collect()
}

fn session_for(state: &State<'_, EmbeddedState>, serial: &str) -> Result<Arc<Session>, String> {
    state
        .sessions
        .lock()
        .map_err(|_| "状态锁损坏".to_string())?
        .get(serial)
        .cloned()
        .ok_or_else(|| "投屏会话不在了：先重新开始投屏".to_string())
}

#[tauri::command]
pub fn mirror_embed_key(
    state: State<'_, EmbeddedState>,
    serial: String,
    code: i32,
) -> Result<(), String> {
    session_for(&state, &serial)?.send_control(&encode_key(code))
}

#[tauri::command]
pub fn mirror_embed_touch(
    state: State<'_, EmbeddedState>,
    serial: String,
    action: u8,
    x: i32,
    y: i32,
    width: u16,
    height: u16,
) -> Result<(), String> {
    if action > 2 {
        return Err("触摸动作不合法".to_string());
    }
    session_for(&state, &serial)?.send_control(&encode_touch(action, x, y, width, height))
}

#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn mirror_embed_scroll(
    state: State<'_, EmbeddedState>,
    serial: String,
    x: i32,
    y: i32,
    width: u16,
    height: u16,
    dx: f64,
    dy: f64,
) -> Result<(), String> {
    session_for(&state, &serial)?.send_control(&encode_scroll(x, y, width, height, dx, dy))
}

#[tauri::command]
pub fn mirror_embed_text(
    state: State<'_, EmbeddedState>,
    serial: String,
    text: String,
) -> Result<(), String> {
    if text.is_empty() {
        return Ok(());
    }
    session_for(&state, &serial)?.send_control(&encode_text(&text))
}

#[tauri::command]
pub fn mirror_embed_set_clipboard(
    state: State<'_, EmbeddedState>,
    serial: String,
    text: String,
    paste: bool,
) -> Result<(), String> {
    session_for(&state, &serial)?.send_control(&encode_set_clipboard(&text, paste))
}

/// 一体窗截图取帧/录屏分流保存：前端把 PNG/WebM 字节以原始
/// invoke body 传进来（不走 JSON 数组），kind 走 header，
/// 文件名后端生成落桌面，返回完整路径。
#[tauri::command]
pub fn mirror_embed_save(app: AppHandle, request: Request<'_>) -> Result<String, String> {
    let kind = request
        .headers()
        .get("x-twinlink-kind")
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_string();
    let (prefix, ext) = match kind.as_str() {
        "screenshot" => ("手机截图", "png"),
        "record" => ("手机录屏", "webm"),
        _ => return Err("保存类型不合法".to_string()),
    };
    let bytes = match request.body() {
        InvokeBody::Raw(bytes) => bytes.clone(),
        InvokeBody::Json(_) => return Err("保存数据格式不对".to_string()),
    };
    if bytes.is_empty() {
        return Err("没有可保存的画面数据".to_string());
    }
    if bytes.len() > 512 * 1024 * 1024 {
        return Err("录屏文件太大了，没有保存".to_string());
    }
    let desktop = app
        .path()
        .desktop_dir()
        .map_err(|e| format!("找不到桌面目录：{e}"))?;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let path = desktop.join(format!("{prefix}-{stamp}.{ext}"));
    std::fs::write(&path, &bytes).map_err(|e| format!("保存到桌面失败：{e}"))?;
    Ok(path.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scid_format() {
        assert_eq!(format_scid(0x1a2b_3c4d), "1a2b3c4d");
        assert_eq!(format_scid(0xffff_ffff), "7fffffff");
        assert_eq!(random_scid().len(), 8);
    }

    #[test]
    fn server_args_match_bundled_version_and_params() {
        let params = EmbedParams::clamped(1024, 2_000_000, 30, true, false, false);
        let args = server_args(
            "/data/local/tmp/twinlink-server-ab.jar",
            "000000ab",
            &params,
        );
        assert!(args.contains("com.genymobile.scrcpy.Server 5.1 "));
        assert!(args.contains("scid=000000ab"));
        assert!(args.contains("tunnel_forward=true"));
        assert!(args.contains(
            "audio=true audio_codec=opus audio_bit_rate=128000 control=true"
        ));
        assert!(args.contains("max_size=1024 video_bit_rate=2000000 max_fps=30"));
        assert!(args.contains("stay_awake=true clipboard_autosync=false"));
        // 参数钳制：乱填不进 server 参数串
        let wild = EmbedParams::clamped(99999, 1, 999, false, true, true);
        assert_eq!(wild.max_size, 3840);
        assert_eq!(wild.bit_rate, 100_000);
        assert_eq!(wild.max_fps, 120);
    }

    #[test]
    fn packet_head_session_and_media() {
        let mut header = [0u8; 12];
        header[0] = 0x80; // session flag
        header[4..8].copy_from_slice(&462u32.to_be_bytes());
        header[8..12].copy_from_slice(&1024u32.to_be_bytes());
        assert_eq!(
            parse_packet_head(&header),
            PacketHead::Session {
                width: 462,
                height: 1024
            }
        );
        // config + keyframe + pts=123456
        let flags: u64 = (1 << 62) | (1 << 61) | 123_456;
        header[0..8].copy_from_slice(&flags.to_be_bytes());
        header[8..12].copy_from_slice(&999u32.to_be_bytes());
        assert_eq!(
            parse_packet_head(&header),
            PacketHead::Media {
                config: true,
                key_frame: true,
                pts_us: 123_456,
                size: 999
            }
        );
        let flags: u64 = 42;
        header[0..8].copy_from_slice(&flags.to_be_bytes());
        assert_eq!(
            parse_packet_head(&header),
            PacketHead::Media {
                config: false,
                key_frame: false,
                pts_us: 42,
                size: 999
            }
        );
    }

    #[test]
    fn frame_messages_layout() {
        assert_eq!(frame_session(462, 1024), vec![1, 0, 0, 1, 0xce, 0, 0, 4, 0]);
        assert_eq!(frame_config(&[0, 0, 0, 1, 0x67]), vec![2, 0, 0, 0, 1, 0x67]);
        let media = frame_media(true, 0x0102_0304_0506_0708, &[0x65]);
        assert_eq!(media[0], 3);
        assert_eq!(media[1], 1);
        assert_eq!(&media[2..10], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(media[10], 0x65);
        assert_eq!(frame_text(5, "断开")[0], 5);
    }

    #[test]
    fn audio_codec_id_and_frames() {
        assert_eq!(parse_audio_codec_id(0), "disabled");
        assert_eq!(parse_audio_codec_id(1), "error");
        assert_eq!(parse_audio_codec_id(0x6f70_7573), "opus");
        assert_eq!(parse_audio_codec_id(0x0061_6163), "aac");
        assert_eq!(parse_audio_codec_id(0x0072_6177), "raw");
        assert_eq!(parse_audio_codec_id(0xdead_beef), "unknown");
        assert_eq!(frame_text(8, "opus"), vec![8, b'o', b'p', b'u', b's']);
        assert_eq!(frame_audio_config(&[1, 2]), vec![9, 1, 2]);
        let media = frame_audio_media(0x0102_0304_0506_0708, &[0xaa]);
        assert_eq!(media[0], 10);
        assert_eq!(&media[1..9], &[1, 2, 3, 4, 5, 6, 7, 8]);
        assert_eq!(media[9], 0xaa);
    }

    #[test]
    fn control_encodings_match_mac_protocol() {
        // key down+up
        let key = encode_key(4);
        assert_eq!(key.len(), 28);
        assert_eq!(&key[0..2], &[0, 0]);
        assert_eq!(&key[2..6], &4i32.to_be_bytes());
        assert_eq!(&key[14..16], &[0, 1]);
        // touch down / up pressure
        let down = encode_touch(0, 100, 200, 462, 1024);
        assert_eq!(down.len(), 32);
        assert_eq!(&down[0..2], &[2, 0]);
        assert_eq!(&down[2..10], &(-1i64).to_be_bytes());
        assert_eq!(&down[10..14], &100i32.to_be_bytes());
        assert_eq!(&down[18..20], &462u16.to_be_bytes());
        assert_eq!(&down[22..24], &[0xff, 0xff]);
        let up = encode_touch(1, 100, 200, 462, 1024);
        assert_eq!(&up[22..24], &[0, 0]);
        assert_eq!(&up[28..32], &0i32.to_be_bytes());
        // scroll fixed point clamp
        let scroll = encode_scroll(10, 20, 462, 1024, 0.5, -2.0);
        assert_eq!(scroll.len(), 21);
        assert_eq!(scroll[0], 3);
        assert_eq!(&scroll[13..15], &(16383i16).to_be_bytes());
        assert_eq!(&scroll[15..17], &(-32767i16).to_be_bytes());
        // text + clipboard + display power
        let text = encode_text("你好");
        assert_eq!(text[0], 1);
        assert_eq!(&text[1..5], &6u32.to_be_bytes());
        assert_eq!(&text[5..], "你好".as_bytes());
        let clip = encode_set_clipboard("hi", true);
        assert_eq!(clip[0], 9);
        assert_eq!(&clip[1..9], &0u64.to_be_bytes());
        assert_eq!(clip[9], 1);
        assert_eq!(&clip[10..14], &2u32.to_be_bytes());
        assert_eq!(encode_display_power(false), vec![10, 0]);
        assert_eq!(encode_display_power(true), vec![10, 1]);
    }

    #[test]
    fn text_truncates_on_char_boundary() {
        let long = "你".repeat(200); // 600 字节
        let encoded = encode_text(&long);
        let len = u32::from_be_bytes(encoded[1..5].try_into().unwrap()) as usize;
        assert!(len <= 300);
        assert_eq!(len % 3, 0);
        assert_eq!(encoded.len(), 5 + len);
    }
}
