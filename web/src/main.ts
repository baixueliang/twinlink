import "./styles.css";
import { startApp } from "./app";
import { isMirrorWindowPage } from "./lib/controls";
import { startMirrorWindow } from "./mirror-window";

const root = document.getElementById("app");
if (!root) throw new Error("missing #app root");
// 独立投屏窗口（?mirror=1）：只渲染投屏一体窗，不跑整套主界面/轮询。
if (isMirrorWindowPage(window.location.search)) startMirrorWindow(root);
else void startApp(root);
