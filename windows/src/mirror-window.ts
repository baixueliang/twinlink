/**
 * 一体投屏窗口页面（真嵌入）：画面与控制同一扇窗。
 * Rust 后端拉 scrcpy-server、连 video/audio/control socket，H.264
 * 帧与 Opus 音频包经 Channel 二进制推来，本页 WebCodecs
 * VideoDecoder 解码上 canvas、AudioDecoder+WebAudio 播放
 * （舞台右上角静音开关，音频失败不影响画面）；
 * 鼠标/滚轮/键盘/侧栏底栏按钮经 control socket 注入；
 * 截图取当前帧、录屏 canvas 分流（不切窗口、不重启投屏）。
 * 顶栏可拖动，右侧 36px 无边框图标栏，底部三键。
 */
import * as bridge from "./lib/bridge";
import {
  decodeMirrorWindowState,
  isEditableTarget,
  MIRROR_CONTROLS,
  MIRROR_NAV_ICONS,
  MIRROR_SIDE_ICONS,
  MIRROR_STOP_ICON,
  NAV_CONTROL_IDS,
  SIDE_CONTROL_IDS,
  type MirrorControl,
  type MirrorWindowState,
} from "./lib/controls";
import {
  annexBToAvcc,
  buildAvcC,
  codecStringFromSps,
  devicePoint,
  embedKeyForEvent,
  extractSpsPps,
  hasIdr,
  recordElapsedText,
  wheelToScroll,
  type EmbedMessage,
} from "./lib/mirror-embed";
import {
  createMirrorAudioPlayer,
  type MirrorAudioStatus,
} from "./lib/mirror-audio";
import { h } from "./ui/dom";
import { icon } from "./ui/icons";

