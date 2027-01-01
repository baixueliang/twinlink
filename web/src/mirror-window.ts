/**
 * 独立投屏窗口页面（自建一体窗真嵌入）：同一弹窗内嵌手机画面
 * （WS 推 H.264 + WebCodecs 解码，见 mirror-player.ts）+
 * 顶栏（设备名/状态/关窗/停投屏）+ 右侧 36px 无边框图标栏 +
 * 底部三键。鼠标/滚轮/键盘/注入类按钮走 control socket；
 * 截图/录屏/粘贴走 BroadcastChannel 回主窗口执行既有链路。
 * 关窗只关观看窗（主页面回退页内一体窗继续看），停投屏才注销会话。
 * 录屏期间画面在原生录屏窗，本窗只做控制窗（embedded=false）。
 */
import * as bridge from "./lib/bridge";
import {
  controlForKey,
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
import { createMirrorPlayer, type MirrorPlayer } from "./mirror-player";
import { h, clear } from "./ui/dom";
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
    embedded: true,
    devices: [],
  };
  let player: MirrorPlayer | null = null;
  let playerSerial = "";
  let stopping = false;
  let statusText = "";
  let statusEl: HTMLElement | null = null;

  const byId = (id: MirrorControl["id"]) => MIRROR_CONTROLS.find((c) => c.id === id)!;

  const actViaMain = (control: MirrorControl): void => {
    if (control.id === "fullscreen") {
      void bridge.toggleMirrorFullscreen();
      return;
    }
    bridge.sendMirrorAction({ type: "control", id: control.id, serial: state.serial });
  };

  const act = (control: MirrorControl): void => {
    if (!state.serial) return;
    if (player && state.embedded) player.pressControl(control);
    else actViaMain(control);
  };

  const stopMirroring = (): void => {
    if (!state.serial) return;
    stopping = true;
    bridge.sendMirrorAction({ type: "stop", serial: state.serial });
    // 不等主窗口：本窗直接注销会话并关窗，主窗口轮询会同步状态。
    void bridge.stopEmbeddedMirror(state.serial).catch(() => undefined);
    player?.close();
    player = null;
    window.close();
  };

  const ensurePlayer = (): HTMLElement => {
    if (player && playerSerial === state.serial) return player.element;
    player?.close();
    playerSerial = state.serial;
    player = createMirrorPlayer(state.serial, {
      onControl: actViaMain,
      onStatus: (text) => {
        statusText = text;
        if (statusEl) statusEl.textContent = text;
      },
    });
    return player.element;
  };

  const render = (): void => {
    clear(root);
    const name = state.name;
    const stopBtn = h(
      "button",
      {
        type: "button",
        class: "mirror-btn stop",
        "data-tip": `停投屏 · ${name}`,
        "aria-label": `停止 ${name} 的投屏`,
        onclick: stopMirroring,
      },
      h("span", { class: "mirror-icon" }, icon(MIRROR_STOP_ICON, 12)),
    );
    const closeBtn = h(
      "button",
      {
        type: "button",
        class: "mirror-btn close",
        "data-tip": "关闭窗口（投屏继续，画面回主页面）",
        "aria-label": "关闭窗口，投屏继续",
        onclick: () => void bridge.closeMirrorWindowSelf(),
      },
      h("span", { class: "mirror-icon" }, icon("x", 13)),
    );
    const defaultStatus = state.recording
      ? "录屏中"
      : `投屏中${state.quality ? ` · ${state.quality}` : ""}`;
    statusEl = h(
      "span",
      {
        class: `mirror-window-status${state.recording ? " recording" : ""}`,
        "data-tauri-drag-region": true,
      },
      state.embedded && statusText ? statusText : defaultStatus,
    );
    // 标题栏整栏拖动：Tauri 无边框窗靠 data-tauri-drag-region，
    // 网页弹窗靠浏览器标题栏；按钮不触发拖动（Tauri 自动排除按钮）。
    const titlebar = h(
      "div",
      {
        class: "mirror-titlebar",
        "data-tauri-drag-region": true,
        "aria-label": `投屏窗口 · ${name}，拖动标题栏移动`,
      },
      h(
        "span",
        { class: "mirror-grip", "aria-hidden": "true", "data-tauri-drag-region": true },
        icon("grip", 15),
      ),
      h(
        "span",
        { class: "mirror-window-title", "data-tauri-drag-region": true },
        `投屏 · ${name}`,
      ),
      statusEl,
      closeBtn,
      stopBtn,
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
            "data-tip": `${c.label} · ${name}（${c.shortcut}）`,
            "aria-label": c.label,
            onclick: () => act(c),
          },
          icon(MIRROR_NAV_ICONS[id], 17),
        );
      }),
    );
    const side = h(
      "div",
      { class: "mirror-side", "data-serial": state.serial },
      ...SIDE_CONTROL_IDS.map((id) => {
        const c = byId(id);
        const label = id === "record" && state.recording ? "停录屏" : c.label;
        return h(
          "button",
          {
            type: "button",
            class: `mirror-btn${id === "record" && state.recording ? " recording" : ""}`,
            "data-tip": label + (c.shortcut ? `（${c.shortcut}）` : ""),
            "aria-label": label,
            onclick: () => act(c),
          },
          h("span", { class: "mirror-icon" }, icon(MIRROR_SIDE_ICONS[id], 16)),
        );
      }),
    );
    // 舞台：自建模式真嵌入画面；录屏（原生窗）期间只做控制窗占位。
    let stage: HTMLElement;
    if (state.embedded && state.serial) {
      stage = ensurePlayer();
    } else {
      player?.close();
      player = null;
      playerSerial = "";
      stage = h(
        "div",
        { class: "mirror-stage" },
        h("div", { class: "mirror-stage-name" }, name),
        h(
          "div",
          { class: "mirror-stage-sub" },
          state.recording ? "录屏画面在录屏窗口显示" : "手机画面在投屏窗口显示",
          h("br"),
          "本窗控制这台手机",
        ),
      );
    }
    const win = h(
      "div",
      {
        class: `mirror-window standalone${state.current ? " current" : ""}`,
        "data-serial": state.serial,
        role: "group",
        "aria-label": `投屏一体窗口 · ${name}`,
      },
      titlebar,
      ...(state.devices.length > 1
        ? [
            h(
              "div",
              { class: "mirror-bar-head" },
              ...state.devices.map((d) =>
                h(
                  "button",
                  {
                    type: "button",
                    class: `mirror-chip${d.serial === state.serial ? " active" : ""}`,
                    "data-tip": `画面与控制改作用于 ${d.name}`,
                    "aria-label": `画面与控制改作用于 ${d.name}`,
                    onclick: () =>
                      bridge.sendMirrorAction({ type: "target", serial: d.serial }),
                  },
                  d.name,
                ),
              ),
            ),
          ]
        : []),
      h("div", { class: "mirror-body" }, stage, side),
      nav,
    );
    root.append(win);
    document.title = `TwinLink 投屏 · ${name}`;
  };

  render();
  bridge.onMirrorAction((action) => {
    // 主窗口发送页文字：直送本窗播放器到手机剪贴板。
    if (action.type === "clipboard" && action.serial === state.serial) {
      player?.setClipboard(action.text);
    }
  });
  bridge.onMirrorState((next) => {
    const serialChanged = next.serial !== state.serial;
    state = next;
    if (serialChanged) statusText = "";
    render();
  });
  bridge.sendMirrorAction({ type: "ready" });
  window.addEventListener("beforeunload", () => {
    // 关窗（非停投屏）：通知主页面回退页内一体窗，投屏不中断。
    if (!stopping && state.serial) {
      bridge.sendMirrorAction({ type: "closed", serial: state.serial });
    }
    player?.close();
  });
  window.addEventListener("keydown", (ev) => {
    // 焦点在舞台时键盘已由播放器注入手机（stopPropagation），
    // 这里只处理焦点不在舞台时的控件快捷键。
    const control = controlForKey(ev, isEditableTarget(ev.target));
    if (!control) return;
    ev.preventDefault();
    act(control);
  });
}
