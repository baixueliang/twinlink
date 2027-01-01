/**
 * TwinLink 双生（Windows 版）主界面编排。
 *
 * 分层：lib/* 是纯逻辑（命令拼接、解析、状态机，可单测）；bridge.ts 收所有副作用；
 * 本文件只负责状态持有、渲染与把用户动作翻译成 adb/scrcpy 调用。
 * 渲染策略：切页签/明确操作时整页重绘，3 秒轮询只更新设备卡，避免打断输入。
 */
import QRCode from "qrcode";
import {
  adbConnectArgs,
  adbDevicesArgs,
  adbMdnsArgs,
  adbPairArgs,
  batteryArgs,
  connectSucceeded,
  deleteArgs,
  dfArgs,
  installArgs,
  isWirelessSerial,
  joinPhonePath,
  keyeventArgs,
  mediaScanArgs,
  launchAppArgs,
  listDirFallbackArgs,
  listPackagesArgs,
  mkdirArgs,
  openLinkArgs,
  packagePathArgs,
  pairSucceeded,
  parseBatteryLevel,
  parseDevices,
  parseDf,
  parseMdnsServices,
  parsePackages,
  parseStatOutput,
  parseRemoteFileSize,
  pullArgs,
  pushArgs,
  pushArgsTo,
  remoteFileSizeArgs,
  renameArgs,
  screenshotArgs,
  screenshotFileName,
  shellArgs,
  sortPhoneFiles,
  statScript,
  validateFileName,
  validateHostPort,
  vibrateArgs,
  vibrateCancelArgs,
  volumeUpArgs,
} from "./lib/adb";
import {
  AGENT_API_ADDRESS,
  buildAgentSentence,
  buildCliExamples,
  buildMcpConfig,
  type AgentAccessInfo,
} from "./lib/agent";
import { filterApps, toPhoneApps } from "./lib/apps";
import * as bridge from "./lib/bridge";
import {
  connReducer,
  connStatusText,
  INITIAL_CONN_STATE,
  type ConnEvent,
  type ConnState,
} from "./lib/connection";
import {
  ALBUM_DIRS,
  dateGroupLabel,
  formatBytes,
  formatMtime,
  isAlbumMedia,
  isThumbnailable,
} from "./lib/format";
import {
  clampBarPosition,
  controlForKey,
  dragBarPosition,
  isEditableTarget,
  MIRROR_CONTROLS,
  MIRROR_NAV_ICONS,
  MIRROR_SIDE_ICONS,
  MIRROR_STOP_ICON,
  mirrorBarStorageKey,
  NAV_CONTROL_IDS,
  parseBarPosition,
  pickBarTarget,
  serializeBarPosition,
  SIDE_CONTROL_IDS,
  type BarPosition,
  type MirrorControl,
  type MirrorWindowState,
} from "./lib/controls";
import { ONBOARD_STEPS } from "./lib/onboarding";
import { isTab, TABS, type Tab } from "./lib/navigation";
import {
  canStartMirror,
  pickSyncPairedDevice,
  deviceDisplayName,
  deviceMatchesSerial,
  deviceSerials,
  hostOfSerial,
  MAX_DEVICES,
  mdnsIdentity,
  batteryDedupeCandidates,
  mergeDeviceRows,
  mirroringSerialFor,
  connectAttemptOnCooldown,
  pairingExpiredSuspected,
  PAIRING_EXPIRED_HINT,
  pickActiveDevice,
  reconnectCandidates,
  reconnectDelayMs,
  SYNC_PAIRING_LOST_HINT,
  removePairedDevice,
  sortDevicesForList,
  upsertPairedDevice,
  type PairedDevice,
} from "./lib/devices";
import {
  dedupeDiscovered,
  parseConnectResponse,
  parsePhoneHost,
  validatePhoneHost,
  type DiscoveredPhone,
} from "./lib/discovery";
import {
  buildScrcpyArgs,
  embedParamsForQuality,
  mirrorSettingsForCount,
  QUALITIES,
  QUALITY_PRESETS,
  effectiveQuality,
  recordFileName,
  recordFinishProblem,
} from "./lib/mirror";
import { buildPairingQrPayload, pairingQrText, pairingStatusAction } from "./lib/pairing";
import {
  clipboardFiles,
  decodeQrImage,
  isImageFile,
  pastedImageName,
  PHONE_PICTURES_DIR,
  planDecodedQr,
  planPastedFiles,
} from "./lib/paste";
import {
  decideNotification,
  normalizeNotification,
  NOTIFICATION_MODES,
  parseImportantApps,
  scrcpyClipboardAutosync,
  syncSettingsEqual,
  type NotificationMode,
  type SyncSettings,
} from "./lib/sync";
import { nextToastExpiryIn, toastReducer, type ToastItem, type ToastKind } from "./lib/toast";
import {
  addBypass,
  buildDiagnostics,
  DEFAULT_USER_PROXY,
  joinOverride,
  mergeLanBypass,
  LAN_RULE_FORMATS,
  missingLanBypass,
  normalizeUserProxy,
  parseRegProxy,
  parseSystemProxyServer,
  proxyDescription,
  removeBypass,
  TUN_GUIDE_STEPS,
  type TunPlatform,
  regQueryProxyArgs,
  regSetOverrideArgs,
  userProxySummary,
  validateUserProxy,
  type UserProxyConfig,
} from "./lib/proxy";
import {
  connectFailureHint,
  GRID_METHODS,
  hasConnectedSameName,
  mergeScanList,
  validateHotspot,
  type ConnectMethodId,
  type ScanEntry,
} from "./lib/connect";
import { failureToast, humanAgentStatus, humanizeError, progressLabel, progressPercent } from "./lib/feedback";
import {
  COMPANION_APK_FILE_NAME,
  COMPANION_PACKAGE,
  companionInstallPlan,
  companionPromptPlan,
  DEFAULT_COMPANION_DOWNLOAD_URL,
  isPlaceholderDownloadUrl,
  normalizeCompanionDownloadUrl,
  parseCompanionInstalled,
  parseCompanionInstallResult,
  type CompanionApkInfo,
} from "./lib/companion-download";
import { generatePairingCredentials, type PairingCredentials } from "./lib/qr";
import {
  enqueueSend,
  parseSendQueue,
  PHONE_DOWNLOAD_DIR,
  planSendFile,
  partitionSendQueue,
  planSendText,
  receiptText,
  SEND_TITLE,
  sendRoute,
  serializeSendQueue,
  type QueuedSend,
  type ReceiptStatus,
} from "./lib/sendbox";
import { loadSettings, saveSettings } from "./lib/settings";
import {
  emptyImageProblem,
  IMAGE_PUSH_MAX_ATTEMPTS,
  imageIntegrityProblem,
  imageIntegrityVerdict,
} from "./lib/transfer";
import type {
  AppSettings,
  ConnMode,
  DeviceInfo,
  DiagItem,
  PhoneApp,
  PhoneFile,
  ProxyState,
  MirrorWindowMode,
  Quality,
  ToolStatus,
} from "./lib/types";
import { clear, confirmModal, h, promptModal } from "./ui/dom";
import { icon, type IconName } from "./ui/icons";

/* 五类导航见 lib/navigation：连接 / 投屏 / 发送 / 同步 / 设置。 */

interface State {
  settings: AppSettings;
  tools: ToolStatus | null;
  conn: ConnState;
  device: DeviceInfo | null;
  /** 在线设备（上限 4 台展示），device 为当前选中那台 */
  devices: DeviceInfo[];
  /** 正在投屏的 serial 集合（原生 scrcpy 进程 + 一体窗嵌入会话） */
  mirroringSerials: Set<string>;
  /** 其中走一体窗真嵌入的 serial（其余为原生 scrcpy 窗） */
  embeddedSerials: Set<string>;
  recordingSerial: string;
  latencyMs: number | null;
  reconnectAttempt: number;
  /** mDNS 看得到但多次 connect 失败：配对失效提示（点直达原生扫码） */
  pairingExpiredHint: boolean;
  mdnsConnectFailures: number;
  discovered: DiscoveredPhone[];
  discoverNote: string;
  discovering: boolean;
  manualHost: string;
  connectingHost: string;
  onboardStep: number | null;
  pairingQr: { code: string; expiresAt: number; name: string; host: string; port: number } | null;
  pairingQrImage: string;
  /** 服务端回读的配对码异常状态（如失败作废）；空串=正常，展示以服务端为准 */
  pairingQrNote: string;
  /** 随包 APK 信息（null=还没查到）与下载二维码/安装回执 */
  companionApk: CompanionApkInfo | null;
  companionQrImage: string;
  companionQrUrl: string;
  companionInstallNote: string;
  companionUrlDraft: string | null;
  /** 扫码/配对码配对成功待检测伴侣 App：按 host 认刚配对那台，连上后查一次 */
  companionCheckPending: { host: string; at: number } | null;
  connMode: ConnMode;
  connectMethod: ConnectMethodId;
  codeSegment: "mirror" | "sync";
  hotspotSsid: string;
  hotspotPassword: string;
  hotspotNote: string;
  mirrorSettingsOpen: boolean;
  moreOpen: boolean;
  /** 投屏一体窗口上选定的作用设备（无折叠，窗口常驻到停投屏） */
  mirrorBarTarget: string;
  busyKeys: Set<string>;
  progress: { label: string; done: number; total: number } | null;
  sendReceipts: { text: string; status: ReceiptStatus; at: number }[];
  sendQueue: QueuedSend[];
  syncSeenAt: number;
  /** 同步 token 被手机拒（HTTP 401）的 host：状态条不再假报「已连接」，
   * 直达 App 扫码重新配对；重新配对成功后清除（2027-01-01 真机：
   * 广播在+有 token 就报已连接，实际发剪贴板 401 没送到）。 */
  syncAuthFailedHosts: Set<string>;
  /** 用户手动断开的 serial：不自动重连，点重新连接才恢复 */
  manuallyDisconnected: Set<string>;
  /** 手动断开后暂停同步的 host（配对记录保留，重连即恢复） */
  syncPausedHosts: Set<string>;
  userProxy: UserProxyConfig;
  userProxyLoaded: boolean;
  proxyPasswordInput: string;
  proxyBypassInput: string;
  proxyTestNote: string;
  mirroring: boolean;
  recording: boolean;
  /** 开始录屏前是否正在投屏：停录屏后据此恢复投屏，不连投屏一起关。 */
  recordWasMirroring: boolean;
  recordPath: string;
  busy: boolean;
  ringing: boolean;
  proxy: ProxyState | null;
  diag: DiagItem[];
  qr: PairingCredentials;
  qrImage: string;
  pairAddress: string;
  pairCode: string;
  connectAddress: string;
  sendText: string;
  agentInfo: AgentAccessInfo | null;
  agentInfoLoading: boolean;
  agentInfoError: boolean;
  agentStatus: string;
  apps: PhoneApp[];
  appsLoading: boolean;
  appQuery: string;
  filesView: "files" | "album";
  fileEntries: PhoneFile[];
  selectedFiles: Set<string>;
  fileQuery: string;
  albumEntries: PhoneFile[];
  selectedAlbum: Set<string>;
  albumLoading: boolean;
  thumbs: Map<string, string>;
  logs: string[];
}

const SEND_QUEUE_KEY = "twinlink.sendQueue.v1";
function loadSendQueue(): QueuedSend[] {
  try {
    return parseSendQueue(localStorage.getItem(SEND_QUEUE_KEY));
  } catch {
    return [];
  }
}
function persistSendQueue(): void {
  try {
    localStorage.setItem(SEND_QUEUE_KEY, serializeSendQueue(state.sendQueue));
  } catch {
    /* 存不下就只留内存，界面会显示暂存条数 */
  }
}

const state: State = {
  settings: loadSettings(),
  tools: null,
  conn: INITIAL_CONN_STATE,
  device: null,
  devices: [],
  mirroringSerials: new Set(),
  embeddedSerials: new Set(),
  recordingSerial: "",
  latencyMs: null,
  reconnectAttempt: 0,
  pairingExpiredHint: false,
  mdnsConnectFailures: 0,
  discovered: [],
  discoverNote: "",
  discovering: false,
  manualHost: "",
  connectingHost: "",
  onboardStep: null,
  pairingQr: null,
  pairingQrImage: "",
  pairingQrNote: "",
  companionApk: null,
  companionQrImage: "",
  companionQrUrl: "",
  companionInstallNote: "",
  companionUrlDraft: null,
  companionCheckPending: null,
  connMode: "wifi",
  connectMethod: "native-qr", // Mac 默认选中手机原生扫码
  codeSegment: "mirror",
  hotspotSsid: "",
  hotspotPassword: "",
  hotspotNote: "",
  mirrorSettingsOpen: false,
  moreOpen: false,
  mirrorBarTarget: "",
  busyKeys: new Set(),
  progress: null,
  sendReceipts: [],
  sendQueue: loadSendQueue(),
  syncSeenAt: 0,
  syncAuthFailedHosts: new Set(),
  manuallyDisconnected: new Set(),
  syncPausedHosts: new Set(),
  userProxy: structuredClone(DEFAULT_USER_PROXY),
  userProxyLoaded: false,
  proxyPasswordInput: "",
  proxyBypassInput: "",
  proxyTestNote: "",
  mirroring: false,
  recording: false,
  recordWasMirroring: false,
  recordPath: "",
  busy: false,
  ringing: false,
  proxy: null,
  diag: [],
  qr: generatePairingCredentials(),
  qrImage: "",
  pairAddress: "",
  pairCode: "",
  connectAddress: "",
  sendText: "",
  agentInfo: null,
  agentInfoLoading: false,
  agentInfoError: false,
  agentStatus: "",
  apps: [],
  appsLoading: false,
  appQuery: "",
  filesView: "files",
  fileEntries: [],
  selectedFiles: new Set(),
  fileQuery: "",
  albumEntries: [],
  selectedAlbum: new Set(),
  albumLoading: false,
  thumbs: new Map(),
  logs: [],
};

const hashTab = (): Tab | null => {
  const raw = location.hash.replace(/^#/, "");
  return isTab(raw) ? raw : null;
};
let activeTab: Tab = hashTab() ?? "connect";
let pollTick = 0;
/* 简约化折叠状态（docs/feature-weight-tab-plan-20261231.md）：
   B 低频折叠、C 救急隐藏；状态存模块级，轮询重渲染不把折叠冲开/冲关。 */
let otherMethodsOpen = false;
let diagOpen = false;
let filesOpen = false;
let appsOpen = false;
let mirrorQualityOpen = false;
let settingsSection: "" | "agent" | "proxy" | "advanced" = "";

/** 一行入口折叠卡：summary 一行（标题+副题），点开才展开；children 懒构建
 *  （应用/文件点开才加载）。open 状态由调用方模块变量持有。 */
function foldCard(
  title: string,
  subtitle: string,
  open: boolean,
  setOpen: (v: boolean) => void,
  build: () => (HTMLElement | null)[],
  id?: string,
): HTMLElement {
  return h(
    "details",
    {
      class: "card fold fold-card slim-fold",
      ...(id ? { id } : {}),
      ...(open ? { open: true } : {}),
      ontoggle: (ev: Event) => {
        const v = (ev.target as HTMLDetailsElement).open;
        if (v !== open) { setOpen(v); render(); }
      },
    },
    h(
      "summary",
      { class: "slim-fold-summary" },
      h("span", { class: "slim-fold-title" }, title),
      subtitle ? h("span", { class: "slim-fold-subtitle" }, subtitle) : null,
    ),
    ...(open ? build() : []),
  );
}

/** 断开类动作统一走次级钮 + 确认框（红色不常驻，确认写明恢复方式）。 */
async function confirmDisconnect(
  title: string,
  body: string,
  okLabel: string,
  run: () => Promise<void> | void,
): Promise<void> {
  if (await confirmModal(title, body, okLabel)) await run();
}

async function confirmDisconnectDevice(name: string, deviceSerial?: string): Promise<void> {
  await confirmDisconnect(
    `断开投屏：${name}？`,
    "会停掉这台的投屏并暂停同步，配对记录保留。之后点「重新连接」即可恢复，不用重新扫码。",
    "断开投屏",
    () => disconnectDevice(deviceSerial),
  );
}

async function confirmDisconnectAll(): Promise<void> {
  await confirmDisconnect(
    "全部断开投屏？",
    "会断开所有设备的投屏并暂停同步，同步配对记录保留。之后点「重新连接」即可恢复。",
    "全部断开投屏",
    async () => {
      const serials = state.devices.map((d) => d.serial);
      if (!serials.length) await disconnectDevice();
      for (const s of serials) await disconnectDevice(s);
    },
  );
}
/** 连接流程代次：切换方式/重来时递增，旧的异步循环自行退出。 */
let flowGen = 0;
let ringGen = 0;

const $ = (id: string): HTMLElement | null => document.getElementById(id);

function log(message: string): void {
  const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
  state.logs.unshift(`[${time}] ${message}`);
  state.logs = state.logs.slice(0, 200);
  const box = $("log-box");
  if (box) box.textContent = state.logs.join("\n");
}

/* Toast：成功/失败/信息小提示，最多同屏 3 条（状态机见 lib/toast）。 */
let toasts: ToastItem[] = [];
let toastTimer: ReturnType<typeof setTimeout> | null = null;

function renderToasts(): void {
  document.querySelector(".toast-stack")?.remove();
  if (toasts.length === 0) return;
  const stack = h(
    "div",
    { class: "toast-stack" },
    ...toasts.map((t) =>
      h(
        "div",
        { class: `toast ${t.kind}` },
        h("span", {}, t.message),
        t.actionLabel
          ? h(
              "button",
              {
                class: "toast-action",
                onclick: () => {
                  void bridge.copyText(t.actionPayload).then(() => toast("已复制", "success"));
                  dismissToast(t.id);
                },
              },
              t.actionLabel,
            )
          : null,
        h("button", { class: "toast-close", "aria-label": "关闭提示", onclick: () => dismissToast(t.id) }, icon("x", 14)),
      ),
    ),
  );
  document.body.append(stack);
  if (toastTimer) clearTimeout(toastTimer);
  const wait = nextToastExpiryIn(toasts, Date.now());
  if (wait !== null) {
    toastTimer = setTimeout(() => {
      toasts = toastReducer(toasts, { type: "EXPIRE", now: Date.now() });
      renderToasts();
    }, wait + 30);
  }
}

function dismissToast(id: number): void {
  toasts = toastReducer(toasts, { type: "DISMISS", id });
  renderToasts();
}

function toast(
  message: string,
  kind: ToastKind = "info",
  opts: { sticky?: boolean; actionLabel?: string; actionPayload?: string } = {},
): void {
  toasts = toastReducer(toasts, {
    type: "PUSH",
    message,
    kind,
    now: Date.now(),
    ...(opts.sticky ? { sticky: true } : {}),
    ...(opts.actionLabel ? { actionLabel: opts.actionLabel } : {}),
    ...(opts.actionPayload ? { actionPayload: opts.actionPayload } : {}),
  });
  renderToasts();
}

/** 持续提示（如等待手机确认），返回 id 供事后 dismissToast。 */
function toastSticky(message: string): number {
  toast(message, "info", { sticky: true });
  return toasts[toasts.length - 1]?.id ?? 0;
}

const toastOk = (message: string): void => toast(message, "success");
const toastErr = (message: string): void => toast(message, "error");

/** 失败提示统一带原因与下一步（标题说动作、副标题说结果的 toast 版）。 */
function failToast(action: string, err: unknown, next: string): void {
  toastErr(failureToast(action, err, next));
}

/* 按钮反馈：执行中转圈 + 防重复点击。busyBtn 包住的动作同一 key 不会并发跑。 */
const isBusy = (key: string): boolean => state.busyKeys.has(key);

async function withBusy<T>(key: string, fn: () => Promise<T>): Promise<T | undefined> {
  if (state.busyKeys.has(key)) return undefined;
  state.busyKeys.add(key);
  render();
  try {
    return await fn();
  } finally {
    state.busyKeys.delete(key);
    render();
  }
}

function busyBtn(
  key: string,
  label: string | Node,
  fn: () => Promise<unknown> | unknown,
  cls = "btn",
  disabled = false,
): HTMLElement {
  const busy = isBusy(key);
  return h(
    "button",
    {
      class: `${cls}${busy ? " busy" : ""}`,
      disabled: disabled || busy,
      "aria-busy": busy ? "true" : "false",
      onclick: () => void withBusy(key, async () => fn()),
    },
    busy ? h("span", { class: "spinner", "aria-hidden": "true" }) : null,
    busy ? (typeof label === "string" ? `${label}…` : null) : label,
  );
}

/* 长任务进度条（传文件/取文件/导出相册/暂存补发）：底部常驻，完了自动消失。 */
function setProgress(label: string, done: number, total: number): void {
  state.progress = { label, done, total };
  updateProgressBar();
}
function clearProgress(): void {
  state.progress = null;
  updateProgressBar();
}
function updateProgressBar(): void {
  document.querySelector(".progress-bar")?.remove();
  const p = state.progress;
  if (!p) return;
  document.body.append(
    h(
      "div",
      { class: "progress-bar", role: "status" },
      h("span", {}, progressLabel(p.label, p.done, p.total)),
      h(
        "div",
        { class: "progress-track" },
        h("div", { style: `width:${progressPercent(p.done, p.total)}%` }),
      ),
    ),
  );
}

/** 发送回执：已收到/已打开/不在线暂存/没送到，留在发送框下方可回看。 */
function addReceipt(status: ReceiptStatus, label: string): void {
  state.sendReceipts = [
    { text: receiptText(status, label), status, at: Date.now() },
    ...state.sendReceipts,
  ].slice(0, 6);
}

function persist(): void {
  saveSettings(state.settings);
}

function dispatch(event: ConnEvent): void {
  state.conn = connReducer(state.conn, event);
  updateDeviceCard();
}

const adb = (): string | null => state.tools?.adb ?? null;
const scrcpy = (): string | null => state.tools?.scrcpy ?? null;
const serial = (): string | null => state.device?.serial ?? null;
/** 当前选中设备是否在投屏（多设备各自独立；双通道任一命中都算）。 */
const isMirroring = (): boolean =>
  state.device !== null &&
  mirroringSerialFor(state.device, state.mirroringSerials) !== null;

/**
 * 某台在线设备对应的已配对记录（伴侣通道 host/token）。
 * 多设备时绝不拿别台的 token 冒充：先按 serial、再按 host 对，
 * 只有全场仅一台已配对时才用它兜底（USB serial 与 host 对不上的情形）。
 */
const pairedForDevice = (device: DeviceInfo | null): PairedDevice | null => {
  if (!device) return null;
  const host = deviceSerials(device).map(hostOfSerial).find(Boolean) ?? "";
  const paired = state.settings.pairedDevices;
  return (
    paired.find((d) => d.serial && deviceMatchesSerial(device, d.serial)) ??
    (host ? paired.find((d) => d.host && d.host === host) : undefined) ??
    (paired.filter((d) => d.token).length === 1
      ? paired.find((d) => d.token)
      : undefined) ??
    null
  );
};

/** 当前选中设备对应的已配对记录；投屏没连时退到同步单通道那台
 * （真机实测：同步已配对在线、投屏未配对时，发送文字被误判暂存）。 */
const pairedForActive = (): PairedDevice | null =>
  pairedForDevice(state.device) ??
  pickSyncPairedDevice(
    state.settings.pairedDevices,
    state.discovered.map((p) => p.host),
  );

async function runAdb(args: string[], timeoutMs = 30_000) {
  const program = adb();
  if (!program) throw new Error("没找到 adb，请先在「工具路径」里指定或重新安装 TwinLink");
  return bridge.runCommand(program, args, timeoutMs);
}

/* ================= 启动 ================= */

export async function startApp(root: HTMLElement): Promise<void> {
  root.append(
    h(
      "header",
      { class: "app-head" },
      h("h1", {}, "TwinLink", h("span", { class: "sub" }, "双生")),
      h("p", { id: "current-device-line" }, "当前设备：未连接"),
    ),
    h(
      "nav",
      { class: "tabs", id: "tabs" },
      ...TABS.map(({ id: tab, label }) =>
        h(
          "button",
          {
            "data-tab": tab,
            class: tab === activeTab ? "active" : "",
            onclick: () => switchTab(tab),
          },
          h("span", {}, label),
        ),
      ),
    ),
    // 双通道常驻条在导航下方（与 Mac 顺序一致）：投屏/同步状态点+当前设备，
    // 缺哪个点哪个补；断开/重新连接一键。
    h("div", { class: "status-bar", id: "status-bar" }, "未连接"),
    h("main", { class: "scroll", id: "tab-content" }),
  );

  await refreshTools();
  await regenerateQr();
  // 首次打开：落连接页 + 三步引导弹窗，并自动扫描附近手机（不用先点按钮）。
  if (!state.settings.onboarded) {
    state.onboardStep = 0;
    if (!hashTab()) activeTab = "connect";
    document.querySelectorAll("#tabs button").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-tab") === activeTab);
    });
  }
  render();
  if (activeTab === "connect" && state.connectMethod === "native-qr") void startConnection("qr");
  void refreshProxy();
  void refreshUserProxy();
  void initCompanion(); // 内含自动扫描 discover()
  void loadCompanionApk(); // 随包 APK 信息（连接页手机 App 卡片）
  void autoReconnect();
  scheduleReconnect(); // 启动未连接也周期重试（退避循环，不放弃）
  void pollDevice();
  setInterval(() => void pollDevice(), 3000);
  setInterval(() => void pollCompanion(), 3000);
  // 同步通道状态自动刷新：周期重扫附近广播，手机离开/回来状态自己变。
  setInterval(() => void discover({ silent: true }), 15000);
  setInterval(() => void watchDesktopClipboard(), 2000);
  setupKeyboardAndPaste();
  setupMirrorWindowActions();
  void setupDragDrop();
  log("TwinLink 双生已启动。");
}

async function refreshTools(): Promise<void> {
  state.tools = await bridge.toolStatus(state.settings.adbPath, state.settings.scrcpyPath);
  if (!state.tools.adb) log("没找到 adb：随包工具缺失且 PATH 里也没有，可在设置页指定路径。");
  if (!state.tools.scrcpy) log("没找到 scrcpy：投屏不可用，可在设置页指定路径。");
}

function switchTab(tab: Tab): void {
  activeTab = tab;
  try {
    history.replaceState(null, "", `#${tab}`);
  } catch {
    /* 忽略 */
  }
  document.querySelectorAll("#tabs button").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-tab") === tab);
  });
  render();
  // 每页独立滚动：切过去从顶部开始，不保留上一页/该页之前的滚动进度。
  const content = $("tab-content");
  if (content) content.scrollTop = 0;
  if (tab === "connect") {
    void discover();
    // 进入/跳转到扫码区自动刷新新码，不等旧码过期才换。
    // 缺哪条只展开哪种码：缺同步刷同步码，缺投屏起原生扫码等待。
    if (!syncChannelOn() && (state.device || state.connectMethod === "app-qr" ||
        (state.connectMethod === "code" && state.codeSegment === "sync")))
      void refreshPairingQr();
    else if (!state.device && state.connectMethod === "native-qr")
      void startConnection("qr");
  }
  if (tab === "settings") {
    void refreshProxy();
    if (!state.userProxyLoaded) void refreshUserProxy();
  }
  // 应用/文件折叠默认收起，点开才加载（见 mirrorTab/sendTab 折叠 ontoggle）。
}

/** 缺哪条通道点哪个补：直达连接页对应方式（投屏→原生扫码，同步→App 扫码），
 * 并滚动到二维码处高亮一下，不用自己往下找。 */
function fixChannel(channel: "mirror" | "sync"): void {
  switchTab("connect");
  selectConnectMethod(channel === "mirror" ? "native-qr" : "app-qr");
  const jump = () => {
    const target = $(channel === "sync" ? "app-qr-box" : "method-panel") ?? $("method-panel");
    if (!target) return;
    target.scrollIntoView({ behavior: "smooth", block: "center" });
    target.classList.add("qr-flash");
    setTimeout(() => target.classList.remove("qr-flash"), 1800);
  };
  requestAnimationFrame(jump);
  // 配对二维码异步刷新会重渲染并冲掉滚动位置，稍后再落一次点
  setTimeout(jump, 700);
}

function render(): void {
  const content = $("tab-content");
  if (!content) return;
  // 同页重渲染（轮询刷新）保持当前位置不跳；切 tab 时由 switchTab 回到顶部。
  const keepScrollTop = content.scrollTop;
  clear(content);
  if (activeTab === "connect") content.append(...connectTab());
  else if (activeTab === "mirror") content.append(...mirrorTab());
  else if (activeTab === "send") content.append(...sendTab());
  else if (activeTab === "sync") content.append(...syncTab());
  else content.append(...settingsTab());
  content.scrollTop = keepScrollTop;
  updateOnboardingModal();
  updateMirrorBar();
  updateProgressBar();
  updateStatusBar();
}

/* ================= 设备轮询与连接 ================= */

let reconnectTimer: ReturnType<typeof setTimeout> | null = null;

/** 双通道常驻条：投屏/同步两颗状态胶囊（已连接/未连接，首次注脚见连接页）
 * + 未连时右侧「重新连接」。断开不在状态条常驻，进设备行次级钮确认。
 * 缺哪条点哪颗补；两条都通时点投屏去投屏页、点同步去同步页。 */