export function startMirrorWindow(root: HTMLElement): void {
  document.body.classList.add("mirror-window-page");
  const params = new URLSearchParams(window.location.search);
  let state: MirrorWindowState = decodeMirrorWindowState(params.get("state")) ?? {
    serial: "",
    name: "手机投屏",
    quality: "",
    recording: false,
    current: false,
    devices: [],
  };

  const byId = (id: MirrorControl["id"]) => MIRROR_CONTROLS.find((c) => c.id === id)!;

  /* ---------- DOM（只建一次，状态推送只改文字/按钮态，不重建 canvas） ---------- */
  const titleEl = h(
    "span",
    { class: "mirror-window-title", "data-tauri-drag-region": true },
    "",
  );
  const statusEl = h(
    "span",
    { class: "mirror-window-status", "data-tauri-drag-region": true },
    "正在连接手机画面…",
  );
  const stopBtn = h(
    "button",
    {
      type: "button",
      class: "mirror-btn stop",
      "data-tip": "停止投屏",
      "aria-label": "停止投屏",
      onclick: () => void stopAndClose(),
    },
    h("span", { class: "mirror-icon" }, icon(MIRROR_STOP_ICON, 12)),
  );
  const closeBtn = h(
    "button",
    {
      type: "button",
      class: "mirror-btn close",
      "data-tip": "关闭窗口（停止投屏）",
      "aria-label": "关闭窗口，停止投屏",
      onclick: () => void stopAndClose(),
    },
    h("span", { class: "mirror-icon" }, icon("x", 13)),
  );
  const titlebar = h(
    "div",
    {
      class: "mirror-titlebar",
      "data-tauri-drag-region": true,
      "aria-label": "投屏窗口，拖动标题栏移动",
    },
    h(
      "span",
      { class: "mirror-grip", "aria-hidden": "true", "data-tauri-drag-region": true },
      icon("grip", 15),
    ),
    titleEl,
    statusEl,
    closeBtn,
    stopBtn,
  );

  const canvas = h("canvas", {
    class: "mirror-canvas",
    tabindex: "0",
    "aria-label": "手机画面：点击/拖动操作手机，滚轮滑动，键盘打字",
  }) as HTMLCanvasElement;
  const overlayEl = h("div", { class: "mirror-overlay" }, "正在连接手机画面…");
  // 电脑端静音开关（手机音量键在侧栏，两者别混）：右上角悬浮图标钮，
  // 音频不可用时禁用并在悬停提示里说明原因，画面照常。
  const audioBtn = h("button", {
    type: "button",
    class: "mirror-audio-btn",
    "aria-label": "静音",
    title: "手机声音：连接中…",
  }) as HTMLButtonElement;
  const stage = h(
    "div",
    { class: "mirror-stage embedded" },
    canvas,
    overlayEl,
    audioBtn,
  );

  const sideButtons = new Map<string, HTMLButtonElement>();
  const side = h(
    "div",
    { class: "mirror-side", "data-serial": state.serial },
    ...SIDE_CONTROL_IDS.map((id) => {
      const c = byId(id);
      const btn = h(
        "button",
        {
          type: "button",
          class: "mirror-btn",
          "data-tip": c.label,
          "aria-label": c.label,
          onclick: () => void act(c),
        },
        h("span", { class: "mirror-icon" }, icon(MIRROR_SIDE_ICONS[id], 16)),
      ) as HTMLButtonElement;
      sideButtons.set(id, btn);
      return btn;
    }),
    h(
      "button",
      {
        type: "button",
        class: "mirror-btn stop rail-stop",
        "data-tip": "停止投屏",
        "aria-label": "停止投屏",
        onclick: () => void stopAndClose(),
      },
      h("span", { class: "mirror-icon" }, icon("x", 16)),
    ),
  );
  const nav = h(
    "div",
    { class: "mirror-bar", "data-serial": state.serial },
    ...NAV_CONTROL_IDS.map((id) => {
      const c = byId(id);
      return h(
        "button",
        {
          type: "button",
          class: "mirror-nav-btn",
          "data-tip": c.label,
          "aria-label": c.label,
          onclick: () => void act(c),
        },
        icon(MIRROR_NAV_ICONS[id], 17),
      );
    }),
  );
  const chipsEl = h("div", { class: "mirror-bar-head", hidden: true });
  const win = h(
    "div",
    {
      class: "mirror-window standalone embedded",
      "data-serial": state.serial,
      role: "group",
      "aria-label": "投屏一体窗口",
    },
    titlebar,
    chipsEl,
    h("div", { class: "mirror-body" }, stage, side),
    nav,
  );
  root.append(win);

  const renderChrome = (): void => {
    titleEl.textContent = `投屏 · ${state.name}`;
    document.title = `TwinLink 投屏 · ${state.name}`;
    win.setAttribute("data-serial", state.serial);
    side.setAttribute("data-serial", state.serial);
    nav.setAttribute("data-serial", state.serial);
    const recordBtn = sideButtons.get("record");
    if (recordBtn) {
      recordBtn.classList.toggle("recording", recording);
      const label = recording ? "停录屏" : "录屏";
      recordBtn.setAttribute("data-tip", label);
      recordBtn.setAttribute("aria-label", label);
    }
    statusEl.classList.toggle("recording", recording);
    if (!recording && !streamError) {
      statusEl.textContent = firstFrame
        ? `投屏中${state.quality ? ` · ${state.quality}` : ""}`
        : "正在连接手机画面…";
    }
    // 多开 chips：点哪台就把哪台的一体窗带到前台（每台一扇窗）
    chipsEl.hidden = state.devices.length <= 1;
    if (!chipsEl.hidden) {
      chipsEl.replaceChildren(
        ...state.devices.map((d) =>
          h(
            "button",
            {
              type: "button",
              class: `mirror-chip${d.serial === state.serial ? " active" : ""}`,
              "data-tip": `切换到 ${d.name} 的一体窗`,
              "aria-label": `切换到 ${d.name} 的一体窗`,
              onclick: () =>
                bridge.sendMirrorAction({ type: "target", serial: d.serial }),
            },
            d.name,
          ),
        ),
      );
    }
  };

  /* ---------- 解码与会话状态 ---------- */
  const ctx = canvas.getContext("2d");
  let decoder: VideoDecoder | null = null;
  let decoderConfigKey = "";
  let lastDecoderConfig: { codec: string; description: Uint8Array } | null = null;
  let needKeyFrame = true;
  let sessionSize = { width: 462, height: 1024 };
  let firstFrame = false;
  let streamError = "";
  let streamKey = "";
  let stopping = false;
  let ptsBase: number | null = null;
  let lastTimestamp = 0;
  let lastClipboardSent = "";
  let lastClipboardSentAt = 0;

  const setOverlay = (text: string): void => {
    overlayEl.textContent = text;
    overlayEl.hidden = !text;
  };

  const reportError = (message: string): void => {
    streamError = message;
    setOverlay(message);
    statusEl.textContent = "投屏已断开";
    bridge.sendMirrorAction({ type: "embed-error", serial: state.serial, message });
  };

  const renderAudioBtn = (status: MirrorAudioStatus, detail: string): void => {
    audioBtn.dataset.audioState = status;
    audioBtn.replaceChildren(icon(status === "on" ? "volume-2" : "volume-x", 16));
    audioBtn.disabled = status === "unavailable" || status === "error";
    audioBtn.title =
      status === "on" ? "手机声音已开，点此静音（电脑端）" :
      status === "muted" ? "已静音（电脑端），点此恢复手机声音" :
      status === "pending" ? "手机声音：连接中…" :
      detail || "手机声音不可用，画面不受影响";
    audioBtn.setAttribute("aria-label", status === "muted" ? "取消静音" : "静音");
  };
  const audioPlayer = createMirrorAudioPlayer(renderAudioBtn);
  renderAudioBtn("pending", "");
  audioBtn.addEventListener("click", () => {
    audioPlayer.setMuted(!audioPlayer.muted);
    renderAudioBtn(audioPlayer.status, "");
    canvas.focus();
  });

  const configureDecoder = (configPayload: Uint8Array): void => {
    const spsPps = extractSpsPps(configPayload);
    if (!spsPps) return;
    const codec = codecStringFromSps(spsPps.sps);
    const description = buildAvcC(spsPps.sps, spsPps.pps);
    const key = `${codec}:${description.length}:${description.join(",")}`;
    if (key === decoderConfigKey && decoder && decoder.state !== "closed") return;
    decoderConfigKey = key;
    lastDecoderConfig = { codec, description };
    if (decoder && decoder.state !== "closed") decoder.close();
    if (typeof VideoDecoder === "undefined") {
      reportError("当前 WebView 不支持 WebCodecs 解码，请改用原生窗口投屏");
      return;
    }
    decoder = new VideoDecoder({
      output: (frame) => {
        try {
          if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
            canvas.width = frame.displayWidth;
            canvas.height = frame.displayHeight;
          }
          ctx?.drawImage(frame, 0, 0);
          if (!firstFrame) {
            firstFrame = true;
            setOverlay("");
            renderChrome();
            bridge.sendMirrorAction({ type: "embed-started", serial: state.serial });
          }
        } finally {
          frame.close();
        }
      },
      error: (err) => {
        // 解码出错：按原配置重建解码器，等下一个关键帧恢复出画
        needKeyFrame = true;
        setOverlay(`画面解码出错，正在恢复…（${err.message}）`);
        const saved = lastDecoderConfig;
        decoderConfigKey = "";
        if (saved) {
          setTimeout(() => {
            if (!stopping) configureDecoderFromSaved(saved);
          }, 300);
        }
      },
    });
    decoder.configure({
      codec,
      description,
      optimizeForLatency: true,
      hardwareAcceleration: "prefer-hardware",
    });
    needKeyFrame = true;
  };

  const configureDecoderFromSaved = (saved: {
    codec: string;
    description: Uint8Array;
  }): void => {
    // 用存的 avcC 反推 SPS/PPS 太绕：直接清 key 后等 config 不可靠，
    // 这里把 description 里的参数集还原成 Annex-B config 再走同一入口。
    const desc = saved.description;
    if (desc.length < 11) return;
    const spsLen = (desc[6]! << 8) | desc[7]!;
    const sps = desc.subarray(8, 8 + spsLen);
    const ppsAt = 8 + spsLen;
    const ppsLen = (desc[ppsAt + 1]! << 8) | desc[ppsAt + 2]!;
    const pps = desc.subarray(ppsAt + 3, ppsAt + 3 + ppsLen);
    const payload = new Uint8Array(8 + sps.length + pps.length);
    payload.set([0, 0, 0, 1], 0);
    payload.set(sps, 4);
    payload.set([0, 0, 0, 1], 4 + sps.length);
    payload.set(pps, 8 + sps.length);
    configureDecoder(payload);
  };

  const handleMessage = (message: EmbedMessage): void => {
    if (stopping) return;
    switch (message.kind) {
      case "device":
        break;
      case "session":
        sessionSize = { width: message.width, height: message.height };
        break;
      case "config":
        configureDecoder(message.payload);
        break;
      case "resync":
        needKeyFrame = true;
        break;
      case "clipboard":
        // 手机剪贴板同步到电脑；自己刚发过去的回声不重复写
        if (
          state.clipboardSync !== false &&
          message.text &&
          !(message.text === lastClipboardSent && Date.now() - lastClipboardSentAt < 3000)
        ) {
          void bridge.copyText(message.text).catch(() => undefined);
        }
        break;
      case "ended":
        audioPlayer.reset();
        if (message.message) reportError(message.message);
        break;
      case "audio-status":
        audioPlayer.setCodecState(message.state);
        break;
      case "audio-config":
        audioPlayer.handleConfig(message.payload);
        break;
      case "audio-media":
        audioPlayer.handlePacket(message.ptsUs, message.payload);
        break;
      case "media": {
        if (!decoder || decoder.state !== "configured") return;
        const isKey = message.keyFrame || hasIdr(message.payload);
        if (needKeyFrame && !isKey) return;
        // 解码跟不上时丢到下一个关键帧，避免延迟越积越大
        if (decoder.decodeQueueSize > 12 && !isKey) {
          needKeyFrame = true;
          return;
        }
        const data = annexBToAvcc(message.payload);
        if (data.length === 0) return;
        if (ptsBase === null) ptsBase = message.ptsUs;
        let timestamp = message.ptsUs - ptsBase;
        if (timestamp <= lastTimestamp) timestamp = lastTimestamp + 1;
        lastTimestamp = timestamp;
        try {
          decoder.decode(
            new EncodedVideoChunk({
              type: isKey ? "key" : "delta",
              timestamp,
              data,
            }),
          );
          if (isKey) needKeyFrame = false;
        } catch {
          // 喂帧失败：等下一个关键帧，config 到达时重建解码器
          needKeyFrame = true;
          decoderConfigKey = "";
        }
        break;
      }
    }
  };

  const streamKeyOf = (s: MirrorWindowState): string =>
    [
      s.serial,
      s.sessionNonce ?? 0,
      s.maxSize ?? 0,
      s.bitRate ?? 0,
      s.maxFps ?? 0,
      s.stayAwake ? 1 : 0,
      s.screenOff ? 1 : 0,
      s.clipboardSync === false ? 0 : 1,
    ].join("|");

  const startStream = async (): Promise<void> => {
    if (!state.serial) return;
    const key = streamKeyOf(state);
    if (key === streamKey) return;
    const previousSerial = streamKey ? streamKey.split("|")[0] : "";
    streamKey = key;
    stopping = false;
    audioPlayer.reset();
    streamError = "";
    firstFrame = false;
    ptsBase = null;
    lastTimestamp = 0;
    needKeyFrame = true;
    decoderConfigKey = "";
    setOverlay("正在连接手机画面…");
    renderChrome();
    if (recording) await stopRecording();
    if (previousSerial && previousSerial !== state.serial) {
      await bridge.stopEmbeddedMirror(previousSerial).catch(() => undefined);
    }
    try {
      await bridge.startEmbeddedMirror(
        {
          serial: state.serial,
          adbPath: state.adbPath ?? "",
          scrcpyPath: state.scrcpyPath ?? "",
          maxSize: state.maxSize ?? 1024,
          bitRate: state.bitRate ?? 2_000_000,
          maxFps: state.maxFps ?? 30,
          stayAwake: state.stayAwake !== false,
          clipboardAutosync: state.clipboardSync !== false,
          screenOff: state.screenOff === true,
        },
        handleMessage,
      );
    } catch (err) {
      reportError(err instanceof Error ? err.message : String(err));
    }
  };

  /* ---------- 截图取帧 / 录屏分流（窗内完成，不切窗） ---------- */
  let recording = false;
  let recorder: MediaRecorder | null = null;
  let recordChunks: Blob[] = [];
  let recordStartedAt = 0;
  let recordTimer: ReturnType<typeof setInterval> | null = null;

  const takeScreenshot = async (): Promise<void> => {
    if (!firstFrame) {
      bridge.sendMirrorAction({
        type: "notice",
        serial: state.serial,
        message: "画面还没出来，等投屏出画再截图",
        error: true,
      });
      return;
    }
    const blob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    if (!blob) {
      bridge.sendMirrorAction({
        type: "notice",
        serial: state.serial,
        message: "截图取帧失败，再试一次",
        error: true,
      });
      return;
    }
    try {
      const path = await bridge.saveMirrorCapture(
        "screenshot",
        new Uint8Array(await blob.arrayBuffer()),
      );
      bridge.sendMirrorAction({
        type: "capture-saved",
        serial: state.serial,
        kind: "screenshot",
        path,
      });
    } catch (err) {
      bridge.sendMirrorAction({
        type: "notice",
        serial: state.serial,
        message: err instanceof Error ? err.message : String(err),
        error: true,
      });
    }
  };

  const stopRecording = async (): Promise<void> => {
    if (!recording || !recorder) return;
    recording = false;
    if (recordTimer) clearInterval(recordTimer);
    recordTimer = null;
    const done = new Promise<void>((resolve) => {
      recorder!.onstop = () => resolve();
    });
    recorder.stop();
    recorder = null;
    await done;
    renderChrome();
    const blob = new Blob(recordChunks, { type: "video/webm" });
    recordChunks = [];
    if (blob.size < 1024) {
      bridge.sendMirrorAction({
        type: "record-state",
        serial: state.serial,
        recording: false,
        error: "这次没录到画面，录屏文件是空的。下一步：确认画面在动，再录一次",
      });
      return;
    }
    try {
      const path = await bridge.saveMirrorCapture(
        "record",
        new Uint8Array(await blob.arrayBuffer()),
      );
      bridge.sendMirrorAction({
        type: "record-state",
        serial: state.serial,
        recording: false,
        path,
      });
    } catch (err) {
      bridge.sendMirrorAction({
        type: "record-state",
        serial: state.serial,
        recording: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const startRecording = (): void => {
    if (!firstFrame) {
      bridge.sendMirrorAction({
        type: "notice",
        serial: state.serial,
        message: "画面还没出来，等投屏出画再录",
        error: true,
      });
      return;
    }
    if (typeof MediaRecorder === "undefined" || !canvas.captureStream) {
      bridge.sendMirrorAction({
        type: "notice",
        serial: state.serial,
        message: "当前 WebView 不支持窗内录屏，请改用原生窗口录屏（含声音）",
        error: true,
      });
      return;
    }
    const mimeType = ["video/webm;codecs=vp9", "video/webm;codecs=vp8", "video/webm"].find(
      (t) => MediaRecorder.isTypeSupported(t),
    );
    recordChunks = [];
    recorder = new MediaRecorder(canvas.captureStream(30), {
      ...(mimeType ? { mimeType } : {}),
      videoBitsPerSecond: 8_000_000,
    });
    recorder.ondataavailable = (ev) => {
      if (ev.data.size > 0) recordChunks.push(ev.data);
    };
    recorder.start(1000);
    recording = true;
    recordStartedAt = Date.now();
    statusEl.textContent = "录屏中 00:00";
    recordTimer = setInterval(() => {
      statusEl.textContent = `录屏中 ${recordElapsedText(recordStartedAt, Date.now())}`;
    }, 1000);
    renderChrome();
    bridge.sendMirrorAction({ type: "record-state", serial: state.serial, recording: true });
  };

  const toggleRecording = async (): Promise<void> => {
    if (recording) await stopRecording();
    else startRecording();
  };

  /* ---------- 控制动作 ---------- */
  const act = async (control: MirrorControl): Promise<void> => {
    if (!state.serial) return;
    switch (control.id) {
      case "fullscreen":
        await bridge.toggleMirrorFullscreen().catch(() => undefined);
        canvas.focus();
        return;
      case "screenshot":
        await takeScreenshot();
        return;
      case "record":
        await toggleRecording();
        return;
      case "paste": {
        // 电脑剪贴板文本直接设到手机并粘贴；读不到文本（图片/链接）
        // 回主窗口既有链路处理二维码/图片。
        const text = await bridge.readClipboardText().catch(() => null);
        if (text) {
          lastClipboardSent = text;
          lastClipboardSentAt = Date.now();
          await bridge
            .embedSetClipboard(state.serial, text, true)
            .catch((err: unknown) =>
              bridge.sendMirrorAction({
                type: "notice",
                serial: state.serial,
                message: err instanceof Error ? err.message : String(err),
                error: true,
              }),
            );
        } else {
          bridge.sendMirrorAction({ type: "control", id: "paste", serial: state.serial });
        }
        return;
      }
      default:
        if (control.code !== null) {
          await bridge.embedKey(state.serial, control.code).catch(() => undefined);
        }
    }
  };

  async function stopAndClose(): Promise<void> {
    if (stopping) return;
    stopping = true;
    audioPlayer.close();
    if (recording) await stopRecording();
    await bridge.stopEmbeddedMirror(state.serial).catch(() => undefined);
    bridge.sendMirrorAction({ type: "stop", serial: state.serial });
    await bridge.closeMirrorWindowSelf().catch(() => undefined);
  }

  /* ---------- 鼠标 / 滚轮 / 键盘注入 ---------- */
  let dragging = false;
  const pointerPoint = (ev: PointerEvent): { x: number; y: number } => {
    const rect = stage.getBoundingClientRect();
    return devicePoint(
      { width: rect.width, height: rect.height },
      sessionSize,
      ev.clientX - rect.left,
      ev.clientY - rect.top,
    );
  };
  canvas.addEventListener("pointerdown", (ev) => {
    audioPlayer.resume();
    if (ev.button !== 0) return;
    canvas.focus();
    dragging = true;
    canvas.setPointerCapture(ev.pointerId);
    const p = pointerPoint(ev);
    void bridge
      .embedTouch(state.serial, 0, p.x, p.y, sessionSize.width, sessionSize.height)
      .catch(() => undefined);
  });
  let pendingMove: { x: number; y: number } | null = null;
  let moveScheduled = false;
  canvas.addEventListener("pointermove", (ev) => {
    if (!dragging) return;
    // 高频 move 合并到动画帧再注入，避免 invoke 洪泛
    pendingMove = pointerPoint(ev);
    if (moveScheduled) return;
    moveScheduled = true;
    requestAnimationFrame(() => {
      moveScheduled = false;
      if (!dragging || !pendingMove) return;
      const p = pendingMove;
      pendingMove = null;
      void bridge
        .embedTouch(state.serial, 2, p.x, p.y, sessionSize.width, sessionSize.height)
        .catch(() => undefined);
    });
  });
  const endPointer = (ev: PointerEvent): void => {
    if (!dragging) return;
    dragging = false;
    const p = pointerPoint(ev);
    void bridge
      .embedTouch(state.serial, 1, p.x, p.y, sessionSize.width, sessionSize.height)
      .catch(() => undefined);
  };
  canvas.addEventListener("pointerup", endPointer);
  canvas.addEventListener("pointercancel", endPointer);
  canvas.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const rect = stage.getBoundingClientRect();
      const p = devicePoint(
        { width: rect.width, height: rect.height },
        sessionSize,
        ev.clientX - rect.left,
        ev.clientY - rect.top,
      );
      void bridge
        .embedScroll(
          state.serial,
          p.x,
          p.y,
          sessionSize.width,
          sessionSize.height,
          wheelToScroll(ev.deltaX, ev.deltaMode),
          wheelToScroll(ev.deltaY, ev.deltaMode),
        )
        .catch(() => undefined);
    },
    { passive: false },
  );
  window.addEventListener("keydown", (ev) => {
    if (isEditableTarget(ev.target)) return;
    const action = embedKeyForEvent(ev);
    if (!action) return;
    ev.preventDefault();
    if (action.kind === "key") {
      void bridge.embedKey(state.serial, action.code).catch(() => undefined);
    } else {
      void bridge.embedText(state.serial, action.text).catch(() => undefined);
    }
  });
  window.addEventListener("paste", (ev) => {
    if (isEditableTarget(ev.target)) return;
    const text = ev.clipboardData?.getData("text") ?? "";
    if (!text) return;
    ev.preventDefault();
    lastClipboardSent = text;
    lastClipboardSentAt = Date.now();
    void bridge.embedSetClipboard(state.serial, text, true).catch(() => undefined);
  });

  /* ---------- 主窗口状态/命令 ---------- */
  bridge.onMirrorState((next) => {
    if (next.serial !== state.serial) return;
    state = next;
    renderChrome();
    void startStream();
  });
  bridge.onMirrorCommand((command) => {
    if (command.type === "record-toggle") void toggleRecording();
    else if (command.type === "screenshot") void takeScreenshot();
    else if (command.type === "stop") void stopAndClose();
  });
  // 系统关窗（Alt+F4 等）也走停投屏收尾：先拦下，录屏落盘后再真关。
  if (bridge.isTauri()) {
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) =>
        getCurrentWindow().onCloseRequested((event) => {
          if (!stopping) {
            event.preventDefault();
            void stopAndClose();
          }
        }),
      )
      .catch(() => undefined);
  }

  renderChrome();
  bridge.sendMirrorAction({ type: "ready", serial: state.serial });
  void startStream();
  canvas.focus();
}
