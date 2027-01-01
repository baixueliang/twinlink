/**
 * 自建投屏音频播放：scrcpy audio socket 的 Opus/AAC 包经 WebCodecs
 * AudioDecoder 解码、WebAudio 低延迟排程播放（raw PCM 直通兜底）。
 * 音频任何失败只报状态、绝不影响画面（调用方隔离处理）。
 *
 * 协议口径（scrcpy-server）：audio socket 先回 4 字节 codec id
 * （0=禁用，如安卓 <11；1=采集失败；opus/aac/flac/raw），其后与
 * 视频同格式的 12 字节头媒体包（config 包为 OpusHead /
 * AudioSpecificConfig）。采样固定 48kHz 立体声。默认 audio_source
 * =output 捕获手机输出，手机扬声器同时不再出声（与原生 scrcpy
 * 一致）；个别 App 禁止播放捕获/DRM 内容会静音，属系统限制。
 */

export type MirrorAudioCodec = "opus" | "aac" | "raw";
export type MirrorAudioStatus =
  | "pending" // 还没收到 codec 状态
  | "on" // 播放中（AudioContext 可能等用户手势才真正出声）
  | "muted"
  | "unavailable" // 安卓版本不支持 / 采集失败
  | "error"; // 本端解码失败

export const MIRROR_AUDIO_SAMPLE_RATE = 48_000;
export const MIRROR_AUDIO_CHANNELS = 2;
/** 排程抖动缓冲：落后就从 now+60ms 起播，积压超 600ms 丢包保低延迟。 */
export const AUDIO_JITTER_SECONDS = 0.06;
export const AUDIO_MAX_BUFFER_SECONDS = 0.6;

/** audio socket 4 字节 codec id → 状态/编码；未知 id 返回 null。 */
export function parseAudioCodecId(
  id: number,
): { status: "disabled" | "error" } | { codec: MirrorAudioCodec } | null {
  switch (id >>> 0) {
    case 0:
      return { status: "disabled" };
    case 1:
      return { status: "error" };
    case 0x6f707573: // "opus"
      return { codec: "opus" };
    case 0x00616163: // "\0aac"
      return { codec: "aac" };
    case 0x00726177: // "\0raw"
      return { codec: "raw" };
    default:
      return null;
  }
}

/** OpusHead 解析：magic(8) version(1) channels(1) preSkip(2le) rate(4le)。 */
export function parseOpusHead(
  payload: Uint8Array,
): { channels: number; sampleRate: number } | null {
  if (payload.length < 16) return null;
  const magic = String.fromCharCode(...payload.subarray(0, 8));
  if (magic !== "OpusHead") return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const channels = payload[9] ?? 0;
  const sampleRate = view.getUint32(12, true);
  if (channels < 1 || channels > 2 || sampleRate <= 0) return null;
  return { channels, sampleRate };
}

/**
 * WebCodecs AudioDecoder 配置。opus 的 description 带 OpusHead
 * （部分实现要求、部分实现拒绝，播放器失败时自动去掉重试）；
 * aac 必须带 AudioSpecificConfig；raw 不走解码器返回 null。
 */
export function audioDecoderConfig(
  codec: MirrorAudioCodec,
  configPayload: Uint8Array | null,
  { withDescription = true }: { withDescription?: boolean } = {},
): AudioDecoderConfig | null {
  if (codec === "raw") return null;
  if (codec === "opus") {
    const head = configPayload ? parseOpusHead(configPayload) : null;
    return {
      codec: "opus",
      sampleRate: head?.sampleRate ?? MIRROR_AUDIO_SAMPLE_RATE,
      numberOfChannels: head?.channels ?? MIRROR_AUDIO_CHANNELS,
      ...(withDescription && head && configPayload
        ? { description: configPayload }
        : {}),
    };
  }
  // aac：config 包即 AudioSpecificConfig，缺了没法配解码器。
  if (!configPayload || configPayload.length < 2) return null;
  return {
    codec: "mp4a.40.2",
    sampleRate: MIRROR_AUDIO_SAMPLE_RATE,
    numberOfChannels: MIRROR_AUDIO_CHANNELS,
    description: configPayload,
  };
}

/**
 * 低延迟排程决策（纯逻辑）：nextTime 是已排程到的时刻。
 * 落后（含首次）→ 从 now+抖动缓冲起；积压超上限 → 丢这一包
 * 并把排程点拉回（宁可跳一小段，不越播越晚）；否则紧接排程。
 */
