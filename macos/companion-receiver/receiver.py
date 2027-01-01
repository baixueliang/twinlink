#!/usr/bin/env python3
"""TwinLink（双生）电脑端接收服务 —— 参考实现（Python 标准库，零依赖）。

协议见 docs/protocol.md。用法：
  python3 receiver.py serve                 # 启动接收服务（端口 49321），收通知/剪贴板/文件
  python3 receiver.py pair <手机IP> <配对码>  # 与手机配对（另开终端，serve 需已在运行）
  python3 receiver.py pair-qr '<二维码JSON>' # 粘贴手机二维码内容配对
  python3 receiver.py send-clipboard "文字"   # 发剪贴板到手机（不带参数则读系统剪贴板，macOS）
  python3 receiver.py send-file <路径>        # 发文件到手机 Download
  python3 receiver.py ping                    # 测试与手机的连接
  python3 receiver.py --selftest              # 协议自测（内置模拟手机，跑通配对→通知→剪贴板→文件）
配对信息存 ~/.twinlink-receiver.json（仅本机）。文件存 ~/Downloads/TwinLink/。
"""
import argparse, hashlib, hmac, ipaddress, json, os, platform, re, secrets
import socket, subprocess, sys, threading, time, urllib.parse, urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DESKTOP_PORT = 49321
PHONE_PORT = 49322
CONFIG = Path.home() / ".twinlink-receiver.json"
DOWNLOAD_DIR = Path.home() / "Downloads" / "TwinLink"
MAX_JSON = 256 * 1024
MAX_FILE = 200 * 1024 * 1024


def is_lan(host: str) -> bool:
    try:
        ip = ipaddress.ip_address(host)
        return ip.is_private or ip.is_loopback or ip.is_link_local
    except ValueError:
        return host == "localhost"


def sanitize_filename(raw: str) -> str:
    base = raw.replace("\\", "/").rsplit("/", 1)[-1].strip()
    cleaned = re.sub(r'[\x00-\x1f<>:"|?*]', "_", base).strip(". ")
    return (cleaned or "未命名文件")[:180]


def load_config() -> dict:
    try:
        return json.loads(CONFIG.read_text(encoding="utf-8"))
    except Exception:
        return {}


def save_config(cfg: dict) -> None:
    CONFIG.write_text(json.dumps(cfg, ensure_ascii=False, indent=2), encoding="utf-8")
    CONFIG.chmod(0o600)


def desktop_name() -> str:
    return platform.node() or "电脑"


def lan_ip() -> str:
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("192.168.1.1", 80))  # 不真正发包，仅取路由出口地址
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def notify_macos(title: str, body: str) -> None:
    print(f"[通知] {title}: {body}", flush=True)
    if platform.system() == "Darwin":
        script = f'display notification {json.dumps(body, ensure_ascii=False)} with title {json.dumps(title, ensure_ascii=False)}'
        subprocess.run(["osascript", "-e", script], capture_output=True)


def set_clipboard(text: str) -> None:
    if platform.system() == "Darwin":
        subprocess.run(["pbcopy"], input=text.encode(), capture_output=True)
    print(f"[剪贴板] 已收到（{len(text)} 字）: {text[:80]}", flush=True)