function updateStatusBar(): void {
  const line = $("current-device-line");
  if (line) {
    const name = state.device
      ? deviceDisplayName(state.device)
      : (pairedForActive()?.name ?? "未连接");
    line.textContent = `当前设备：${name}`;
  }
  const bar = $("status-bar");
  if (!bar) return;
  const d = state.device;
  const mirrorOn = Boolean(d);
  const syncOn = syncChannelOn();
  const syncPaired = state.settings.pairedDevices.some((x) => x.token);
  const syncAuthFailed = !syncOn && state.syncAuthFailedHosts.size > 0;
  const mirrorDetail = d
    ? "已连接"
    : state.conn.status === "unauthorized"
      ? "待授权"
      : "未连接";
  const syncDetail = syncOn
    ? "已连接"
    : syncAuthFailed
      ? "配对失效"
      : syncPaired
        ? "未连接"
        : "未配对";
  const chanBtn = (
    label: string,
    on: boolean,
    detail: string,
    fixTitle: string | null,
    channel: "mirror" | "sync",
  ) =>
    h(
      "button",
      {
        class: `chan-btn${on ? " on" : ""}`,
        title: on
          ? `${label}已连接，点开${label}页`
          : `${label}还没通，点${fixTitle ?? "补齐"}`,
        onclick: () => (on ? switchTab(channel) : fixChannel(channel)),
      },
      h("span", { class: `chan-dot${on ? " on" : ""}` }),
      h("span", { class: "chan-text" }, `${label} ${detail}`),
      fixTitle ? h("span", { class: "chan-fix" }, fixTitle) : null,
      h("span", { class: "chan-chevron", "aria-hidden": "true" }, icon("chevron-right", 13)),
    );
  clear(bar);
  bar.className = "status-bar";
  bar.append(
    h(
      "div",
      { class: "status-row" },
      chanBtn("投屏", mirrorOn, mirrorDetail, mirrorOn ? null : "补投屏", "mirror"),
      chanBtn(
        "同步",
        syncOn,
        syncDetail,
        syncOn ? null : syncAuthFailed ? "重新扫码" : syncPaired ? "重新连接" : "补同步",
        "sync",
      ),
      // 状态条只报状态+补法：断开收进设备行次级钮（确认后执行），红色不常驻。
      d
        ? null
        : h(
            "button",
            {
              class: "btn small primary status-action",
              onclick: () => void reconnectNow(),
            },
            "重新连接",
          ),
    ),
  );
  // Mac 同款第二行提示：配对失效 / 重连进度 / 补同步，整行可点直达二维码。
  if (state.pairingExpiredHint && !d) {
    bar.append(
      h(
        "button",
        {
          class: "status-hint warn",
          title: "点这里直达手机原生扫码二维码，重新配对一次之后免扫",
          onclick: () => fixChannel("mirror"),
        },
        PAIRING_EXPIRED_HINT,
        h("span", { class: "status-hint-arrow" }, icon("chevron-right", 14)),
      ),
    );
  } else if (!d && state.reconnectAttempt > 0) {
    bar.append(
      h(
        "p",
        { class: "status-note" },
        `已断线，正在自动重新连接（第 ${state.reconnectAttempt} 次）…`,
      ),
    );
  }
  if (!syncOn && !syncPaired) {
    bar.append(
      h(
        "button",
        {
          class: "status-hint",
          title: "需手机 App 扫码连接：点这里跳到连接页「App 扫码」二维码",
          onclick: () => fixChannel("sync"),
        },
        "同步还没连上：需手机 App 扫码连接，点这里去扫码",
        h("span", { class: "status-hint-arrow" }, icon("chevron-right", 14)),
      ),
    );
  }
}

/**
 * 断开一台（默认当前台）：停它的投屏、断它的无线连接、暂停它的同步；
 * 配对记录保留，点重新连接即可恢复。断单台不影响其他台。
 */
async function disconnectDevice(deviceSerial?: string): Promise<void> {
  const target =
    state.devices.find((d) => deviceSerial && deviceMatchesSerial(d, deviceSerial)) ??
    state.device;
  const targetSerial = target?.serial ?? deviceSerial ?? "";
  if (!targetSerial && !target) {
    toast("还没连上手机，没有可断开的连接");
    return;
  }
  const name = target ? deviceDisplayName(target) : targetSerial;
  // 双通道（mDNS + IP:port）一起断：只断一条，另一条下一轮轮询又把手机带回来。
  const channels = target ? deviceSerials(target) : [targetSerial];
  for (const channel of channels) state.manuallyDisconnected.add(channel);
  const paired = pairedForDevice(target);
  if (paired?.host) state.syncPausedHosts.add(paired.host);
  for (const channel of channels) {
    if (state.mirroringSerials.has(channel)) {
      await stopMirrorChannel(channel).catch(() => undefined);
      state.mirroringSerials.delete(channel);
      cleanupEmbedded(channel);
    }
  }
  if (channels.includes(state.recordingSerial)) {
    state.recording = false;
    state.recordingSerial = "";
  }
  for (const channel of channels) {
    if (hostOfSerial(channel)) {
      await runAdb(["disconnect", channel], 10_000).catch(() => undefined);
    }
  }
  if (state.device && channels.some((c) => deviceMatchesSerial(state.device!, c))) {
    state.reconnectAttempt = 0;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    dispatch({ type: "DISCONNECTED" });
  }
  log(`已断开 ${name}（配对记录保留，点重新连接可恢复；其他设备不受影响）。`);
  toast(`已断开 ${name}，点「重新连接」可恢复`);
  updateMirrorBar();
  await pollDevice();
  render();
}

/** 一键重新连接：清手动断开标记，自动重连 + 重新扫描 + 轮询确认。 */
async function reconnectNow(): Promise<void> {
  state.manuallyDisconnected.clear();
  state.syncPausedHosts.clear();
  state.reconnectAttempt = 0;
  attemptedConnects.clear();
  toast("正在重新连接…");
  await autoReconnect();
  await discover({ silent: true });
  await pollDevice();
  if (state.device) toastOk(`已重新连上 ${deviceDisplayName(state.device)}`);
  else
    toastErr(
      "还没连上。下一步：确认手机与电脑同一 Wi-Fi、手机 TwinLink 开着，或在连接页换一种方式",
    );
  render();
}

/** 自动重连排程：启动未连接/断线都周期重试，5/10/20/30/60/120 秒退避
 * 循环不放弃；手动断开抑制；无历史（没连过没配过）不乱连。 */
function scheduleReconnect(): void {
  if (reconnectTimer || state.device) return;
  if (state.settings.lastSerial && state.manuallyDisconnected.has(state.settings.lastSerial))
    return; // 用户手动断开的，不自作主张重连
  if (!state.settings.lastSerial && state.settings.pairedDevices.length === 0) return;
  state.reconnectAttempt += 1;
  updateStatusBar();
  const delay = reconnectDelayMs(state.reconnectAttempt);
  log(`还没连上，${Math.round(delay / 1000)} 秒后自动重连（第 ${state.reconnectAttempt} 轮）…`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (state.device) return;
    void autoReconnect().then(() => pollDevice());
    // autoReconnect 内部的 mDNS 循环自带 2 分钟窗口；这里再排下一轮兜底。
    setTimeout(() => {
      if (!state.device) scheduleReconnect();
    }, delay + 15_000);
  }, delay);
}

async function pollDevice(): Promise<void> {
  if (!adb()) return;
  pollTick += 1;
  const wantDetail = pollTick % 5 === 1;
  try {
    const startedAt = performance.now();
    const { stdout } = await runAdb(adbDevicesArgs(), 10_000);
    state.latencyMs = performance.now() - startedAt;
    const parsed = parseDevices(stdout).filter(
      (d) => d.state === "device" && !state.manuallyDisconnected.has(d.serial),
    );
    const unauthorized = parseDevices(stdout).some((d) => d.state === "unauthorized");
    // 上一轮合并行的电量/存储按全部通道回填：双通道两行都带上同一份，
    // 弱信号（型号+电量）去重才不会一轮合并、一轮又拆开闪烁。
    const prevBySerial = new Map<string, DeviceInfo>();
    for (const d of state.devices)
      for (const channel of deviceSerials(d)) prevBySerial.set(channel, d);
    const rows = parsed.map((d) => {
      const prev = prevBySerial.get(d.serial);
      return {
        serial: d.serial,
        model: d.model || prev?.model || "",
        connType: isWirelessSerial(d.serial) ? "Wi-Fi" : "USB",
        battery: prev?.battery ?? null,
        storageUsedGB: prev?.storageUsedGB ?? null,
        storageTotalGB: prev?.storageTotalGB ?? null,
      } as DeviceInfo;
    });
    // 同时有 mDNS 行和 IP 行才查 mDNS 服务表，把中段标识强绑定到 IP host；
    // 查不到也不怕，mergeDeviceRows 还有型号+电量弱信号兜底。
    let mdnsServices: ReturnType<typeof parseMdnsServices> = [];
    if (
      rows.some((d) => mdnsIdentity(d.serial)) &&
      rows.some((d) => hostOfSerial(d.serial))
    ) {
      try {
        mdnsServices = parseMdnsServices(
          (await runAdb(adbMdnsArgs(), 10_000)).stdout,
        );
      } catch {
        /* 服务表查不到就靠弱信号去重，不打扰主流程 */
      }
    }
    // 首轮电量未知时弱信号判不了双通道同机：先给候选行补查电量再合并，
    // 免得同一台手机首屏闪现两行（mDNS 服务表为空时尤其明显）。
    for (const serial of batteryDedupeCandidates(rows)) {
      try {
        const battery = parseBatteryLevel(
          (await runAdb(batteryArgs(serial), 10_000)).stdout,
        );
        const row = rows.find((d) => d.serial === serial);
        if (row && battery !== null) row.battery = battery;
      } catch {
        /* 补查失败就靠下一轮电量回填去重，不打扰主流程 */
      }
    }
    // 先去重合并再截上限：双通道的同一台不占两个名额。
    const merged = mergeDeviceRows(rows, { mdnsServices });
    if (merged.length > MAX_DEVICES) {
      log(`检测到 ${merged.length} 台设备，TwinLink 最多同时管理 ${MAX_DEVICES} 台，其余先忽略。`);
    }
    state.devices = merged.slice(0, MAX_DEVICES);
    const active = pickActiveDevice(state.devices, state.settings.activeSerial);
    const wasSerial = state.device?.serial ?? null;
    // 上一轮的当前设备与这轮 active 是否同一台（双通道任一命中，
    // 优先 serial 切换不算换机，不弹「已连接」）。
    const wasSameDevice = Boolean(
      active && wasSerial && deviceMatchesSerial(active, wasSerial),
    );
    state.device = active;
    // 断单台不影响其他：只收回离线那台的投屏标记，其余照常。
    const onlineSerials = new Set(state.devices.flatMap((d) => deviceSerials(d)));
    for (const ms of [...state.mirroringSerials]) {
      if (!onlineSerials.has(ms)) state.mirroringSerials.delete(ms);
    }
    if (state.recordingSerial && !onlineSerials.has(state.recordingSerial)) {
      state.recording = false;
      state.recordingSerial = "";
    }
    if (
      wasSerial &&
      active &&
      !wasSameDevice &&
      !onlineSerials.has(wasSerial) &&
      !state.manuallyDisconnected.has(wasSerial)
    ) {
      log("当前设备已断开，已切换到另一台在线设备，其他设备不受影响。");
      toastErr(`一台手机已断开，已切换到 ${deviceDisplayName(active)}`);
    }
    if (active) {
      if (state.reconnectAttempt > 0) {
        toastOk(`已重新连上 ${active.model || active.serial}`);
        state.reconnectAttempt = 0;
      }
      state.pairingExpiredHint = false;
      state.mdnsConnectFailures = 0;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (state.conn.status !== "connected" || state.conn.serial !== active.serial) {
        dispatch({ type: "CONNECTED", serial: active.serial, model: active.model });
      }
      if (wasSameDevice && state.settings.activeSerial !== active.serial) {
        // 同一台只是优先通道变了：静默把记录切到优先 serial，
        // 配对记录也顺手补上 IP host（不新建第二条）。
        state.settings.activeSerial = active.serial;
        state.settings.lastSerial = active.serial;
        rememberPairedFromAdb(active);
        persist();
      }
      if (!wasSameDevice) {
        flowGen += 1; // 停掉发现/配对循环
        log(`手机已连接（${active.connType}）：${active.model || active.serial}`);
        toastOk(`已连接 ${active.model || active.serial}`);
        state.settings.lastSerial = active.serial;
        state.settings.lastModel = active.model;
        state.settings.activeSerial = active.serial;
        rememberPairedFromAdb(active);
        persist();
        void refreshFiles();
        void flushSendQueue();
        if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
      }
      // 电量/存储全台刷新（上限 4 台），设备列表每台都显示电量。
      if (wantDetail || !wasSameDevice) {
        for (const d of state.devices) void refreshDeviceDetail(d.serial);
      }
      // 扫码配对成功后自动检测伴侣 App：认刚配对那台（host 对上，
      // 或本轮新连上的 active），只查一次，过期作废不乱弹。
      if (state.companionCheckPending) {
        const pending = state.companionCheckPending;
        const target =
          state.devices.find(
            (d) =>
              pending.host &&
              deviceSerials(d).some((c) => hostOfSerial(c) === pending.host),
          ) ?? (!wasSameDevice ? active : null);
        if (target) {
          state.companionCheckPending = null;
          void checkCompanionAfterPairing(target);
        } else if (Date.now() - pending.at > 180_000) {
          state.companionCheckPending = null;
        }
      }
      updateDeviceCard();
    } else {
      if (wasSerial) {
        const manual = state.manuallyDisconnected.has(wasSerial);
        log(manual ? "已按你的操作断开。" : "手机已断开。");
        if (!manual) toastErr("手机已断开，正在自动重新连接…");
        dispatch({ type: "DISCONNECTED" });
        if (!manual) scheduleReconnect();
        if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
      } else if (unauthorized) {
        dispatch({ type: "UNAUTHORIZED" });
      } else {
        scheduleReconnect(); // 启动未连接周期重试兜底（幂等）
      }
      updateDeviceCard();
    }
    // 同步投屏真实状态：原生 scrcpy 进程 + 一体窗嵌入会话，
    // 窗口被手动关掉时收回状态。刚启动的嵌入会话握手未完，
    // 30 秒内先保留，避免轮询误清。
    if (state.mirroringSerials.size > 0) {
      const [nativeRunning, embeddedRunning] = await Promise.all([
        bridge.scrcpyRunningSerials(),
        bridge.embeddedRunningSerials().catch(() => [...state.embeddedSerials]),
      ]);
      const running = [...new Set([...nativeRunning, ...embeddedRunning])];
      for (const [startingSerial, startedAt] of embeddedStarting) {
        if (Date.now() - startedAt < 30_000 && !running.includes(startingSerial)) {
          running.push(startingSerial);
        } else if (Date.now() - startedAt >= 30_000) {
          embeddedStarting.delete(startingSerial);
        }
      }
      const before = state.mirroringSerials.size;
      state.mirroringSerials = new Set(running);
      for (const embeddedSerial of [...state.embeddedSerials]) {
        if (!running.includes(embeddedSerial)) cleanupEmbedded(embeddedSerial);
      }
      if (state.recording && !running.includes(state.recordingSerial)) {
        state.recording = false;
        state.recordingSerial = "";
      }
      if (state.mirroringSerials.size !== before) {
        log("投屏窗口已关闭。");
        if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
        updateMirrorBar();
      }
    }
    updateStatusBar();
  } catch (err) {
    log(`设备检测失败：${humanizeError(err)}`);
  }
}

/** adb 连上的设备记入已配对列表（上限 4），供自动重连与多设备切换。 */
function rememberPairedFromAdb(device: DeviceInfo): void {
  const host = deviceSerials(device).map(hostOfSerial).find(Boolean) ?? "";
  // 已有记录（可能还是 mDNS serial 那条）复用它的 id 合并更新，
  // 不然 mDNS 记录与 IP 记录无共同身份、会存成两条。
  const existing = pairedForDevice(device);
  const result = upsertPairedDevice(state.settings.pairedDevices, {
    id: existing?.id ?? device.serial,
    name: device.model || "Android 手机",
    serial: device.serial,
    host,
    port: 49322,
    token: "",
    lastSeen: Date.now(),
  });
  if (!result.rejected) state.settings.pairedDevices = result.devices;
}

async function refreshDeviceDetail(deviceSerial: string): Promise<void> {
  try {
    const [battery, df] = await Promise.all([
      runAdb(batteryArgs(deviceSerial), 10_000),
      runAdb(dfArgs(deviceSerial), 10_000),
    ]);
    const target = state.devices.find((d) => deviceMatchesSerial(d, deviceSerial));
    if (!target) return;
    target.battery = parseBatteryLevel(battery.stdout);
    const storage = parseDf(df.stdout);
    if (storage) {
      target.storageUsedGB = storage.usedGB;
      target.storageTotalGB = storage.totalGB;
    }
    updateDeviceCard();
    updateDeviceListTop();
    updateStatusBar();
  } catch {
    /* 详情失败不打扰主流程 */
  }
}

/** 各地址上次 connect 尝试时刻（冷却用，失败后冷却过可重试）。 */
const attemptedConnects = new Map<string, number>();
let autoReconnectInFlight = false;
let pairingExpiredToasted = false;

/** 记录一次 mDNS 当前地址 connect 失败，够次数判定配对失效出提示。 */
function noteMdnsConnectFailure(failureText = ""): void {
  state.mdnsConnectFailures += 1;
  if (pairingExpiredSuspected(true, state.mdnsConnectFailures, failureText)) {
    state.pairingExpiredHint = true;
    // 只记一次：以前每轮重连都刷一行，200 条记录全被它占满。
    if (!pairingExpiredToasted) log(PAIRING_EXPIRED_HINT);
    if (!pairingExpiredToasted) {
      pairingExpiredToasted = true;
      toastErr(PAIRING_EXPIRED_HINT);
    }
    updateStatusBar();
    if (activeTab === "connect") render();
  }
}

function noteConnectSuccess(address: string): void {
  state.mdnsConnectFailures = 0;
  state.pairingExpiredHint = false;
  pairingExpiredToasted = false;
  state.settings.lastSerial = address;
  persist();
}

async function autoReconnect(): Promise<void> {
  if (!adb() || state.device || autoReconnectInFlight) return;
  const history = [
    state.settings.lastSerial,
    ...state.settings.pairedDevices.map((d) => d.serial),
  ].filter(Boolean);
  if (history.length === 0) return; // 无历史不乱连陌生手机
  autoReconnectInFlight = true;
  try {
    // mDNS 当前广播地址优先（无线调试端口轮换，旧端口多半失效），
    // 历史 serial 兜底；失败进冷却，冷却过后周期重试还能再试。
    let mdnsAddresses: string[] = [];
    try {
      mdnsAddresses = parseMdnsServices(
        (await runAdb(adbMdnsArgs(), 10_000)).stdout,
      )
        .filter((svc) => svc.type.includes("connect"))
        .map((svc) => svc.address);
    } catch {
      /* mDNS 查不到就只试历史地址 */
    }
    const candidates = reconnectCandidates(
      mdnsAddresses,
      history,
      state.manuallyDisconnected,
    ).filter(
      (addr) => !connectAttemptOnCooldown(attemptedConnects.get(addr), Date.now()),
    );
    for (const candidate of candidates) {
      attemptedConnects.set(candidate, Date.now());
      let failureText = "";
      try {
        const { stdout, stderr } = await runAdb(adbConnectArgs(candidate), 15_000);
        failureText = stdout + stderr;
        log(`自动重连 ${candidate}：${stdout.trim()}`);
        if (connectSucceeded(stdout)) {
          noteConnectSuccess(candidate);
          return;
        }
      } catch (err) {
        failureText = humanizeError(err);
        log(`自动重连 ${candidate} 失败：${failureText}`);
      }
      if (mdnsAddresses.includes(candidate)) noteMdnsConnectFailure(failureText);
    }
    if (!state.device) scheduleReconnect();
  } finally {
    autoReconnectInFlight = false;
  }
}

/** Wi-Fi 自动发现 / 扫码配对共用的 mDNS 轮询循环。 */
async function mdnsLoop(gen: number, mode: ConnMode): Promise<void> {
  let deadline = Date.now() + 120_000;
  const hardDeadline = Date.now() + 600_000;
  let paired = mode !== "qr";
  while (gen === flowGen && Date.now() < hardDeadline && !state.device) {
    if (mode === "qr" && !paired && Date.now() >= deadline) {
      // 二维码过期自动刷新续等，老板晚扫也不会配对落空（2026-12-31 实测坑）
      await regenerateQr();
      deadline = Date.now() + 120_000;
      log("二维码已自动刷新，继续等手机扫码…");
      render();
    } else if (Date.now() >= deadline && mode !== "qr") {
      break;
    }
    try {
      const { stdout } = await runAdb(adbMdnsArgs(), 10_000);
      const services = parseMdnsServices(stdout);
      if (!paired) {
        const pairing =
          services.find(
            (s) => s.type.includes("pairing") && s.name === state.qr.service,
          ) ?? services.find((s) => s.type.includes("pairing"));
        if (pairing) {
          dispatch({ type: "PAIRING" });
          log(`发现配对服务 ${pairing.address}，正在配对…`);
          const { stdout: pairOut, stderr } = await runAdb(
            adbPairArgs(pairing.address, state.qr.code),
            20_000,
          );
          if (pairSucceeded(pairOut)) {
            paired = true;
            state.mdnsConnectFailures = 0;
            state.pairingExpiredHint = false;
            pairingExpiredToasted = false;
            attemptedConnects.clear();
            state.companionCheckPending = {
              host: hostOfSerial(pairing.address),
              at: Date.now(),
            };
            log("配对成功，正在连接…");
            dispatch({ type: "CONNECTING" });
          } else {
            dispatch({
              type: "FAIL",
              message: `配对失败：${humanizeError(pairOut + stderr)}。${connectFailureHint("native-qr")}`,
            });
            log(`配对失败：${humanizeError(pairOut + stderr)}`);
            return;
          }
        }
      } else {
        // 逐个试全部 connect 服务：旧端口广播常排在前面，只试第一个会永远连不上
        for (const connectSvc of services.filter((s) => s.type.includes("connect"))) {
        if (
          !connectAttemptOnCooldown(
            attemptedConnects.get(connectSvc.address),
            Date.now(),
          )
        ) {
          dispatch({ type: "CONNECTING" });
          attemptedConnects.set(connectSvc.address, Date.now());
          const { stdout: connOut } = await runAdb(adbConnectArgs(connectSvc.address), 15_000);
          log(`连接 ${connectSvc.address}：${connOut.trim()}`);
          if (connectSucceeded(connOut)) {
            noteConnectSuccess(connectSvc.address);
            await pollDevice();
            return;
          }
          // 扫码配对刚成功后的连接失败不算配对失效（凭据是新的）；
          // 自动发现模式连不上当前地址才累计判定。
          if (mode !== "qr") noteMdnsConnectFailure(connOut);
        }
        if (state.device) break;
        }
      }
    } catch (err) {
      log(`发现手机时出错：${humanizeError(err)}`);
    }
    await sleep(2000);
  }
  if (gen === flowGen && !state.device && state.conn.status !== "error") {
    dispatch({
      type: "FAIL",
      message:
        mode === "qr"
          ? "两分钟没等到扫码。确认手机与电脑同一 Wi-Fi、无线调试已开，再刷新二维码重试。"
          : state.pairingExpiredHint
            ? PAIRING_EXPIRED_HINT
            : "没发现手机。确认手机已开无线调试且与电脑同一 Wi-Fi，或改用扫码配对。",
    });
    render();
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function startConnection(mode: ConnMode): Promise<void> {
  state.connMode = mode;
  flowGen += 1;
  const gen = flowGen;
  dispatch({ type: "START", mode });
  if (mode === "qr") await regenerateQr();
  render();
  if (mode === "wifi" || mode === "qr") {
    void mdnsLoop(gen, mode);
  } else if (mode === "usb") {
    log("USB 模式：用数据线连上手机，手机上点「允许 USB 调试」后会自动连上。");
    void pollDevice();
  }
  // code 模式等用户填地址与配对码后点按钮
}

async function regenerateQr(): Promise<void> {
  state.qr = generatePairingCredentials();
  try {
    state.qrImage = await QRCode.toDataURL(state.qr.payload, { width: 380, margin: 1 });
  } catch {
    state.qrImage = "";
  }
}

async function manualPair(): Promise<void> {
  const pairErr = validateHostPort(state.pairAddress);
  if (pairErr) return toast(`配对地址：${pairErr}`);
  if (!state.pairCode.trim()) return toast("先填手机上显示的配对码");
  dispatch({ type: "START", mode: "code" });
  dispatch({ type: "PAIRING" });
  try {
    const { stdout, stderr } = await runAdb(
      adbPairArgs(state.pairAddress, state.pairCode),
      20_000,
    );
    if (!pairSucceeded(stdout)) {
      dispatch({ type: "FAIL", message: `配对失败：${humanizeError(stdout + stderr)}。${connectFailureHint("code")}` });
      render();
      return;
    }
    log("配对成功。");
    const connectAddress = state.connectAddress.trim();
    state.companionCheckPending = {
      host: hostOfSerial(connectAddress || state.pairAddress),
      at: Date.now(),
    };
    if (connectAddress) {
      const connErr = validateHostPort(connectAddress);
      if (connErr) return toast(`连接地址：${connErr}`);
      dispatch({ type: "CONNECTING" });
      const { stdout: connOut } = await runAdb(adbConnectArgs(connectAddress), 15_000);
      log(`连接 ${connectAddress}：${connOut.trim()}`);
    } else {
      // 没填连接地址就靠 mDNS 自动发现连接服务
      dispatch({ type: "CONNECTING" });
      flowGen += 1;
      void mdnsLoop(flowGen, "wifi");
    }
    await pollDevice();
    render();
  } catch (err) {
    dispatch({ type: "FAIL", message: humanizeError(err) });
    render();
  }
}

/* ================= 设备页 ================= */


/**
 * 同步通道是否算通（按台）：该台已配对、没被手动暂停，且刚发现到广播；
 * 当前台另认最近收到过手机事件。没选当前台时，任一已配对台广播在即算通。
 */
function syncChannelOn(device: DeviceInfo | null = state.device): boolean {
  const candidates = device
    ? [pairedForDevice(device)].filter((d): d is PairedDevice => Boolean(d))
    : state.settings.pairedDevices;
  for (const paired of candidates) {
    if (!paired.token) continue;
    if (paired.host && state.syncAuthFailedHosts.has(paired.host)) continue;
    if (paired.host && state.syncPausedHosts.has(paired.host)) continue;
    if (paired.host && state.discovered.some((p) => p.host === paired.host)) return true;
    if (device && Date.now() - state.syncSeenAt < 120_000) return true;
  }
  return false;
}


/* ===== Mac 像素标准共享件（docs/mac-ui-standard.md）=====
   卡头（图标+标题+副题）、ActionRow、设备行右侧两列 74×28 网格、
   页面小节头。Win/网页共用同一形态，与 Mac Card/ActionRow 对齐。 */
function cardHead(iconName: IconName, title: string, subtitle?: string, right?: HTMLElement | null): HTMLElement {
  return h(
    "div",
    { class: "card-head" },
    h("span", { class: "card-head-icon", "aria-hidden": "true" }, icon(iconName, 17)),
    h(
      "div",
      { class: "grow" },
      h("h2", { class: "card-title" }, title),
      subtitle ? h("p", { class: "card-subtitle" }, subtitle) : null,
    ),
    right ?? null,
  );
}

function actionRow(
  iconName: IconName,
  tone: string,
  title: string,
  subtitle: string,
  btn: HTMLElement,
): HTMLElement {
  return h(
    "div",
    { class: "action-row" },
    h("span", { class: `action-icon tone-${tone}`, "aria-hidden": "true" }, icon(iconName, 17)),
    h(
      "div",
      { class: "grow" },
      h("div", { class: "action-title" }, title),
      h("div", { class: "action-subtitle" }, subtitle),
    ),
    btn,
  );
}

/** 设备行按钮区（第七批撑满）：占满设备行剩余宽度，两列等分；
 *  单按钮（连接主按钮）跨满整行，双按钮等分撑满，不再定宽 74 留空位。 */
function deviceBtnGrid(rows: (HTMLElement | null)[][]): HTMLElement {
  return h(
    "div",
    { class: "device-btn-grid" },
    ...rows.flatMap((row) => {
      const cells = row.filter((c): c is HTMLElement => c !== null);
      if (cells.length === 1) cells[0]!.classList.add("span2");
      return cells;
    }),
  );
}

const gridBtn = (
  label: string,
  cls: string,
  onclick: () => void,
  disabled = false,
): HTMLElement =>
  h("button", { class: `btn small grid-btn ${cls}`, disabled, onclick }, label);

const spanBtn = (label: string, cls: string, onclick: () => void): HTMLElement =>
  h("button", { class: `btn small grid-btn span2 ${cls}`, onclick }, label);

/** Mac 设备行左部：34 图标块 + 名（当前/投屏中徽标）+ 通道圆点与电量。 */
function deviceRowLeft(
  name: string,
  opts: { current?: boolean; mirroring?: boolean; mirrorOn: boolean; syncOn: boolean; battery: number | null },
): HTMLElement {
  const dot = (label: string, on: boolean) =>
    h(
      "span",
      { class: "chan-dot-item" },
      h("span", { class: `chan-dot${on ? " on" : ""}` }),
      h("span", { class: on ? "on" : "" }, label),
    );
  return h(
    "div",
    { class: "device-left" },
    h("span", { class: `device-icon${opts.mirrorOn || opts.syncOn ? " on" : ""}`, "aria-hidden": "true" }, icon("phone", 17)),
    h(
      "div",
      { class: "grow" },
      h(
        "div",
        { class: "device-name-row" },
        h("span", { class: "device-name" }, name),
        opts.current ? h("span", { class: "badge-current" }, "当前") : null,
        opts.mirroring ? h("span", { class: "badge-mirroring" }, "投屏中") : null,
      ),
      h(
        "div",
        { class: "device-meta" },
        dot("投屏", opts.mirrorOn),
        dot("同步", opts.syncOn),
        h("span", { class: "device-battery" }, opts.battery !== null ? `电量 ${opts.battery}%` : "电量 —"),
      ),
    ),
  );
}

function deviceCardEl(): HTMLElement {
  // 投屏主卡（首屏上半）：设备名+电量与开始/停止投屏主钮同卡。
  // 延迟/存储是设备详情，不进任务界面（诊断里看）。
  const d = state.device;
  const card = h("section", {
    class: `card device-summary${d || state.settings.pairedDevices.length ? " connected" : ""}`,
    id: "device-card",
  });
  const name = d ? deviceDisplayName(d) : (pairedForActive()?.name ?? "未连接");
  card.append(
    h(
      "div",
      { class: "row" },
      h("span", { class: `device-summary-icon${d ? " on" : ""}`, "aria-hidden": "true" }, icon("phone", 17)),
      h("div", { class: "device-summary-name grow" }, name),
      d?.battery !== null && d?.battery !== undefined
        ? h("span", { class: "device-summary-meta" }, `电量 ${d.battery}%`)
        : null,
      state.busy || state.busyKeys.size > 0 ? h("span", { class: "spinner dark", "aria-hidden": "true" }) : null,
      state.devices.length > 1
        ? h("button", { class: "text-link", onclick: () => switchTab("connect") }, "切换设备")
        : null,
    ),
  );
  if (!d && state.conn.status === "unauthorized") {
    card.append(
      h("p", { class: "hint" }, "手机已插上但还没授权：拿起手机，点弹窗里的「允许 USB 调试」就会连上。"),
    );
  }
  card.append(mirrorMainRow());
  if (state.mirroringSerials.size > 1) {
    card.append(
      h("p", { class: "hint" }, `正在投屏 ${state.mirroringSerials.size} 台（上限 ${MAX_DEVICES} 台，多开自动降档）。`),
    );
  }
  return card;
}

function updateDeviceCard(): void {
  const old = $("device-card");
  if (old) old.replaceWith(deviceCardEl());
  const status = $("conn-status");
  if (status) status.textContent = connStatusText(state.conn);
}


/* ================= 连接页：扫描手机大卡 + 宫格五种 ================= */

function selectConnectMethod(id: ConnectMethodId): void {
  state.connectMethod = id;
  render();
  if (id === "native-qr") void startConnection("qr");
  else if (id === "usb") void startConnection("usb");
  else if (id === "app-qr" || id === "code") {
    // 进入 App 扫码/同步码区自动刷新新码（不等过期）：跳过来就能直接扫。
    void refreshPairingQr();
  } else if (id === "hotspot") {
    state.hotspotNote = "";
  }
}

function scanDeviceCard(): HTMLElement {
  const entries = mergeScanList({
    discovered: state.discovered,
    adbDevices: state.devices,
    paired: state.settings.pairedDevices,
  });
  const { rows: deviceRows } = deviceListRows();
  const knownSerials = new Set([
    ...state.devices.flatMap((d) => deviceSerials(d)),
    ...state.settings.pairedDevices.map((d) => d.serial).filter(Boolean),
  ]);
  const knownHosts = new Set(
    [
      ...state.devices.flatMap((d) => deviceSerials(d)).map(hostOfSerial),
      ...state.settings.pairedDevices.map((d) => d.host?.toLowerCase()),
    ].filter(Boolean),
  );
  const extraEntries = entries.filter(
    (e) =>
      !e.serials.some((x) => knownSerials.has(x)) &&
      !(e.host && knownHosts.has(e.host.toLowerCase())),
  );
  const card = h(
    "section",
    { class: "card scan-card", id: "device-list-top" },
    h(
      "div",
      { class: "scan-head" },
      h("span", { class: "scan-head-icon", "aria-hidden": "true" }, icon("scan", 18)),
      h(
        "div",
        { class: "grow" },
        h("h2", { class: "scan-title" }, "扫描手机 · 设备列表"),
        h(
          "p",
          { class: "scan-subtitle" },
          "同一 Wi-Fi 自动找到手机，点一行设为当前设备",
        ),
      ),
      busyBtn(
        "scan",
        state.discovering ? h("span", { class: "spinner dark", "aria-hidden": "true" }) : icon("refresh", 13),
        async () => {
          await pollDevice();
          await discover();
        },
        "btn small scan-refresh",
      ),
    ),
  );
  // Mac 顺序：设备行 → 扫描新发现行 → 配对提示 → 发现说明一行 → 手动 IP 折叠。
  // Mac 没有的整段解释（当前设备作用域/上限说明）不再占行。
  if (deviceRows.length === 0 && extraEntries.length === 0) {
    card.append(
      h(
        "div",
        { class: "scan-empty" },
        h("span", { class: "spinner dark", "aria-hidden": "true" }),
        h("span", {}, state.discovering ? "正在附近找手机…" : (state.discoverNote || "附近还没扫到手机")),
      ),
      h(
        "p",
        { class: "hint" },
        "扫不到？依次查：手机和电脑同一个 Wi-Fi、手机 TwinLink 开着、关手机 VPN。还不行就用下面其他方式，或手动输 IP。",
      ),
    );
  } else {
    if (
      state.settings.pairedDevices.every((d) => !d.token) &&
      extraEntries.some((e) => e.syncOn && e.host)
    ) {
      card.append(h("p", { class: "hint hint-accent" }, SYNC_PAIRING_LOST_HINT));
    }
    if (state.pairingExpiredHint && !state.device) {
      card.append(
        h(
          "button",
          { class: "hint-link hint-warn", onclick: () => fixChannel("mirror") },
          PAIRING_EXPIRED_HINT,
          h("span", { class: "status-hint-arrow" }, icon("chevron-right", 14)),
        ),
      );
    }
    card.append(...deviceRows);
    for (const entry of extraEntries) card.append(scanRow(entry));
    if (state.discoverNote) card.append(h("p", { class: "hint" }, state.discoverNote));
  }
  const manual = h("input", {
    class: "field grow",
    placeholder: "手机 IP，如 192.168.1.100",
    value: state.manualHost,
    oninput: (ev: Event) => (state.manualHost = (ev.target as HTMLInputElement).value),
    onkeydown: (ev: Event) => {
      if ((ev as KeyboardEvent).key === "Enter") void connectManual();
    },
  });
  card.append(
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "扫不到？手动输手机 IP"),
      h("p", { class: "hint" }, "在手机 TwinLink 里能看到手机 IP，填进来直接连同步通道。"),
      h(
        "div",
        { class: "row mt8" },
        manual,
        busyBtn("connect-manual", "连接", () => connectManual(), "btn small primary grid-btn", !state.manualHost.trim()),
      ),
    ),
  );
  // 连接错误只在下方方式面板脚注显示一处，扫描卡里不再重复一遍。
  return card;
}

