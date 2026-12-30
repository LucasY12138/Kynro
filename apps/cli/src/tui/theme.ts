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
 * Makes untrusted text (model output, tool details, file names, provider errors) safe to print.
 * Removes escape sequences, other control characters and bidirectional overrides; keeps \n and \t.
 */
export function sanitizeTerminalText(text: string): string {
  return (
    text
      // OSC / DCS / SOS / PM / APC strings, including their payload
      // eslint-disable-next-line no-control-regex
      .replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d\x9e\x9f])[^\x07\x1b\x9c]*(?:\x07|\x1b\\|\x9c)/g, "")
      // CSI sequences
      // eslint-disable-next-line no-control-regex
      .replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, "")
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b[ -/]*[0-~]?/g, "")
      .replace(/\r\n?/g, "\n")
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, "")
  );
}

/** Applies `sanitizeTerminalText` to every string in a JSON-like value. */
export function sanitizeDeep<T>(value: T): T {
  if (typeof value === "string") return sanitizeTerminalText(value) as T;
  if (Array.isArray(value)) return value.map((v) => sanitizeDeep(v)) as T;
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitizeDeep(v)])) as T;
  }
  return value;
}

/** Collapses text to one line for status rows. */
export function oneLine(text: string): string {
  return sanitizeTerminalText(text).replace(/\s+/g, " ").trim();
}

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function graphemes(text: string): string[] {
  // eslint-disable-next-line no-control-regex
  if (/^[\x00-\x7f]*$/.test(text)) return [...text];
  return Array.from(segmenter.segment(text), (s) => s.segment);
}

function isWide(code: number): boolean {
  return (
    (code >= 0x1100 && code <= 0x115f) ||
    (code >= 0x2e80 && code <= 0x303e) ||
    (code >= 0x3041 && code <= 0x4dbf) ||
    (code >= 0x4e00 && code <= 0xa4cf) ||
    (code >= 0xa960 && code <= 0xa97f) ||
    (code >= 0xac00 && code <= 0xd7a3) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xfe10 && code <= 0xfe19) ||
    (code >= 0xfe30 && code <= 0xfe6f) ||
    (code >= 0xff00 && code <= 0xff60) ||
    (code >= 0xffe0 && code <= 0xffe6) ||
    (code >= 0x20000 && code <= 0x3fffd)
  );
}

function graphemeWidth(g: string): number {
  const code = g.codePointAt(0) ?? 0;
  if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return 0;
  if (code < 0x7f && g.length === 1) return 1;
  if (/^[\p{Mn}\p{Me}\p{Cf}]/u.test(g)) return 0;
  if (isWide(code) || /^\p{Emoji_Presentation}/u.test(g) || g.includes("\ufe0f")) return 2;
  return 1;
}

/**
 * Computes terminal display width of a string, accounting for ANSI escapes,
 * wide CJK / fullwidth characters, combining marks and emoji sequences.
 */
export function visibleWidth(text: string): number {
  const plain = stripAnsi(text);
  if (/^[\x20-\x7e]*$/.test(plain)) return plain.length;
  let width = 0;
  for (const g of graphemes(plain)) width += graphemeWidth(g);
  return width;
}

interface Cell {
  text: string;
  width: number;
  sgr: string;
}