export function audioScheduleDecision(
  nextTime: number,
  now: number,
  durationSeconds: number,
): { startAt: number | null; nextTime: number } {
  if (nextTime > now + AUDIO_MAX_BUFFER_SECONDS) {
    return { startAt: null, nextTime: now + AUDIO_JITTER_SECONDS };
  }
  const startAt = Math.max(nextTime, now + AUDIO_JITTER_SECONDS);
  return { startAt, nextTime: startAt + Math.max(durationSeconds, 0) };
}

/** raw PCM s16le 交织 → 每声道 Float32（纯逻辑，可单测）。 */
export function pcm16leToChannels(
  payload: Uint8Array,
  channels = MIRROR_AUDIO_CHANNELS,
): Float32Array<ArrayBuffer>[] {
  const frames = Math.floor(payload.length / (2 * channels));
  const out = Array.from({ length: channels }, () => new Float32Array(frames) as Float32Array<ArrayBuffer>);
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  for (let i = 0; i < frames; i += 1) {
    for (let ch = 0; ch < channels; ch += 1) {
      out[ch]![i] = view.getInt16((i * channels + ch) * 2, true) / 32768;
    }
  }
  return out;
}

export interface MirrorAudioPlayer {
  readonly status: MirrorAudioStatus;
  readonly muted: boolean;
  /** 服务端转发的 codec 状态：opus/aac/raw/disabled/error/unknown。 */
  setCodecState(state: string): void;
  handleConfig(payload: Uint8Array): void;
  handlePacket(ptsMicros: number, payload: Uint8Array): void;
  setMuted(muted: boolean): void;
  /** 用户手势时调用：解除浏览器自动播放限制。 */
  resume(): void;
  /** 流重启/断开：关解码器与排程，保留静音偏好。 */
  reset(): void;
  close(): void;
}