class ReceiverHandler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):  # 静默默认日志
        pass

    def _send(self, status: int, obj: dict) -> None:
        body = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _err(self, status: int, code: str, msg: str) -> None:
        self._send(status, {"error": {"code": code, "message": msg}})

    def _authed(self) -> bool:
        token = load_config().get("token")
        given = self.headers.get("Authorization", "")
        given = given[7:].strip() if given.lower().startswith("bearer ") else ""
        return bool(token) and hmac.compare_digest(given, token)

    def _body(self, limit: int) -> bytes | None:
        length = int(self.headers.get("Content-Length") or 0)
        if length > limit:
            self._err(413, "too_large", "请求体过大")
            return None
        return self.rfile.read(length) if length else b""

    def do_GET(self):
        if not is_lan(self.client_address[0]):
            return self._err(403, "forbidden_non_lan", "仅允许局域网连接")
        if self.path == "/v1/ping":
            return self._send(200, {"app": "twinlink", "v": 1, "name": desktop_name(),
                                    "role": "desktop", "time": int(time.time() * 1000)})
        self._err(404, "not_found", f"未知接口 GET {self.path}")

    def do_POST(self):
        if not is_lan(self.client_address[0]):
            return self._err(403, "forbidden_non_lan", "仅允许局域网连接")
        if self.path not in ("/v1/notifications", "/v1/clipboard", "/v1/files", "/v1/unpair"):
            return self._err(404, "not_found", f"未知接口 POST {self.path}")
        if not self._authed():
            return self._err(401, "unauthorized", "未配对或 token 无效")
        if self.path == "/v1/files":
            return self._handle_file()
        raw = self._body(MAX_JSON)
        if raw is None:
            return
        try:
            data = json.loads(raw or b"{}")
        except json.JSONDecodeError:
            return self._err(400, "bad_request", "JSON 格式错误")
        if self.path == "/v1/notifications":
            self._handle_notification(data)
        elif self.path == "/v1/clipboard":
            text = data.get("text", "")
            if len(text) > 100_000:
                return self._err(413, "too_large", "剪贴板内容过大")
            set_clipboard(text)
            self._send(200, {"stored": True})
        elif self.path == "/v1/unpair":
            cfg = load_config()
            for k in ("token", "phoneHost", "phoneName"):
                cfg.pop(k, None)
            save_config(cfg)
            print("[配对] 手机已断开配对", flush=True)
            self._send(200, {})

    def _handle_notification(self, data: dict) -> None:
        app = data.get("appName", "手机")
        title = data.get("title", "")
        text = data.get("text", "")
        if data.get("isVerificationCode") and data.get("verificationCode"):
            notify_macos(f"{app} · 验证码 {data['verificationCode']}", text or title)
        else:
            notify_macos(f"{app} · {title}" if title else app, text)
        self._send(200, {"received": True})

    def _handle_file(self) -> None:
        raw = self._body(MAX_FILE)
        if raw is None:
            return
        name = sanitize_filename(urllib.parse.unquote(self.headers.get("X-TwinLink-Filename", "")))
        DOWNLOAD_DIR.mkdir(parents=True, exist_ok=True)
        target = DOWNLOAD_DIR / name
        stem, suffix, i = target.stem, target.suffix, 1
        while target.exists():
            target = DOWNLOAD_DIR / f"{stem} ({i}){suffix}"
            i += 1
        target.write_bytes(raw)
        print(f"[文件] 已保存 {target}（{len(raw)} 字节）", flush=True)
        notify_macos("TwinLink 收到文件", f"{target.name} 已保存到 Downloads/TwinLink")
        self._send(200, {"savedAs": target.name, "size": len(raw)})


def http_json(method: str, url: str, obj: dict | None, token: str | None) -> tuple[int, dict]:
    data = json.dumps(obj, ensure_ascii=False).encode() if obj is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    if data:
        req.add_header("Content-Type", "application/json; charset=utf-8")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            return resp.status, json.loads(resp.read() or b"{}")
    except urllib.error.HTTPError as e:
        try:
            return e.code, json.loads(e.read() or b"{}")
        except Exception:
            return e.code, {}
    except (urllib.error.URLError, OSError) as e:
        return 0, {"error": {"code": "unreachable", "message": str(e)}}


def cmd_pair(phone_host: str, phone_port: int, code: str) -> int:
    status, resp = http_json("POST", f"http://{phone_host}:{phone_port}/v1/pair", {
        "code": code, "desktopName": desktop_name(),
        "desktopHost": lan_ip(), "desktopPort": DESKTOP_PORT,
    }, token=None)
    if status != 200:
        print(f"配对失败 HTTP {status}: {resp.get('error', resp)}")
        return 1
    cfg = load_config()
    cfg.update({"token": resp["token"], "phoneHost": phone_host,
                "phonePort": resp.get("phonePort", phone_port), "phoneName": resp.get("phoneName")})
    save_config(cfg)
    print(f"已与手机「{resp.get('phoneName')}」配对（{phone_host}）")
    return 0


def phone_base(cfg: dict) -> str:
    return f"http://{cfg['phoneHost']}:{cfg.get('phonePort', PHONE_PORT)}"


def cmd_send_clipboard(text: str | None) -> int:
    cfg = load_config()
    if not cfg.get("token"):
        print("尚未配对，先运行 pair"); return 1
    if text is None:
        if platform.system() != "Darwin":
            print("请直接传文字参数"); return 1
        text = subprocess.run(["pbpaste"], capture_output=True, text=True).stdout
    status, resp = http_json("POST", phone_base(cfg) + "/v1/clipboard",
                             {"text": text, "sentAt": int(time.time() * 1000)}, cfg["token"])
    print("已发送到手机，打开 TwinLink 即可粘贴" if status == 200 else f"发送失败 HTTP {status}: {resp}")
    return 0 if status == 200 else 1


