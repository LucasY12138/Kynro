import type { ReadStream, WriteStream } from "node:tty";
import { KeyParser, type InputEvent } from "./keys.js";

const ENTER = "\x1b[?1049h\x1b[2J\x1b[H\x1b[?7l\x1b[?2004h";
const LEAVE = "\x1b[?2026l\x1b[?1006l\x1b[?1000l\x1b[?2004l\x1b[?7h\x1b[0m\x1b[?25h\x1b[?1049l";
const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
const FRAME_MS = 33;
const ESC_DELAY_MS = 40;

export const MIN_COLUMNS = 40;
export const MIN_ROWS = 10;

export interface Frame {
  rows: string[];
  /** Zero-based cursor position, or null to hide the cursor. */
  cursor: { row: number; col: number } | null;
}

export interface ScreenOptions {
  stdin?: ReadStream;
  stdout?: WriteStream;
  mouse?: boolean;
  onInput: (event: InputEvent) => void;
  draw: (columns: number, rows: number) => Frame;
}

export function canUseAltScreen(
  opts: {
    noAltScreen?: boolean;
    env?: NodeJS.ProcessEnv;
    stdin?: { isTTY?: boolean };
    stdout?: { isTTY?: boolean; columns?: number; rows?: number };
  } = {},
): boolean {
  const env = opts.env ?? process.env;
  const stdin = opts.stdin ?? process.stdin;
  const stdout = opts.stdout ?? process.stdout;
  const mode = (env.KYNRO_ALT_SCREEN ?? "auto").toLowerCase();
  if (opts.noAltScreen || !stdin.isTTY || !stdout.isTTY || env.TERM === "dumb") return false;
  if (["never", "off", "0", "false"].includes(mode)) return false;
  if ((stdout.columns ?? 0) < MIN_COLUMNS || (stdout.rows ?? 0) < MIN_ROWS) return false;
  // Zellij's alternate screen has no scrollback of its own; stay inline unless asked.
  return mode === "always" || !env.ZELLIJ;
}

/** Owns the terminal: alternate screen, raw input, line-diffed drawing and guaranteed restore. */
export class Screen {
  private readonly stdin: ReadStream;
  private readonly stdout: WriteStream;
  private readonly mouse: boolean;
  private readonly parser = new KeyParser();
  private active = false;
  private previous: string[] = [];
  private lastDraw = 0;
  private drawTimer: NodeJS.Timeout | null = null;
  private escTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: ScreenOptions) {
    this.stdin = opts.stdin ?? process.stdin;
    this.stdout = opts.stdout ?? process.stdout;
    this.mouse = opts.mouse ?? !["off", "0", "false"].includes((process.env.KYNRO_MOUSE ?? "on").toLowerCase());
  }

  get columns(): number {
    return this.stdout.columns || 80;
  }

  get rows(): number {
    return this.stdout.rows || 24;
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.previous = [];
    this.stdin.setRawMode?.(true);
    this.stdin.on("data", this.onData);
    this.stdin.resume();
    this.stdout.on("resize", this.redraw);
    process.on("exit", this.leave);
    // Restore before Node prints the stack trace, so that it lands on the normal screen.
    process.on("uncaughtExceptionMonitor", this.leave);
    this.stdout.write(ENTER + (this.mouse ? MOUSE_ON : ""));
    this.redraw();
  }

  /** Restores the terminal. Safe to call repeatedly and from exit handlers. */
  readonly leave = (): void => {
    if (!this.active) return;
    this.active = false;
    if (this.drawTimer) clearTimeout(this.drawTimer);
    if (this.escTimer) clearTimeout(this.escTimer);
    this.drawTimer = this.escTimer = null;
    this.stdin.off("data", this.onData);
    this.stdout.off("resize", this.redraw);
    process.off("exit", this.leave);
    process.off("uncaughtExceptionMonitor", this.leave);
    try {
      this.stdout.write(LEAVE);
      this.stdin.setRawMode?.(false);
    } catch {
      // The terminal is already gone (SIGHUP).
    }
    this.stdin.pause();
  };

  /** Hands the terminal back to the shell (Ctrl+Z) and re-enters on `fg`. */
  suspend(): void {
    if (process.platform === "win32") return;
    this.leave();
    process.once("SIGCONT", () => this.enter());
    process.kill(0, "SIGTSTP");
  }

  /** Requests a repaint; bursts are merged into at most ~30 frames per second. */
  update(): void {
    if (!this.active || this.drawTimer) return;
    const wait = Math.max(0, FRAME_MS - (Date.now() - this.lastDraw));
    this.drawTimer = setTimeout(() => {
      this.drawTimer = null;
      this.paint();
    }, wait);
  }

  /** Repaints everything, discarding what we believe is on screen. */
  readonly redraw = (): void => {
    if (!this.active) return;
    this.previous = [];
    this.paint(true);
  };

  private paint(clear = false): void {
    this.lastDraw = Date.now();
    const height = this.rows;
    const frame = this.opts.draw(this.columns, height);
    let out = "\x1b[?2026h\x1b[?25l" + (clear ? "\x1b[0m\x1b[2J" : "");
    for (let i = 0; i < height; i++) {
      const row = frame.rows[i] ?? "";
      if (this.previous[i] === row || (clear && !row)) continue;
      out += `\x1b[${i + 1};1H\x1b[2K${row}\x1b[0m`;
    }
    this.previous = Array.from({ length: height }, (_, i) => frame.rows[i] ?? "");
    if (frame.cursor) out += `\x1b[${frame.cursor.row + 1};${frame.cursor.col + 1}H\x1b[?25h`;
    this.stdout.write(out + "\x1b[?2026l");
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.escTimer) clearTimeout(this.escTimer);
    this.escTimer = null;
    this.dispatch(this.parser.feed(chunk));
    if (this.parser.pending) {
      this.escTimer = setTimeout(() => {
        this.escTimer = null;
        this.dispatch(this.parser.flush());
      }, ESC_DELAY_MS);
    }
  };

  private dispatch(events: InputEvent[]): void {
    for (const event of events) {
      if (!this.active) return;
      this.opts.onInput(event);
    }
    if (events.length > 0) this.update();
  }
}
