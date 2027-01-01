/**
 * 自建一体投屏播放器：连后端 WS 收 H.264 帧，WebCodecs VideoDecoder
 * 硬解画到 canvas（与右侧图标栏/底部三键同一窗口），Opus 音频包
 * 经 AudioDecoder+WebAudio 播放（舞台右上角静音开关，音频失败
 * 不影响画面），鼠标/触摸/滚轮/键盘经同一条 WS 走 control
 * socket 注入手机。
 * WebCodecs 需安全上下文：本机 localhost 可用；局域网 http 打开时
 * 浏览器不给 VideoDecoder，界面明说并引导切原生窗口，不假装出画。
 */
import * as bridge from "./lib/bridge";
import {
  createMirrorAudioPlayer,
  type MirrorAudioStatus,
} from "./lib/mirror-audio";
import { MIRROR_CONTROLS, type MirrorControl } from "./lib/controls";
import {
  annexBToAvcc,
  buildAvcCDescription,
  codecStringFromSps,
  devicePoint,
  extractSpsPps,
  isInjectableText,
  MIRROR_FRAME_AUDIO,
  MIRROR_FRAME_AUDIO_CONFIG,
  MIRROR_FRAME_CONFIG,
  MIRROR_FRAME_KEYFRAME,
  MIRROR_SPECIAL_KEYS,
  mirrorScrollValue,
  parseMirrorFrame,
} from "./lib/mirror-stream";
import { h } from "./ui/dom";
import { icon } from "./ui/icons";

export interface MirrorPlayerCallbacks {
  /** 截图/录屏/粘贴/全屏等非注入类控件（走主窗口既有链路） */
  onControl: (control: MirrorControl) => void;
  /** 状态文案变化（连接中/出画/出错），顶栏状态与舞台提示共用 */
  onStatus?: (text: string, kind: "connecting" | "live" | "error") => void;
}

export interface MirrorPlayer {
  /** 舞台元素（canvas+状态层），调用方放进 mirror-body 左列 */
  element: HTMLElement;
  /** 按控件 id 执行：注入类走 WS，其余回调 onControl */
  pressControl: (control: MirrorControl) => void;
  /** 把文字直送手机剪贴板（不粘贴）；WS 没连上返回 false */
  setClipboard: (text: string) => boolean;
  close: () => void;
}

const INJECT_CONTROL_IDS = new Set(["back", "home", "recents", "volume-up", "volume-down", "power"]);

export function webCodecsAvailable(): boolean {
  return typeof VideoDecoder === "function" &&
    typeof EncodedVideoChunk === "function";
}