export function createMirrorAudioPlayer(
  onStatus?: (status: MirrorAudioStatus, detail: string) => void,
): MirrorAudioPlayer {
  let status: MirrorAudioStatus = "pending";
  let detail = "";
  let muted = false;
  let codec: MirrorAudioCodec | null = null;
  let configPayload: Uint8Array | null = null;
  let decoder: AudioDecoder | null = null;
  let decoderConfigured = false;
  let ctx: AudioContext | null = null;
  let gain: GainNode | null = null;
  let nextTime = 0;
  let closed = false;
  // 统计（真机验收/排障：舞台按钮 data 属性与控制台可见）
  const stats = { packets: 0, decoded: 0, dropped: 0 };

  const setStatus = (next: MirrorAudioStatus, nextDetail = ""): void => {
    if (status === next && detail === nextDetail) return;
    status = next;
    detail = nextDetail;
    onStatus?.(status, detail);
  };
  const refreshStatus = (): void => {
    if (!codec) return;
    setStatus(muted ? "muted" : "on", detail);
  };

  const ensureContext = (): AudioContext | null => {
    if (ctx) return ctx;
    if (typeof AudioContext === "undefined") return null;
    ctx = new AudioContext({ latencyHint: "interactive" });
    gain = ctx.createGain();
    gain.gain.value = muted ? 0 : 1;
    gain.connect(ctx.destination);
    return ctx;
  };

  const scheduleBuffer = (buffer: AudioBuffer): void => {
    const audioCtx = ensureContext();
    if (!audioCtx || !gain || closed) return;
    const decision = audioScheduleDecision(
      nextTime,
      audioCtx.currentTime,
      buffer.duration,
    );
    nextTime = decision.nextTime;
    if (decision.startAt === null) {
      stats.dropped += 1;
      return;
    }
    const source = audioCtx.createBufferSource();
    source.buffer = buffer;
    source.connect(gain);
    source.start(decision.startAt);
    stats.decoded += 1;
  };

  const onDecoded = (data: AudioData): void => {
    try {
      const audioCtx = ensureContext();
      if (!audioCtx || closed) return;
      const channels = Math.min(Math.max(data.numberOfChannels, 1), 2);
      const buffer = audioCtx.createBuffer(
        channels,
        data.numberOfFrames,
        data.sampleRate,
      );
      for (let ch = 0; ch < channels; ch += 1) {
        const plane = new Float32Array(data.numberOfFrames) as Float32Array<ArrayBuffer>;
        data.copyTo(plane, { planeIndex: ch, format: "f32-planar" });
        buffer.copyToChannel(plane, ch);
      }
      scheduleBuffer(buffer);
    } catch {
      // 单帧转换失败丢弃，不拖垮整路音频。
      stats.dropped += 1;
    } finally {
      data.close();
    }
  };

  const closeDecoder = (): void => {
    try {
      decoder?.close();
    } catch {
      // 已关闭就算了。
    }
    decoder = null;
    decoderConfigured = false;
  };

  const failDecode = (message: string): void => {
    closeDecoder();
    setStatus("error", message);
  };

  const ensureDecoder = (): boolean => {
    if (!codec || codec === "raw") return codec === "raw";
    if (decoderConfigured) return true;
    if (typeof AudioDecoder === "undefined" ||
        typeof EncodedAudioChunk === "undefined") {
      failDecode("当前浏览器不支持 WebCodecs 音频解码，画面不受影响");
      return false;
    }
    // aac 没收到 config 前先等；opus 可无 config 先配。
    if (codec === "aac" && !configPayload) return false;
    const attempts = [
      audioDecoderConfig(codec, configPayload),
      audioDecoderConfig(codec, configPayload, { withDescription: false }),
    ].filter((c): c is AudioDecoderConfig => c !== null);
    let lastError: unknown = null;
    for (const config of attempts) {
      try {
        closeDecoder();
        decoder = new AudioDecoder({
          output: onDecoded,
          error: (err) => {
            if (!closed) failDecode(`音频解码失败：${err.message}，画面不受影响`);
          },
        });
        decoder.configure(config);
        decoderConfigured = true;
        return true;
      } catch (err) {
        lastError = err;
      }
    }
    failDecode(
      `当前浏览器解不了这路音频（${lastError instanceof Error ? lastError.message : String(lastError)}），画面不受影响`,
    );
    return false;
  };

  return {
    get status() {
      return status;
    },
    get muted() {
      return muted;
    },
    setCodecState(state: string) {
      if (closed) return;
      if (state === "disabled") {
        codec = null;
        setStatus(
          "unavailable",
          "手机安卓版本不支持音频转发（需安卓 11 以上），画面不受影响",
        );
        return;
      }
      if (state === "error" || state === "unknown") {
        codec = null;
        setStatus(
          "unavailable",
          "手机音频采集失败（安卓 11 需解锁亮屏时开始投屏），画面不受影响",
        );
        return;
      }
      if (state === "opus" || state === "aac" || state === "raw") {
        if (codec !== state) {
          codec = state;
          configPayload = null;
          closeDecoder();
          nextTime = 0;
        }
        detail = "";
        refreshStatus();
        ensureContext();
        void ctx?.resume().catch(() => undefined);
      }
    },
    handleConfig(payload: Uint8Array) {
      if (closed || !codec) return;
      configPayload = payload;
      // config 变了（流重启/编码参数变化）重配解码器。
      if (decoderConfigured) closeDecoder();
      ensureDecoder();
    },
    handlePacket(ptsMicros: number, payload: Uint8Array) {
      if (closed || !codec || payload.length === 0) return;
      stats.packets += 1;
      if (codec === "raw") {
        const audioCtx = ensureContext();
        if (!audioCtx) return;
        const channels = pcm16leToChannels(payload);
        if (!channels[0] || channels[0].length === 0) return;
        const buffer = audioCtx.createBuffer(
          channels.length,
          channels[0].length,
          MIRROR_AUDIO_SAMPLE_RATE,
        );
        channels.forEach((plane, ch) => buffer.copyToChannel(plane, ch));
        scheduleBuffer(buffer);
        return;
      }
      if (!ensureDecoder() || !decoder) return;
      // 解码队列积压时丢包保低延迟（opus/aac 帧间独立，丢了不花屏式扩散）。
      if (decoder.decodeQueueSize > 50) {
        stats.dropped += 1;
        return;
      }
      try {
        decoder.decode(new EncodedAudioChunk({
          type: "key",
          timestamp: Math.max(0, Math.round(ptsMicros)),
          data: payload,
        }));
      } catch {
        stats.dropped += 1;
      }
    },
    setMuted(next: boolean) {
      muted = next;
      if (gain && ctx) {
        gain.gain.setTargetAtTime(muted ? 0 : 1, ctx.currentTime, 0.01);
      }
      refreshStatus();
      if (!muted) this.resume();
    },
    resume() {
      ensureContext();
      void ctx?.resume().catch(() => undefined);
    },
    reset() {
      closeDecoder();
      codec = null;
      configPayload = null;
      nextTime = 0;
      if (status !== "unavailable") setStatus("pending");
    },
    close() {
      closed = true;
      closeDecoder();
      void ctx?.close().catch(() => undefined);
      ctx = null;
      gain = null;
    },
  };
}