function scanRow(entry: ScanEntry): HTMLElement {
  // 扫描新发现行与设备行同一形态：左名+通道电量，右两列 74×28 网格。
  const isActive = Boolean(
    state.device &&
      entry.serials.some((s) => deviceMatchesSerial(state.device!, s)),
  );
  let buttons: (HTMLElement | null)[][];
  if (state.connectingHost && entry.host && state.connectingHost === entry.host) {
    buttons = [[h("span", { class: "btn small grid-btn span2 waiting" }, "等确认…")]];
  } else if (entry.mirrorOn && entry.serial) {
    buttons = [[
      gridBtn(isActive ? "当前" : "投屏", "", () => {
        if (!isActive) switchDevice(entry.serial);
      }, isActive),
      gridBtn("断开投屏", "", () => void confirmDisconnectDevice(entry.name, entry.serial)),
    ]];
    if (!entry.paired) {
      buttons.push([spanBtn("需手机 App 扫码连接", "", () => fixChannel("sync"))]);
    }
  } else if (entry.syncOn && entry.host) {
    const host = entry.host;
    buttons = [[
      busyBtn(`connect-${host}`, "连接", () =>
        connectDiscovered({ name: entry.name, host, port: entry.port }),
        "btn small primary grid-btn"),
    ]];
  } else {
    buttons = [[
      busyBtn(`reconnect-${entry.key}`, "重新连接", async () => {
        state.settings.lastSerial = entry.serial || state.settings.lastSerial;
        state.reconnectAttempt = 0;
        toast(`正在重新连接 ${entry.name}…`);
        await autoReconnect();
        await pollDevice();
        if (!state.device) toastErr(`还没连上 ${entry.name}。${connectFailureHint("scan")}`);
      }, "btn small grid-btn"),
    ]];
  }
  return h(
    "div",
    { class: `device-row multi${isActive ? " current" : ""}` },
    deviceRowLeft(entry.name, {
      current: isActive,
      mirrorOn: entry.mirrorOn,
      syncOn: entry.syncOn,
      battery: entry.battery,
    }),
    deviceBtnGrid(buttons),
  );
}

/** Mac 连接方式宫格文案（标题/通道胶囊/场景与图标逐字对齐 Mac ConnMode）。 */
const MAC_METHODS: Record<string, { icon: IconName; title: string; channel: string; scene: string }> = {
  "native-qr": { icon: "qr", title: "手机原生扫码", channel: "投屏", scene: "首次无线投屏，手机系统扫电脑" },
  "app-qr": { icon: "scan-qr", title: "App 扫码", channel: "同步", scene: "首次同步配对，手机 App 扫电脑" },
  code: { icon: "code", title: "输入投屏码", channel: "投屏 · 同步备选", scene: "扫不了码时，手输配对码" },
  usb: { icon: "usb", title: "USB 插线", channel: "投屏", scene: "无 Wi-Fi / 救急 / 首次授权" },
  hotspot: { icon: "hotspot", title: "热点直连", channel: "投屏 + 同步", scene: "无路由器、户外、出差时用" },
};

function methodGridCard(ids?: ConnectMethodId[]): HTMLElement {
  const methods = ids ? GRID_METHODS.filter((m) => ids.includes(m.id)) : GRID_METHODS;
  const card = h(
    "section",
    { class: "card method-card" },
    h(
      "div",
      { class: "method-grid" },
      ...methods.map((m) => {
        const mac = MAC_METHODS[m.id] ?? { icon: "connect" as IconName, title: m.title, channel: m.channelLabel, scene: m.scene };
        return h(
          "button",
          {
            class: `method-cell${state.connectMethod === m.id ? " active" : ""}`,
            onclick: () => selectConnectMethod(m.id),
          },
          h(
            "span",
            { class: "method-head" },
            h("span", { class: "method-icon", "aria-hidden": "true" }, icon(mac.icon, 16)),
            h("span", { class: "method-title" }, mac.title),
          ),
          h("span", { class: "method-chan" }, mac.channel),
          h("span", { class: "method-scene" }, mac.scene),
        );
      }),
    ),
  );
  const panel = methodPanel();
  if (panel) card.append(panel);
  return card;
}

function panelTitle(title: string, subtitle: string): HTMLElement {
  return h(
    "div",
    { class: "panel-title" },
    h("h3", {}, title),
    h("p", { class: "hint" }, subtitle),
  );
}

/** Mac 面板底行：左状态文案，右 74×28 定宽钮。 */
function panelFoot(status: string, btn: HTMLElement): HTMLElement {
  return h("div", { class: "panel-foot" }, h("span", { class: "panel-status" }, status), btn);
}

function methodPanel(): HTMLElement | null {
  switch (state.connectMethod) {
    case "native-qr":
      return nativeQrPanel();
    case "app-qr":
      return appQrPanel();
    case "code":
      return codePanel();
    case "usb":
      return usbPanel();
    case "hotspot":
      return hotspotPanel();
    default:
      return null;
  }
}

function nativeQrPanel(): HTMLElement {
  return h(
    "div",
    { class: "method-panel", id: "method-panel" },
    panelTitle("手机原生扫码 · 只管投屏", "手机系统扫电脑的码，连上就能投屏操控"),
    state.pairingExpiredHint && !state.device
      ? h("p", { class: "panel-warn" }, `${PAIRING_EXPIRED_HINT}。无线调试的旧配对凭据失效了（安卓安全机制），扫下面这个码重新配对一次就行。`)
      : null,
    h(
      "div",
      { class: "qr-box" },
      state.qrImage
        ? h("img", { src: state.qrImage, alt: "投屏配对二维码" })
        : h("p", { class: "hint" }, "二维码生成失败，点刷新重试。"),
    ),
    h(
      "p",
      { class: "hint steps" },
      "1. 手机打开「开发者选项 > 无线调试」。\n2. 点「使用二维码配对设备」。\n3. 扫上面的码，配对后自动连接。通知同步是另一条通道，用「App 扫码」补。",
    ),
    panelFoot(
      connStatusText(state.conn),
      busyBtn("qr-refresh", "刷新二维码", async () => {
        await regenerateQr();
        void startConnection("qr");
      }, "btn small primary grid-btn"),
    ),
  );
}

function appQrPanel(): HTMLElement {
  const info = state.pairingQr;
  const remainSec = info ? Math.max(0, Math.round((info.expiresAt - Date.now()) / 1000)) : 0;
  return h(
    "div",
    { class: "method-panel app-qr-panel", id: "method-panel" },
    h(
      "div",
      { class: "card-head" },
      h("span", { class: "card-head-icon green", "aria-hidden": "true" }, icon("scan-qr", 17)),
      h("h2", { class: "card-title" }, "App 扫码 · 只管同步"),
      h("span", { class: "badge-sync" }, "同步"),
      h("span", { class: "grow" }),
      info && remainSec > 0
        ? h("span", { class: "pairing-remain" }, `剩 ${Math.floor(remainSec / 60)}:${String(remainSec % 60).padStart(2, "0")}`)
        : null,
    ),
    h(
      "p",
      { class: "hint" },
      "手机 TwinLink 扫这里的码，通知、剪贴板就同步到这台电脑。投屏是另一条通道，用「手机原生扫码」补，两边互不影响。",
    ),
    info
      ? h(
          "div",
          { class: "qr-box", id: "app-qr-box" },
          state.pairingQrImage
            ? h("img", { src: state.pairingQrImage, alt: "同步配对二维码" })
            : h("p", { class: "hint" }, "二维码生成失败，点刷新重试。"),
          h("div", { class: "pairing-code-sm" }, `配对码 ${info.code}`),
          h(
            "p",
            { class: "hint steps align-left" },
            "1. 手机和电脑连同一个 Wi-Fi。\n2. 手机打开 TwinLink，点扫一扫。\n3. 扫上面的码，配对成功这里会提示。码 5 分钟过期、只能用一次。",
          ),
        )
      : h("p", { class: "hint" }, "正在生成配对二维码…"),
    panelFoot(
      state.pairingQrNote || (info && remainSec <= 0 ? "码已过期，正在换新码…" : ""),
      busyBtn("pairing-qr-refresh", info ? "刷新二维码" : "生成配对二维码", () => refreshPairingQr(), "btn small primary grid-btn span2"),
    ),
  );
}

function codePanel(): HTMLElement {
  const seg = h(
    "div",
    { class: "seg" },
    h(
      "button",
      {
        class: state.codeSegment === "mirror" ? "active" : "",
        onclick: () => {
          state.codeSegment = "mirror";
          render();
        },
      },
      "投屏码",
    ),
    h(
      "button",
      {
        class: state.codeSegment === "sync" ? "active" : "",
        onclick: () => {
          state.codeSegment = "sync";
          void refreshPairingQr(); // 切到同步码段自动刷新新码
          render();
        },
      },
      "同步码",
    ),
  );
  if (state.codeSegment === "sync") {
    const info = state.pairingQr;
    const remainSec = info ? Math.max(0, Math.round((info.expiresAt - Date.now()) / 1000)) : 0;
    return h(
      "div",
      { class: "method-panel" },
      panelTitle("输入投屏码 · 扫不了码时手输", "投屏码管投屏，同步码管通知剪贴板，别填混"),
      seg,
      h(
        "p",
        { class: "hint" },
        "同步码在手机上输：先生成 6 位码，手机 TwinLink 里选「输入配对码」填进去，通知剪贴板就通了。",
      ),
      info
        ? h(
            "div",
            { class: "sync-code-row" },
            h("span", { class: "pairing-code" }, info.code),
            remainSec > 0
              ? h("span", { class: "pairing-remain" }, `剩 ${Math.floor(remainSec / 60)}:${String(remainSec % 60).padStart(2, "0")}`)
              : null,
          )
        : null,
      panelFoot(
        info ? "" : "正在生成同步码…",
        busyBtn("pairing-code-refresh", info ? "刷新同步码" : "生成同步码", () => refreshPairingQr(), "btn small primary grid-btn"),
      ),
    );
  }
  const pairAddr = h("input", {
    class: "field",
    placeholder: "配对地址，如 192.168.1.100:37123",
    value: state.pairAddress,
    oninput: (ev: Event) => (state.pairAddress = (ev.target as HTMLInputElement).value),
  });
  const pairCode = h("input", {
    class: "field",
    placeholder: "6 位配对码",
    value: state.pairCode,
    oninput: (ev: Event) => (state.pairCode = (ev.target as HTMLInputElement).value),
  });
  const connAddr = h("input", {
    class: "field",
    placeholder: "连接地址（可不填）",
    value: state.connectAddress,
    oninput: (ev: Event) => (state.connectAddress = (ev.target as HTMLInputElement).value),
  });
  return h(
    "div",
    { class: "method-panel" },
    panelTitle("输入投屏码 · 扫不了码时手输", "投屏码管投屏，同步码管通知剪贴板，别填混"),
    seg,
    h(
      "p",
      { class: "hint" },
      "手机「无线调试 > 使用配对码配对设备」里显示的地址和 6 位配对码，填到下面。",
    ),
    pairAddr,
    pairCode,
    connAddr,
    panelFoot(
      state.conn.status === "error" ? state.conn.message : "",
      busyBtn("manual-pair", "配对并连接", () => manualPair(), "btn small primary grid-btn"),
    ),
  );
}

function usbPanel(): HTMLElement {
  const usbDevice = state.devices.find((d) => d.connType === "USB");
  const unauthorized = state.conn.status === "unauthorized";
  return h(
    "div",
    { class: "method-panel" },
    panelTitle("USB 插线 · 只管投屏", "最稳的连接，没 Wi-Fi 也能投屏传文件"),
    h(
      "p",
      { class: "panel-status-line" },
      unauthorized
        ? "手机已插上，就差授权这一步。"
        : usbDevice
          ? "已通过 USB 连上，可以投屏了。"
          : "插上数据线就会自动识别。",
    ),
    h(
      "p",
      { class: "hint steps" },
      "1. 用数据线把手机连到电脑。\n2. 手机打开「开发者选项 > USB 调试」。\n3. 手机弹窗点「允许」（勾上始终允许以后免点），这里自动变成已连接。同步通道没配对时，再用「App 扫码」补。",
    ),
    usbDevice
      ? panelFoot(
          "想拔线也能投屏？先转无线，之后同 Wi-Fi 自动连。",
          busyBtn("usb-wireless", "转无线", () => usbToWireless(usbDevice.serial), "btn small primary grid-btn"),
        )
      : panelFoot(
          "",
          busyBtn("usb-detect", "检测 USB", async () => {
            await pollDevice();
            if (!state.devices.some((d) => d.connType === "USB"))
              toastErr(`还没检测到 USB 设备。${connectFailureHint("usb")}`);
            else toastOk("USB 设备已连上，可以投屏了");
          }, "btn small primary grid-btn"),
        ),
  );
}

/** USB 转无线：adb tcpip 后按手机局域网 IP 连接，拔线继续投屏。 */
async function usbToWireless(deviceSerial: string): Promise<void> {
  try {
    const ipOut = await runAdb(
      shellArgs(deviceSerial, "ip", "-f", "inet", "addr", "show", "wlan0"),
      15_000,
    );
    const ip = /inet (\d+\.\d+\.\d+\.\d+)\//.exec(ipOut.stdout)?.[1];
    if (!ip) throw new Error("没读到手机 Wi-Fi 地址，确认手机已连 Wi-Fi");
    const tcp = await runAdb(["-s", deviceSerial, "tcpip", "5555"], 20_000);
    if (!/restarting|5555/i.test(tcp.stdout + tcp.stderr))
      throw new Error(humanizeError(tcp.stdout + tcp.stderr) || "转无线没成功");
    await sleep(1500);
    const conn = await runAdb(adbConnectArgs(`${ip}:5555`), 15_000);
    if (!connectSucceeded(conn.stdout)) throw new Error(humanizeError(conn.stdout) || "无线连接没成功");
    toastOk(`已转无线 ${ip}:5555，拔掉数据线也能投屏`);
    log(`USB 转无线成功：${ip}:5555`);
    await pollDevice();
  } catch (err) {
    failToast("转无线", err, "先保持插线投屏，或用手机原生扫码配对无线投屏");
  }
}

function hotspotPanel(): HTMLElement {
  const warning =
    "注意：连手机热点期间，电脑会断开原来的 Wi-Fi，上不了原来的网（手机流量照常消耗）。用完切回原 Wi-Fi 即可。";
  if (bridge.PLATFORM === "web") {
    return h(
      "div",
      { class: "method-panel" },
      panelTitle("热点直连 · 投屏 + 同步", "没有路由器时，电脑直接连手机热点"),
      h(
        "p",
        { class: "hint steps" },
        "1. 手机 TwinLink 点「热点直连」，开热点显示名字和密码。\n2. 网页版不能切换系统 Wi-Fi：在电脑系统 Wi-Fi 列表里选这个热点并输入密码。\n3. 连上后回到这里点「已连上，扫描」，自动扫描手机。",
      ),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn("hotspot-scan", "已连上，扫描", async () => {
          await pollDevice();
          await discover();
          if (state.discovered.length === 0 && !state.device)
            toastErr(`连上热点后还没扫到手机。${connectFailureHint("hotspot")}`);
          else toastOk("已扫到手机，在上方「扫描手机」里点连接");
        }, "btn small"),
      ),
      state.hotspotNote ? h("p", { class: "hint hint-accent" }, state.hotspotNote) : null,
      h("p", { class: "hint hint-warn-text" }, warning),
    );
  }
  const ssidInput = h("input", {
    class: "field",
    placeholder: "热点名（SSID）",
    value: state.hotspotSsid,
    oninput: (ev: Event) => (state.hotspotSsid = (ev.target as HTMLInputElement).value),
  });
  const pwInput = h("input", {
    class: "field grow",
    type: "password",
    placeholder: "热点密码（可不填）",
    value: state.hotspotPassword,
    oninput: (ev: Event) => (state.hotspotPassword = (ev.target as HTMLInputElement).value),
  });
  return h(
    "div",
    { class: "method-panel" },
    panelTitle("热点直连 · 投屏 + 同步", "没有路由器时，电脑直接连手机热点"),
    h(
      "p",
      { class: "hint steps" },
      "1. 手机 TwinLink 点「热点直连」，开热点显示名字和密码。\n2. 把热点名和密码填下面（或复制热点码，粘进「发送到手机」自动填）。\n3. 点加入，系统弹确认框时点「连接」，连上自动扫描手机。",
    ),
    ssidInput,
    h(
      "div",
      { class: "row" },
      pwInput,
      h(
        "button",
        {
          class: "btn small grid-btn",
          onclick: async () => {
            const text = await bridge.readClipboardText().catch(() => null);
            const wifiMatch = text ? /WIFI:(?:[^;]*;)*?S:([^;]*);(?:[^;]*;)*?P:([^;]*);/.exec(text) : null;
            const wifi = wifiMatch ? { ssid: wifiMatch[1] ?? "", password: wifiMatch[2] ?? "" } : null;
            if (wifi) {
              state.hotspotSsid = wifi.ssid;
              state.hotspotPassword = wifi.password;
              toast("热点名和密码已填好，点「加入热点」。");
              render();
            } else {
              toastErr("剪贴板里没有热点码。复制手机显示的热点信息后再粘贴，或手填。");
            }
          },
        },
        "粘贴热点码",
      ),
    ),
    h(
      "div",
      { class: "toolbar fill-row" },
      busyBtn("hotspot-join", "加入热点", () => joinHotspotAndScan(), "btn small primary", !state.hotspotSsid.trim()),
      busyBtn("hotspot-scan", "已连上，扫描", async () => {
        state.hotspotNote = "正在扫描手机…在上面设备列表里点连接。";
        render();
        await pollDevice();
        await discover();
      }, "btn small"),
      h(
        "button",
        {
          class: "btn small",
          onclick: () => toast("在系统 Wi-Fi 设置里选手机热点，密码看手机屏幕"),
        },
        "Wi-Fi 设置",
      ),
    ),
    state.hotspotNote ? h("p", { class: "hint hint-accent" }, state.hotspotNote) : null,
    h("p", { class: "hint hint-warn-text" }, warning),
  );
}

async function joinHotspotAndScan(): Promise<void> {
  const input = { ssid: state.hotspotSsid, password: state.hotspotPassword };
  const err = validateHotspot(input);
  if (err) return toastErr(err);
  state.hotspotNote = "正在加入热点，系统弹确认时点「连接」…";
  render();
  const result = await bridge.joinHotspot(input.ssid.trim(), input.password);
  if (!result.ok) {
    state.hotspotNote = "";
    failToast("加入热点", new Error(result.error ?? "加入失败"), connectFailureHint("hotspot"));
    render();
    return;
  }
  state.hotspotNote = "已加入热点，正在扫描手机…（连热点期间原 Wi-Fi 不可用）";
  toastOk("已加入手机热点，正在扫描手机");
  render();
  for (let i = 0; i < 4; i++) {
    await pollDevice();
    await discover();
    if (state.discovered.length > 0 || state.device) break;
    await sleep(2000);
  }
  state.hotspotNote =
    state.discovered.length > 0 || state.device
      ? "已扫到手机，在上方「扫描手机」里点连接。断开热点后记得切回原 Wi-Fi。"
      : `加入热点后还没扫到手机。${connectFailureHint("hotspot")}`;
  render();
}

function diagnosticsCard(): HTMLElement {
  // 连接诊断（折叠内）：开始诊断 → 结果行 → TUN 引导（全产品只此一处）→
  // 全部断开投屏（次级+确认）/重新连接。
  return h(
    "section",
    { class: "card" },
    actionRow(
      "stethoscope",
      "purple",
      "连接诊断",
      "连不上时查一遍卡在哪一步",
      busyBtn("diagnostics", "开始诊断", () => runDiagnostics(), "btn small primary grid-btn"),
    ),
    ...(state.diag.length
      ? state.diag.map((item) =>
          h(
            "div",
            { class: "diag-item" },
            h("span", { class: `mark ${item.ok ? "ok" : "bad"}` }, icon(item.ok ? "check" : "x-circle", 15)),
            h("span", {}, item.text),
          ),
        )
      : []),
    tunGuideSection(),
    h(
      "div",
      { class: "toolbar fill-row" },
      h(
        "button",
        { class: "btn small", onclick: () => void confirmDisconnectAll() },
        "全部断开投屏",
      ),
      h(
        "button",
        { class: "btn small", onclick: () => void reconnectNow() },
        "重新连接",
      ),
    ),
  );
}

function connectTab(): HTMLElement[] {
  // 状态驱动：双通只剩设备列表；缺一条只展开缺的那种码；
  // 其他方式/装 App 一行/诊断都折叠，不与扫描主卡抢首屏。
  const mirrorOn = Boolean(state.device);
  const syncOn = syncChannelOn();
  if (mirrorOn && syncOn && !diagOpen) return [scanDeviceCard()];
  if (mirrorOn && syncOn) {
    return [
      scanDeviceCard(),
      foldCard(
        "连接诊断",
        "连不上时查一遍卡在哪一步",
        diagOpen,
        (v) => (diagOpen = v),
        () => [diagnosticsCard()],
        "diagnostics-fold",
      ),
    ];
  }
  const panelMethod: ConnectMethodId =
    state.connectMethod === "native-qr" && !mirrorOn
      ? "native-qr"
      : state.connectMethod === "app-qr" && !syncOn
        ? "app-qr"
        : !mirrorOn
          ? "native-qr"
          : "app-qr";
  const panel =
    panelMethod === "native-qr" ? nativeQrPanel() : appQrPanel();
  const cards: (HTMLElement | null)[] = [
    scanDeviceCard(),
    h(
      "section",
      { class: "card missing-channel-card" },
      h(
        "p",
        { class: "hint" },
        mirrorOn
          ? "投屏（看屏幕）已连接，还差同步（通知·剪贴板）："
          : syncOn
            ? "同步（通知·剪贴板）已连接，还差投屏（看屏幕）："
            : state.syncAuthFailedHosts.size > 0
              ? "同步配对已失效：点顶部同步胶囊重新扫码，或先扫码恢复投屏："
              : "投屏（看屏幕）和同步（通知·剪贴板）是两条通道，先连投屏：",
      ),
      panel,
    ),
    syncOn ? null : companionDownloadCard(),
    foldCard(
      "其他连接方式",
      "输入投屏码 / USB / 热点直连",
      otherMethodsOpen,
      (v) => (otherMethodsOpen = v),
      () => [methodGridCard(["code", "usb", "hotspot"])],
    ),
    foldCard(
      "连接诊断",
      "连不上时查一遍卡在哪一步",
      diagOpen,
      (v) => (diagOpen = v),
      () => [diagnosticsCard()],
      "diagnostics-fold",
    ),
  ];
  return cards.filter((c): c is HTMLElement => c !== null);
}


