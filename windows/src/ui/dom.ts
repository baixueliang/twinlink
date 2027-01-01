/** 极简 DOM 构建工具（无框架）：h() 建元素，modal 系列做确认/输入弹窗。 */

type Attrs = Record<string, string | boolean | ((ev: Event) => void) | undefined>;
type Child = Node | string | null | undefined | false;

export function h(tag: string, attrs: Attrs = {}, ...children: Child[]): HTMLElement {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs)) {
    if (value === undefined || value === false) continue;
    if (key.startsWith("on") && typeof value === "function") {
      el.addEventListener(key.slice(2).toLowerCase(), value as EventListener);
    } else if (key === "class") {
      el.className = String(value);
    } else if (value === true) {
      el.setAttribute(key, "");
    } else {
      el.setAttribute(key, String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(child));
  }
  return el;
}

export const clear = (el: HTMLElement): void => {
  el.replaceChildren();
};

function showModal(build: (close: (value: string | null) => void) => HTMLElement): Promise<string | null> {
  return new Promise((resolve) => {
    const overlay = h("div", { class: "modal-overlay" });
    const close = (value: string | null) => {
      overlay.remove();
      resolve(value);
    };
    overlay.append(build(close));
    overlay.addEventListener("click", (ev) => {
      if (ev.target === overlay) close(null);
    });
    document.body.append(overlay);
  });
}

/** 确认弹窗：true=确定。删除等不可逆操作必须走这里。 */
export async function confirmModal(
  title: string,
  body: string,
  okLabel = "确定",
  okClass = "btn danger",
): Promise<boolean> {
  const result = await showModal((close) =>
    h(
      "div",
      { class: "modal" },
      h("h3", {}, title),
      h("p", {}, body),
      h(
        "div",
        { class: "modal-actions" },
        h("button", { class: "btn ghost", onclick: () => close(null) }, "取消"),
        h("button", { class: okClass, onclick: () => close("ok") }, okLabel),
      ),
    ),
  );
  return result === "ok";
}

/** 输入弹窗：返回输入值，取消返回 null。 */
export function promptModal(title: string, initial = "", placeholder = ""): Promise<string | null> {
  return showModal((close) => {
    const input = h("input", {
      class: "field",
      value: initial,
      placeholder,
      onkeydown: (ev: Event) => {
        if ((ev as KeyboardEvent).key === "Enter") close((input as HTMLInputElement).value);
        if ((ev as KeyboardEvent).key === "Escape") close(null);
      },
    }) as HTMLInputElement;
    queueMicrotask(() => {
      input.focus();
      input.select();
    });
    return h(
      "div",
      { class: "modal" },
      h("h3", {}, title),
      input,
      h(
        "div",
        { class: "modal-actions" },
        h("button", { class: "btn ghost", onclick: () => close(null) }, "取消"),
        h("button", { class: "btn primary", onclick: () => close(input.value) }, "确定"),
      ),
    );
  });
}
