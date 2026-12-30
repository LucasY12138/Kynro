/**
 * Zero-dependency ANSI Truecolor/256-color TUI styling primitives
 * inspired by Grok Build, Antigravity (AGY), Claude Code, and Codex CLI.
 */

const ESC = "\x1b[";
const RESET = "\x1b[0m";

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1b\[[0-9;]*m/g;

export const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;

export function supportsColor(): boolean {
  if (process.env.NO_COLOR !== undefined && process.env.NO_COLOR !== "") return false;
  if (process.env.FORCE_COLOR === "0") return false;
  if (process.env.FORCE_COLOR && process.env.FORCE_COLOR !== "0") return true;
  return Boolean(process.stdout.isTTY);
}

export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, "");
}

/**
 * Computes terminal display width of a string, accounting for ANSI escapes
 * and wide CJK / fullwidth characters.
 */
export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  let width = 0;
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    if (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0x303e) ||
      (code >= 0x3041 && code <= 0x33ff) ||
      (code >= 0x3400 && code <= 0x4dbf) ||
      (code >= 0x4e00 && code <= 0xa4cf) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1f9ff)
    ) {
      width += 2;
    } else {
      width += 1;
    }
  }
  return width;
}

export function padVisibleEnd(text: string, targetWidth: number): string {
  const w = visibleWidth(text);
  if (w >= targetWidth) return text;
  return text + " ".repeat(targetWidth - w);
}

export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 1) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const plain = stripAnsi(text);
  let out = "";
  let w = 0;
  for (const ch of plain) {
    const cw = visibleWidth(ch);
    if (w + cw > maxWidth - 1) break;
    out += ch;
    w += cw;
  }
  return `${out}…`;
}

function wrap(code: string, text: string): string {
  return `${ESC}${code}m${text}${RESET}`;
}

export const style = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  italic: (s: string) => wrap("3", s),
  underline: (s: string) => wrap("4", s),
  // Modern muted palette (24-bit RGB works in Terminal.app, iTerm2, VS Code, tmux, Ghostty)
  brand: (s: string) => wrap("38;2;129;140;248", s), // Indigo-400
  accent: (s: string) => wrap("38;2;56;189;248", s), // Sky-400
  success: (s: string) => wrap("38;2;52;211;153", s), // Emerald-400
  warn: (s: string) => wrap("38;2;251;191;36", s), // Amber-400
  error: (s: string) => wrap("38;2;248;113;113", s), // Red-400
  muted: (s: string) => wrap("38;2;148;163;184", s), // Slate-400
  subtle: (s: string) => wrap("38;2;100;116;139", s), // Slate-500
  border: (s: string) => wrap("38;2;71;85;105", s), // Slate-600
  text: (s: string) => wrap("38;2;226;232;240", s), // Slate-200
  // Provider signature colors
  codex: (s: string) => wrap("38;2;52;211;153", s), // Emerald
  claude: (s: string) => wrap("38;2;251;146;60", s), // Orange/Terracotta
  agy: (s: string) => wrap("38;2;56;189;248", s), // Electric Sky Blue
  // Pills (subtle dark tint bg + crisp fg)
  pill: (label: string, tone: "brand" | "success" | "warn" | "error" | "muted" | "accent") => {
    const map: Record<typeof tone, string> = {
      brand: "48;2;49;46;129;38;2;199;210;254;1",
      accent: "48;2;12;74;110;38;2;186;230;253;1",
      success: "48;2;6;78;59;38;2;167;243;208;1",
      warn: "48;2;120;53;15;38;2;253;230;138;1",
      error: "48;2;127;29;29;38;2;254;202;202;1",
      muted: "48;2;30;41;59;38;2;203;213;225",
    };
    return wrap(map[tone], ` ${label} `);
  },
};

export function providerColor(provider: string): (s: string) => string {
  switch (provider.toLowerCase()) {
    case "codex":
      return style.codex;
    case "claude":
      return style.claude;
    case "agy":
      return style.agy;
    default:
      return style.accent;
  }
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  if (secs < 60) return `${secs.toFixed(1)}s`;
  const mins = Math.floor(secs / 60);
  const rem = Math.round(secs % 60);
  return `${mins}m${rem}s`;
}

export function drawBox(
  title: string,
  bodyLines: readonly string[],
  opts: { columns?: number; borderTone?: (s: string) => string; rightTitle?: string } = {},
): string {
  const cols = Math.max(48, Math.min(opts.columns ?? (process.stdout.columns || 88), 116));
  const innerWidth = cols - 4;
  const b = opts.borderTone ?? style.border;

  const titleSeg = title ? ` ${title} ` : "";
  const rightSeg = opts.rightTitle ? ` ${opts.rightTitle} ` : "";
  const used = visibleWidth(titleSeg) + visibleWidth(rightSeg);
  const fill = Math.max(1, cols - 3 - used);

  const top =
    b("╭─") +
    titleSeg +
    b("─".repeat(fill)) +
    rightSeg +
    b("╮");

  const middle = bodyLines.map((raw) => {
    const clipped = visibleWidth(raw) > innerWidth ? truncateVisible(raw, innerWidth) : raw;
    const padded = padVisibleEnd(clipped, innerWidth);
    return `${b("│")} ${padded} ${b("│")}`;
  });

  const bottom = b(`╰${"─".repeat(cols - 2)}╯`);
  return [top, ...middle, bottom].join("\n");
}

export function divider(label = "", columns = 80): string {
  const cols = Math.max(40, Math.min(columns, 116));
  if (!label) return style.border("─".repeat(cols));
  const tag = ` ${label} `;
  const rem = Math.max(2, cols - visibleWidth(tag) - 2);
  return `${style.border("──")}${tag}${style.border("─".repeat(rem))}`;
}