/* ================= 多设备 / 自动发现 / 同步设置 / 引导 ================= */

function switchDevice(deviceSerial: string): void {
  const found = state.devices.find((d) => deviceMatchesSerial(d, deviceSerial));
  state.settings.activeSerial = found?.serial ?? deviceSerial;
  state.device = found ?? state.device;
  state.apps = [];
  state.fileEntries = [];
  state.albumEntries = [];
  state.selectedFiles.clear();
  state.selectedAlbum.clear();
  persist();
  log(`已切换到设备：${state.device?.model || deviceSerial}`);
  toast(`已切换到 ${state.device?.model || deviceSerial}`);
  void refreshDeviceDetail(deviceSerial);
  void refreshFiles();
  updateStatusBar();
  render();
}

/**
 * 合并卡里的设备行（上限 4 台）：每台投屏/同步状态点+电量，当前台高亮，
 * 投屏中的置顶；投屏/发送/同步作用于当前设备（标题下「当前设备」明说）。
 * 每行可切换为当前、独立投屏/停投屏、断开单台（不影响其他台）。
 */
function deviceListRows(): { rows: HTMLElement[]; onlineCount: number } {
  const online = sortDevicesForList(
    state.devices,
    state.mirroringSerials,
    state.device?.serial ?? "",
  );
  const onlineSerials = new Set(state.devices.flatMap((d) => deviceSerials(d)));
  const onlineHosts = new Set(
    [...onlineSerials].map(hostOfSerial).filter(Boolean),
  );
  const rows: HTMLElement[] = [];
  for (const d of online) {
    const active = Boolean(
      state.device && deviceMatchesSerial(d, state.device.serial),
    );
    const mirroringChannel = mirroringSerialFor(d, state.mirroringSerials);
    const mirroring = mirroringChannel !== null;
    const syncOn = syncChannelOn(d);
    const paired = Boolean(pairedForDevice(d)?.token);
    // Mac 设备行：点左部设为当前；右两列网格 投屏/停投屏 + 断开，
    // 未配对同步时第二行跨两格「需手机 App 扫码连接」。
    const buttons: (HTMLElement | null)[][] = [[
      gridBtn(mirroring ? "停投屏" : "投屏", "", () => {
        if (!active) switchDevice(d.serial);
        void toggleMirrorFor(mirroringChannel ?? d.serial);
      }),
      gridBtn("断开投屏", "", () => void confirmDisconnectDevice(deviceDisplayName(d), d.serial)),
    ]];
    if (!paired) {
      buttons.push([spanBtn("需手机 App 扫码连接", "", () => {
        if (!active) switchDevice(d.serial);
        fixChannel("sync");
      })]);
    }
    rows.push(
      h(
        "div",
        { class: `device-row multi${active ? " current" : ""}` },
        h(
          "button",
          {
            class: "device-left-btn",
            title: active ? "当前设备，投屏/发送/同步都作用于它" : "点设为当前设备",
            onclick: () => { if (!active) switchDevice(d.serial); },
          },
          deviceRowLeft(deviceDisplayName(d), {
            current: active,
            mirroring,
            mirrorOn: true,
            syncOn,
            battery: d.battery,
          }),
        ),
        deviceBtnGrid(buttons),
      ),
    );
  }
  for (const d of state.settings.pairedDevices) {
    if (d.serial && onlineSerials.has(d.serial)) continue;
    if (d.host && onlineHosts.has(d.host.toLowerCase())) continue;
    if (hasConnectedSameName(d.name, online.map(deviceDisplayName))) continue;
    // 同手机多广播收拢：已有同名活广播行代表这台，旧 host 配对行隐藏（任一通道连上藏旧广播）。
    if (
      !(d.host && state.discovered.some((p) => p.host === d.host)) &&
      hasConnectedSameName(d.name, state.discovered.map((p) => p.name))
    )
      continue;
    if (d.host && state.discovered.some((p) => p.host === d.host) && d.token) {
      // 同步在线、投屏离线（Mac syncPaired 行）：补投屏 + 断开。
      rows.push(
        h(
          "div",
          { class: "device-row multi" },
          deviceRowLeft(d.name, {
            mirrorOn: false,
            syncOn: !state.syncAuthFailedHosts.has(d.host),
            battery: null,
          }),
          deviceBtnGrid([[
            state.syncAuthFailedHosts.has(d.host)
              ? gridBtn("重新扫码", "", () => fixChannel("sync"))
              : gridBtn("补投屏", "", () => fixChannel("mirror")),
            gridBtn("断开同步", "", () => {
              void confirmDisconnect(
                `断开同步：${d.name}？`,
                "会暂停这台的通知/剪贴板同步，配对记录保留。之后点「重新连接」即可恢复。",
                "断开同步",
                () => {
                  if (d.host) state.syncPausedHosts.add(d.host);
                  toast(`已暂停 ${d.name} 的同步，点重新连接恢复`);
                  render();
                },
              );
            }),
          ]]),
        ),
      );
      continue;
    }
    // 离线已配对行：Mac 无此行形态时按同网格给重连 + 移除（本端保留入口）。
    rows.push(
      h(
        "div",
        { class: "device-row multi" },
        deviceRowLeft(d.name, { mirrorOn: false, syncOn: false, battery: null }),
        deviceBtnGrid([[
          gridBtn("重新连接", "", () => {
            for (const channel of [...state.manuallyDisconnected]) {
              if (
                channel === d.serial ||
                (d.host && hostOfSerial(channel) === d.host.toLowerCase()) ||
                (mdnsIdentity(channel) &&
                  mdnsIdentity(channel) === mdnsIdentity(d.serial))
              )
                state.manuallyDisconnected.delete(channel);
            }
            if (d.host) state.syncPausedHosts.delete(d.host);
            state.settings.lastSerial = d.serial || state.settings.lastSerial;
            state.reconnectAttempt = 0;
            toast(`正在重新连接 ${d.name}…`);
            void autoReconnect().then(() => pollDevice());
          }),
          gridBtn("解除配对", "", () => {
            void confirmDisconnect(
              `解除配对：${d.name}？`,
              "会删掉这台的配对记录。之后要重新扫码配对才能同步。",
              "解除配对",
              () => {
                state.settings.pairedDevices = removePairedDevice(
                  state.settings.pairedDevices,
                  d.id,
                );
                persist();
                void syncCompanionTokens(true);
                render();
              },
            );
          }),
        ]]),
      ),
    );
  }
  return { rows, onlineCount: online.length };
}

/** 轮询时只换合并卡，不整页重绘；手动 IP 输入中/折叠展开时不换，免打断输入。 */
function updateDeviceListTop(): void {
  const old = $("device-list-top");
  if (!old) return;
  if (old.contains(document.activeElement)) return;
  if (old.querySelector("details.fold[open]")) return;
  old.replaceWith(scanDeviceCard());
}


/* ---------------- 一体窗真嵌入（自建模式） ----------------
 * 自建 = 画面+控制同一扇窗（Rust 拉 scrcpy-server 推帧、窗内
 * WebCodecs 解码）；原生 = 纯 scrcpy 窗不加控件。模式用户自选记住，
 * 已开的会话保留原形态，切换只影响新开的。 */
const embeddedStarting = new Map<string, number>();
const embeddedQuality = new Map<string, Quality>();
const embeddedNonce = new Map<string, number>();
const pendingAutoRecord = new Set<string>();
const stoppingEmbedded = new Set<string>();
const mirrorWindowsOpen = new Set<string>();

const isEmbeddedMode = (): boolean =>
  state.settings.mirror.windowMode === "custom" && bridge.isTauri();

function mirrorWindowStateFor(target: string): MirrorWindowState {
  const device = state.devices.find((d) => deviceMatchesSerial(d, target));
  const quality = embeddedQuality.get(target) ?? state.settings.mirror.quality;
  const params = embedParamsForQuality(quality);
  const settings = mirrorSettingsForSync();
  return {
    serial: target,
    name: device ? deviceDisplayName(device) : target,
    quality,
    recording: state.recording && state.recordingSerial === target,
    current: Boolean(state.device && deviceMatchesSerial(state.device, target)),
    devices: [...state.mirroringSerials].map((s) => {
      const d = state.devices.find((x) => deviceMatchesSerial(x, s));
      return { serial: s, name: d ? deviceDisplayName(d) : s };
    }),
    embedded: true,
    adbPath: adb() ?? "",
    scrcpyPath: scrcpy() ?? "",
    maxSize: params.maxSize,
    bitRate: params.bitRate,
    maxFps: params.maxFps,
    stayAwake: settings.stayAwake,
    screenOff: settings.screenOff,
    clipboardSync: settings.clipboardSync,
    sessionNonce: embeddedNonce.get(target) ?? 0,
  };
}

function cleanupEmbedded(channel: string): void {
  state.mirroringSerials.delete(channel);
  state.embeddedSerials.delete(channel);
  embeddedStarting.delete(channel);
  embeddedQuality.delete(channel);
  pendingAutoRecord.delete(channel);
  stoppingEmbedded.delete(channel);
  mirrorWindowsOpen.delete(channel);
  if (state.recordingSerial === channel) {
    state.recording = false;
    state.recordingSerial = "";
  }
}

/** 开一体窗投屏：先登记状态再开窗，窗内自己拉流；失败回滚并报错。 */
async function startEmbeddedFor(
  deviceSerial: string,
  autoRecord: boolean,
): Promise<boolean> {
  if (!adb()) {
    toastErr("没找到 adb，请在设置页工具路径里指定");
    return false;
  }
  const count = state.mirroringSerials.size + 1;
  const settings = mirrorSettingsForCount(mirrorSettingsForSync(), count);
  embeddedQuality.set(deviceSerial, settings.quality);
  embeddedNonce.set(deviceSerial, (embeddedNonce.get(deviceSerial) ?? 0) + 1);
  state.mirroringSerials.add(deviceSerial);
  state.embeddedSerials.add(deviceSerial);
  embeddedStarting.set(deviceSerial, Date.now());
  if (autoRecord) pendingAutoRecord.add(deviceSerial);
  const winState = mirrorWindowStateFor(deviceSerial);
  const opened = await bridge.openMirrorWindow(winState);
  if (!opened) {
    cleanupEmbedded(deviceSerial);
    log(`一体窗没打开：${deviceSerial}`);
    toastErr("一体投屏窗没打开。下一步：再点一次开始投屏，或在画质设置里切原生窗口");
    updateMirrorBar();
    render();
    return false;
  }
  mirrorWindowsOpen.add(deviceSerial);
  log(`一体窗投屏已启动：${deviceSerial}（画质 ${settings.quality}，画面与控制同一扇窗）`);
  toastOk(count > 1 ? `投屏已启动（共 ${count} 台，画质自动降为${settings.quality}）` : "投屏已启动");
  updateMirrorBar();
  render();
  return true;
}

/**
 * 停一体窗投屏：窗开着就发命令让窗内收尾（录屏落盘后再关），
 * 状态等窗回报 stop 再清；窗不在就直接停会话清状态。
 */
async function requestStopEmbedded(channel: string): Promise<void> {
  if (stoppingEmbedded.has(channel)) return;
  if (bridge.isMirrorWindowOpen(channel)) {
    stoppingEmbedded.add(channel);
    bridge.sendMirrorCommand(channel, { type: "stop" });
    // 窗内收尾异常时兜底：8 秒没回报就直接停会话关窗
    setTimeout(() => {
      if (!stoppingEmbedded.has(channel)) return;
      void bridge.stopEmbeddedMirror(channel).catch(() => undefined);
      void bridge.closeMirrorWindow(channel);
      cleanupEmbedded(channel);
      updateMirrorBar();
      render();
    }, 8000);
    return;
  }
  await bridge.stopEmbeddedMirror(channel).catch(() => undefined);
  await bridge.closeMirrorWindow(channel);
  cleanupEmbedded(channel);
}

/** 停某台投屏（按它实际的形态走）。 */
async function stopMirrorChannel(channel: string): Promise<void> {
  if (state.embeddedSerials.has(channel)) {
    await requestStopEmbedded(channel);
    return;
  }
  await bridge.stopScrcpy(channel);
  state.mirroringSerials.delete(channel);
}

async function toggleMirrorFor(deviceSerial: string): Promise<void> {
  const device = state.devices.find((d) => deviceMatchesSerial(d, deviceSerial));
  // 任一通道在投屏都算这台在投：停实际通道那扇窗，不再开第二扇。
  const mirroringChannel = device
    ? mirroringSerialFor(device, state.mirroringSerials)
    : state.mirroringSerials.has(deviceSerial)
      ? deviceSerial
      : null;
  if (mirroringChannel) {
    if (stoppingEmbedded.has(mirroringChannel)) return toast("正在停止投屏…");
    await stopMirrorChannel(mirroringChannel);
    log(`已停止投屏：${mirroringChannel}`);
    toast("已停止投屏");
    updateMirrorBar();
    render();
    return;
  }
  deviceSerial = device?.serial ?? deviceSerial;
  if (
    !canStartMirror(
      state.mirroringSerials,
      deviceSerial,
      MAX_DEVICES,
      device ? deviceSerials(device) : [],
    )
  ) {
    return toastErr(`最多同时投屏 ${MAX_DEVICES} 台，先停掉一台再开这台`);
  }
  // 自建一体窗：画面+控制同一扇窗，不开 scrcpy 原生窗
  if (isEmbeddedMode()) {
    await startEmbeddedFor(deviceSerial, false);
    return;
  }
  const program = scrcpy();
  if (!program) return toastErr("没找到 scrcpy，请在设置页工具路径里指定");
  const count = state.mirroringSerials.size + 1;
  const settings = mirrorSettingsForCount(mirrorSettingsForSync(), count);
  try {
    await bridge.startScrcpy(
      program,
      buildScrcpyArgs(
        deviceSerial,
        settings,
        undefined,
        `TwinLink 双生 · ${device ? deviceDisplayName(device) : "手机投屏"}`,
      ),
      adb(),
      deviceSerial,
    );
    state.mirroringSerials.add(deviceSerial);
    log(`投屏已启动：${deviceSerial}（第 ${count} 台，画质 ${settings.quality}）`);
    toastOk(
      count > 1
        ? `投屏已启动（共 ${count} 台，画质自动降为${settings.quality}）`
        : "投屏已启动",
    );
  } catch (err) {
    log(`投屏启动失败：${humanizeError(err)}`);
    toastErr(`投屏启动失败：${humanizeError(err)}。下一步：确认手机已解锁再试一次`);
  }
  updateMirrorBar();
  render();
}

/** 投屏参数里的剪贴板开关由双向同步设置决定（scrcpy 只有双向总闸）。 */
function mirrorSettingsForSync() {
  return {
    ...state.settings.mirror,
    clipboardSync: scrcpyClipboardAutosync(state.settings.sync),
  };
}


let pairingQrRefreshInFlight: Promise<void> | null = null;

/** 刷新同步配对码/二维码；并发进入（切页+选方式）合并成一次，不连刷两张码。 */
function refreshPairingQr(): Promise<void> {
  pairingQrRefreshInFlight ??= doRefreshPairingQr().finally(() => {
    pairingQrRefreshInFlight = null;
  });
  return pairingQrRefreshInFlight;
}

async function setPairingQr(info: {
  code: string; expiresAt: number; name: string; host: string; port: number;
}): Promise<void> {
  state.pairingQr = info;
  state.pairingQrNote = "";
  const payload = buildPairingQrPayload({
    name: info.name,
    host: info.host,
    port: info.port,
    code: info.code,
  });
  state.pairingQrImage = await QRCode.toDataURL(pairingQrText(payload), {
    width: 380,
    margin: 1,
  }).catch(() => "");
}

async function doRefreshPairingQr(): Promise<void> {
  try {
    const info = await bridge.getPairingCode("TwinLink 电脑");
    await setPairingQr(info);
    log(`配对二维码已刷新（码 ${info.code}，5 分钟有效）。`);
  } catch (err) {
    log(`生成配对二维码失败：${humanizeError(err)}`);
    toastErr("生成配对二维码失败。下一步：确认本地服务/伴侣通道已启动，点刷新重试");
  }
  if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
}

/** 手机扫码配对成功事件：加入已配对列表（上限 4），同步 token 与设置。 */
async function handlePairingEvent(event: {
  token: string;
  deviceId?: string;
  phoneName: string;
  phoneHost: string;
  phonePort: number;
}): Promise<void> {
  const result = upsertPairedDevice(state.settings.pairedDevices, {
    id: event.deviceId || event.phoneHost,
    name: event.phoneName,
    serial: "",
    host: event.phoneHost,
    port: event.phonePort,
    token: event.token,
    deviceId: event.deviceId ?? "",
    lastSeen: Date.now(),
  });
  if (result.rejected) {
    toastErr(`最多配对 ${MAX_DEVICES} 台设备，${event.phoneName} 未加入`);
    return;
  }
  state.settings.pairedDevices = result.devices;
  state.syncSeenAt = Date.now();
  state.syncAuthFailedHosts.delete(event.phoneHost);
  syncAuthToasted = false;
  persist();
  await syncCompanionTokens();
  log(`手机扫码配对成功：${event.phoneName}（${event.phoneHost}:${event.phonePort}）。`);
  toastOk(`${event.phoneName} 同步已配对，通知和剪贴板可以同步了`);
  // 配对码已用掉，立刻刷新二维码防复用展示。
  void refreshPairingQr();
  try {
    const phoneSettings = await bridge.fetchSyncSettings({
      host: event.phoneHost,
      port: event.phonePort,
      token: event.token,
    });
    await applySyncSettings(phoneSettings, "phone");
  } catch {
    await pushSyncToPhones();
  }
  if (!state.device) void startConnection("wifi");
  if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
}


/**
 * 扫描附近手机（同步通道广播）。silent 用于自动轮询：不刷日志、
 * 只在结果变化时更新常驻条与顶部设备列表，不打断输入。
 */
async function discover(opts: { silent?: boolean } = {}): Promise<void> {
  if (state.discovering && opts.silent) return;
  state.discovering = true;
  if (!opts.silent) render();
  void pollDevice();
  const before = state.discovered.map((p) => p.host).sort().join(",");
  try {
    const result = await bridge.discoverPhones();
    state.discovered = dedupeDiscovered(result.phones);
    state.discoverNote = result.note;
    if (!opts.silent) {
      log(
        state.discovered.length
          ? `自动发现 ${state.discovered.length} 台手机：${state.discovered.map((p) => p.name).join("、")}`
          : `自动发现无结果。${result.note}`,
      );
    }
  } catch (err) {
    state.discoverNote = `扫描没成功：${humanizeError(err)}。可手动输入手机 IP，或换一种连接方式。`;
  } finally {
    state.discovering = false;
    const after = state.discovered.map((p) => p.host).sort().join(",");
    if (!opts.silent) {
      // 同步页总开关状态也随发现结果更新（与状态条一致，不显示旧状态）；
      // 发送页输入中不重渲染，免打断打字。
      if (activeTab !== "send" || !document.activeElement?.closest(".send-card")) render();
    } else if (before !== after) {
      updateStatusBar();
      updateDeviceListTop();
    }
    // 同步单通道在线时也补发暂存（不等投屏连上才发）。
    if (state.sendQueue.length > 0 && pairedForActive()) void flushSendQueue();
    void verifySyncAuth();
  }
}

/** 同步 token 被手机拒：伴侣接口回 HTTP 401（配对记录已不在手机上）。 */
function isSyncAuthError(err: unknown): boolean {
  return /401/.test(err instanceof Error ? err.message : String(err));
}

let syncAuthToasted = false;
/** 记同步配对失效：状态条改报「配对失效」，连接页自动展开 App 扫码。 */
function noteSyncAuthFailure(host: string): void {
  if (!host || state.syncAuthFailedHosts.has(host)) return;
  state.syncAuthFailedHosts.add(host);
  log("同步配对已失效（手机拒绝了本机 token）：连接页用手机 App 扫码重新配对一次，通知和剪贴板就恢复。");
  if (!syncAuthToasted) {
    syncAuthToasted = true;
    toastErr("同步配对已失效，点顶部同步胶囊重新扫码配对");
  }
  updateStatusBar();
  if (activeTab === "connect" || activeTab === "sync") render();
}

const syncVerifyAt = new Map<string, number>();
/**
 * 周期验证同步 token 真能用（拉一次手机设置，60 秒一台最多一次）：
 * 广播在+有 token 不等于同步通，token 失效要如实报，不等用户发内容才发现。
 */
async function verifySyncAuth(): Promise<void> {
  for (const paired of state.settings.pairedDevices) {
    if (!paired.host || !paired.token) continue;
    if (!state.discovered.some((p) => p.host === paired.host)) continue;
    if (Date.now() - (syncVerifyAt.get(paired.host) ?? 0) < 60_000) continue;
    syncVerifyAt.set(paired.host, Date.now());
    try {
      await bridge.fetchSyncSettings({
        host: paired.host,
        port: paired.port,
        token: paired.token,
      });
      if (state.syncAuthFailedHosts.delete(paired.host)) {
        syncAuthToasted = false;
        updateStatusBar();
        if (activeTab === "connect" || activeTab === "sync") render();
      }
    } catch (err) {
      if (isSyncAuthError(err)) noteSyncAuthFailure(paired.host);
    }
  }
}

async function connectManual(): Promise<void> {
  const err = validatePhoneHost(state.manualHost);
  if (err) return toastErr(err);
  const { host, port } = parsePhoneHost(state.manualHost);
  await connectDiscovered({ name: "Android 手机", host, port });
}

/** connect-request：发请求 -> 手机确认 -> 存 token（上限 4）-> 拉手机设置采用 -> 试 adb 连接。 */
async function connectDiscovered(phone: DiscoveredPhone): Promise<void> {
  if (state.connectingHost) return;
  state.connectingHost = phone.host;
  const waitingId = toastSticky(`已向 ${phone.name} 发送连接请求，请在手机上点允许…`);
  render();
  try {
    const { status, body } = await bridge.connectRequestPhone(phone.host, phone.port, "TwinLink 电脑");
    const outcome = parseConnectResponse(status, body);
    if (!outcome.ok) {
      log(`连接 ${phone.host} 失败：${humanizeError(outcome.message)}`);
      toastErr(humanizeError(outcome.message));
      return;
    }
    const result = upsertPairedDevice(state.settings.pairedDevices, {
      id: outcome.deviceId || phone.host,
      name: outcome.phoneName,
      serial: "",
      host: phone.host,
      port: outcome.phonePort,
      token: outcome.token,
      deviceId: outcome.deviceId,
      lastSeen: Date.now(),
    });
    if (result.rejected) {
      toastErr(`最多配对 ${MAX_DEVICES} 台设备，先在「设备列表」里移除一台`);
      return;
    }
    state.settings.pairedDevices = result.devices;
    state.syncSeenAt = Date.now();
    state.syncAuthFailedHosts.delete(phone.host);
    syncAuthToasted = false;
    persist();
    await syncCompanionTokens();
    log(`已与 ${outcome.phoneName} 配对（${phone.host}:${outcome.phonePort}）。`);
    toastOk(`已连接 ${outcome.phoneName}（同步已连接${state.device ? "，投屏已连接" : "，投屏配对中"}）`);
    // 设置以手机为准采用一份，避免桌面默认值覆盖手机上关掉的开关。
    try {
      const phoneSettings = await bridge.fetchSyncSettings({
        host: phone.host,
        port: outcome.phonePort,
        token: outcome.token,
      });
      await applySyncSettings(phoneSettings, "phone");
    } catch (err) {
      log(`读取手机同步设置失败，先用本机设置：${humanizeError(err)}`);
      await pushSyncToPhones();
    }
    // 伴侣配对不等于 adb 连接：顺带走无线调试自动发现连投屏通道。
    if (!state.device) void startConnection("wifi");
  } catch (err) {
    log(`连接请求失败：${humanizeError(err)}`);
    toastErr("连接请求失败。下一步：确认手机打开 TwinLink 且同一 Wi-Fi，再点连接");
  } finally {
    dismissToast(waitingId);
    state.connectingHost = "";
    if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
  }
}

/* ---------------- 同步设置（剪贴板双向 / 通知） ---------------- */

async function syncCompanionTokens(authoritative = false): Promise<void> {
  const devices = state.settings.pairedDevices
    .filter((d) => d.token)
    .map((d) => ({
      token: d.token,
      deviceId: d.deviceId ?? "",
      phoneName: d.name,
      phoneHost: d.host,
      phonePort: d.port,
    }));
  await bridge.registerCompanionTokens(devices, authoritative).catch(() => undefined);
}

async function initCompanion(): Promise<void> {
  // 服务端落盘记录回读合并：重启恢复的配对不丢，前端本地记录丢了也能找回。
  try {
    const recovered = await bridge.fetchCompanionDevices();
    let changed = false;
    for (const dev of recovered) {
      const result = upsertPairedDevice(state.settings.pairedDevices, {
        id: dev.deviceId || dev.phoneHost,
        name: dev.phoneName,
        serial: "",
        host: dev.phoneHost,
        port: dev.phonePort,
        token: dev.token,
        deviceId: dev.deviceId,
        lastSeen: Date.now(),
      });
      if (!result.rejected && result.devices !== state.settings.pairedDevices) {
        state.settings.pairedDevices = result.devices;
        changed = true;
      }
    }
    if (changed) persist();
  } catch {
    // 回读失败按本地记录走，登记合并不会清服务端记录
  }
  await syncCompanionTokens();
  await bridge.setLocalSyncSettings(state.settings.sync).catch(() => undefined);
  void discover();
  void refreshPairingQr();
}

/** 设置变更统一入口：持久化 + 更新本地伴侣副本 + 推送所有已配对手机。 */
async function applySyncSettings(next: SyncSettings, source: "desktop" | "phone"): Promise<void> {
  const changed = !syncSettingsEqual(next, state.settings.sync);
  state.settings.sync = next;
  state.settings.mirror.clipboardSync = scrcpyClipboardAutosync(next);
  persist();
  await bridge.setLocalSyncSettings(next).catch(() => undefined);
  if (source === "desktop" && changed) await pushSyncToPhones();
  if (changed) {
    log(
      `同步设置已更新（${source === "phone" ? "来自手机" : "本机"}）：剪贴板 电脑→手机 ${next.clipboardDesktopToPhone ? "开" : "关"}，手机→电脑 ${next.clipboardPhoneToDesktop ? "开" : "关"}，通知 ${next.notificationSync ? next.notificationMode : "关"}。`,
    );
    // 投屏中改剪贴板方向需重启 scrcpy 才生效（autosync 总闸）。
    if (isMirroring() && !state.recording) void launchScrcpy(null);
    if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
  }
}

async function pushSyncToPhones(): Promise<void> {
  const phones = state.settings.pairedDevices.filter((d) => d.host && d.token);
  for (const phone of phones) {
    try {
      await bridge.pushSyncSettings(
        { host: phone.host, port: phone.port, token: phone.token },
        state.settings.sync,
      );
      log(`同步设置已推送到 ${phone.name}。`);
    } catch (err) {
      log(`推送设置到 ${phone.name} 失败（手机可能离线，下次连接再同步）：${humanizeError(err)}`);
    }
  }
}

/* ---------------- 伴侣事件轮询：通知 / 手机剪贴板 / 手机改设置 ---------------- */

let lastClipboardApplied = "";
let lastClipboardSent = "";

async function pollCompanion(): Promise<void> {
  let events;
  try {
    events = await bridge.pollCompanionEvents();
  } catch {
    return; // 后端没起来时静默，设备轮询会报
  }
  if ((events.pairings?.length ?? 0) > 0 || events.notifications.length > 0 || events.clipboard.length > 0 || events.settings) state.syncSeenAt = Date.now();
  for (const pairing of events.pairings ?? []) {
    await handlePairingEvent(pairing);
  }
  // 配对码状态回读：服务端过期自动换新码，前端展示以回读为准；
  // 失败作废不冒充可用，如实提示手动刷新。
  if (state.pairingQr || state.pairingQrNote) {
    try {
      const status = await bridge.getPairingCodeStatus();
      const action = pairingStatusAction(status);
      if (action.kind === "show") {
        if (state.pairingQr?.code !== action.code || state.pairingQrNote) {
          await setPairingQr({
            code: action.code,
            expiresAt: action.expiresAt,
            name: status.name,
            host: status.host,
            port: status.port,
          });
          if (status.refreshed) log(`配对码已自动刷新（码 ${action.code}，5 分钟有效）。`);
          if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
        } else if (state.pairingQr) {
          state.pairingQr.expiresAt = action.expiresAt;
        }
      } else if (action.kind === "voided") {
        if (state.pairingQrNote !== action.message) {
          state.pairingQr = null;
          state.pairingQrImage = "";
          state.pairingQrNote = action.message;
          log(action.message);
          if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
        }
      }
    } catch {
      // 回读失败不猜状态：保留当前展示，下轮再读
    }
  }
  if (events.settings && !syncSettingsEqual(events.settings, state.settings.sync)) {
    await applySyncSettings(events.settings, "phone");
    toast("同步设置已按手机更新");
  }
  for (const raw of events.notifications) {
    const n = normalizeNotification(raw);
    if (!n) continue;
    const decision = decideNotification(n, state.settings.sync);
    log(
      `手机通知 [${n.app || "未知应用"}] ${n.title} ${n.text}${decision.show ? "" : `（未弹：${decision.reason}）`}`,
    );
    if (!decision.show) continue;
    const label = [n.app, n.title, n.text].filter(Boolean).join(" · ");
    if (decision.code) {
      toast(`验证码 ${decision.code}（${label}）`, "info", {
        actionLabel: "复制验证码",
        actionPayload: decision.code,
      });
    } else {
      toast(label);
    }
  }
  for (const text of events.clipboard) {
    if (!state.settings.sync.clipboardPhoneToDesktop) {
      log("收到手机剪贴板，但「手机 → 电脑」已关，未应用。");
      continue;
    }
    if (text === lastClipboardApplied || text === lastClipboardSent) continue;
    lastClipboardApplied = text;
    try {
      await bridge.copyText(text);
      log("手机剪贴板已同步到电脑。");
      toastOk("手机剪贴板已同步到电脑");
    } catch {
      log("手机剪贴板写入电脑失败（浏览器权限），内容见设置页运行记录。");
    }
  }
}

