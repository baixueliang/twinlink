/**
 * 「Agent 接入」卡片文案生成（纯函数）。
 * 定位：不是复制一段指令让 AI 提问，而是把本地协议的接入信息
 * （API 地址 / token / MCP 配置 / CLI 用法 / skill 标准句）给 Agent，
 * Agent 直接调用协议操作手机。协议见 docs/agent-protocol.md。
 */

export interface AgentAccessInfo {
  /** 协议 API 地址，如 http://127.0.0.1:49323/agent/v1 */
  address: string;
  token: string;
  /** 独立协议服务（49323）是否在跑 */
  standaloneRunning: boolean;
  /** agent/ 目录绝对路径（后端/Tauri 提供，拿不到为 null） */
  agentDir: string | null;
  /** skills/twinlink/SKILL.md 绝对路径（拿不到为 null） */
  skillPath: string | null;
}

export const AGENT_API_ADDRESS = "http://127.0.0.1:49323/agent/v1";

/** 一句标准话：让 Agent 装 skill 并用它操作手机。 */
export function buildSkillSentence(skillPath: string | null): string {
  const where =
    skillPath ?? "<TwinLink目录>/skills/twinlink/SKILL.md（开源后换成 GitHub 链接）";
  return `请安装 TwinLink skill 并用它操作我的手机：${where}，先读 SKILL.md 再执行`;
}


/** 小白一句话：复制发给 Agent，它自己装 skill、确认手机在线再汇报能做什么。 */
export const AGENT_SENTENCE =
  "请用 TwinLink 操作我的手机，先按这个链接装 skill 并确认手机在线，然后告诉我你能做什么：https://github.com/baixueliang/twinlink-skill/blob/main/skills/twinlink/SKILL.md";

export const buildAgentSentence = (): string => AGENT_SENTENCE;

/** MCP 配置 JSON（Claude Code / Cursor 等 mcpServers 格式）。 */
export function buildMcpConfig(agentDir: string | null): string {
  const mcpPath = agentDir
    ? `${agentDir.replace(/[/\\]$/, "")}/mcp.mjs`
    : "<TwinLink目录>/agent/mcp.mjs";
  return JSON.stringify(
    {
      mcpServers: {
        twinlink: {
          command: "node",
          args: [mcpPath],
        },
      },
    },
    null,
    2,
  );
}

/** CLI 用法示例（给 Agent 直接照抄执行）。 */
export function buildCliExamples(agentDir: string | null): string {
  const cli = agentDir
    ? `node ${agentDir.replace(/[/\\]$/, "")}/twinlink.mjs`
    : "node <TwinLink目录>/agent/twinlink.mjs";
  return [
    "# TwinLink CLI 操作手机（无服务时自动拉起，--json 给程序读）",
    `${cli} device-info --json        # 先查连接`,
    `${cli} screenshot --json         # 截图看画面（base64）`,
    `${cli} open 微信                 # 打开应用`,
    `${cli} tap 500 800               # 点击（拟人化偏移+停顿）`,
    `${cli} swipe 500 1600 500 600    # 上滑`,
    `${cli} input 你好                # 输入文本`,
    `${cli} key back                  # 返回`,
    "# 危险操作（支付/删除/发布/覆盖）会要求确认：先问用户，点头后加 --confirm",
  ].join("\n");
}

/** HTTP API 接入说明（地址+token+端点，给只会调 HTTP 的 Agent）。 */
export function buildHttpExamples(info: AgentAccessInfo): string {
  return [
    `TwinLink Agent API：${info.address}`,
    `鉴权头：Authorization: Bearer ${info.token}`,
    "GET  /device-info    先查连接/型号/屏幕",
    "POST /screenshot     {} -> PNG base64（每步截图确认）",
    'POST /tap            {"x":500,"y":800}',
    'POST /swipe          {"x1":500,"y1":1600,"x2":500,"y2":600}',
    'POST /input          {"text":"你好"}',
    'POST /key            {"key":"back"}',
    'POST /open-app       {"name":"微信"}',
    "拟人化默认开不要关；危险操作返回 409，先向用户确认再带 confirm:true 重发。",
  ].join("\n");
}
