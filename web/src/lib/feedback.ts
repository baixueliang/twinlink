/**
 * 按钮反馈与状态文案（纯逻辑，可单测）：
 * 执行中防重复（busy 键集合）、长任务进度、成功/失败 toast 带原因与下一步、
 * Agent 状态人话。说明文案规矩：标题说动作、副标题说结果。
 */

/** 尝试占用一个 busy 键：已占用返回 false（防重复点击），成功返回 true。 */
export function beginBusy(busy: ReadonlySet<string>, key: string): boolean {
  return !busy.has(key);
}

export function progressPercent(done: number, total: number): number {
  if (total <= 0) return 100;
  return Math.min(100, Math.max(0, Math.round((done / total) * 100)));
}

export function progressLabel(label: string, done: number, total: number): string {
  if (total <= 1) return `${label}…`;
  return `${label} ${done}/${total}（${progressPercent(done, total)}%）`;
}

const errText = (err: unknown): string =>
  err instanceof Error ? err.message : String(err ?? "");

/**
 * 错误人话化：英文协议/系统错误一律翻成人话，不透传给用户。
 * 已是中文的提示原样保留；认不出的英文给通用人话（原文只进运行记录排查）。
 */
export function humanizeError(err: unknown): string {
  const raw = errText(err).trim();
  if (!raw) return "没成功，原因没说清";
  const rules: [RegExp, string][] = [
    [/protocol fault|couldn't read status|undefined error/i,
      "配对没完成，手机那边把这次握手弄丢了：刷新二维码重新扫一次，或改用输入投屏码"],
    [/no route to host|network is unreachable|host unreachable/i,
      "连不上手机的网络地址：多半是代理 TUN 绕走了局域网或本地网络权限没给。去连接页点「运行诊断」分清是哪一种——TUN 挡路不用关 TUN，照诊断页步骤加局域网直连规则（可一键复制）"],
    [/connection refused/i,
      "手机没响应这个连接：确认手机 TwinLink 开着、无线调试开着，再重试"],
    [/timed? ?out|timeout/i, "等太久没回应：确认手机已解锁、同一 Wi-Fi，再重试一次"],
    [/unauthorized/i, "手机还没允许：看手机弹窗，点「允许 USB 调试」并勾「始终允许」"],
    [/device offline|device not found|no devices|device .* not found/i,
      "手机已断开或没找到：确认手机连着同一 Wi-Fi 或数据线，再点重新连接"],
    [/failed to connect|cannot connect|unable to connect|connection reset|broken pipe/i,
      "连接没建起来：确认同一 Wi-Fi、手机已解锁，再重试；还不行换一种连接方式"],
    [/pairing code|incorrect.*code|invalid.*code|wrong password/i,
      "配对码不对或已过期：看手机上最新显示的码重新填，不要反复试旧码"],
    [/eaddrinuse|address already in use/i, "本地端口被别的程序占用了：关掉占用它的程序，或重启 TwinLink 再试"],
    [/enoent|no such file|spawn .* enoent|not recognized as|command not found/i,
      "没找到要用的程序或文件：检查设置页工具路径，或重新安装 TwinLink"],
    [/permission denied|access is denied|eacces|eperm/i,
      "没有权限做这一步：确认手机已解锁并点了允许，电脑这边检查文件/文件夹权限"],
    [/failed to fetch|networkerror|fetch failed|econnrefused/i,
      "连不上本地服务：确认 TwinLink 本地服务开着，再刷新页面重试"],
    [/no space|storage full|insufficient storage/i, "手机存储不够了：清一点空间再发"],
    [/already connected/i, "这台手机已经连上了"],
    [/cancelled|canceled|user cancelled/i, "已取消"],
  ];
  for (const [pattern, text] of rules) {
    if (pattern.test(raw)) return text;
  }
  // 含中文且不是纯英文协议串：视为已是人话，原样保留。
  if (/[\u4e00-\u9fff]/.test(raw)) return raw;
  return "没成功，原因看设置页运行记录；下一步：确认手机与电脑同一 Wi-Fi、手机已解锁，再重试";
}

/** 失败 toast：动作 + 人话原因 + 下一步，不只说「失败了」，不透传英文。 */
export function failureToast(action: string, err: unknown, next: string): string {
  const reason = humanizeError(err);
  const base = reason ? `${action}没成功：${reason}` : `${action}没成功`;
  return next ? `${base}。下一步：${next}` : base;
}

/** Agent 接入状态人话：不说协议术语，说能不能干活。 */
export function humanAgentStatus(input: {
  infoLoaded: boolean;
  infoError: boolean;
  serviceRunning: boolean;
  phoneOnline: boolean;
}): string {
  if (input.infoError) return "还没读到接入信息，点下面「刷新状态」再试一次。";
  if (!input.infoLoaded) return "正在确认 Agent 能不能用…";
  if (!input.phoneOnline)
    return "手机还没连上：先连上手机，Agent 才能操作它。复制下面一句话可以先发过去。";
  if (input.serviceRunning) return "手机在线，Agent 服务开着，可以直接让它干活了。";
  return "手机在线。把下面一句话发给你的 Agent，它会自己装好并确认能不能操作手机。";
}