/** 桌面剪贴板监听：变化且方向开着时发给已配对手机（投屏 autosync 开时不重复发）。 */
async function watchDesktopClipboard(): Promise<void> {
  const s = state.settings.sync;
  if (!s.clipboardDesktopToPhone) return;
  if (scrcpyClipboardAutosync(s) && state.mirroringSerials.size > 0) return;
  const phones = state.settings.pairedDevices.filter((d) => d.host && d.token);
  if (phones.length === 0) return;
  const text = await bridge.readClipboardText();
  if (!text || text === lastClipboardSent || text === lastClipboardApplied) return;
  lastClipboardSent = text;
  for (const phone of phones) {
    try {
      await bridge.sendClipboardToPhone(
        { host: phone.host, port: phone.port, token: phone.token },
        text,
      );
      log(`电脑剪贴板已同步到 ${phone.name}。`);
    } catch {
      /* 手机离线静默，下次变化再试 */
    }
  }
}

/* ---------------- 手机 App 下载/安装（可选，不装不影响投屏） ----------------
 * 主：投屏通道已通时一键推送随包 APK（bridge 后端 adb install）；
 * 兜底：连接页下载二维码，手机扫码自装。链接是统一配置项
 * （settings.companionDownloadUrl），默认占位官网下载页，可改。 */

async function loadCompanionApk(): Promise<void> {
  try {
    state.companionApk = await bridge.companionApkInfo();
  } catch {
    state.companionApk = { available: false, path: null, size: null, fileName: COMPANION_APK_FILE_NAME };
  }
  if (activeTab === "connect") render();
}

/** 当前生效的下载链接：配置为空/不合法时回退默认占位（保存时已校验）。 */
function companionDownloadUrl(): string {
  return normalizeCompanionDownloadUrl(state.settings.companionDownloadUrl) ?? DEFAULT_COMPANION_DOWNLOAD_URL;
}

function ensureCompanionQr(url: string): void {
  if (state.companionQrUrl === url && state.companionQrImage) return;
  state.companionQrUrl = url;
  void QRCode.toDataURL(url, { width: 380, margin: 1 })
    .then((img) => {
      if (state.companionQrUrl !== url) return;
      state.companionQrImage = img;
      if (activeTab === "connect") render();
    })
    .catch(() => undefined);
}

async function installCompanion(targetSerial?: string): Promise<boolean> {
  const deviceSerial = targetSerial ?? serial();
  const adbPath = adb();
  if (!deviceSerial) {
    toastErr("还没连上手机：先在上方连上投屏通道，再一键推送安装");
    return false;
  }
  if (!adbPath) {
    toastErr("没找到 adb：检查随包工具，或在设置页指定 adb 路径");
    return false;
  }
  state.companionInstallNote = "正在推送安装，手机上可能要确认一次…";
  render();
  try {
    const result = parseCompanionInstallResult(await bridge.installCompanionApk(deviceSerial, adbPath));
    state.companionInstallNote = result.message;
    log(`手机 App 推送安装：${result.message}`);
    if (result.ok) toastOk(result.message);
    else toastErr(result.message);
    render();
    return result.ok;
  } catch (err) {
    state.companionInstallNote = `推送安装没跑起来：${humanizeError(err)}`;
    log(state.companionInstallNote);
    failToast("推送安装手机 App", err, "确认手机已连接，再试一次；或扫二维码自己装");
  }
  render();
  return false;
}

/** 装好/已装后引导补同步：手机上打开 App，电脑切到 App 扫码（二维码自动刷新）。 */
async function guideCompanionSync(device: DeviceInfo): Promise<void> {
  try {
    await runAdb(launchAppArgs(device.serial, COMPANION_PACKAGE), 15_000);
  } catch {
    /* 打不开就靠文案引导手动打开 */
  }
  log("补同步：打开手机 TwinLink App，扫电脑连接页的码完成同步配对。");
  toastOk("打开手机 TwinLink App，扫下面的码补同步（通知/剪贴板）");
  fixChannel("sync");
}

/**
 * 扫码/配对码配对连上后自动检测伴侣 App（只查刚配对那台）：
 * 没装弹窗一键推送安装，装好引导补同步；已装同步已通/查不清不打扰。
 */
async function checkCompanionAfterPairing(device: DeviceInfo): Promise<void> {
  const label = deviceDisplayName(device);
  if (syncChannelOn(device)) {
    log(`${label} 同步已通，伴侣 App 无需再装。`);
    return;
  }
  let installed: boolean | null = null;
  try {
    installed = parseCompanionInstalled(
      await runAdb(packagePathArgs(device.serial, COMPANION_PACKAGE), 15_000),
    );
  } catch {
    installed = null;
  }
  if (installed === null) {
    log(`${label} 伴侣 App 没查清（连接或权限问题），先不打扰；连接页「装手机 App」一行可手动装。`);
    return;
  }
  if (state.companionApk === null) await loadCompanionApk();
  const plan = companionPromptPlan({
    installed,
    syncOn: syncChannelOn(device),
    apkAvailable: state.companionApk ? state.companionApk.available : null,
    deviceLabel: label,
  });
  if (plan.action === "none") return;
  log(`配对后检测：${plan.title}（${label}）。`);
  const ok = await confirmModal(plan.title, plan.body, plan.okLabel, "btn primary");
  if (!ok) {
    log("已跳过装手机 App：之后在连接页「装手机 App」一行随时能一键推送。");
    toast("已跳过，之后在连接页「装手机 App」一行随时能装");
    return;
  }
  if (plan.action === "guide-sync") {
    await guideCompanionSync(device);
    return;
  }
  if (!plan.canInstall) {
    switchTab("connect");
    toast("在连接页「装手机 App」一行让手机扫二维码装");
    return;
  }
  if (await installCompanion(device.serial)) {
    await guideCompanionSync(device);
  }
}

function saveCompanionDownloadUrl(): void {
  const draft = (state.companionUrlDraft ?? "").trim();
  if (draft && normalizeCompanionDownloadUrl(draft) === null) {
    return toastErr("下载链接不合法：要 https:// 开头的完整链接，改好再保存");
  }
  state.settings.companionDownloadUrl = draft;
  state.companionUrlDraft = null;
  state.companionQrImage = "";
  persist();
  toastOk(draft ? "下载链接已保存，二维码已更新" : "已恢复默认占位链接");
  render();
}

function companionDownloadCard(): HTMLElement {
  // 装手机 App 一行（同步已通时整行消失）：标题+副题+次级「一键安装」，
  // 状态/扫码下载/链接/APK 路径全进折叠，不占首屏。
  const url = companionDownloadUrl();
  ensureCompanionQr(url);
  const placeholder = isPlaceholderDownloadUrl(url);
  const plan = companionInstallPlan({
    deviceLabel: state.device ? state.device.model || state.device.serial : null,
    apkAvailable: state.companionApk ? state.companionApk.available : null,
  });
  const apk = state.companionApk;
  const statusLine = !state.device
    ? "先连上投屏通道，这里就能一键推送安装；没连上先扫二维码下载。"
    : apk === null
      ? "正在确认随包 APK…"
      : !apk.available
        ? "随包 APK 没找到（安装包不完整），一键推送不可用，先扫二维码或重新安装 TwinLink。"
        : null;
  return h(
    "section",
    { class: "card slim-line-card" },
    cardHead(
      "download",
      "装手机 App（可选）",
      "投屏不用装；通知同步、剪贴板、文件快传要装",
      busyBtn("companion-install", "一键安装", () => installCompanion(), "btn small grid-btn", !plan.canInstall),
    ),
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "扫二维码下载（兜底）"),
      statusLine ? h("p", { class: "hint" }, statusLine) : null,
      state.companionInstallNote ? h("p", { class: "hint hint-accent" }, state.companionInstallNote) : null,
      h(
        "div",
        { class: "qr-box" },
        state.companionQrImage
          ? h("img", { class: "qr-img-sm", src: state.companionQrImage, alt: "手机 App 下载二维码" })
          : h("p", { class: "hint" }, "下载二维码生成中…"),
        h("p", { class: "hint center" }, "手机扫码下载 TwinLink 手机版，装好打开扫「App 扫码」配对。"),
      ),
      placeholder
        ? h("p", { class: "hint" }, "下载链接还是占位（官网待定、仓库未上传），扫码暂时下不到东西；先用上面的一键安装，或在下面改成真实链接。")
        : null,
      h("input", {
        class: "field",
        placeholder: "下载链接（可改）",
        value: state.companionUrlDraft ?? state.settings.companionDownloadUrl,
        oninput: (ev: Event) => (state.companionUrlDraft = (ev.target as HTMLInputElement).value),
        onkeydown: (ev: Event) => {
          if ((ev as KeyboardEvent).key === "Enter") saveCompanionDownloadUrl();
        },
      }),
      h(
        "div",
        { class: "toolbar fill-row" },
        h("button", { class: "btn small", onclick: saveCompanionDownloadUrl }, "保存链接"),
        busyBtn(
          "companion-download",
          bridge.PLATFORM === "windows" ? "打开随包 APK 位置" : "下载随包 APK 到电脑",
          async () => {
            try {
              await bridge.downloadCompanionApk();
              if (bridge.PLATFORM === "web") toastOk("随包 APK 已开始下载到电脑");
            } catch (err) {
              failToast("打开随包 APK", err, "确认安装包完整，或扫二维码下载");
            }
          },
          "btn small",
          apk !== null && !apk.available,
        ),
        h(
          "button",
          {
            class: "btn small",
            onclick: () => void bridge.copyText(url).then(() => toastOk("下载链接已复制")),
          },
          "复制下载链接",
        ),
      ),
      h(
        "p",
        { class: "hint" },
        apk === null
          ? "随包 APK：正在确认…"
          : apk.available
            ? `随包 APK：${apk.fileName}${apk.size ? `（${formatBytes(apk.size)}）` : ""}${apk.path ? ` · ${apk.path}` : ""}`
            : "随包 APK：没找到（安装包不完整）。",
      ),
    ),
  );
}

/* ---------------- 新手引导：首次弹窗三步，设置页可重新看 ---------------- */

function finishOnboarding(): void {
  state.onboardStep = null;
  state.settings.onboarded = true;
  persist();
  render();
}

/** 引导弹窗（覆盖层）：首次打开自动弹，走完/跳过后不再弹；设置页「新手引导」重开。 */
function updateOnboardingModal(): void {
  document.querySelector(".onboard-overlay")?.remove();
  if (state.onboardStep === null) return;
  const step = Math.min(state.onboardStep, ONBOARD_STEPS.length - 1);
  const current = ONBOARD_STEPS[step]!;
  const overlay = h(
    "div",
    { class: "modal-overlay onboard-overlay", role: "dialog", "aria-label": "新手引导" },
    h(
      "div",
      { class: "modal onboard-modal" },
      h("h3", {}, current.title),
      h("p", {}, current.body),
      h(
        "div",
        { class: "onboard-dots" },
        ...ONBOARD_STEPS.map((_, i) =>
          h("span", { class: `onboard-dot${i === step ? " active" : ""}` }),
        ),
      ),
      h(
        "div",
        { class: "modal-actions onboard-actions" },
        h("button", { class: "btn ghost", onclick: finishOnboarding }, "跳过"),
        step > 0
          ? h(
              "button",
              {
                class: "btn",
                onclick: () => {
                  state.onboardStep = step - 1;
                  render();
                },
              },
              "上一步",
            )
          : null,
        step < ONBOARD_STEPS.length - 1
          ? h(
              "button",
              {
                class: "btn primary",
                onclick: () => {
                  state.onboardStep = step + 1;
                  render();
                },
              },
              "下一步",
            )
          : h("button", { class: "btn primary", onclick: finishOnboarding }, "开始使用"),
      ),
    ),
  );
  document.body.append(overlay);
}

/** 设置页：新手引导重新看（已从同步页移出）。 */
function advancedSettingsCard(): HTMLElement {
  // Mac 高级卡：重新看引导/重新连接/全部断开投屏三行 ActionRow →
  // 操作记录折叠 → 接收状态一行。本端运行记录复制收进折叠。
  return h(
    "div",
    { class: "fold-body" },
    actionRow(
      "book-open",
      "neutral",
      "重新看引导",
      "再看一遍三步引导：连接、投屏、发送与同步",
      gridBtn("打开", "", () => {
        state.onboardStep = 0;
        render();
      }),
    ),
    actionRow(
      "refresh",
      "neutral",
      "重新连接",
      "扫描并恢复两条通道",
      gridBtn("重新连接", "", () => void reconnectNow()),
    ),
    actionRow(
      "x-circle",
      "neutral",
      "全部断开投屏",
      "同步配对记录保留",
      gridBtn("全部断开", "", () => void confirmDisconnectAll()),
    ),
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "操作记录"),
      h("div", { class: "log-box", id: "log-box" }, state.logs.join("\n") || "操作记录会显示在这里。"),
      h(
        "div",
        { class: "toolbar fill-row" },
        h(
          "button",
          {
            class: "btn small",
            onclick: () => void bridge.copyText(state.logs.join("\n")).then(() => toast("记录已复制")),
          },
          "复制记录",
        ),
      ),
    ),
  );
}

/** 投屏页：主卡（设备名电量+开始/停止）→ 截图/找手机 → 录屏行 →
 *  画质与屏幕折叠 → 应用折叠（点开才加载）。无说明文/存储条/延迟/齿轮重复入口。 */
function mirrorMainRow(): HTMLElement {
  const mirroring = isMirroring();
  return h(
    "div",
    { class: "mirror-main-row" },
    h(
      "button",
      {
        class: `mirror-main-btn${!state.device ? " primary" : mirroring ? " stop" : " green"}`,
        onclick: () => {
          if (!state.device) fixChannel("mirror");
          else if (mirroring) void stopMirror();
          else void launchScrcpy(null);
        },
      },
      h("span", { "aria-hidden": "true" }, icon(!state.device ? "connect" : mirroring ? "square" : "mirror", 18)),
      h("span", {}, !state.device ? "先连手机再投屏" : mirroring ? "停止投屏" : "开始投屏"),
    ),
  );
}

function commonPairRow(): HTMLElement {
  const cell = (iconName: IconName, tone: string, title: string, subtitle: string, onclick: () => void, disabled: boolean) =>
    h(
      "button",
      { class: "common-cell", disabled, onclick },
      h("span", { class: `common-icon tone-${tone}`, "aria-hidden": "true" }, icon(iconName, 19)),
      h("span", { class: "common-title" }, title),
      h("span", { class: "common-subtitle" }, subtitle),
    );
  return h(
    "div",
    { class: "common-pair" },
    cell(
      "screenshot",
      "neutral",
      "截图",
      isBusy("screenshot") ? "正在截图…" : "存到桌面",
      () => void withBusy("screenshot", () => takeScreenshot()),
      !state.device || isBusy("screenshot"),
    ),
    cell(
      "bell",
      "neutral",
      "找手机",
      state.ringing ? "正在响铃震动" : "响铃震动找手机",
      () => void toggleRing(),
      // 同步单通道也能响铃（伴侣 /v1/ring），不要求投屏连上。
      !state.device && !pairedForActive()?.token,
    ),
  );
}

function mirrorSettingsCardEl(): HTMLElement {
  const s = state.settings.mirror;
  const switchRow = (label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement =>
    h(
      "div",
      { class: "switch-row" },
      h("span", {}, label),
      h(
        "label",
        { class: "switch" },
        h("input", {
          type: "checkbox",
          ...(checked ? { checked: true } : {}),
          onchange: (ev: Event) => onChange((ev.target as HTMLInputElement).checked),
        }),
        h("span", { class: "track" }),
      ),
    );
  const applySettings = () => {
    persist();
    if (isMirroring() && !state.recording) {
      log("投屏设置已更新，正在按新设置重启投屏窗口…");
      void launchScrcpy(null);
    }
  };
  return h(
    "div",
    { class: "fold-body", id: "mirror-settings-card" },
    h(
      "div",
      { class: "seg" },
      ...QUALITIES.map((q: Quality) =>
        h(
          "button",
          {
            class: s.quality === q ? "active" : "",
            onclick: () => {
              s.quality = q;
              applySettings();
              render();
            },
          },
          q,
        ),
      ),
    ),
    h(
      "div",
      { class: "seg mirror-mode-seg", role: "group", "aria-label": "投屏窗口形态" },
      ...(
        [
          ["custom", "自建一体窗"],
          ["native", "原生窗口"],
        ] as [MirrorWindowMode, string][]
      ).map(([mode, label]) =>
        h(
          "button",
          {
            class: s.windowMode === mode ? "active" : "",
            "aria-pressed": s.windowMode === mode ? "true" : "false",
            onclick: () => {
              if (s.windowMode === mode) return;
              s.windowMode = mode;
              persist(); // 选择记住，下次投屏照此形态
              log(
                mode === "custom"
                  ? "投屏窗口：自建一体窗（画面与控制同一扇窗，右侧无边框图标栏）。"
                  : "投屏窗口：原生窗口（scrcpy 原生窗，不加控制栏）。",
              );
              updateMirrorBar();
              render();
            },
          },
          label,
        ),
      ),
    ),
    h(
      "p",
      { class: "hint" },
      s.windowMode === "custom"
        ? "自建一体窗：画面与控制在同一扇窗，右侧 36 图标栏+底部三键，可直接点画面操作手机。"
        : "原生窗口：只开 scrcpy 原生投屏窗，不加任何控件；返回/主页等用投屏页或快捷键。",
    ),
    switchRow("熄屏投屏（手机屏幕关着照样操作）", s.screenOff, (v) => {
      s.screenOff = v;
      applySettings();
    }),
    switchRow("投屏时手机保持常亮", s.stayAwake, (v) => {
      s.stayAwake = v;
      applySettings();
    }),
    h("p", { class: "hint" }, "改完立刻生效，正在投屏会自动重启窗口。"),
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "画质参数（本端）"),
      h(
        "p",
        { class: "hint" },
        `默认流畅（低延迟）：${QUALITY_PRESETS["流畅"].maxSize} · ${QUALITY_PRESETS["流畅"].bitRate} · ${QUALITY_PRESETS["流畅"].maxFps}fps · 无视频缓冲；均衡/清晰更吃带宽，Wi-Fi 卡顿时先切回流畅。多开投屏自动降画质：2 台封顶均衡、3–4 台流畅（当前 ${state.mirroringSerials.size} 台投屏中，新开为${effectiveQuality(s.quality, state.mirroringSerials.size + 1)}）。`,
      ),
    ),
  );
}

function recordRowCard(): HTMLElement {
  // 录屏次级行：中性钮 + 红点（不占整卡、不常驻红色按钮）。
  return h(
    "section",
    { class: "card slim-line-card" },
    actionRow(
      "video",
      "neutral",
      "录屏",
      state.recording
        ? "正在录制，停止后存到桌面"
        : state.settings.mirror.windowMode === "custom"
          ? "一体窗内录画面存桌面（WebM，无声音；原生窗口录屏含声音）"
          : "录手机画面和声音成 MP4 存桌面",
      busyBtn(
        "record",
        h(
          "span",
          { class: "record-btn-label" },
          h("span", { class: "record-dot", "aria-hidden": "true" }),
          h("span", {}, state.recording ? "停止" : "录制"),
        ),
        () => toggleRecord(),
        "btn small grid-btn",
        !state.device,
      ),
    ),
  );
}

function mirrorTab(): HTMLElement[] {
  const name = state.device ? deviceDisplayName(state.device) : (pairedForActive()?.name ?? "未连接");
  return [
    deviceCardEl(),
    commonPairRow(),
    recordRowCard(),
    foldCard(
      "画质与屏幕",
      "画质三档 / 窗口形态 / 熄屏投屏 / 保持常亮",
      mirrorQualityOpen,
      (v) => (mirrorQualityOpen = v),
      () => [mirrorSettingsCardEl()],
    ),
    foldCard(
      "应用",
      `点图标在当前设备（${name}）上打开`,
      appsOpen,
      (v) => {
        appsOpen = v;
        if (v && state.device && state.apps.length === 0) void loadApps();
      },
      () => appsTab(),
    ),
  ];
}

function syncCard(): HTMLElement {
  // 同步一张清单卡：通知同步（展开=范围+白名单）、剪贴板同步（展开=方向），
  // 每个开关只出现一次。未配对时整页只有「去扫码」主卡，不摆灰开关。
  const s = state.settings.sync;
  const syncOn = syncChannelOn();
  const paired = state.settings.pairedDevices.some((x) => x.token);
  const switchRow = (label: string, checked: boolean, onChange: (v: boolean) => void): HTMLElement =>
    h(
      "div",
      { class: "switch-row" },
      h("span", {}, label),
      h(
        "label",
        { class: "switch" },
        h("input", {
          type: "checkbox",
          ...(checked ? { checked: true } : {}),
          onchange: (ev: Event) => onChange((ev.target as HTMLInputElement).checked),
        }),
        h("span", { class: "track" }),
      ),
    );
  const update = (patch: Partial<SyncSettings>) =>
    void applySyncSettings({ ...state.settings.sync, ...patch }, "desktop");
  if (!paired) {
    return h(
      "section",
      { class: "card sync-card", id: "sync-settings-card" },
      cardHead("sync", "同步还没连上", "通知和剪贴板同步，要先用手机 App 扫码配对"),
      h(
        "button",
        { class: "btn primary sync-scan-btn", onclick: () => fixChannel("sync") },
        "去扫码",
      ),
      state.sendQueue.length > 0
        ? h("p", { class: "hint hint-warn-text" }, `有 ${state.sendQueue.length} 条内容暂存，手机上线自动发。`)
        : null,
    );
  }
  const clipboardOn = s.clipboardDesktopToPhone && s.clipboardPhoneToDesktop;
  const clipboardAny = s.clipboardDesktopToPhone || s.clipboardPhoneToDesktop;
  const name = state.device ? deviceDisplayName(state.device) : (pairedForActive()?.name ?? "未连接");
  const importantInput = h("input", {
    class: "field grow",
    placeholder: "重要应用包名，逗号分隔",
    value: s.importantApps.join(", "),
  }) as HTMLInputElement;
  const modeLabels: Record<string, string> = { all: "全部", code: "只验证码", important: "重要应用" };
  return h(
    "section",
    { class: "card sync-card", id: "sync-settings-card" },
    cardHead(
      "sync",
      "同步",
      `作用于当前设备（${name}）`,
      syncOn
        ? h("span", { class: "badge-sync" }, "已连接")
        : gridBtn("重新连接", "", () => void reconnectNow()),
    ),
    syncOn
      ? null
      : h(
          "button",
          { class: "sync-fix-hint", onclick: () => fixChannel("sync") },
          h("span", { "aria-hidden": "true" }, icon("scan-qr", 15)),
          h("span", { class: "grow" }, "同步未连接：确认手机 App 开着、同一 Wi-Fi，或点这里重新扫码"),
          h("span", { class: "status-hint-arrow" }, icon("chevron-right", 14)),
        ),
    switchRow("通知同步（手机通知弹到电脑）", s.notificationSync, (v) => {
      update({ notificationSync: v });
      toast(v ? "通知同步已开" : "通知同步已关，手机通知不再弹到电脑");
    }),
    ...(s.notificationSync
      ? [
          h(
            "div",
            { class: "seg" },
            ...NOTIFICATION_MODES.map((m) =>
              h(
                "button",
                {
                  class: s.notificationMode === m.value ? "active" : "",
                  onclick: () => update({ notificationMode: m.value as NotificationMode }),
                },
                modeLabels[m.value] ?? m.label,
              ),
            ),
          ),
          ...(s.notificationMode === "important"
            ? [
                switchRow("白名单外验证码也同步", s.verificationCodeAlways, (v) =>
                  update({ verificationCodeAlways: v }),
                ),
                h(
                  "div",
                  { class: "row" },
                  importantInput,
                  h(
                    "button",
                    {
                      class: "btn small grid-btn",
                      onclick: () => {
                        const apps = parseImportantApps(importantInput.value);
                        update({ importantApps: apps });
                        toast(apps.length ? `重要应用已保存：${apps.length} 个` : "重要应用名单已清空");
                      },
                    },
                    "保存",
                  ),
                ),
              ]
            : []),
        ]
      : []),
    switchRow("剪贴板同步（两边复制粘贴互通）", clipboardOn, (v) => {
      update({ clipboardDesktopToPhone: v, clipboardPhoneToDesktop: v });
      toast(v ? "剪贴板同步已开（双向）" : "剪贴板同步已关（双向）");
    }),
    ...(clipboardAny
      ? [
          switchRow("剪贴板 电脑 → 手机", s.clipboardDesktopToPhone, (v) =>
            update({ clipboardDesktopToPhone: v }),
          ),
          switchRow("剪贴板 手机 → 电脑", s.clipboardPhoneToDesktop, (v) =>
            update({ clipboardPhoneToDesktop: v }),
          ),
        ]
      : []),
    h("p", { class: "hint" }, "改动会同步到已配对手机，手机上改也会同步回来。"),
    state.sendQueue.length > 0
      ? h("p", { class: "hint hint-warn-text" }, `有 ${state.sendQueue.length} 条内容暂存，手机上线自动发。`)
      : null,
  );
}

async function launchScrcpy(recordPath: string | null): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial) return toast("还没连上手机，先在连接页选一种方式连上");
  // 自建一体窗：不走 scrcpy 进程。已在一体窗投屏时，recordPath 表示
  // 开录屏分流、无 recordPath 表示按新设置重启流；没投屏则开窗，
  // recordPath 非空时出画后自动开录。
  if (isEmbeddedMode()) {
    const channel = state.device
      ? mirroringSerialFor(state.device, state.mirroringSerials)
      : null;
    if (channel && state.embeddedSerials.has(channel)) {
      if (recordPath) {
        if (!bridge.isMirrorWindowOpen(channel)) {
          return toastErr("一体窗还没打开，先弹出一体窗再录屏");
        }
        bridge.sendMirrorCommand(channel, { type: "record-toggle" });
      } else {
        const count = state.mirroringSerials.size;
        embeddedQuality.set(
          channel,
          mirrorSettingsForCount(mirrorSettingsForSync(), count).quality,
        );
        embeddedNonce.set(channel, (embeddedNonce.get(channel) ?? 0) + 1);
        embeddedStarting.set(channel, Date.now());
        log("投屏设置已更新，一体窗正在按新设置重启画面…");
        updateMirrorBar();
      }
      render();
      return;
    }
    if (channel) {
      // 原生窗在投、模式已切自建：先停原生再开一体窗
      await stopMirrorChannel(channel);
    }
    if (
      !canStartMirror(
        state.mirroringSerials,
        deviceSerial,
        MAX_DEVICES,
        state.device ? deviceSerials(state.device) : [],
      )
    ) {
      return toastErr(`最多同时投屏 ${MAX_DEVICES} 台，先停掉一台再开这台`);
    }
    await startEmbeddedFor(deviceSerial, recordPath !== null);
    return;
  }
  const program = scrcpy();
  if (!program) return toast("没找到 scrcpy，请在设置页工具路径里指定");
  const channels = state.device ? deviceSerials(state.device) : [deviceSerial];
  if (!canStartMirror(state.mirroringSerials, deviceSerial, MAX_DEVICES, channels)) {
    return toastErr(`最多同时投屏 ${MAX_DEVICES} 台，先停掉一台再开这台`);
  }
  const mirroringChannel = state.device
    ? mirroringSerialFor(state.device, state.mirroringSerials)
    : null;
  const count = mirroringChannel
    ? state.mirroringSerials.size
    : state.mirroringSerials.size + 1;
  const settings = mirrorSettingsForCount(mirrorSettingsForSync(), count);
  try {
    // 重启投屏先停实际通道那扇窗，再用优先 serial 开新的。
    if (mirroringChannel) {
      await stopMirrorChannel(mirroringChannel);
      state.mirroringSerials.delete(mirroringChannel);
    }
    await bridge.startScrcpy(
      program,
      buildScrcpyArgs(
        deviceSerial,
        settings,
        recordPath ?? undefined,
        `TwinLink 双生 · ${state.device ? deviceDisplayName(state.device) : "手机投屏"}`,
      ),
      adb(),
      deviceSerial,
    );
    state.mirroringSerials.add(deviceSerial);
    state.recording = recordPath !== null;
    state.recordingSerial = recordPath !== null ? deviceSerial : "";
    if (recordPath) {
      state.recordPath = recordPath;
      log(`录屏已开始，文件将存到：${recordPath}`);
    } else {
      log(`投屏已启动（${settings.quality}画质，共 ${count} 台），手机画面在新窗口里。`);
      toastOk(count > 1 ? `投屏已启动（共 ${count} 台，画质${settings.quality}）` : "投屏已启动");
    }
  } catch (err) {
    log(`投屏启动失败：${humanizeError(err)}`);
    toastErr(`投屏启动失败：${humanizeError(err)}`);
  }
  updateMirrorBar();
  render();
}

