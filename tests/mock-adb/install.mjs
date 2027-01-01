/**
 * 把假 adb/scrcpy 装进一个临时 bin 目录，供集成测试使用。
 *
 * 为什么需要这一步：网页版后端的工具解析要求文件名必须是 adb/scrcpy
 * （安全白名单），所以把自包含的 mock-tool.mjs 复制成 bin/adb 与
 * bin/scrcpy 并加可执行权限，mock 靠文件名区分扮演谁。
 *
 * Windows 说明：复制出的无扩展名脚本不能被 spawn 直接执行（没有 .exe），
 * 这里额外写 adb.cmd / scrcpy.cmd 包装供手动或 shell 调用；自动化测试在
 * Windows 上请用 `node mock-adb.mjs ...` 直接调用（windows/tests 即如此），
 * 网页版后端集成测试在 POSIX 上跑。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const MOCK_ADB_SCRIPT = path.join(HERE, "mock-adb.mjs");
export const MOCK_SCRCPY_SCRIPT = path.join(HERE, "mock-scrcpy.mjs");
export const MOCK_TOOL_SCRIPT = path.join(HERE, "mock-tool.mjs");

/**
 * 在 dir 下建 bin/adb、bin/scrcpy 与配置文件，返回路径与小助手。
 * options.config 为初始配置对象（写入 mock-config.json）。
 */
export function installMockTools(dir, { config = { scenario: "online" } } = {}) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const source = fs.readFileSync(MOCK_TOOL_SCRIPT, "utf8");
  const adb = path.join(binDir, "adb");
  const scrcpy = path.join(binDir, "scrcpy");
  for (const target of [adb, scrcpy]) {
    fs.writeFileSync(target, source, { mode: 0o755 });
    fs.chmodSync(target, 0o755);
  }
  if (process.platform === "win32") {
    for (const [name, tool] of [
      ["adb", "adb"],
      ["scrcpy", "scrcpy"],
    ]) {
      fs.writeFileSync(
        path.join(binDir, `${name}.cmd`),
        `@echo off\r\nset TWINLINK_MOCK_TOOL=${tool}\r\nnode "%~dp0${name}" %*\r\n`,
      );
    }
  }
  const configPath = path.join(dir, "mock-config.json");
  const logPath = path.join(dir, "mock-log.jsonl");
  const statePath = path.join(dir, "mock-state.json");

  function setConfig(next) {
    fs.writeFileSync(configPath, JSON.stringify(next));
  }
  setConfig(config);

  return {
    binDir,
    adb,
    scrcpy,
    configPath,
    logPath,
    statePath,
    /** 改配置文件即可切换场景，正在跑的服务下一次调用就生效。 */
    setConfig,
    /** 读调用记录（JSONL 解析成数组，坏行跳过）。 */
    readLog() {
      try {
        return fs
          .readFileSync(logPath, "utf8")
          .split("\n")
          .filter(Boolean)
          .flatMap((line) => {
            try {
              return [JSON.parse(line)];
            } catch {
              return [];
            }
          });
      } catch {
        return [];
      }
    },
    clearLog() {
      fs.rmSync(logPath, { force: true });
    },
    clearState() {
      fs.rmSync(statePath, { force: true });
    },
    /** 给被测服务/子进程的环境变量（PATH 含 bin 与 node 所在目录）。 */
    env(extra = {}) {
      const delimiter = process.platform === "win32" ? ";" : ":";
      return {
        PATH: [binDir, path.dirname(process.execPath)].join(delimiter),
        TWINLINK_ADB: adb,
        TWINLINK_SCRCPY: scrcpy,
        TWINLINK_MOCK_CONFIG: configPath,
        TWINLINK_MOCK_LOG: logPath,
        TWINLINK_MOCK_STATE: statePath,
        ...extra,
      };
    },
  };
}