function toCells(line: string): Cell[] {
  const cells: Cell[] = [];
  let sgr = "";
  // eslint-disable-next-line no-control-regex
  for (const part of line.split(/(\x1b\[[0-9;]*m)/)) {
    if (part.startsWith(ESC) && part.endsWith("m")) {
      sgr = part === RESET || part === "\x1b[m" ? "" : sgr + part;
      continue;
    }
    for (const g of graphemes(part)) cells.push({ text: g, width: graphemeWidth(g), sgr });
  }
  return cells;
}

function fromCells(cells: readonly Cell[]): string {
  let out = "";
  let sgr = "";
  for (const c of cells) {
    if (c.sgr !== sgr) {
      if (sgr) out += RESET;
      out += c.sgr;
      sgr = c.sgr;
    }
    out += c.text;
  }
  return sgr ? out + RESET : out;
}

/** Word-wraps styled text to `width` columns. Long words and CJK text break anywhere. */
export function wrapVisible(text: string, width: number): string[] {
  const max = Math.max(2, width);
  const out: string[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.replace(/\t/g, "    ");
    if (visibleWidth(line) <= max) {
      out.push(line);
      continue;
    }
    let row: Cell[] = [];
    let rowWidth = 0;
    let breakAt = -1;
    for (const cell of toCells(line)) {
      if (rowWidth + cell.width > max) {
        if (cell.text === " ") {
          out.push(fromCells(row));
          row = [];
          rowWidth = 0;
          breakAt = -1;
          continue;
        }
        const cut = breakAt > 0 ? breakAt : row.length;
        const rest = row.slice(cut);
        out.push(fromCells(row.slice(0, cut)).trimEnd());
        row = rest;
        rowWidth = rest.reduce((n, c) => n + c.width, 0);
        breakAt = -1;
      }
      row.push(cell);
      rowWidth += cell.width;
      if ((cell.text === " " && row.some((c) => c.text !== " ")) || (cell.width === 2)) breakAt = row.length;
    }
    if (row.length > 0) out.push(fromCells(row));
  }
  return out;
}

/** Width of a column that fits every value, however long a custom role name is. */
export function columnWidth(values: Iterable<string>): number {
  return Math.max(0, ...[...values].map(visibleWidth));
}

export function padVisibleEnd(text: string, targetWidth: number): string {
  const w = visibleWidth(text);
  if (w >= targetWidth) return text;
  return text + " ".repeat(targetWidth - w);
}

/** Shortens text to `maxWidth` columns, keeping its styling. */
export function truncateVisible(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (visibleWidth(text) <= maxWidth) return text;
  const kept: Cell[] = [];
  let w = 0;
  for (const cell of toCells(text)) {
    if (w + cell.width > maxWidth - 1) break;
    kept.push(cell);
    w += cell.width;
  }
  kept.push({ text: "…", width: 1, sgr: kept.at(-1)?.sgr ?? "" });
  return fromCells(kept);
}

type ColorDepth = "none" | "256" | "truecolor";

export function colorDepth(env: NodeJS.ProcessEnv = process.env): ColorDepth {
  if (env.NO_COLOR || env.FORCE_COLOR === "0") return "none";
  if (/truecolor|24bit/i.test(env.COLORTERM ?? "") || env.FORCE_COLOR === "3") return "truecolor";
  return "256";
}

function colorCode(layer: 38 | 48, [r, g, b]: readonly [number, number, number]): string {
  if (colorDepth() === "truecolor") return `${layer};2;${r};${g};${b}`;
  const cube = (v: number) => (v < 48 ? 0 : v < 115 ? 1 : Math.floor((v - 35) / 40));
  return `${layer};5;${16 + 36 * cube(r) + 6 * cube(g) + cube(b)}`;
}

function wrap(code: string, text: string): string {
  return `${ESC}${code}m${text}${RESET}`;
}

function color(rgb: readonly [number, number, number]): (s: string) => string {
  return (s) => (colorDepth() === "none" ? s : wrap(colorCode(38, rgb), s));
}

export const style = {
  bold: (s: string) => wrap("1", s),
  dim: (s: string) => wrap("2", s),
  italic: (s: string) => wrap("3", s),
  underline: (s: string) => wrap("4", s),
  // Mid-tones that stay readable on both dark and light terminal backgrounds.
  brand: color([99, 102, 241]),
  accent: color([2, 132, 199]),
  success: color([5, 150, 105]),
  warn: color([217, 119, 6]),
  error: color([239, 68, 68]),
  muted: color([113, 125, 145]),
  subtle: color([113, 125, 145]),
  border: color([113, 125, 145]),
  // Body text uses the terminal's own foreground color.
  text: (s: string) => s,
  // Provider signature colors
  codex: color([5, 150, 105]),
  claude: color([234, 88, 12]),
  agy: color([2, 132, 199]),
  // Pills carry their own background, so they do not depend on the terminal theme.
  pill: (label: string, tone: "brand" | "success" | "warn" | "error" | "muted" | "accent") => {
    if (colorDepth() === "none") return `[${label}]`;
    const map: Record<typeof tone, [readonly [number, number, number], readonly [number, number, number]]> = {
      brand: [[49, 46, 129], [199, 210, 254]],
      accent: [[12, 74, 110], [186, 230, 253]],
      success: [[6, 78, 59], [167, 243, 208]],
      warn: [[120, 53, 15], [253, 230, 138]],
      error: [[127, 29, 29], [254, 202, 202]],
      muted: [[30, 41, 59], [203, 213, 225]],
    };
    const [bg, fg] = map[tone];
    return wrap(`${colorCode(48, bg)};${colorCode(38, fg)};1`, ` ${label} `);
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
  opts: { columns?: number; borderTone?: (s: string) => string; rightTitle?: string; wrap?: boolean } = {},
): string {
  const cols = Math.max(12, Math.min(opts.columns ?? (process.stdout.columns || 88), 116));
  const innerWidth = cols - 4;
  const b = opts.borderTone ?? style.border;

  const titleSeg = title ? ` ${truncateVisible(title, cols - 6)} ` : "";
  const wantedRight = opts.rightTitle ? ` ${opts.rightTitle} ` : "";
  // Drop the right title rather than overflow a narrow terminal.
  const rightSeg = visibleWidth(titleSeg) + visibleWidth(wantedRight) <= cols - 4 ? wantedRight : "";
  const used = visibleWidth(titleSeg) + visibleWidth(rightSeg);
  const fill = Math.max(1, cols - 3 - used);

  const top =
    b("╭─") +
    titleSeg +
    b("─".repeat(fill)) +
    rightSeg +
    b("╮");

  const rows = opts.wrap ? bodyLines.flatMap((l) => wrapVisible(l, innerWidth)) : bodyLines;
  const middle = rows.map((raw) => {
    const clipped = visibleWidth(raw) > innerWidth ? truncateVisible(raw, innerWidth) : raw;
    const padded = padVisibleEnd(clipped, innerWidth);
    return `${b("│")} ${padded} ${b("│")}`;
  });

  const bottom = b(`╰${"─".repeat(cols - 2)}╯`);
  return [top, ...middle, bottom].join("\n");
}

export function divider(label = "", columns = 80): string {
  const cols = Math.max(4, Math.min(columns, 116));
  if (!label) return style.border("─".repeat(cols));
  const tag = ` ${truncateVisible(label, cols - 6)} `;
  const rem = Math.max(0, cols - visibleWidth(tag) - 2);
  return `${style.border("──")}${tag}${style.border("─".repeat(rem))}`;
}