async function stopMirror(): Promise<void> {
  const mirroringChannel = state.device
    ? mirroringSerialFor(state.device, state.mirroringSerials)
    : null;
  if (mirroringChannel) {
    if (stoppingEmbedded.has(mirroringChannel)) return toast("正在停止投屏…");
    await stopMirrorChannel(mirroringChannel);
    state.mirroringSerials.delete(mirroringChannel);
  }
  if (
    state.recordingSerial &&
    state.device &&
    deviceMatchesSerial(state.device, state.recordingSerial) &&
    !state.embeddedSerials.has(state.recordingSerial)
  ) {
    state.recording = false;
    state.recordingSerial = "";
  }
  log("投屏已停止。");
  toast("投屏已停止");
  updateMirrorBar();
  render();
}

async function toggleRecord(): Promise<void> {
  // 一体窗录屏分流：窗内 canvas 录制，停录不关投屏，结果由窗回报
  if (state.recording && state.embeddedSerials.has(state.recordingSerial)) {
    bridge.sendMirrorCommand(state.recordingSerial, { type: "record-toggle" });
    return;
  }
  if (state.recording) {
    const path = state.recordPath;
    const resumeMirror = state.recordWasMirroring;
    await bridge.stopScrcpy(state.recordingSerial || undefined);
    if (state.recordingSerial) state.mirroringSerials.delete(state.recordingSerial);
    state.recording = false;
    state.recordingSerial = "";
    state.recordWasMirroring = false;
    // 收尾对账：熄屏录屏只剩空 MP4 头，不能假报已保存（真机实测 48 字节）。
    let size = await bridge.localFileSize(path).catch(() => null);
    for (let i = 0; i < 4 && recordFinishProblem(size); i++) {
      await sleep(500);
      size = await bridge.localFileSize(path).catch(() => null);
    }
    const problem = recordFinishProblem(size);
    updateMirrorBar();
    if (problem) {
      toastErr(problem);
      log(`录屏没录上：${problem}（文件 ${path}，${size ?? "查不到"} 字节）`);
    } else {
      toastOk("录屏已保存到桌面");
      log(`录屏已停止，文件在：${path}（${size} 字节）`);
      await bridge.revealInExplorer(path);
    }
    // 录屏是重启 scrcpy 带 --record 实现的，停录必须杀进程收尾；
    // 录前在投屏就恢复普通投屏，别把投屏一起关掉（2027-01-01 真机补测）。
    if (resumeMirror) {
      log("录屏已停止，恢复投屏。");
      await launchScrcpy(null);
    } else {
      render();
    }
    return;
  }
  if (!state.device) return toast("还没连上手机，没法录屏");
  state.recordWasMirroring = isMirroring();
  const dirs = await bridge.knownDirs();
  const path = await bridge.joinPath(dirs.desktop, recordFileName(new Date()));
  await launchScrcpy(path);
}

/* ================= 投屏一体窗口 / 快捷键 / 截图 / 粘贴二维码 ================= */

/**
 * 投屏一体窗口（第六批）：自建大窗口式面板，无折叠。
 * 标题栏（拖动手柄 + 设备名 + 状态 + 停投屏图标，整栏可拖、双击回默认位、
 * 按设备记位置）/ 舞台区（画面在 scrcpy 投屏窗口，本窗控制这台）+
 * 侧边图标工具（等距竖排、悬停出名称）/ 底部导航三键（多任务/主页/返回）等宽居中。
 * 多台投屏时标题栏下等宽 chips 切换作用设备。
 */
/** 一体窗动作接收：窗内完成的事只回报同步状态，走主链路的在这里执行。 */
function setupMirrorWindowActions(): void {
  bridge.onMirrorWindowClosed((closedSerial) => {
    mirrorWindowsOpen.delete(closedSerial);
    // 画面就在窗里：关窗即停该台投屏（窗内已收尾，这里兜底清状态）
    if (state.embeddedSerials.has(closedSerial)) {
      void bridge.stopEmbeddedMirror(closedSerial).catch(() => undefined);
      cleanupEmbedded(closedSerial);
      log(`一体窗已关闭，投屏已停止：${closedSerial}`);
      render();
    }
    updateMirrorBar();
  });
  bridge.onMirrorAction((action) => {
    switch (action.type) {
      case "ready":
        updateMirrorBar();
        return;
      case "target":
        state.mirrorBarTarget = action.serial;
        void bridge.focusMirrorWindow(action.serial);
        updateMirrorBar();
        return;
      case "stop":
        // 窗内已停会话并关窗，主窗口只清状态（不再 toggle，避免误重开）
        cleanupEmbedded(action.serial);
        void bridge.closeMirrorWindow(action.serial);
        log(`已停止投屏：${action.serial}`);
        updateMirrorBar();
        render();
        return;
      case "embed-started":
        embeddedStarting.delete(action.serial);
        if (pendingAutoRecord.delete(action.serial)) {
          bridge.sendMirrorCommand(action.serial, { type: "record-toggle" });
        }
        return;
      case "embed-error":
        cleanupEmbedded(action.serial);
        void bridge.closeMirrorWindow(action.serial);
        log(`一体窗投屏失败：${action.serial} ${action.message}`);
        toastErr(`投屏失败：${action.message}`);
        updateMirrorBar();
        render();
        return;
      case "record-state":
        state.recording = action.recording;
        state.recordingSerial = action.recording ? action.serial : "";
        if (action.path) {
          toastOk("录屏已保存到桌面");
          log(`录屏已停止，文件在：${action.path}`);
          void bridge.revealInExplorer(action.path).catch(() => undefined);
        }
        if (action.error) {
          toastErr(action.error);
          log(`录屏没录上：${action.error}`);
        }
        updateMirrorBar();
        render();
        return;
      case "capture-saved":
        toastOk(action.kind === "screenshot" ? "截图已保存到桌面" : "录屏已保存到桌面");
        log(`${action.kind === "screenshot" ? "截图" : "录屏"}已保存：${action.path}`);
        void bridge.revealInExplorer(action.path).catch(() => undefined);
        return;
      case "notice":
        if (action.error) toastErr(action.message);
        else toast(action.message);
        return;
      case "control": {
        const control = MIRROR_CONTROLS.find((c) => c.id === action.id);
        if (control) void pressControl(control, action.serial);
        return;
      }
    }
  });
}

function updateMirrorBar(): void {
  document.querySelectorAll(".mirror-unit").forEach((el) => el.remove());
  const embeddedTargets = [...state.embeddedSerials].filter((s) =>
    state.mirroringSerials.has(s),
  );
  // 原生窗口形态：只开 scrcpy 原生窗，不加组件控制栏；
  // 已开的一体窗会话保留到停掉为止（切模式只影响新开的）。
  if (embeddedTargets.length === 0) {
    document.body.classList.remove("has-mirror-bar");
    if (state.settings.mirror.windowMode === "native" || state.mirroringSerials.size === 0) {
      void bridge.closeMirrorWindow();
    }
    return;
  }
  // 每台一扇一体窗：已开只推状态，没开就开窗
  for (const target of embeddedTargets) {
    const winState = mirrorWindowStateFor(target);
    if (mirrorWindowsOpen.has(target)) {
      bridge.updateMirrorWindow(winState);
    } else {
      void bridge.openMirrorWindow(winState).then((opened) => {
        if (opened) {
          mirrorWindowsOpen.add(target);
          document.querySelectorAll(".mirror-unit").forEach((el) => el.remove());
          document.body.classList.remove("has-mirror-bar");
        }
      });
    }
  }
  void bridge.closeMirrorWindowsExcept(embeddedTargets);
  // 全部一体窗都开着：主窗口不挂面板
  const panelTarget = embeddedTargets.find((s) => !mirrorWindowsOpen.has(s));
  if (!panelTarget) {
    document.body.classList.remove("has-mirror-bar");
    return;
  }
  // 开窗失败/还没打开：页内同规格面板回退（控制不丢，点弹出重试开窗）
  const target = pickBarTarget(embeddedTargets, serial(), state.mirrorBarTarget) ?? panelTarget;
  const winState = mirrorWindowStateFor(target);
  document.body.classList.add("has-mirror-bar");
  const device = state.devices.find((d) => deviceMatchesSerial(d, target));
  const name = device ? deviceDisplayName(device) : target;
  const isCurrent = Boolean(state.device && deviceMatchesSerial(state.device, target));
  const recordingHere = state.recording && state.recordingSerial === target;
  const byId = (id: MirrorControl["id"]) => MIRROR_CONTROLS.find((c) => c.id === id)!;
  const stopBtn = h(
    "button",
    {
      type: "button",
      class: "mirror-btn stop",
      "data-tip": `停投屏 · ${name}`,
      "aria-label": `停止 ${name} 的投屏`,
      onclick: () => void toggleMirrorFor(target),
    },
    h("span", { class: "mirror-icon" }, icon(MIRROR_STOP_ICON, 12)),
  );
  const grip = h(
    "span",
    { class: "mirror-grip", "aria-hidden": "true" },
    icon("grip", 15),
  );
  const titlebar = h(
    "div",
    {
      class: "mirror-titlebar",
      "data-tip": "拖动投屏窗口 · 双击回默认位",
      "aria-label": `投屏窗口 · ${name}，拖动标题栏移动，双击回默认位`,
    },
    grip,
    h("span", { class: "mirror-window-title" }, `投屏 · ${name}`),
    h(
      "span",
      { class: `mirror-window-status${recordingHere ? " recording" : ""}` },
      recordingHere ? "录屏中" : `投屏中 · ${winState.quality}`,
    ),
    h(
      "button",
      {
        type: "button",
        class: "mirror-btn popout",
        "data-tip": "弹出一体投屏窗（画面+控制同一扇窗）",
        "aria-label": "弹出一体投屏窗",
        onclick: () => {
          void bridge.openMirrorWindow(winState, { reopen: true }).then((opened) => {
            if (opened) {
              mirrorWindowsOpen.add(target);
              document.querySelectorAll(".mirror-unit").forEach((el) => el.remove());
              document.body.classList.remove("has-mirror-bar");
            } else {
              toastErr("一体窗没打开，先用页内控制面板，再点弹出重试");
            }
          });
        },
      },
      h("span", { class: "mirror-icon" }, icon("expand", 13)),
    ),
    stopBtn,
  );
  const nav = h(
    "div",
    { class: "mirror-bar", "data-serial": target },
    ...NAV_CONTROL_IDS.map((id) => {
      const c = byId(id);
      return h(
        "button",
        {
          type: "button",
          class: "mirror-nav-btn",
          "data-tip": `${c.label} · ${name}（${c.shortcut}）`,
          "aria-label": c.label,
          onclick: () => void pressControl(c, target),
        },
        icon(MIRROR_NAV_ICONS[id], 17),
      );
    }),
  );
  const side = h(
    "div",
    { class: "mirror-side", "data-serial": target },
    ...SIDE_CONTROL_IDS.map((id) => {
      const c = byId(id);
      const label = id === "record" && recordingHere ? "停录屏" : c.label;
      return h(
        "button",
        {
          type: "button",
          class: `mirror-btn${id === "record" && recordingHere ? " recording" : ""}`,
          "data-tip": label + (c.shortcut ? `（${c.shortcut}）` : ""),
          "aria-label": label,
          onclick: () => void pressControl(c, target),
        },
        h("span", { class: "mirror-icon" }, icon(MIRROR_SIDE_ICONS[id], 15)),
      );
    }),
  );
  const stage = h(
    "div",
    { class: "mirror-stage" },
    h("div", { class: "mirror-stage-name" }, name),
    h(
      "div",
      { class: "mirror-stage-sub" },
      "一体投屏窗还没打开",
      h("br"),
      "点右上角弹出，画面与控制在同一扇窗",
    ),
  );
  const win = h(
    "div",
    {
      class: `mirror-window${isCurrent ? " current" : ""}`,
      "data-serial": target,
      role: "group",
      "aria-label": `投屏控制窗口 · ${name}`,
    },
    titlebar,
    ...(embeddedTargets.length > 1
      ? [
          h(
            "div",
            { class: "mirror-bar-head" },
            ...embeddedTargets.map((s) => {
              const d = state.devices.find((x) => deviceMatchesSerial(x, s));
              return h(
                "button",
                {
                  type: "button",
                  class: `mirror-chip${s === target ? " active" : ""}`,
                  "data-tip": `控制改作用于 ${d ? deviceDisplayName(d) : s}`,
                  "aria-label": `控制改作用于 ${d ? deviceDisplayName(d) : s}`,
                  onclick: () => {
                    state.mirrorBarTarget = s;
                    void bridge.focusMirrorWindow(s);
                    updateMirrorBar();
                  },
                },
                d ? deviceDisplayName(d) : s,
              );
            }),
          ),
        ]
      : []),
    h("div", { class: "mirror-body" }, stage, side),
    nav,
  );
  const unit = h("div", { class: "mirror-unit", "data-serial": target }, win);
  document.body.append(unit);
  placeMirrorUnit(unit, target);
  attachMirrorDrag(titlebar, unit, target);
}

/** 读这台投屏控制记住的位置（坏数据回 null 用默认位）。 */
function storedMirrorPosition(target: string): BarPosition | null {
  try {
    return parseBarPosition(localStorage.getItem(mirrorBarStorageKey(target)));
  } catch {
    return null;
  }
}

/** 把一体单元放到记住的位置并钳进视口；没记过就用 CSS 默认位（底部居中）。 */
function placeMirrorUnit(unit: HTMLElement, target: string): void {
  const pos = storedMirrorPosition(target);
  if (!pos) return;
  const rect = unit.getBoundingClientRect();
  const clamped = clampBarPosition(
    pos,
    { width: window.innerWidth, height: window.innerHeight },
    { width: rect.width, height: rect.height },
  );
  unit.classList.add("placed");
  unit.style.left = `${clamped.x}px`;
  unit.style.top = `${clamped.y}px`;
}

/**
 * 投屏一体窗口可拖动：按住标题栏拖整窗（标题栏内按钮不触发拖动），
 * 钳进视口不拖丢，松手按设备记住位置；双击标题栏回默认位。
 */
function attachMirrorDrag(
  grip: HTMLElement,
  unit: HTMLElement,
  target: string,
): void {
  grip.addEventListener("dblclick", (ev: MouseEvent) => {
    if ((ev.target as HTMLElement).closest("button")) return;
    try {
      localStorage.removeItem(mirrorBarStorageKey(target));
    } catch {
      /* 存不下就只回本次默认位 */
    }
    unit.classList.remove("placed");
    unit.style.left = "";
    unit.style.top = "";
  });
  grip.addEventListener("pointerdown", (ev: PointerEvent) => {
    if ((ev.target as HTMLElement).closest("button")) return;
    if (ev.button !== 0 && ev.pointerType === "mouse") return;
    ev.preventDefault();
    const rect = unit.getBoundingClientRect();
    const startPos: BarPosition = { x: rect.left, y: rect.top };
    const startX = ev.clientX;
    const startY = ev.clientY;
    const size = { width: rect.width, height: rect.height };
    let moved = false;
    unit.classList.add("placed", "dragging");
    unit.style.left = `${startPos.x}px`;
    unit.style.top = `${startPos.y}px`;
    grip.setPointerCapture(ev.pointerId);
    const onMove = (move: PointerEvent): void => {
      const dx = move.clientX - startX;
      const dy = move.clientY - startY;
      if (Math.abs(dx) + Math.abs(dy) > 2) moved = true;
      const pos = dragBarPosition(
        startPos,
        dx,
        dy,
        { width: window.innerWidth, height: window.innerHeight },
        size,
      );
      unit.style.left = `${pos.x}px`;
      unit.style.top = `${pos.y}px`;
    };
    const onUp = (): void => {
      grip.removeEventListener("pointermove", onMove);
      grip.removeEventListener("pointerup", onUp);
      grip.removeEventListener("pointercancel", onUp);
      unit.classList.remove("dragging");
      if (moved) {
        try {
          localStorage.setItem(
            mirrorBarStorageKey(target),
            serializeBarPosition({
              x: Number.parseFloat(unit.style.left) || startPos.x,
              y: Number.parseFloat(unit.style.top) || startPos.y,
            }),
          );
        } catch {
          /* 存不下就只留本次位置 */
        }
      }
    };
    grip.addEventListener("pointermove", onMove);
    grip.addEventListener("pointerup", onUp);
    grip.addEventListener("pointercancel", onUp);
  });
}

async function pressControl(
  control: MirrorControl,
  deviceSerial: string | null = serial(),
): Promise<void> {
  if (!deviceSerial) return toastErr("还没连上手机");
  // 一体窗在投：截图取帧/录屏分流在窗内做，键位经 control 注入
  if (state.embeddedSerials.has(deviceSerial) && bridge.isMirrorWindowOpen(deviceSerial)) {
    if (control.id === "screenshot") {
      bridge.sendMirrorCommand(deviceSerial, { type: "screenshot" });
      return;
    }
    if (control.id === "record") {
      bridge.sendMirrorCommand(deviceSerial, { type: "record-toggle" });
      return;
    }
    if (control.code !== null) {
      try {
        await bridge.embedKey(deviceSerial, control.code);
        log(`已按：${control.label}`);
      } catch (err) {
        toastErr(`${control.label}失败：${humanizeError(err)}`);
      }
      return;
    }
  }
  if (control.id === "screenshot") return takeScreenshot(deviceSerial);
  if (control.id === "fullscreen") return toggleFullscreen();
  if (control.id === "record" || control.id === "paste") {
    // 录屏/粘贴走当前设备链路：条作用于非当前台时先切过去再执行
    if (serial() !== deviceSerial) switchDevice(deviceSerial);
    return control.id === "record" ? toggleRecord() : pasteQrOrLink();
  }
  if (control.code === null) return;
  try {
    await runAdb(keyeventArgs(deviceSerial, control.code));
    log(`已按：${control.label}`);
  } catch (err) {
    toastErr(`${control.label}失败：${humanizeError(err)}`);
  }
}

/** 全屏：切换本窗口全屏（投屏画面在 scrcpy 窗口，可另行最大化）。 */
async function toggleFullscreen(): Promise<void> {
  try {
    if (document.fullscreenElement) await document.exitFullscreen();
    else await document.documentElement.requestFullscreen();
    updateMirrorBar();
  } catch {
    toastErr("全屏没打开：当前窗口不支持全屏，投屏画面可在投屏窗口里单独最大化");
  }
}

/** 截图：手机 screencap 到相册目录，再 pull 回电脑桌面。 */
async function takeScreenshot(deviceSerial: string | null = serial()): Promise<void> {
  if (!deviceSerial) return toastErr("还没连上手机，没法截图");
  // 一体窗在投：取当前帧截图（不走 adb screencap，不怕锁屏时序）
  if (state.embeddedSerials.has(deviceSerial) && bridge.isMirrorWindowOpen(deviceSerial)) {
    bridge.sendMirrorCommand(deviceSerial, { type: "screenshot" });
    return;
  }
  const name = screenshotFileName(new Date());
  const phonePath = `/sdcard/Pictures/Screenshots/${name}`;
  try {
    await runAdb(shellArgs(deviceSerial, "mkdir", "-p", "/sdcard/Pictures/Screenshots"));
    const shot = await runAdb(screenshotArgs(deviceSerial, phonePath), 20_000);
    if (shot.code !== 0) throw new Error(humanizeError(shot.stdout + shot.stderr) || "截图没成功");
    const dirs = await bridge.knownDirs();
    const dest = await bridge.joinPath(dirs.desktop, name);
    const pulled = await runAdb(pullArgs(deviceSerial, phonePath, dest), 60_000);
    if (pulled.code !== 0) throw new Error("截图取回电脑失败（手机相册里已有）");
    log(`截图已保存：${dest}（手机相册也有）`);
    toastOk("截图已保存到桌面");
    await bridge.revealInExplorer(dest).catch(() => undefined);
  } catch (err) {
    log(`截图失败：${humanizeError(err)}`);
    toastErr(`截图失败：${humanizeError(err)}。下一步：确认手机已连接且已解锁，再试一次`);
  }
}

function setupKeyboardAndPaste(): void {
  window.addEventListener("keydown", (ev) => {
    if (!isMirroring()) return;
    const control = controlForKey(ev, isEditableTarget(ev.target));
    if (!control) return;
    ev.preventDefault();
    void pressControl(control);
  });
  // Ctrl/Cmd+V 粘贴图片/文件/链接：不在输入框时接管；单图走解码/传相册，
  // 多文件/非图片文件走统一文件发送，链接直接手机打开。
  window.addEventListener("paste", (ev) => {
    if (isEditableTarget(ev.target)) return;
    const files = clipboardFiles<File>(ev.clipboardData);
    if (files.length > 0) {
      ev.preventDefault();
      void handlePastedFiles(files);
      return;
    }
    const text = ev.clipboardData?.getData("text") ?? "";
    if (text.trim()) {
      ev.preventDefault();
      void sendUnifiedText(text);
    }
  });
}


async function openUrlOnPhone(url: string): Promise<boolean> {
  const deviceSerial = serial();
  if (!deviceSerial) {
    toastErr("还没连上手机，链接没法打开。下一步：在连接页扫描手机连上，或先暂存");
    return false;
  }
  try {
    const { code } = await runAdb(openLinkArgs(deviceSerial, url));
    if (code === 0) {
      log(`链接已在手机打开：${url}`);
      toastOk("链接已在手机浏览器打开");
      return true;
    }
    log(`链接打开失败：${url}`);
    toastErr("链接打开失败：手机浏览器没响应。下一步：解锁手机再试，或把链接发到剪贴板手动打开");
    return false;
  } catch (err) {
    failToast("打开链接", err, "确认手机已连接且已解锁，再试一次");
    return false;
  }
}



/** 粘贴的文件（paste 事件）：单张图片走二维码/相册，其余落盘后统一发送（不在线暂存）。 */
async function handlePastedFiles(files: File[]): Promise<void> {
  const plan = planPastedFiles(files);
  if (plan.kind === "none") return;
  if (plan.kind === "image") {
    await handlePastedImage(files[0]!);
    return;
  }
  try {
    const paths: string[] = [];
    for (const file of files) paths.push(await bridge.saveIncomingFile(file));
    await handleIncomingFiles(paths);
  } catch (err) {
    failToast("粘贴发送文件", err, "确认手机已连接，再粘贴一次");
  }
}

/**
 * 粘贴/拖入的图片：先本地解码二维码，解出链接直接手机打开；
 * 解不出或浏览器不支持解码，就传手机相册，用户长按识别。
 * 手机不在线时先落盘暂存，连上后自动补发。
 */
async function handlePastedImage(file: File): Promise<void> {
  // 空文件先拦：不暂存、不落盘、不推手机（第五批传图完整性）。
  const emptyProblem = emptyImageProblem(file.name || "图片", file.size);
  if (emptyProblem) {
    addReceipt("failed", file.name || "图片");
    toastErr(emptyProblem);
    render();
    return;
  }
  const deviceSerial = serial();
  if (!deviceSerial) {
    try {
      const named = new File([file], pastedImageName(new Date(), file.type), { type: file.type });
      const localPath = await bridge.saveIncomingFile(named);
      state.sendQueue = enqueueSend(state.sendQueue, {
        kind: "image",
        payload: localPath,
        label: named.name,
        at: Date.now(),
      });
      persistSendQueue();
      addReceipt("queued", named.name);
      toast("手机不在线，图片已暂存，连上后自动发送");
      render();
    } catch (err) {
      addReceipt("failed", file.name || "图片");
      failToast("暂存图片", err, "连上手机后再粘贴一次");
      render();
    }
    return;
  }
  const decoded = await decodeQrImage(file);
  if (decoded) {
    const plan = planDecodedQr(decoded);
    log(`二维码已解码：${decoded.slice(0, 120)}`);
    if (plan.action === "open-url" && plan.url) {
      const ok = await openUrlOnPhone(plan.url);
      addReceipt(ok ? "opened" : "failed", `二维码链接 ${plan.url.slice(0, 40)}`);
      render();
      return;
    }
    const ok = await sendTextToPhone(decoded);
    addReceipt(ok ? "received" : "failed", "二维码文字进剪贴板");
    render();
    return;
  }
  try {
    const named = new File([file], pastedImageName(new Date(), file.type), { type: file.type });
    const localPath = await bridge.saveIncomingFile(named);
    await pushImageVerified(deviceSerial, localPath, named.name, file.size);
    log(`图片已传到手机相册 ${PHONE_PICTURES_DIR}/${named.name}（本地没解出二维码）。`);
    addReceipt("received", `${named.name} 进相册`);
    toastOk("已传到手机相册，打开相册长按识别二维码");
  } catch (err) {
    addReceipt("failed", file.name || "图片");
    failToast("传图片到手机", err, "确认手机已连接，再粘贴一次");
  }
  render();
}



/**
 * 传图完整性（第五批）：push 后查手机端字节数与源大小对账；
 * 对不上（0 字节/截断/查不到）删残文件重试，最多 IMAGE_PUSH_MAX_ATTEMPTS 次，
 * 最终失败也删残文件，手机相册不留 0 字节坏图。成功返回 true。
 */
async function pushImageVerified(
  deviceSerial: string,
  localPath: string,
  name: string,
  expectedSize: number | null,
): Promise<boolean> {
  const phonePath = `${PHONE_PICTURES_DIR}/${name}`;
  await runAdb(shellArgs(deviceSerial, "mkdir", "-p", PHONE_PICTURES_DIR));
  let lastProblem = "";
  for (let attempt = 1; attempt <= IMAGE_PUSH_MAX_ATTEMPTS; attempt++) {
    const { code, stdout, stderr } = await runAdb(
      // 推到校验/删残查的同一完整路径：本机落盘名可能带时间戳前缀，
      // 手机端用 name，pushArgs 按本机 basename 推会让对账查不到文件。
      pushArgsTo(deviceSerial, localPath, phonePath),
      300_000,
    );
    let remoteSize: number | null = null;
    if (code === 0) {
      const stat = await runAdb(remoteFileSizeArgs(deviceSerial, phonePath), 30_000)
        .catch(() => null);
      remoteSize = stat ? parseRemoteFileSize(stat.stdout) : null;
    } else {
      lastProblem = humanizeError(stdout + stderr) || "发送没成功";
    }
    const verdict = imageIntegrityVerdict({ expectedSize, remoteSize, attempt });
    if (verdict === "ok") {
      await runAdb(mediaScanArgs(deviceSerial, phonePath)).catch(() => undefined);
      return true;
    }
    if (code === 0) lastProblem = imageIntegrityProblem(name, expectedSize, remoteSize);
    // 残文件先删再重试/收尾：不让 0 字节或截断图留在相册里。
    await runAdb(deleteArgs(deviceSerial, phonePath)).catch(() => undefined);
    if (verdict === "retry") {
      log(`传图完整性没过（第 ${attempt} 次）：${lastProblem}，已删残文件自动重试。`);
    }
  }
  throw new Error(`${lastProblem}，重试 ${IMAGE_PUSH_MAX_ATTEMPTS} 次仍没传完整，手机上没留残文件`);
}

/** 「粘贴发送」：读剪贴板图片优先（二维码识别），其次文字/链接统一判断。 */
async function pasteQrOrLink(): Promise<void> {
  const image = await bridge.readClipboardImage();
  if (image) {
    await handlePastedImage(image);
    return;
  }
  const text = await bridge.readClipboardText();
  if (text && text.trim()) {
    await sendUnifiedText(text);
    return;
  }
  toastErr("剪贴板里没有图片或文字。下一步：先复制内容，再点粘贴发送，或直接 Ctrl/Cmd+V");
}

/** 文字发手机：方向开着走伴侣通道直达手机剪贴板；关着只复制到电脑并提示。返回是否送达手机。 */
async function sendTextToPhone(text: string): Promise<boolean> {
  if (!state.settings.sync.clipboardDesktopToPhone) {
    await bridge.copyText(text);
    toastErr("「电脑 → 手机」剪贴板同步已关，只复制到了电脑。下一步：在同步页打开剪贴板同步");
    return false;
  }
  const phone = pairedForActive();
  if (phone?.host && phone.token) {
    try {
      await bridge.sendClipboardToPhone(
        { host: phone.host, port: phone.port, token: phone.token },
        text,
      );
      lastClipboardSent = text;
      state.syncSeenAt = Date.now();
      log("文字已发到手机剪贴板。");
      toastOk("已发到手机剪贴板");
      return true;
    } catch (err) {
      log(`伴侣通道发剪贴板失败，改走电脑剪贴板：${humanizeError(err)}`);
      if (isSyncAuthError(err)) {
        noteSyncAuthFailure(phone.host);
        await bridge.copyText(text);
        lastClipboardSent = text;
        toastErr("同步配对已失效，文字只复制到了电脑。下一步：连接页用手机 App 扫码重新配对同步");
        return false;
      }
    }
  }
  if (state.device && scrcpyClipboardAutosync(state.settings.sync) && isMirroring()) {
    await bridge.copyText(text);
    lastClipboardSent = text;
    log("文字已复制到电脑剪贴板；投屏双向同步开着，手机上直接粘贴即可。");
    toastOk("已复制，投屏窗口里粘贴到手机");
    return true;
  }
  await bridge.copyText(text);
  lastClipboardSent = text;
  toastErr("同步通道还没通，只复制到了电脑。下一步：点顶部同步胶囊补齐，或连接页 App 扫码");
  return false;
}

