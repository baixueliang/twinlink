import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ICON_PATHS, ICON_SOURCES, iconSvg, type IconName } from "../src/ui/icons";
import { MIRROR_NAV_ICONS, MIRROR_SIDE_ICONS, MIRROR_STOP_ICON } from "../src/lib/controls";

/** 四端共用语义名（任务映射表）：两端必须齐全且同名。 */
const SEMANTIC: IconName[] = [
  "connect", "mirror", "send", "sync", "settings", "scan", "qr", "code", "usb",
  "hotspot", "phone", "bell", "camera", "refresh", "chevron-right", "check",
  "x-circle", "folder", "file", "image", "clipboard", "book-open", "globe",
  "shield", "network", "sparkles", "wrench", "stethoscope", "power",
  "volume-2", "volume-1", "volume-x", "download", "trash", "pencil", "clock", "info",
  "minus-circle", "copy", "files",
];

describe("Iconoir 语义图标（Lucide 只补缺失）", () => {
  it("语义映射齐全，每名都有内嵌 path 与上游来源", () => {
    for (const name of SEMANTIC) {
      expect(ICON_PATHS[name], name).toContain("<path");
      expect(ICON_SOURCES[name], name).toMatch(/^(iconoir|lucide):[a-z0-9-]+$/);
    }
  });

  it("主选 Iconoir，Lucide 只补 Iconoir 缺失的六名", () => {
    const lucide = Object.entries(ICON_SOURCES)
      .filter(([, src]) => src.startsWith("lucide:"))
      .map(([name]) => name)
      .sort();
    expect(lucide).toEqual(["clipboard", "mirror", "power", "sliders", "stethoscope", "volume-x"]);
  });

  it("iconSvg：24 viewBox、stroke 1.5 统一、round cap/join、currentColor", () => {
    const svg = iconSvg("connect", 15);
    expect(svg).toContain('viewBox="0 0 24 24"');
    expect(svg).toContain('stroke-width="1.5"');
    expect(svg).toContain('stroke="currentColor"');
    expect(svg).toContain('stroke-linecap="round"');
    expect(svg).toContain('width="15"');
    expect(iconSvg("power", 15)).toContain('stroke-width="1.5"'); // Lucide 补图也压到 1.5
  });

  it("投屏控件图标名都在图标表里", () => {
    const names = [
      ...Object.values(MIRROR_NAV_ICONS),
      ...Object.values(MIRROR_SIDE_ICONS),
      MIRROR_STOP_ICON,
    ];
    for (const name of names) expect(ICON_PATHS).toHaveProperty(name);
  });

  it("源码无 Unicode 近似字形图标残留（注释与可见位都不留）", () => {
    const glyphs = /[◎⌗⎆◉▭⇩↻›✓✗⚙☰➤⧉✦⊖⚒🩺📖🔔📁◷■⋮≡⌂↩⌄⚠○●⏻▣⤢▤]/u;
    for (const rel of ["../src/app.ts", "../src/styles.css", "../src/lib/controls.ts"]) {
      const text = readFileSync(new URL(rel, import.meta.url), "utf8");
      expect(text, rel).not.toMatch(glyphs);
    }
  });
});