export function createMirrorPlayer(
  serial: string,
  callbacks: MirrorPlayerCallbacks,
): MirrorPlayer {
  const canvas = h("canvas", {
    class: "mirror-canvas",
    "aria-label": "手机画面，点按拖动操作手机",
  }) as HTMLCanvasElement;
  const statusEl = h("div", { class: "mirror-stage-status" }, "正在连接手机画面…");
  const retryBtn = h(
    "button",
    { type: "button", class: "mirror-retry-btn", hidden: true },
    "重连",
  ) as HTMLButtonElement;
  // 隐藏输入框承接焦点与中文输入法组合输入（compositionend 注入文本）。
  const imeInput = h("textarea", {
    class: "mirror-ime-input",
    "aria-label": "投屏键盘输入",
    rows: "1",
  }) as HTMLTextAreaElement;
  // 电脑端静音开关（手机音量键在侧栏，两者别混）：右上角悬浮图标钮，
  // 音频不可用时禁用并在悬停提示里说明原因，画面照常。
  const audioBtn = h("button", {
    type: "button",
    class: "mirror-audio-btn",
    "aria-label": "电脑静音开关",
    title: "手机声音：连接中…",
  }) as HTMLButtonElement;
  const element = h(
    "div",
    { class: "mirror-stage embedded", tabindex: "0" },
    canvas,
    h("div", { class: "mirror-stage-overlay" }, statusEl, retryBtn),
    audioBtn,
    imeInput,
  );

  let closed = false;
  let ws: WebSocket | null = null;
  let decoder: VideoDecoder | null = null;
  let sessionWidth = 0;
  let sessionHeight = 0;
  let configured = false;
  let needKeyframe = true;
  let gotFrame = false;
  let dragging = false;
  let scrollAccX = 0;
  let scrollAccY = 0;
  let reconnectAttempts = 0;
  let reconnectTimer: number | null = null;

  const setStatus = (text: string, kind: "connecting" | "live" | "error"): void => {
    statusEl.textContent = text;
    element.classList.toggle("live", kind === "live");
    element.classList.toggle("error", kind === "error");
    retryBtn.hidden = kind !== "error";
    callbacks.onStatus?.(text, kind);
  };

  const renderAudioBtn = (status: MirrorAudioStatus, detail: string): void => {
    audioBtn.dataset.audioState = status;
    audioBtn.replaceChildren(
      icon(status === "on" ? "volume-2" : "volume-x", 16),
    );
    audioBtn.disabled = status === "unavailable" || status === "error";
    audioBtn.title =
      status === "on" ? "手机声音已开，点此静音（电脑端）" :
      status === "muted" ? "已静音（电脑端），点此恢复手机声音" :
      status === "pending" ? "手机声音：连接中…" :
      detail || "手机声音不可用，画面不受影响";
    audioBtn.setAttribute(
      "aria-label",
      status === "muted" ? "取消静音" : "静音",
    );
  };
  const audioPlayer = createMirrorAudioPlayer(renderAudioBtn);
  renderAudioBtn("pending", "");
  audioBtn.addEventListener("click", (event) => {
    event.stopPropagation();
    audioPlayer.setMuted(!audioPlayer.muted);
    renderAudioBtn(audioPlayer.status, "");
    imeInput.focus({ preventScroll: true });
  });

  const send = (message: Record<string, unknown>): boolean => {
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(message));
    return true;
  };
  const sendKey = (code: number): boolean => send({ t: "key", code });

  const pressControl = (control: MirrorControl): void => {
    if (INJECT_CONTROL_IDS.has(control.id) && control.code !== null && sendKey(control.code)) {
      return;
    }
    callbacks.onControl(control);
  };

  /* ---------- 解码 ---------- */

  const closeDecoder = (): void => {
    try {
      decoder?.close();
    } catch {
      // 已关闭就算了。
    }
    decoder = null;
    configured = false;
    needKeyframe = true;
  };

  const ensureDecoder = (): VideoDecoder | null => {
    if (decoder) return decoder;
    if (!webCodecsAvailable()) return null;
    decoder = new VideoDecoder({
      output: (frame) => {
        if (!closed) {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          const ctx = canvas.getContext("2d");
          ctx?.drawImage(frame, 0, 0);
          if (!gotFrame) {
            gotFrame = true;
            setStatus("投屏中", "live");
          }
        }
        frame.close();
      },
      error: (err) => {
        if (closed) return;
        closeDecoder();
        setStatus(`画面解码失败：${err.message}。点重连再试`, "error");
      },
    });
    return decoder;
  };

  const handleConfig = (payload: Uint8Array): void => {
    const pair = extractSpsPps(payload);
    const dec = ensureDecoder();
    if (!pair || !dec) {
      setStatus("手机回的画面参数不完整，点重连再试", "error");
      return;
    }
    try {
      if (dec.state === "configured") dec.reset();
      dec.configure({
        codec: codecStringFromSps(pair.sps),
        ...(sessionWidth > 0 && sessionHeight > 0
          ? { codedWidth: sessionWidth, codedHeight: sessionHeight }
          : {}),
        description: buildAvcCDescription(pair.sps, pair.pps),
        optimizeForLatency: true,
        hardwareAcceleration: "prefer-hardware",
      });
      configured = true;
      needKeyframe = true;
    } catch (err) {
      setStatus(
        `当前浏览器解不了这路画面（${err instanceof Error ? err.message : String(err)}）。` +
          "可切原生窗口投屏",
        "error",
      );
    }
  };

  const handleFrame = (data: ArrayBuffer): void => {
    const frame = parseMirrorFrame(data);
    if (!frame) return;
    if (frame.kind === MIRROR_FRAME_CONFIG) {
      handleConfig(frame.payload);
      return;
    }
    if (frame.kind === MIRROR_FRAME_AUDIO_CONFIG) {
      audioPlayer.handleConfig(frame.payload);
      return;
    }
    if (frame.kind === MIRROR_FRAME_AUDIO) {
      audioPlayer.handlePacket(frame.ptsMicros, frame.payload);
      return;
    }
    if (!configured || !decoder) return;
    const isKeyframe = frame.kind === MIRROR_FRAME_KEYFRAME;
    if (needKeyframe && !isKeyframe) return;
    // 解码队列积压时丢 delta 等关键帧，保低延迟不越播越慢。
    if (!isKeyframe && decoder.decodeQueueSize > 8) {
      needKeyframe = true;
      return;
    }
    const avcc = annexBToAvcc(frame.payload);
    if (avcc.length === 0) return;
    try {
      decoder.decode(new EncodedVideoChunk({
        type: isKeyframe ? "key" : "delta",
        timestamp: frame.ptsMicros,
        data: avcc,
      }));
      if (isKeyframe) needKeyframe = false;
    } catch {
      needKeyframe = true;
    }
  };

  /* ---------- WS 连接 ---------- */

  const connect = (): void => {
    if (closed) return;
    if (!webCodecsAvailable()) {
      setStatus(
        "当前浏览器不支持 WebCodecs 解码（局域网 http 非安全上下文时浏览器不开放）。" +
          "请在本机用 localhost 打开，或在投屏设置里切原生窗口",
        "error",
      );
      return;
    }
    setStatus(gotFrame ? "正在重连手机画面…" : "正在连接手机画面…", "connecting");
    const socket = new WebSocket(bridge.mirrorStreamUrl(serial));
    socket.binaryType = "arraybuffer";
    ws = socket;
    socket.onmessage = (event: MessageEvent) => {
      if (closed || ws !== socket) return;
      if (event.data instanceof ArrayBuffer) {
        handleFrame(event.data);
        return;
      }
      let message: { t?: string; width?: number; height?: number; message?: string; text?: string; state?: string };
      try {
        message = JSON.parse(String(event.data)) as typeof message;
      } catch {
        return;
      }
      if (message.t === "hello" || message.t === "ready") {
        reconnectAttempts = 0;
      } else if (message.t === "session" || message.t === "config") {
        if (message.width && message.height) {
          sessionWidth = message.width;
          sessionHeight = message.height;
        }
        if (message.t === "session") needKeyframe = true;
      } else if (message.t === "audio" && typeof message.state === "string") {
        audioPlayer.setCodecState(message.state);
      } else if (message.t === "error") {
        gotFrame = false;
        closeDecoder();
        audioPlayer.reset();
        setStatus(message.message || "投屏出错，点重连再试", "error");
      } else if (message.t === "clipboard" && typeof message.text === "string") {
        // 手机剪贴板同步到电脑（需页面有焦点，失败静默不打扰）。
        void navigator.clipboard?.writeText(message.text).catch(() => undefined);
      }
    };
    socket.onclose = (event: CloseEvent) => {
      if (closed || ws !== socket) return;
      ws = null;
      gotFrame = false;
      closeDecoder();
      audioPlayer.reset();
      if (event.code === 4000) {
        // 被更新的观看窗替换（弹窗/页内互转），本窗不再抢画面。
        setStatus("画面已转到另一个一体窗口，点重连可切回本窗", "error");
        return;
      }
      // 改画质/切形态时主窗口会停旧会话再登记新会话，WS 被服务端关掉；
      // 自动重连几次接上新会话，不让用户手动点。真停投屏时窗口会被
      // 主窗口关掉/播放器被 close()，重连自然终止。
      if (reconnectAttempts < 5) {
        reconnectAttempts += 1;
        setStatus("投屏连接已断开，正在自动重连…", "connecting");
        reconnectTimer = window.setTimeout(() => connect(), 800);
        return;
      }
      setStatus("投屏连接已断开，点重连再试", "error");
    };
    socket.onerror = () => {
      // onclose 紧随其后统一报状态，这里不重复。
    };
  };

  retryBtn.addEventListener("click", () => {
    reconnectAttempts = 0;
    if (ws && ws.readyState === WebSocket.OPEN) {
      // 连接还在（服务端报错）：让服务端重启流。
      setStatus("正在重连手机画面…", "connecting");
      send({ t: "restart" });
    } else {
      connect();
    }
  });

  /* ---------- 鼠标 / 触摸 / 滚轮注入 ---------- */

  const pointOf = (event: PointerEvent | WheelEvent): { x: number; y: number } =>
    devicePoint(
      event.clientX,
      event.clientY,
      canvas.getBoundingClientRect(),
      sessionWidth,
      sessionHeight,
    );

  element.addEventListener("pointerdown", (event: PointerEvent) => {
    audioPlayer.resume();
    if ((event.target as HTMLElement).closest("button")) return;
    imeInput.focus({ preventScroll: true });
    if (event.button === 2) {
      // 右键 = 返回（与 scrcpy 原生窗一致）
      sendKey(4);
      return;
    }
    if (event.button !== 0 && event.pointerType === "mouse") return;
    if (sessionWidth <= 0) return;
    event.preventDefault();
    dragging = true;
    element.setPointerCapture(event.pointerId);
    const point = pointOf(event);
    send({ t: "touch", action: 0, x: point.x, y: point.y });
  });
  element.addEventListener("pointermove", (event: PointerEvent) => {
    if (!dragging || sessionWidth <= 0) return;
    const point = pointOf(event);
    send({ t: "touch", action: 2, x: point.x, y: point.y });
  });
  const endDrag = (event: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    if (sessionWidth <= 0) return;
    const point = pointOf(event);
    send({ t: "touch", action: 1, x: point.x, y: point.y });
  };
  element.addEventListener("pointerup", endDrag);
  element.addEventListener("pointercancel", endDrag);
  element.addEventListener("contextmenu", (event: Event) => event.preventDefault());
  element.addEventListener(
    "wheel",
    (event: WheelEvent) => {
      if (sessionWidth <= 0) return;
      event.preventDefault();
      // 触控板高频小增量先累积够一档再发，避免事件洪泛（同 Mac 版）。
      scrollAccX += mirrorScrollValue(event.deltaX, event.deltaMode);
      scrollAccY += mirrorScrollValue(event.deltaY, event.deltaMode);
      if (Math.abs(scrollAccX) >= 0.04 || Math.abs(scrollAccY) >= 0.04 || event.deltaMode !== 0) {
        const point = pointOf(event);
        send({ t: "scroll", x: point.x, y: point.y, dx: scrollAccX, dy: scrollAccY });
        scrollAccX = 0;
        scrollAccY = 0;
      }
    },
    { passive: false },
  );

  /* ---------- 键盘注入 ---------- */

  element.addEventListener("keydown", (event: KeyboardEvent) => {
    if (event.isComposing) return;
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "v") return; // 交给 paste 事件读剪贴板注入
      if (key === "c" || key === "x") {
        event.preventDefault();
        event.stopPropagation();
        send({ t: "get-clipboard", copyKey: key === "c" ? 1 : 2 });
      }
      return;
    }
    if (event.altKey) return;
    // 键盘与 Mac 一体窗同口径：字母直接注入文本（H/M/S/F 不抢作
    // 快捷键，否则手机里打不了字；那些快捷键在主页面未聚焦舞台时
    // 仍生效），Esc=返回、方向键=手机方向键、回车/退格/Tab 照常。
    const special = MIRROR_SPECIAL_KEYS[event.key];
    if (special !== undefined) {
      event.preventDefault();
      event.stopPropagation();
      sendKey(special);
      return;
    }
    if (isInjectableText(event.key)) {
      event.preventDefault();
      event.stopPropagation();
      send({ t: "text", text: event.key });
    }
  });
  element.addEventListener("compositionend", (event: CompositionEvent) => {
    if (event.data) send({ t: "text", text: event.data });
    imeInput.value = "";
  });
  element.addEventListener("paste", (event: ClipboardEvent) => {
    const text = event.clipboardData?.getData("text") ?? "";
    if (!text) return;
    event.preventDefault();
    event.stopPropagation();
    // 设置手机剪贴板并粘贴（与 scrcpy 原生窗 Ctrl+V 一致）。
    send({ t: "clipboard", text, paste: true });
  });
  // 隐藏输入框别积累内容（按键都已 preventDefault，兜底清空）。
  imeInput.addEventListener("input", () => {
    if (!imeInput.value) return;
    // 非组合输入的漏网字符（如移动端键盘）直接注入。
    const value = imeInput.value;
    imeInput.value = "";
    send({ t: "text", text: value });
  });

  connect();

  return {
    element,
    pressControl,
    setClipboard: (text: string) => send({ t: "clipboard", text, paste: false }),
    close: () => {
      closed = true;
      if (reconnectTimer !== null) window.clearTimeout(reconnectTimer);
      closeDecoder();
      audioPlayer.close();
      if (ws) {
        ws.onclose = null;
        ws.close();
        ws = null;
      }
      element.remove();
    },
  };
}

/** 按 id 查控件（弹窗/页内窗共用）。 */
export function mirrorControlById(id: MirrorControl["id"]): MirrorControl {
  return MIRROR_CONTROLS.find((c) => c.id === id)!;
}