/**
 * 统一发送入口（文字/链接）：自动判断去向，不在线暂存并给回执。
 * 链接→手机浏览器打开；文字→手机剪贴板。
 */
async function sendUnifiedText(raw: string): Promise<void> {
  const text = raw.trim();
  const plan = planSendText(text);
  if (plan.kind === "empty") {
    toast("先粘贴或输入要发送的内容");
    return;
  }
  const label = plan.kind === "url" ? (plan.url ?? text).slice(0, 48) : text.slice(0, 24);
  const route = sendRoute(plan.kind, {
    mirrorOn: Boolean(state.device),
    syncOn:
      syncChannelOn() ||
      Boolean(
        pairedForActive()?.token &&
          !state.syncAuthFailedHosts.has(pairedForActive()?.host ?? ""),
      ),
  });
  if (route === "queue") {
    state.sendQueue = enqueueSend(state.sendQueue, {
      kind: plan.kind === "url" ? "url" : "text",
      payload: plan.kind === "url" ? (plan.url ?? text) : text,
      label,
      at: Date.now(),
    });
    persistSendQueue();
    addReceipt("queued", label);
    toast("手机未连接，已暂存，连上后自动发送");
    render();
    return;
  }
  if (plan.kind === "url" && plan.url) {
    const ok = await openUrlOnPhone(plan.url);
    addReceipt(ok ? "opened" : "failed", label);
  } else {
    const ok = await sendTextToPhone(text);
    addReceipt(ok ? "received" : "failed", `${label} 进剪贴板`);
  }
  render();
}

/** 手机连上后补发暂存队列：逐个发、带进度，失败的留回队列。 */
let flushingQueue = false;
async function flushSendQueue(): Promise<void> {
  if (flushingQueue || (!state.device && !pairedForActive()) || state.sendQueue.length === 0) return;
  // 只补发当前通道能送的：同步单通道时文件/链接留暂存静默等投屏，
  // 不再每轮扫描硬补发失败弹红提示。
  const { ready: items, waiting } = partitionSendQueue(state.sendQueue, {
    mirrorOn: Boolean(state.device),
    syncOn:
      syncChannelOn() ||
      Boolean(
        pairedForActive()?.token &&
          !state.syncAuthFailedHosts.has(pairedForActive()?.host ?? ""),
      ),
  });
  if (items.length === 0) return;
  flushingQueue = true;
  state.sendQueue = waiting;
  persistSendQueue();
  const failed: QueuedSend[] = [];
  try {
    for (let i = 0; i < items.length; i++) {
      const item = items[i]!;
      setProgress("补发暂存内容", i, items.length);
      try {
        if (item.kind === "url") {
          if (!(await openUrlOnPhone(item.payload))) failed.push(item);
          else addReceipt("opened", item.label);
        } else if (item.kind === "text") {
          if (!(await sendTextToPhone(item.payload))) failed.push(item);
          else addReceipt("received", item.label);
        } else {
          const ok = await sendLocalFile(item.payload);
          if (!ok) failed.push(item);
        }
      } catch {
        failed.push(item);
      }
    }
    setProgress("补发暂存内容", items.length, items.length);
    if (failed.length === 0) toastOk(`暂存的 ${items.length} 条已全部送到手机`);
    else toastErr(`暂存补发：${items.length - failed.length}/${items.length} 成功，失败的已留回暂存`);
  } finally {
    state.sendQueue = [...failed, ...state.sendQueue];
    persistSendQueue();
    clearProgress();
    flushingQueue = false;
    render();
  }
}


/** 高级控制：常用项都在底部一体控制条，这里只留低频的找手机与快捷键说明，不重复。 */
async function toggleRing(): Promise<void> {
  const paired = pairedForActive();
  const phone =
    paired?.host && paired.token
      ? { host: paired.host, port: paired.port, token: paired.token }
      : null;
  if (state.ringing) {
    ringGen += 1;
    state.ringing = false;
    if (phone) await bridge.ringPhone(phone, "stop").catch(() => undefined);
    const deviceSerial = serial();
    if (deviceSerial) await runAdb(vibrateCancelArgs(deviceSerial)).catch(() => undefined);
    log("找手机响铃已停止。");
    render();
    return;
  }
  // 优先走伴侣协议 /v1/ring：手机闹钟通道真播放铃声（静音/震动模式也出声）。
  // 旧实现只有 adb 震动+调音量、从未真正播放，所以没声；adb 只作未配对兜底。
  if (phone) {
    try {
      await bridge.ringPhone(phone, "start", 30);
      state.ringing = true;
      ringGen += 1;
      const gen = ringGen;
      log("手机正在响铃震动（闹钟铃声，静音也出声），点「停止响铃」结束，30 秒自动停。");
      render();
      await sleep(31_000);
      if (gen === ringGen && state.ringing) {
        state.ringing = false;
        render();
      }
      return;
    } catch (err) {
      log(
        `响铃没发出去（${err instanceof Error ? err.message : String(err)}）。下一步：确认手机已扫码配对同步、与电脑同一 Wi-Fi、手机 App 在运行；下面改用震动兜底。`,
      );
    }
  }
  const deviceSerial = serial();
  if (!deviceSerial) return toast("还没连上手机：先连接投屏，或扫码配对同步后点找手机真响铃");
  state.ringing = true;
  ringGen += 1;
  const gen = ringGen;
  log("未配对同步，只能震动找手机（没有铃声）。扫码配对同步后点找手机可真响铃，静音也出声。");
  render();
  for (let i = 0; i < 30 && gen === ringGen && state.ringing; i++) {
    await runAdb(vibrateArgs(deviceSerial, 800)).catch(() => undefined);
    await runAdb(volumeUpArgs(deviceSerial)).catch(() => undefined);
    await sleep(1200);
  }
  if (gen === ringGen) {
    state.ringing = false;
    render();
  }
}

function sendCard(): HTMLElement {
  // 发送卡（第七批撑满）：纸飞机头 → 胶囊输入框占满 → 发送主按钮撑满 →
  // 粘贴/发图片/发文件三等分撑满 → 一行说明 → 不在线提示 → 回执。
  // 发送钮禁用态只在渲染时算：输入/粘贴后必须就地启停，
  // 否则打了字按钮还是灰的、只能按回车（2027-01-01 真机补测）。
  let sendBtn: HTMLButtonElement | null = null;
  const input = h("input", {
    class: "field grow",
    placeholder: "粘贴链接或文字到这里",
    value: state.sendText,
    oninput: (ev: Event) => {
      state.sendText = (ev.target as HTMLInputElement).value;
      if (sendBtn) sendBtn.disabled = !state.sendText.trim() || isBusy("send");
    },
    onkeydown: (ev: Event) => {
      if ((ev as KeyboardEvent).key === "Enter") void withBusy("send", () => sendToPhone());
    },
    onpaste: (ev: Event) => {
      const files = clipboardFiles<File>((ev as ClipboardEvent).clipboardData);
      if (files.length > 0) {
        ev.preventDefault();
        void handlePastedFiles(files);
      }
    },
  }) as HTMLInputElement;
  input.value = state.sendText;
  sendBtn = busyBtn(
    "send",
    "发送",
    () => sendToPhone(),
    "btn primary send-main-btn",
    !state.sendText.trim(),
  ) as HTMLButtonElement;
  const name = state.device ? deviceDisplayName(state.device) : (pairedForActive()?.name ?? "未连接");
  const online = Boolean(state.device) || syncChannelOn();
  const card = h(
    "section",
    {
      class: "card send-card",
      ondragover: (ev: Event) => ev.preventDefault(),
      ondrop: (ev: Event) => {
        ev.preventDefault();
        if (bridge.isTauri()) return; // Windows 拖放走 Tauri 全局事件（带本机路径）
        const files = [...((ev as DragEvent).dataTransfer?.files ?? [])];
        if (files.length === 0) return;
        void (async () => {
          try {
            if (files.length === 1 && isImageFile(files[0]!.name, files[0]!.type)) {
              await handlePastedImage(files[0]!);
              return;
            }
            const paths: string[] = [];
            for (const file of files) paths.push(await bridge.saveIncomingFile(file));
            await handleIncomingFiles(paths);
          } catch (err) {
            failToast("拖入发送", err, "确认手机已连接，再拖一次");
          }
        })();
      },
    },
    cardHead(
      "send",
      SEND_TITLE,
      `发给当前设备：${name}`,
      state.sendQueue.length > 0
        ? h("span", { class: "badge-pending" }, `暂存 ${state.sendQueue.length} 条`)
        : null,
    ),
    h("div", { class: "send-input-row" }, input),
    sendBtn,
    h(
      "div",
      { class: "toolbar fill-row send-actions" },
      busyBtn("paste-send", "粘贴", () => pasteQrOrLink(), "btn small"),
      busyBtn(
        "pick-images",
        "发图片",
        async () => {
          const paths = await bridge.pickImages();
          if (paths.length) await handleIncomingFiles(paths);
        },
        "btn small",
      ),
      busyBtn(
        "pick-files",
        "发文件",
        async () => {
          const paths = await bridge.pickFiles();
          if (paths.length) await handleIncomingFiles(paths);
        },
        "btn small",
      ),
    ),
    h(
      "p",
      { class: "hint" },
      "链接在手机打开 · 文字进剪贴板 · 图片进相册 · 文件进 Download · APK 用「发文件」选了自动安装，也可以粘贴或拖到这张卡片上",
    ),
    online
      ? null
      : h("p", { class: "hint hint-warn-text" }, "手机现在未连接：发的内容会先暂存，上线自动发，不会丢。"),
  );
  if (state.sendQueue.length > 0) {
    card.append(
      h(
        "div",
        { class: "toolbar fill-row" },
        h("span", { class: "muted grow" }, `暂存 ${state.sendQueue.length} 条，手机连上后自动发送`),
        h(
          "button",
          {
            class: "btn small grid-btn",
            onclick: () => {
              state.sendQueue = [];
              persistSendQueue();
              toast("暂存已清空");
              render();
            },
          },
          "清空暂存",
        ),
      ),
    );
  }
  if (state.sendReceipts.length > 0) {
    card.append(
      h(
        "div",
        { class: "receipts" },
        ...state.sendReceipts.map((r) =>
          h(
            "div",
            { class: "receipt-line" },
            h("span", { class: `receipt-mark ${r.status}` }, icon(r.status === "queued" ? "clock" : r.status === "failed" ? "x-circle" : "check", 14)),
            h("span", {}, r.text),
          ),
        ),
      ),
    );
  }
  return card;
}

async function sendToPhone(): Promise<void> {
  const text = state.sendText.trim();
  if (!text) return toast("先粘贴或输入要发送的内容");
  state.sendText = "";
  await sendUnifiedText(text);
}



/** Agent 状态预加载：折叠未展开也要知道接入没接入（接入后自动展开一行）。 */
function ensureAgentInfo(): void {
  if (state.agentInfo || state.agentInfoLoading || state.agentInfoError) return;
  state.agentInfoLoading = true;
  void bridge
    .agentInfo()
    .then((info) => {
      state.agentInfo = info;
    })
    .catch(() => {
      state.agentInfoError = true;
    })
    .finally(() => {
      state.agentInfoLoading = false;
      // 已接入时 Agent 行自动展开；未接入只占一行入口。
      if (state.agentInfo?.standaloneRunning && settingsSection === "")
        settingsSection = "agent";
      if (activeTab === "settings") render();
    });
}

function agentCard(): HTMLElement {
  ensureAgentInfo();
  const info = state.agentInfo;
  const address = info?.address ?? AGENT_API_ADDRESS;
  const running = info?.standaloneRunning ?? false;
  const copy = (text: string, label: string) => async () => {
    await bridge.copyText(text);
    state.agentStatus = `已复制${label}，发给你的 Agent 即可。`;
    log(`Agent 接入：${label}已复制到剪贴板。`);
    toastOk(`已复制${label}`);
    render();
  };
  const status = humanAgentStatus({
    infoLoaded: Boolean(info),
    infoError: state.agentInfoError,
    serviceRunning: running,
    phoneOnline: Boolean(state.device),
  });
  // Agent 折叠内容：状态一句 → 复制一句话（折叠内唯一彩色主钮）→ 高级折叠。
  return h(
    "div",
    { class: "fold-body agent-card" },
    cardHead(
      "sparkles",
      "让 Agent 操作手机",
      "把一句话发给你的 Agent，它自己装好就能操作手机",
      h("span", { class: running ? "badge-sync" : "badge-muted" }, running ? "已接入" : "未接入"),
    ),
    h("p", { class: "hint agent-status" }, status),
    h(
      "button",
      { class: "agent-copy-btn", onclick: () => void withBusy("agent-sentence", copy(buildAgentSentence(), "给 Agent 的一句话")) },
      h("span", { "aria-hidden": "true" }, icon("copy", 16)),
      h("span", {}, "复制给 Agent 的一句话"),
    ),
    h("p", { class: "hint" }, "复制后粘贴发给 Agent 即可，它会先确认手机在线，再告诉你它能做什么。"),
    state.agentStatus ? h("p", { class: "hint hint-accent" }, state.agentStatus) : null,
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "高级：MCP 配置 / API 地址 / token"),
      h(
        "p",
        { class: "hint" },
        "MCP 配置：给支持 MCP 的 Agent（如 Claude Code、Cursor）粘贴到它的配置里，Agent 就能直接调用手机工具。",
      ),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn("agent-mcp", "复制 MCP 配置", copy(buildMcpConfig(info?.agentDir ?? null), "MCP 配置"), "btn small"),
        busyBtn("agent-cli", "复制 CLI 用法", copy(buildCliExamples(info?.agentDir ?? null), "CLI 用法"), "btn small"),
      ),
      h("p", { class: "hint" }, "API 地址：Agent 用 HTTP 调用手机的地址（只在这台电脑本机）。"),
      h("p", { class: "mono-line" }, address),
      h("p", { class: "hint" }, "token：Agent 调用时带的钥匙，证明是你的 Agent。别发给别人；怀疑泄露就重置。"),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn("agent-address", "复制地址", copy(address, "API 地址"), "btn small"),
        info ? busyBtn("agent-token", "复制 token", copy(info.token, "token"), "btn small") : null,
        info ? busyBtn("agent-reset", "重置 token", () => resetAgentToken(), "btn small") : null,
      ),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn(
          "agent-service",
          running ? "停止接入服务" : "启动接入服务",
          () => toggleAgentService(running),
          "btn small",
        ),
        busyBtn("agent-refresh", "刷新接入状态", () => refreshAgentInfo(), "btn small"),
      ),
      state.agentInfoError
        ? h("p", { class: "hint" }, "没读到接入信息（后端未就绪？），点「刷新接入状态」重试。")
        : null,
    ),
  );
}

async function refreshAgentInfo(): Promise<void> {
  state.agentInfoError = false;
  try {
    state.agentInfo = await bridge.agentInfo();
  } catch {
    state.agentInfoError = true;
  }
  render();
}

async function resetAgentToken(): Promise<void> {
  const confirmed = await confirmModal(
    "重置 token？",
    "旧 token 立即失效，已接入的 Agent 要换新 token 才能继续操作手机。",
    "重置",
  );
  if (!confirmed) return;
  const result = await bridge.agentResetToken();
  if (result.ok) {
    state.agentStatus = "token 已重置，旧 token 立即失效（已接入的 Agent 要换新 token）。";
    toastOk("token 已重置");
    await refreshAgentInfo();
  } else {
    toastErr(`重置 token 没成功：${humanizeError(result.error ?? "后端未返回原因")}。下一步：点刷新状态再试`);
  }
}

async function toggleAgentService(running: boolean): Promise<void> {
  const result = running ? await bridge.agentStop() : await bridge.agentStart();
  if (!result.ok && result.error) toastErr(`服务${running ? "停止" : "启动"}没成功：${humanizeError(result.error)}`);
  else {
    state.agentStatus = result.running ? "Agent 独立服务已启动（49323）。" : "Agent 独立服务已停止。";
    toastOk(state.agentStatus);
  }
  await refreshAgentInfo();
}

/* ================= 代理与诊断 ================= */

async function refreshProxy(): Promise<void> {
  try {
    const { stdout } = await bridge.runCommand("reg.exe", regQueryProxyArgs(), 10_000);
    state.proxy = parseRegProxy(stdout);
  } catch {
    state.proxy = null;
  }
  if (activeTab === "connect" || activeTab === "mirror" || activeTab === "settings") render();
}

async function applyLanBypass(): Promise<void> {
  if (!state.proxy) return toast("还没读到系统代理，先点「刷新」");
  const merged = mergeLanBypass(state.proxy.override);
  if (merged.length === state.proxy.override.length) {
    return toast("绕过列表已经含全部局域网段，不用补");
  }
  try {
    const { code, stderr } = await bridge.runCommand(
      "reg.exe",
      regSetOverrideArgs(joinOverride(merged)),
      10_000,
    );
    if (code !== 0) throw new Error(humanizeError(stderr) || "写系统代理没成功");
    await bridge.refreshProxySettings();
    await refreshProxy();
    const missing = state.proxy ? missingLanBypass(state.proxy.override) : ["?"];
    if (missing.length === 0) {
      log("局域网直连已生效：绕过列表补齐并回读验证通过（只改了当前用户设置，不用管理员）。");
      toast("局域网直连已补齐");
    } else {
      log(`写入后回读仍缺 ${missing.length} 项，可能被代理软件覆盖，请在代理软件里把局域网设为直连。`);
      toast("回读仍缺项，看记录页");
    }
  } catch (err) {
    log(`补绕过列表失败：${humanizeError(err)}`);
    toastErr("补绕过列表失败：可能被代理软件覆盖，下一步在其设置里开局域网直连");
  }
  render();
}

async function runDiagnostics(): Promise<void> {
  diagOpen = true;
  await refreshTools();
  await refreshProxy();
  // 重新检测要真扫一次：mDNS 能否看到手机是区分 TUN 挡路 vs
  // 本地网络权限挡路的关键信号，不能拿旧扫描结果糊弄。
  await discover({ silent: true });
  const { probe, platform } = await bridge.tunProbe();
  const tunPlatform: TunPlatform =
    platform === "darwin" ? "mac" : platform === "win32" ? "windows" : "other";
  state.diag = buildDiagnostics({
    adbFound: Boolean(adb()),
    scrcpyFound: Boolean(scrcpy()),
    deviceConnected: Boolean(state.device),
    deviceUnauthorized: state.conn.status === "unauthorized",
    proxy: state.proxy,
    tun: {
      platform: tunPlatform,
      probe,
      deviceConnected: Boolean(state.device),
      mdnsSeesPhone: state.discovered.length > 0 || Boolean(state.device),
      bypassComplete: state.proxy
        ? missingLanBypass(state.proxy.override).length === 0
        : null,
    },
  });
  log("连接诊断完成。");
  render();
}

/**
 * TUN 必开场景：直连规则一键复制 + 小白步骤。
 * 只在连接诊断一处出现；规则文本与步骤来自 lib/proxy 纯逻辑。
 */
function tunGuideSection(): HTMLElement {
  return h(
    "div",
    { class: "tun-guide" },
    h("p", { class: "tun-title" }, "代理开着 TUN 还连不上手机？不用关 TUN"),
    h(
      "p",
      { class: "hint" },
      "TUN/虚拟网卡会把局域网连接绕走，系统代理绕过列表管不住它。修法是给代理软件加局域网直连规则：点下面对应你软件的按钮复制，粘到规则最前面，保存并重载，再回这里点「重新检测」扫到手机就是通了。",
    ),
    h(
      "div",
      { class: "toolbar fill-row" },
      ...LAN_RULE_FORMATS.map((format) =>
        h(
          "button",
          {
            class: "btn small",
            onclick: () =>
              void bridge
                .copyText(format.text)
                .then(() =>
                  toast(`已复制${format.label.replace("复制", "")}，去代理软件粘到规则最前面`),
                )
                .catch(() => toastErr("复制失败，展开下面步骤照着手填")),
          },
          format.label,
        ),
      ),
      busyBtn("tun-redetect", "重新检测", () => runDiagnostics(), "btn small"),
    ),
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "一步步照着做（点哪里、粘到哪、怎么验证）"),
      ...TUN_GUIDE_STEPS.map((step) => h("p", { class: "hint" }, step)),
    ),
  );
}


async function refreshUserProxy(): Promise<void> {
  try {
    state.userProxy = normalizeUserProxy(await bridge.userProxyGet());
    state.userProxyLoaded = true;
  } catch (err) {
    log(`读取代理配置失败：${humanizeError(err)}`);
  }
  if (activeTab === "settings") render();
}

function userProxyForm(): bridge.UserProxySave {
  const cfg = state.userProxy;
  return {
    enabled: cfg.enabled,
    type: cfg.type,
    host: cfg.host.trim(),
    port: cfg.port,
    username: cfg.username,
    bypass: cfg.bypass,
    ...(state.proxyPasswordInput ? { password: state.proxyPasswordInput } : {}),
  };
}

async function saveUserProxy(clearPassword = false): Promise<void> {
  const form = userProxyForm();
  if (clearPassword) form.password = "";
  const err = validateUserProxy({ ...state.userProxy, ...form, hasPassword: state.userProxy.hasPassword });
  if (err) return toastErr(err);
  try {
    state.userProxy = normalizeUserProxy(await bridge.userProxySave(form));
    state.proxyPasswordInput = "";
    state.proxyTestNote = "";
    log(`代理配置已保存：${userProxySummary(state.userProxy)}（只影响 TwinLink 联网）`);
    toastOk(clearPassword ? "代理密码已清除" : "代理配置已保存，只影响 TwinLink 联网");
  } catch (e) {
    failToast("保存代理配置", e, "检查地址端口后重试");
  }
  render();
}

async function testUserProxy(): Promise<void> {
  const form = { ...userProxyForm(), enabled: true };
  const err = validateUserProxy({ ...state.userProxy, ...form, hasPassword: state.userProxy.hasPassword });
  if (err) return toastErr(err);
  state.proxyTestNote = "正在通过代理连通测试目标…";
  render();
  const result = await bridge.userProxyTest(form);
  if (result.ok) {
    state.proxyTestNote = `代理通了（${result.ms ?? "?"}ms），保存后 TwinLink 联网会走它，局域网仍直连。`;
    toastOk(`代理测试通过（${result.ms ?? "?"}ms）`);
  } else {
    state.proxyTestNote = `代理没通：${humanizeError(result.error ?? "未知原因")}`;
    toastErr(`代理测试没通过：${humanizeError(result.error ?? "未知原因")}。下一步：检查代理软件是否开着、地址端口和账号密码`);
  }
  render();
}

async function applyUserProxyToSystem(): Promise<void> {
  const confirmed = await confirmModal(
    "改系统代理？",
    "这会把上面保存的代理写进系统设置，所有应用都会受影响（不只是 TwinLink）。只想让 TwinLink 走代理的话，点取消，保存配置就够了。",
    "改系统代理",
  );
  if (!confirmed) return;
  await saveUserProxy();
  const result = await bridge.userProxyApplySystem();
  if (result.ok) {
    toastOk("系统代理已更新");
    log("已把 TwinLink 代理配置写进系统代理。");
    await refreshProxy();
  } else {
    toastErr(`改系统代理没成功：${humanizeError(result.error ?? "未知原因")}。下一步：检查代理地址端口再试`);
  }
  render();
}

function importSystemProxy(): void {
  const parsed = state.proxy ? parseSystemProxyServer(state.proxy.server) : null;
  if (!parsed) return toastErr("没解析出系统代理地址，手动填一下");
  state.userProxy = {
    ...state.userProxy,
    enabled: true,
    type: parsed.type,
    host: parsed.host,
    port: parsed.port,
  };
  state.proxyTestNote = "已导入系统代理，点「测试连接」确认通了再保存。";
  toastOk(`已导入系统代理 ${parsed.host}:${parsed.port}，测试通过后保存`);
  render();
}

function proxyCard(): HTMLElement {
  // Mac 代理卡：头（标题+副题+开关）→ 系统代理一键导入提示 →
  // 开时：类型三段/地址+端口/账号+密码/测试/绕过列表；关时一句说明 →
  // 系统代理折叠 → TUN 引导。本端保存/写系统代理收进折叠与测试行。
  const cfg = state.userProxy;
  const proxy = state.proxy;
  const missing = proxy ? missingLanBypass(proxy.override) : [];
  const imported = proxy?.enabled ? parseSystemProxyServer(proxy.server) : null;
  const hostInput = h("input", {
    class: "field grow",
    placeholder: "代理地址",
    value: cfg.host,
    oninput: (ev: Event) => (cfg.host = (ev.target as HTMLInputElement).value),
  });
  const portInput = h("input", {
    class: "field port-field",
    type: "number",
    placeholder: "端口",
    value: String(cfg.port),
    oninput: (ev: Event) => (cfg.port = Number((ev.target as HTMLInputElement).value) || 0),
  });
  const userInput = h("input", {
    class: "field grow",
    placeholder: "账号（可不填）",
    value: cfg.username,
    oninput: (ev: Event) => (cfg.username = (ev.target as HTMLInputElement).value),
  });
  const passInput = h("input", {
    class: "field grow",
    type: "password",
    placeholder: cfg.hasPassword ? "密码已保存，留空不改" : "密码（可不填）",
    value: state.proxyPasswordInput,
    oninput: (ev: Event) => (state.proxyPasswordInput = (ev.target as HTMLInputElement).value),
  });
  const bypassInput = h("input", {
    class: "field grow",
    placeholder: "加一条绕过规则",
    value: state.proxyBypassInput,
    oninput: (ev: Event) => (state.proxyBypassInput = (ev.target as HTMLInputElement).value),
    onkeydown: (ev: Event) => {
      if ((ev as KeyboardEvent).key === "Enter") {
        cfg.bypass = addBypass(cfg.bypass, state.proxyBypassInput);
        state.proxyBypassInput = "";
        render();
      }
    },
  });
  const toggle = h(
    "label",
    { class: "switch" },
    h("input", {
      type: "checkbox",
      ...(cfg.enabled ? { checked: true } : {}),
      onchange: (ev: Event) => {
        cfg.enabled = (ev.target as HTMLInputElement).checked;
        render();
      },
    }),
    h("span", { class: "track" }),
  );
  const card = h(
    "div",
    { class: "fold-body proxy-body" },
    cardHead("network", "代理", "只影响 TwinLink 自己的联网，不改系统代理", toggle),
  );
  if (imported && (!cfg.enabled || cfg.host !== imported.host || cfg.port !== imported.port)) {
    card.append(
      h(
        "div",
        { class: "import-hint" },
        h("span", { class: "grow" }, `检测到系统代理 ${imported.host}:${imported.port}（${imported.type === "socks5" ? "SOCKS5" : "HTTP"}），要用到 TwinLink 里吗？`),
        h("button", { class: "btn small grid-btn", onclick: () => importSystemProxy() }, "一键导入"),
      ),
    );
  }
  if (cfg.enabled) {
    card.append(
      h(
        "div",
        { class: "seg" },
        ...(
          [
            ["http", "HTTP"],
            ["socks5", "SOCKS5"],
          ] as const
        ).map(([type, label]) =>
          h(
            "button",
            {
              class: cfg.type === type ? "active" : "",
              onclick: () => {
                cfg.type = type;
                render();
              },
            },
            label,
          ),
        ),
      ),
      h("div", { class: "row" }, hostInput, portInput),
      h("div", { class: "row" }, userInput, passInput),
      h(
        "div",
        { class: "panel-foot" },
        busyBtn("proxy-test", "测试代理", () => testUserProxy(), "btn small grid-btn"),
        h("span", { class: "panel-status" }, state.proxyTestNote),
        busyBtn("proxy-save", "保存", () => saveUserProxy(), "btn small primary grid-btn"),
      ),
      cfg.hasPassword
        ? h(
            "div",
            { class: "toolbar fill-row" },
            busyBtn("proxy-clear-pass", "清除已存密码", () => saveUserProxy(true), "btn small"),
          )
        : h("span", {}),
      h(
        "p",
        { class: "hint hint-strong" },
        "绕过列表（这些地址直连，不走代理；局域网默认直连，保证连手机不受影响）",
      ),
      ...cfg.bypass.map((entry) =>
        h(
          "div",
          { class: "bypass-row" },
          h("span", { class: "mono-line grow" }, entry),
          h(
            "button",
            {
              class: "chip-x",
              title: `删除直连规则 ${entry}`,
              onclick: () => {
                cfg.bypass = removeBypass(cfg.bypass, entry);
                render();
              },
            },
            icon("minus-circle", 15),
          ),
        ),
      ),
      h(
        "div",
        { class: "row" },
        bypassInput,
        h(
          "button",
          {
            class: "btn small grid-btn",
            disabled: !state.proxyBypassInput.trim(),
            onclick: () => {
              cfg.bypass = addBypass(cfg.bypass, state.proxyBypassInput);
              state.proxyBypassInput = "";
              render();
            },
          },
          "添加",
        ),
      ),
    );
  } else {
    card.append(
      h(
        "p",
        { class: "hint" },
        "默认关着，TwinLink 全部直连。开了代理软件、想让 TwinLink 也走代理时再打开；局域网连手机始终直连。",
      ),
    );
    if (state.proxyTestNote) card.append(h("p", { class: "hint hint-accent" }, state.proxyTestNote));
  }
  card.append(
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "系统代理（改系统设置，单独确认）"),
      h(
        "p",
        { class: "hint" },
        proxy ? `系统代理：${proxyDescription(proxy)}` : "正在读取系统代理…",
      ),
      h(
        "p",
        { class: "hint" },
        proxy && proxy.enabled
          ? missing.length === 0
            ? h("span", { class: "inline-icon-line" }, icon("check", 14), "系统代理绕过列表已含局域网段")
            : h("span", { class: "inline-icon-line" }, icon("alert", 14), `系统代理绕过列表缺 ${missing.length} 项局域网段`)
          : "系统代理没开，局域网直连不受影响。",
      ),
      h(
        "p",
        { class: "hint" },
        "把局域网直连写入系统代理：只往系统绕过列表加局域网段，不动系统代理开关和地址。开着代理软件时，这一步能避免连不上手机。",
      ),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn(
          "proxy-lan",
          "写入系统代理（局域网直连）",
          () => applyLanBypass(),
          "btn small",
          !proxy || missing.length === 0,
        ),
        busyBtn("proxy-refresh", "刷新", () => refreshProxy(), "btn small grid-btn"),
      ),
      ...(state.diag.length
        ? state.diag.map((item) =>
            h(
              "div",
              { class: "diag-item" },
              h("span", { class: `mark ${item.ok ? "ok" : "bad"}` }, icon(item.ok ? "check" : "x-circle", 15)),
              h("span", {}, item.text),
            ),
          )
        : []),
      h(
        "p",
        { class: "hint" },
        "上面保存只影响 TwinLink；要让所有应用都走这个代理，点下面按钮改系统代理（会弹确认）。",
      ),
      h(
        "div",
        { class: "toolbar fill-row" },
        busyBtn(
          "proxy-apply-system",
          "把此代理写进系统代理",
          () => applyUserProxyToSystem(),
          "btn small",
        ),
        busyBtn("proxy-diag", "运行诊断", () => runDiagnostics(), "btn small"),
      ),
    ),
    // TUN 引导只在连接诊断一处，这里一行直达，不重复整块。
    h(
      "button",
      {
        class: "hint-link",
        onclick: () => {
          diagOpen = true;
          switchTab("connect");
          setTimeout(
            () => $("diagnostics-fold")?.scrollIntoView({ behavior: "smooth", block: "center" }),
            80,
          );
        },
      },
      "代理开着 TUN 还连不上手机？去连接诊断看直连规则",
      h("span", { class: "status-hint-arrow" }, icon("chevron-right", 14)),
    ),
  );
  return card;
}