def cmd_send_file(path: str) -> int:
    cfg = load_config()
    if not cfg.get("token"):
        print("尚未配对，先运行 pair"); return 1
    p = Path(path)
    data = p.read_bytes()
    req = urllib.request.Request(phone_base(cfg) + "/v1/files", data=data, method="POST")
    req.add_header("Authorization", f"Bearer {cfg['token']}")
    req.add_header("X-TwinLink-Filename", urllib.parse.quote(p.name))
    req.add_header("Content-Type", "application/octet-stream")
    try:
        with urllib.request.urlopen(req, timeout=60) as resp:
            print(f"已发送「{p.name}」到手机: {resp.read().decode()}")
            return 0
    except urllib.error.HTTPError as e:
        print(f"发送失败 HTTP {e.code}: {e.read().decode(errors='replace')}")
        return 1


def cmd_ping() -> int:
    cfg = load_config()
    if not cfg.get("phoneHost"):
        print("尚未配对，先运行 pair"); return 1
    status, resp = http_json("GET", phone_base(cfg) + "/v1/ping", None, cfg.get("token"))
    print(f"手机在线: {resp}" if status == 200 else f"连不上手机 HTTP {status}: {resp}")
    return 0 if status == 200 else 1


def cmd_serve() -> int:
    server = ThreadingHTTPServer(("0.0.0.0", DESKTOP_PORT), ReceiverHandler)
    cfg = load_config()
    state = f"已配对手机「{cfg.get('phoneName')}」" if cfg.get("token") else "未配对，等待 pair"
    print(f"TwinLink 接收服务运行中 http://{lan_ip()}:{DESKTOP_PORT}（{state}，Ctrl+C 退出）", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    return 0


# ---------------- 协议自测：模拟手机跑通全流程 ----------------

def selftest() -> int:
    global CONFIG, DOWNLOAD_DIR
    import tempfile
    tmp = Path(tempfile.mkdtemp(prefix="twinlink-selftest-"))
    CONFIG = tmp / "config.json"
    DOWNLOAD_DIR = tmp / "downloads"
    checks = []

    def check(name, cond):
        checks.append((name, bool(cond)))
        print(("PASS " if cond else "FAIL ") + name)

    # 模拟手机：配对码 123456，校验后发 token；接收剪贴板/文件
    phone_state = {"code": "123456", "clipboard": None, "file": None}
    phone_port = PHONE_PORT
    class MockPhone(BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def _send(self, status, obj):
            body = json.dumps(obj).encode()
            self.send_response(status); self.send_header("Content-Length", str(len(body))); self.end_headers()
            self.wfile.write(body)
        def do_GET(self):
            self._send(200, {"app": "twinlink", "v": 1, "name": "模拟手机", "role": "phone",
                             "time": int(time.time() * 1000)})
        def do_POST(self):
            length = int(self.headers.get("Content-Length") or 0)
            raw = self.rfile.read(length) if length else b""
            if self.path == "/v1/pair":
                data = json.loads(raw)
                if data.get("code") != phone_state["code"]:
                    return self._send(403, {"error": {"code": "pairing_invalid", "message": "配对码不正确"}})
                phone_state["token"] = secrets.token_hex(32)
                phone_state["desktop"] = (data["desktopHost"], data["desktopPort"])
                return self._send(200, {"token": phone_state["token"], "phoneName": "模拟手机",
                                        "phonePort": phone_port})
            if self.headers.get("Authorization") != f"Bearer {phone_state.get('token')}":
                return self._send(401, {"error": {"code": "unauthorized", "message": "token 无效"}})
            if self.path == "/v1/clipboard":
                phone_state["clipboard"] = json.loads(raw)["text"]
                return self._send(200, {"stored": True})
            if self.path == "/v1/files":
                phone_state["file"] = (urllib.parse.unquote(self.headers["X-TwinLink-Filename"]), raw)
                return self._send(200, {"savedAs": phone_state["file"][0], "size": len(raw)})
            self._send(404, {"error": {"code": "not_found", "message": "未知接口"}})

    phone = ThreadingHTTPServer(("127.0.0.1", 0), MockPhone)
    phone_port = phone.server_address[1]
    threading.Thread(target=phone.serve_forever, daemon=True).start()
    receiver = ThreadingHTTPServer(("127.0.0.1", 0), ReceiverHandler)
    recv_port = receiver.server_address[1]
    threading.Thread(target=receiver.serve_forever, daemon=True).start()
    global DESKTOP_PORT
    DESKTOP_PORT = recv_port  # pair 时告诉模拟手机回连本机测试端口

    check("错误配对码被拒", cmd_pair("127.0.0.1", phone_port, "000000") == 1)
    check("正确配对码配对成功", cmd_pair("127.0.0.1", phone_port, "123456") == 0)
    cfg = load_config()
    check("token 已保存且格式正确", bool(re.fullmatch(r"[0-9a-f]{64}", cfg.get("token", ""))))
    check("ping 手机", cmd_ping() == 0)

    # 手机 → 电脑：通知（含验证码）/ 剪贴板 / 文件
    base = f"http://127.0.0.1:{recv_port}"
    status, _ = http_json("POST", base + "/v1/notifications", {
        "id": "k1", "appName": "银行", "packageName": "com.bank", "title": "",
        "text": "您的验证码是884821", "postedAt": int(time.time() * 1000),
        "isVerificationCode": True, "verificationCode": "884821"}, cfg["token"])
    check("接收验证码通知", status == 200)
    status, _ = http_json("POST", base + "/v1/clipboard",
                          {"text": "来自手机的文字", "sentAt": 1}, cfg["token"])
    check("接收手机剪贴板", status == 200)
    status, _ = http_json("POST", base + "/v1/notifications",
                          {"id": "k2", "appName": "x", "packageName": "x", "title": "",
                           "text": "hi", "postedAt": 1, "isVerificationCode": False}, "bad-token")
    check("错误 token 被拒 401", status == 401)
    req = urllib.request.Request(base + "/v1/files", data=b"hello twinlink", method="POST")
    req.add_header("Authorization", f"Bearer {cfg['token']}")
    req.add_header("X-TwinLink-Filename", urllib.parse.quote("../../报告.txt"))
    with urllib.request.urlopen(req, timeout=10) as resp:
        saved = json.loads(resp.read())
    check("接收文件且文件名清洗防穿越", saved["savedAs"] == "报告.txt"
          and (DOWNLOAD_DIR / "报告.txt").read_bytes() == b"hello twinlink")

    # 电脑 → 手机：剪贴板 / 文件
    check("发送剪贴板到手机", cmd_send_clipboard("来自电脑的文字") == 0
          and phone_state["clipboard"] == "来自电脑的文字")
    f = tmp / "照片说明.txt"; f.write_text("twinlink", encoding="utf-8")
    check("发送文件到手机", cmd_send_file(str(f)) == 0
          and phone_state["file"] == ("照片说明.txt", b"twinlink"))
    check("文件名清洗", sanitize_filename("a/b\\c:d.txt") == "c_d.txt")
    check("局域网判断", is_lan("192.168.1.5") and not is_lan("8.8.8.8"))

    phone.shutdown(); receiver.shutdown()
    passed = sum(1 for _, ok in checks if ok)
    print(f"自测结果: {passed}/{len(checks)} 通过")
    return 0 if passed == len(checks) else 1


def main() -> int:
    parser = argparse.ArgumentParser(description="TwinLink 电脑端接收服务（参考实现）")
    parser.add_argument("--selftest", action="store_true", help="跑协议自测")
    sub = parser.add_subparsers(dest="cmd")
    sub.add_parser("serve")
    p = sub.add_parser("pair"); p.add_argument("host"); p.add_argument("code")
    p = sub.add_parser("pair-qr"); p.add_argument("qr_json")
    p = sub.add_parser("send-clipboard"); p.add_argument("text", nargs="?")
    p = sub.add_parser("send-file"); p.add_argument("path")
    sub.add_parser("ping")
    args = parser.parse_args()
    if args.selftest:
        return selftest()
    if args.cmd == "serve":
        return cmd_serve()
    if args.cmd == "pair":
        return cmd_pair(args.host, PHONE_PORT, args.code)
    if args.cmd == "pair-qr":
        qr = json.loads(args.qr_json)
        assert qr.get("app") == "twinlink", "不是 TwinLink 二维码"
        return cmd_pair(qr["host"], qr.get("port", PHONE_PORT), qr["code"])
    if args.cmd == "send-clipboard":
        return cmd_send_clipboard(args.text)
    if args.cmd == "send-file":
        return cmd_send_file(args.path)
    if args.cmd == "ping":
        return cmd_ping()
    parser.print_help()
    return 2


if __name__ == "__main__":
    sys.exit(main())