function toolsCard(): HTMLElement {
  const tools = state.tools;
  const sourceText = (source: string | undefined): string =>
    source === "bundled"
      ? "随包"
      : source === "configured"
        ? "手动指定"
        : source === "path"
          ? "系统 PATH"
          : "未找到";
  const pathField = (
    label: string,
    value: string,
    resolved: string | null,
    source: string | undefined,
    onSave: (v: string) => void,
  ): HTMLElement => {
    const input = h("input", {
      class: "field mt",
      placeholder: `${label} 路径（留空自动查找）`,
      value,
    }) as HTMLInputElement;
    return h(
      "div",
      {},
      h(
        "p",
        { class: "hint" },
        `${label}：${(resolved ?? "未找到").replace(/^\\\\\?\\/, "")}（${sourceText(source)}）`,
      ),
      h(
        "div",
        { class: "row mt" },
        h("div", { class: "grow" }, input),
        h(
          "button",
          { class: "btn small", onclick: () => onSave(input.value.trim()) },
          "保存",
        ),
      ),
    );
  };
  return h(
    "div",
    { class: "fold-body tools-body" },
    h("h2", { class: "card-title" }, "工具路径（本端专属）"),
    h("p", { class: "hint" }, "adb 和 scrcpy 一般自动找到；自己装了新版才在这里指定。"),
    pathField("adb", state.settings.adbPath, tools?.adb ?? null, tools?.adbSource, (v) => {
      state.settings.adbPath = v;
      persist();
      void refreshTools().then(render);
    }),
    pathField("scrcpy", state.settings.scrcpyPath, tools?.scrcpy ?? null, tools?.scrcpySource, (v) => {
      state.settings.scrcpyPath = v;
      persist();
      void refreshTools().then(render);
    }),
    h(
      "p",
      { class: "hint" },
      "安装包已随包带 scrcpy 与 adb，一般不用改。自己装了新版可在这里指定 exe 路径。",
    ),
  );
}


/** 发送页：一张发送卡（含回执）+ 文件与相册折叠（默认收起，点开才加载）。
 *  拖放只有一个入口（发送卡），不再有第二拖放卡。 */
function sendTab(): HTMLElement[] {
  const name = state.device ? deviceDisplayName(state.device) : (pairedForActive()?.name ?? "未连接");
  return [
    sendCard(),
    foldCard(
      "文件与相册",
      `当前设备（${name}）的文件，取到电脑或导出相册`,
      filesOpen,
      (v) => {
        filesOpen = v;
        if (v && state.device) {
          if (state.filesView === "files") void refreshFiles();
          else void loadAlbum();
        }
      },
      () => filesTab(),
    ),
  ];
}

/** 同步页：一张清单卡，每个开关只出现一次；未配对只有去扫码主卡。 */
function syncTab(): HTMLElement[] {
  return [syncCard()];
}

/** 设置页：三行入口 Agent / 代理 / 高级，点开展开（同时只开一行）。
 *  工具路径（本端专属）收进高级内；TUN 只在连接诊断一处。 */
function settingsTab(): HTMLElement[] {
  ensureAgentInfo();
  const row = (
    id: "agent" | "proxy" | "advanced",
    title: string,
    subtitle: string,
    build: () => (HTMLElement | null)[],
  ) =>
    foldCard(title, subtitle, settingsSection === id, (v) => {
      settingsSection = v ? id : "";
    }, build);
  return [
    row("agent", "Agent", state.agentInfo?.standaloneRunning ? "已接入 · 让 Agent 操作手机" : "让 Agent 操作手机", () => [agentCard()]),
    row("proxy", "代理", "只影响 TwinLink 自己的联网", () => [proxyCard()]),
    row("advanced", "高级", "引导 / 重新连接 / 操作记录 / 工具路径", () => [
      advancedSettingsCard(),
      toolsCard(),
    ]),
  ];
}

/* ================= 应用页 ================= */

const APP_COLORS = ["#1a73f2", "#29b861", "#f29e26", "#8c66f2", "#eb5973", "#1aa6b3", "#e0423d", "#b97a0f"]; // 四端统一令牌色板
const appColor = (pkg: string): string => {
  let hash = 0;
  for (const ch of pkg) hash = (hash * 31 + ch.charCodeAt(0)) >>> 0;
  return APP_COLORS[hash % APP_COLORS.length] ?? APP_COLORS[0]!;
};

async function loadApps(): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial || state.appsLoading) return;
  state.appsLoading = true;
  render();
  try {
    const [third, all] = await Promise.all([
      runAdb(listPackagesArgs(deviceSerial, true), 20_000),
      runAdb(listPackagesArgs(deviceSerial, false), 20_000),
    ]);
    state.apps = toPhoneApps(parsePackages(third.stdout), parsePackages(all.stdout));
    log(`应用列表已加载：${state.apps.length} 个应用。`);
  } catch (err) {
    log(`应用列表加载失败：${humanizeError(err)}`);
  } finally {
    state.appsLoading = false;
    if (activeTab === "mirror") render();
  }
}

async function launchApp(app: PhoneApp): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial) return toast("还没连上手机");
  const { code, stdout } = await runAdb(launchAppArgs(deviceSerial, app.pkg), 20_000);
  if (code === 0 && !stdout.includes("No activities")) {
    log(`已在手机打开：${app.name}`);
    toast(`已打开 ${app.name}`);
  } else {
    log(`打开 ${app.name} 失败：${stdout.trim().slice(-160)}`);
    toast(`打开 ${app.name} 失败`);
  }
}

function appsGridEl(): HTMLElement {
  const apps = filterApps(state.apps, state.appQuery);
  if (state.appsLoading) return h("p", { class: "hint" }, "正在加载应用…");
  if (!state.device) return h("p", { class: "hint" }, "连上手机后，这里显示手机上的应用，点图标直接在手机打开。");
  if (apps.length === 0) return h("p", { class: "hint" }, "还没加载应用，点右上角刷新。");
  return h(
    "div",
    { class: "apps-grid" },
    ...apps.map((app) =>
      h(
        "button",
        { class: "app-cell", title: app.pkg, onclick: () => void launchApp(app) },
        h(
          "div",
          { class: "app-icon", style: `background:${appColor(app.pkg)}` },
          app.name.charAt(0),
        ),
        h("div", { class: "name" }, app.name),
      ),
    ),
  );
}

function appsTab(): HTMLElement[] {
  // Mac 应用区：搜索框+刷新图标一行，应用卡（四列宫格，图标 46 圆角 12）。
  const search = h("input", {
    class: "field grow",
    placeholder: "搜索应用",
    value: state.appQuery,
    oninput: (ev: Event) => {
      state.appQuery = (ev.target as HTMLInputElement).value;
      const grid = $("apps-grid-wrap");
      if (grid) {
        clear(grid);
        grid.append(appsGridEl());
      }
    },
  });
  return [
    h(
      "div",
      { class: "row" },
      search,
      h(
        "button",
        {
          class: "icon-refresh-btn",
          title: "刷新应用列表",
          "aria-label": "刷新应用列表",
          disabled: !state.device,
          onclick: () => void loadApps(),
        },
        icon("refresh", 13),
      ),
    ),
    h("section", { class: "card", id: "apps-card" }, h("div", { id: "apps-grid-wrap" }, appsGridEl())),
  ];
}

/* ================= 文件页 ================= */

async function refreshFiles(): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial) {
    state.fileEntries = [];
    return;
  }
  const dir = state.settings.phoneDir;
  try {
    const { stdout } = await runAdb(shellArgs(deviceSerial, statScript(dir)), 20_000);
    let entries = parseStatOutput(stdout, "basename");
    if (entries.length === 0) {
      const { stdout: lsOut } = await runAdb(listDirFallbackArgs(deviceSerial, dir), 20_000);
      entries = lsOut
        .split(/\r?\n/)
        .map((name) => name.trim())
        .filter((name) => name && !name.includes("No such"))
        .map((name) => ({ name, isDir: false, mtime: null, size: 0 }));
    }
    state.fileEntries = sortPhoneFiles(entries);
    const names = new Set(entries.map((e) => e.name));
    state.selectedFiles = new Set([...state.selectedFiles].filter((n) => names.has(n)));
  } catch (err) {
    log(`文件列表加载失败：${humanizeError(err)}`);
  }
  if (activeTab === "send" && state.filesView === "files") render();
}

async function pullSelectedFiles(): Promise<void> {
  const deviceSerial = serial();
  const names = [...state.selectedFiles];
  if (!deviceSerial || names.length === 0) return toast("先勾选要取的文件");
  const dirs = await bridge.knownDirs();
  state.busy = true;
  render();
  let ok = 0;
  for (let i = 0; i < names.length; i++) {
    const name = names[i]!;
    setProgress("取文件到电脑", i, names.length);
    const { code } = await runAdb(
      pullArgs(deviceSerial, joinPhonePath(state.settings.phoneDir, name), `${dirs.downloads}\\`),
      120_000,
    );
    if (code === 0) ok += 1;
  }
  clearProgress();
  state.busy = false;
  log(`已取 ${ok}/${names.length} 个文件到电脑下载文件夹。`);
  if (ok === names.length) toastOk(`已取 ${ok} 个文件到下载文件夹`);
  else toastErr(`只取到 ${ok}/${names.length} 个文件，详情看设置页运行记录`);
  render();
}

async function deleteSelectedFiles(): Promise<void> {
  const deviceSerial = serial();
  const names = [...state.selectedFiles];
  if (!deviceSerial || names.length === 0) return toast("先勾选要删除的文件");
  const confirmed = await confirmModal(
    "删除手机上的文件？",
    `将永久删除手机 ${state.settings.phoneDir} 里的 ${names.length} 项（${names.slice(0, 5).join("、")}${names.length > 5 ? " 等" : ""}），删了找不回来。`,
    "删除",
  );
  if (!confirmed) return;
  state.busy = true;
  render();
  let ok = 0;
  for (const name of names) {
    const { code } = await runAdb(
      deleteArgs(deviceSerial, joinPhonePath(state.settings.phoneDir, name)),
      60_000,
    );
    if (code === 0) ok += 1;
  }
  state.busy = false;
  state.selectedFiles.clear();
  log(`已删除手机上 ${ok}/${names.length} 项。`);
  if (ok === names.length) toastOk(`已删除 ${ok} 项`);
  else toastErr(`只删除了 ${ok}/${names.length} 项`);
  await refreshFiles();
}

async function renameSelectedFile(): Promise<void> {
  const deviceSerial = serial();
  const [oldName] = [...state.selectedFiles];
  if (!deviceSerial || !oldName || state.selectedFiles.size !== 1) {
    return toast("勾选一个文件再重命名");
  }
  const newName = await promptModal("重命名", oldName);
  if (newName === null) return;
  const err = validateFileName(newName);
  if (err) return toast(err);
  const dir = state.settings.phoneDir;
  const { code, stdout, stderr } = await runAdb(
    renameArgs(deviceSerial, joinPhonePath(dir, oldName), joinPhonePath(dir, newName.trim())),
  );
  log(code === 0 ? `已重命名：${oldName} → ${newName.trim()}` : `重命名失败：${humanizeError(stdout + stderr)}`);
  if (code === 0) toastOk("已重命名");
  else toastErr("重命名失败：确认手机已连接、文件名没被占用，再试一次");
  state.selectedFiles.clear();
  await refreshFiles();
}

async function makeFolder(): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial) return toast("还没连上手机");
  const name = await promptModal("新建文件夹", "", "文件夹名");
  if (name === null) return;
  const err = validateFileName(name);
  if (err) return toast(err);
  const { code, stdout, stderr } = await runAdb(
    mkdirArgs(deviceSerial, joinPhonePath(state.settings.phoneDir, name.trim())),
  );
  log(code === 0 ? `已新建文件夹：${name.trim()}` : `建文件夹失败：${humanizeError(stdout + stderr)}`);
  if (code === 0) toastOk("文件夹已建好");
  else toastErr("建文件夹失败：确认手机已连接、存储够用，再试一次");
  await refreshFiles();
}


/** 单个本机文件按类型送达：图片→相册、APK→安装、其余→Download。返回是否送达。 */
async function sendLocalFile(path: string): Promise<boolean> {
  const deviceSerial = serial();
  const name = path.split(/[\\/]/).pop() ?? path;
  const plan = planSendFile(name);
  if (!deviceSerial) return false;
  try {
    if (plan.kind === "apk") {
      const { code, stdout, stderr } = await runAdb(installArgs(deviceSerial, path), 300_000);
      if (code !== 0 || !stdout.includes("Success"))
        throw new Error(humanizeError(stdout + stderr) || "安装没成功");
      addReceipt("received", `${name} 已安装`);
      toastOk(`安装成功：${name}`);
      return true;
    }
    const destDir = plan.kind === "image" ? PHONE_PICTURES_DIR : PHONE_DOWNLOAD_DIR;
    if (plan.kind === "image") {
      // 传图完整性：源大小对账、失败删残重试、空文件不发（第五批）。
      const expectedSize = await bridge.localFileSize(path);
      const emptyProblem = emptyImageProblem(name, expectedSize);
      if (emptyProblem) throw new Error(emptyProblem);
      await pushImageVerified(deviceSerial, path, name, expectedSize);
    } else {
      await runAdb(shellArgs(deviceSerial, "mkdir", "-p", destDir));
      const { code, stdout, stderr } = await runAdb(pushArgs(deviceSerial, path, destDir), 300_000);
      if (code !== 0) throw new Error(humanizeError(stdout + stderr) || "发送没成功");
    }
    log(`已送到手机：${name} -> ${destDir}`);
    addReceipt("received", `${name} ${plan.destination}`);
    return true;
  } catch (err) {
    log(`发送 ${name} 失败：${humanizeError(err)}`);
    addReceipt("failed", name);
    failToast(`发送 ${name}`, err, "确认手机已连接、存储够用，再发一次");
    return false;
  }
}

/**
 * 拖入/选入文件统一入口：逐个按类型自动送达（图片进相册、文件进 Download、
 * APK 安装），带进度与回执；手机不在线先暂存路径，连上自动补发。
 */
async function handleIncomingFiles(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  if (!state.device) {
    for (const path of paths) {
      const name = path.split(/[\\/]/).pop() ?? path;
      const plan = planSendFile(name);
      state.sendQueue = enqueueSend(state.sendQueue, {
        kind: plan.kind === "empty" ? "file" : plan.kind,
        payload: path,
        label: name,
        at: Date.now(),
      });
      addReceipt("queued", name);
    }
    persistSendQueue();
    toast(`手机未连接，${paths.length} 个文件已暂存，连上后自动发送`);
    render();
    return;
  }
  let ok = 0;
  try {
    for (let i = 0; i < paths.length; i++) {
      setProgress("发送到手机", i, paths.length);
      if (await sendLocalFile(paths[i]!)) ok += 1;
    }
    setProgress("发送到手机", paths.length, paths.length);
  } finally {
    clearProgress();
  }
  if (paths.length > 1) {
    if (ok === paths.length) toastOk(`已送到手机 ${ok} 个文件`);
    else toastErr(`只送到 ${ok}/${paths.length} 个文件，看发送框回执`);
  } else if (ok === 1) {
    const name = paths[0]!.split(/[\\/]/).pop() ?? paths[0]!;
    toastOk(`已送到手机：${name}`);
  }
  render();
  void refreshFiles();
}


async function setupDragDrop(): Promise<void> {
  if (!bridge.isTauri()) return;
  try {
    const { getCurrentWebview } = await import("@tauri-apps/api/webview");
    await getCurrentWebview().onDragDropEvent((event) => {
      if (event.payload.type === "over") document.body.classList.add("dragging");
      else if (event.payload.type === "leave") document.body.classList.remove("dragging");
      else if (event.payload.type === "drop") {
        document.body.classList.remove("dragging");
        void handleIncomingFiles(event.payload.paths);
      }
    });
  } catch (err) {
    log(`拖放监听启动失败：${humanizeError(err)}`);
  }
}

/* ================= 相册 ================= */

async function loadAlbum(): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial || state.albumLoading) return;
  state.albumLoading = true;
  render();
  try {
    const entries: PhoneFile[] = [];
    for (const dir of ALBUM_DIRS) {
      const { stdout } = await runAdb(shellArgs(deviceSerial, statScript(dir)), 30_000);
      for (const entry of parseStatOutput(stdout, "full")) {
        if (!entry.isDir && isAlbumMedia(entry.name)) entries.push(entry);
      }
    }
    entries.sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
    state.albumEntries = entries.slice(0, 300);
    log(`相册已加载：${state.albumEntries.length} 张照片/视频。`);
  } catch (err) {
    log(`相册加载失败：${humanizeError(err)}`);
  } finally {
    state.albumLoading = false;
    if (activeTab === "send") render();
    void loadThumbs();
  }
}

async function loadThumbs(): Promise<void> {
  const deviceSerial = serial();
  if (!deviceSerial) return;
  const dirs = await bridge.knownDirs();
  const thumbDir = await bridge.joinPath(dirs.cache, "thumbs");
  await bridge.prepareDir(thumbDir);
  const targets = state.albumEntries
    .slice(0, 48)
    .filter((e) => isThumbnailable(e.name, e.size) && !state.thumbs.has(e.name));
  for (const item of targets) {
    const key = item.name.replace(/\//g, "_");
    const local = await bridge.joinPath(thumbDir, key);
    const { code } = await runAdb(pullArgs(deviceSerial, item.name, local), 60_000).catch(
      () => ({ code: -1 }),
    );
    if (code === 0) {
      state.thumbs.set(item.name, bridge.fileSrc(local));
      if (activeTab === "send" && state.filesView === "album") render();
    }
  }
}

async function exportSelectedAlbum(): Promise<void> {
  const deviceSerial = serial();
  const paths = [...state.selectedAlbum];
  if (!deviceSerial || paths.length === 0) return toast("先勾选要导出的照片/视频");
  const dirs = await bridge.knownDirs();
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const folder = `手机相册-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}`;
  const destDir = await bridge.joinPath(dirs.downloads, folder);
  await bridge.prepareDir(destDir);
  state.busy = true;
  render();
  let ok = 0;
  for (let i = 0; i < paths.length; i++) {
    const path = paths[i]!;
    setProgress("导出相册到电脑", i, paths.length);
    const { code } = await runAdb(pullArgs(deviceSerial, path, `${destDir}\\`), 300_000);
    if (code === 0) ok += 1;
  }
  clearProgress();
  state.busy = false;
  log(`相册导出完成：${ok}/${paths.length} 个到 ${destDir}`);
  if (ok === paths.length) toastOk(`已导出 ${ok} 个到下载文件夹`);
  else toastErr(`只导出 ${ok}/${paths.length} 个。下一步：确认手机已连接，再导出一次`);
  await bridge.revealInExplorer(destDir);
  render();
}

function filesListEl(): HTMLElement {
  if (!state.device) return h("p", { class: "hint" }, "连上手机后，这里显示手机文件，可多选取到电脑。");
  const query = state.fileQuery.trim().toLowerCase();
  const entries = state.fileEntries.filter(
    (e) => !query || e.name.toLowerCase().includes(query),
  );
  if (entries.length === 0) return h("p", { class: "hint" }, "这个文件夹是空的，或换个搜索词。");
  return h(
    "div",
    {},
    ...entries.map((entry) => {
      const checkbox = h("input", {
        type: "checkbox",
        ...(state.selectedFiles.has(entry.name) ? { checked: true } : {}),
        onchange: (ev: Event) => {
          if ((ev.target as HTMLInputElement).checked) state.selectedFiles.add(entry.name);
          else state.selectedFiles.delete(entry.name);
          render();
        },
      });
      return h(
        "div",
        { class: "file-row" },
        checkbox,
        h(
          "span",
          {
            class: "name",
            title: entry.isDir ? "点击进入文件夹" : entry.name,
            onclick: () => {
              if (entry.isDir) {
                state.settings.phoneDir = joinPhonePath(state.settings.phoneDir, entry.name);
                state.selectedFiles.clear();
                persist();
                void refreshFiles().then(render);
              }
            },
          },
          icon(entry.isDir ? "folder" : isImageFile(entry.name, "") ? "image" : "file", 15),
          h("span", {}, entry.name),
        ),
        h(
          "span",
          { class: "muted" },
          entry.isDir ? "" : formatBytes(entry.size),
          entry.mtime ? ` · ${formatMtime(entry.mtime)}` : "",
        ),
      );
    }),
  );
}

function albumEl(): HTMLElement {
  if (!state.device) return h("p", { class: "hint" }, "连上手机后，这里按日期显示相册照片和视频，多选一键导出到电脑。");
  if (state.albumLoading) return h("p", { class: "hint" }, "正在加载相册…");
  if (state.albumEntries.length === 0) return h("p", { class: "hint" }, "相册里没找到照片/视频（查了 DCIM/Camera 与 Pictures/Screenshots）。");
  const now = new Date();
  const groups = new Map<string, PhoneFile[]>();
  for (const entry of state.albumEntries) {
    const label = dateGroupLabel(entry.mtime, now);
    groups.set(label, [...(groups.get(label) ?? []), entry]);
  }
  const sections: HTMLElement[] = [];
  for (const [label, entries] of groups) {
    sections.push(h("div", { class: "group-title" }, `${label}（${entries.length}）`));
    sections.push(
      h(
        "div",
        { class: "album-grid" },
        ...entries.map((entry) => {
          const thumb = state.thumbs.get(entry.name);
          const selected = state.selectedAlbum.has(entry.name);
          return h(
            "div",
            {
              class: `album-cell${selected ? " selected" : ""}`,
              title: entry.name.split("/").pop() ?? entry.name,
              onclick: () => {
                if (selected) state.selectedAlbum.delete(entry.name);
                else state.selectedAlbum.add(entry.name);
                render();
              },
            },
            h("input", {
              type: "checkbox",
              ...(selected ? { checked: true } : {}),
              onclick: (ev: Event) => ev.stopPropagation(),
              onchange: (ev: Event) => {
                if ((ev.target as HTMLInputElement).checked) state.selectedAlbum.add(entry.name);
                else state.selectedAlbum.delete(entry.name);
                render();
              },
            }),
            thumb
              ? h("img", { src: thumb, alt: "" })
              : h("div", { class: "ph" }, entry.name.split("/").pop() ?? entry.name),
          );
        }),
      ),
    );
  }
  return h("div", {}, ...sections);
}

function filesTab(): HTMLElement[] {
  // 文件与相册折叠内：文件/相册分段 → 目录段/搜索/操作钮/列表。
  // 拖放只在发送卡一个入口，这里不再有第二拖放卡。
  const viewSeg = h(
    "div",
    { class: "seg" },
    ...(
      [
        ["files", "文件"],
        ["album", "相册"],
      ] as const
    ).map(([view, label]) =>
      h(
        "button",
        {
          class: state.filesView === view ? "active" : "",
          onclick: () => {
            state.filesView = view;
            render();
            if (view === "album" && state.albumEntries.length === 0) void loadAlbum();
            if (view === "files") void refreshFiles();
          },
        },
        label,
      ),
    ),
  );
  if (state.filesView === "album") {
    return [
      viewSeg,
      h(
        "div",
        { class: "toolbar fill-row" },
        h(
          "button",
          {
            class: "btn small",
            disabled: state.busy || state.selectedAlbum.size === 0,
            onclick: () => void exportSelectedAlbum(),
          },
          `导出选中（${state.selectedAlbum.size}）`,
        ),
        h(
          "button",
          {
            class: "btn small",
            disabled: !state.device || state.albumLoading,
            onclick: () => void loadAlbum(),
          },
          state.albumLoading ? "加载中…" : "刷新相册",
        ),
      ),
      h("section", { class: "card list-card" }, albumEl()),
    ];
  }
  const search = h("input", {
    class: "field",
    placeholder: "搜索文件",
    value: state.fileQuery,
    oninput: (ev: Event) => {
      state.fileQuery = (ev.target as HTMLInputElement).value;
      const wrap = $("files-list-wrap");
      if (wrap) {
        clear(wrap);
        wrap.append(filesListEl());
      }
    },
  });
  const dir = state.settings.phoneDir;
  const dirTabs = h(
    "div",
    { class: "seg dir-seg" },
    ...(
      [
        ["Download", "/sdcard/Download"],
        ["相册目录", "/sdcard/DCIM/Camera"],
        ["根目录", "/sdcard"],
      ] as const
    ).map(([label, path]) =>
      h(
        "button",
        {
          class: dir === path ? "active" : "",
          onclick: () => {
            state.settings.phoneDir = path;
            state.selectedFiles.clear();
            persist();
            void refreshFiles().then(render);
          },
        },
        label,
      ),
    ),
    h(
      "button",
      {
        class: "seg-refresh",
        title: "刷新",
        "aria-label": "刷新文件列表",
        onclick: () => void refreshFiles(),
      },
      icon("refresh", 13),
    ),
  );
  return [
    viewSeg,
    dirTabs,
    search,
    h(
      "div",
      { class: "toolbar fill-row" },
      h(
        "button",
        {
          class: "btn small",
          disabled: state.busy || state.selectedFiles.size === 0,
          onclick: () => void pullSelectedFiles(),
        },
        `取到电脑（${state.selectedFiles.size}）`,
      ),
      h(
        "button",
        {
          class: "btn small",
          disabled: state.busy || state.selectedFiles.size === 0,
          onclick: () => void deleteSelectedFiles(),
        },
        "删除",
      ),
      h(
        "button",
        {
          class: "btn small",
          disabled: !state.device,
          onclick: () => void makeFolder(),
        },
        "新建文件夹",
      ),
    ),
    h("section", { class: "card list-card" }, h("div", { id: "files-list-wrap" }, filesListEl())),
    h(
      "details",
      { class: "fold" },
      h("summary", {}, "更多目录与操作（本端专属）"),
      h("p", { class: "hint" }, `当前目录：${dir}`),
      h(
        "div",
        { class: "toolbar fill-row" },
        ...["/sdcard/DCIM", "/sdcard/Pictures", "/sdcard/Documents"].map((d) =>
          h(
            "button",
            {
              class: "btn small",
              onclick: () => {
                state.settings.phoneDir = d;
                state.selectedFiles.clear();
                persist();
                void refreshFiles().then(render);
              },
            },
            d.replace("/sdcard/", ""),
          ),
        ),
        h(
          "button",
          {
            class: "btn small",
            disabled: dir === "/sdcard",
            onclick: () => {
              state.settings.phoneDir = dir.split("/").slice(0, -1).join("/") || "/sdcard";
              state.selectedFiles.clear();
              persist();
              void refreshFiles().then(render);
            },
          },
          "上一级",
        ),
        h(
          "button",
          {
            class: "btn small",
            disabled: state.selectedFiles.size !== 1,
            onclick: () => void renameSelectedFile(),
          },
          "重命名",
        ),
      ),
    ),
  ];
}
