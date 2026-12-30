import { StringDecoder } from "node:string_decoder";

export type InputEvent =
  | { type: "text"; text: string }
  | { type: "paste"; text: string }
  | { type: "wheel"; direction: "up" | "down" }
  | { type: "key"; name: KeyName; ctrl?: boolean; alt?: boolean; shift?: boolean };

export type KeyName =
  | "enter" | "newline" | "tab" | "escape" | "backspace" | "delete"
  | "up" | "down" | "left" | "right" | "home" | "end" | "pageup" | "pagedown"
  // Ctrl or Alt + letter
  | (string & {});

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";
// eslint-disable-next-line no-control-regex
const CSI = /^\x1b\[([0-?]*)([ -/]*)([@-~])/;

const FINAL_KEYS: Record<string, KeyName> = {
  A: "up", B: "down", C: "right", D: "left", H: "home", F: "end", Z: "tab",
};
const TILDE_KEYS: Record<string, KeyName> = {
  "1": "home", "3": "delete", "4": "end", "5": "pageup", "6": "pagedown", "7": "home", "8": "end",
};

/**
 * Incremental terminal input parser. Escape sequences, UTF-8 characters and pastes
 * may be split across reads; incomplete input is kept until the next `feed`.
 */
export class KeyParser {
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private pasting = false;

  /** True when a lone ESC (or partial sequence) is waiting. Call `flush` after a short delay. */
  get pending(): boolean {
    return !this.pasting && this.buffer.length > 0;
  }

  feed(chunk: Buffer | string): InputEvent[] {
    this.buffer += typeof chunk === "string" ? chunk : this.decoder.write(chunk);
    return this.drain(false);
  }

  /** Resolves an incomplete sequence: a lone ESC becomes the Escape key. */
  flush(): InputEvent[] {
    return this.pasting ? [] : this.drain(true);
  }

  private drain(final: boolean): InputEvent[] {
    const events: InputEvent[] = [];
    while (this.buffer) {
      if (this.pasting) {
        const end = this.buffer.indexOf(PASTE_END);
        if (end === -1) break;
        events.push({ type: "paste", text: this.buffer.slice(0, end) });
        this.buffer = this.buffer.slice(end + PASTE_END.length);
        this.pasting = false;
        continue;
      }
      if (this.buffer[0] === "\x1b") {
        const used = this.escape(events, final);
        if (used === 0) break;
        this.buffer = this.buffer.slice(used);
        continue;
      }
      // eslint-disable-next-line no-control-regex
      const text = /^[^\x00-\x1f\x7f]+/.exec(this.buffer)?.[0];
      if (text) {
        events.push({ type: "text", text });
        this.buffer = this.buffer.slice(text.length);
        continue;
      }
      const control = controlKey(this.buffer.charCodeAt(0));
      if (control) events.push(control);
      this.buffer = this.buffer.slice(1);
    }
    return events;
  }

  /** Returns the number of consumed characters, or 0 when more input is needed. */
  private escape(events: InputEvent[], final: boolean): number {
    const buf = this.buffer;
    if (buf.startsWith(PASTE_START)) {
      this.pasting = true;
      return PASTE_START.length;
    }
    if (buf.length === 1) {
      if (!final) return 0;
      events.push({ type: "key", name: "escape" });
      return 1;
    }
    if (buf[1] === "[") {
      const m = CSI.exec(buf);
      if (!m) return final || buf.length > 64 ? buf.length : 0;
      const event = csiEvent(m[1] ?? "", m[3] ?? "");
      if (event) events.push(event);
      return m[0].length;
    }
    if (buf[1] === "O") {
      if (buf.length < 3) return final ? buf.length : 0;
      const name = FINAL_KEYS[buf[2]!];
      if (name) events.push({ type: "key", name });
      return 3;
    }
    if (buf[1] === "\x1b") {
      events.push({ type: "key", name: "escape" });
      return 1;
    }
    if (buf[1] === "\r" || buf[1] === "\n") {
      events.push({ type: "key", name: "newline" });
      return 2;
    }
    const char = String.fromCodePoint(buf.codePointAt(1)!);
    const control = controlKey(char.charCodeAt(0));
    if (control?.type === "key") events.push({ ...control, alt: true });
    else events.push({ type: "key", name: char.toLowerCase(), alt: true });
    return 1 + char.length;
  }
}

function csiEvent(params: string, final: string): InputEvent | null {
  if (params.startsWith("<")) {
    const button = Number(params.slice(1).split(";")[0]);
    if (final !== "M" || (button & 64) === 0 || (button & 3) > 1) return null;
    return { type: "wheel", direction: (button & 1) === 0 ? "up" : "down" };
  }
  const parts = params.split(";");
  if (final === "u") return modifiedKey(Number(parts[0]), Number(parts[1]?.split(":")[0] ?? 1));
  if (final === "~" && parts[0] === "27") return modifiedKey(Number(parts[2]), Number(parts[1]));
  const name = final === "~" ? TILDE_KEYS[parts[0] ?? ""] : FINAL_KEYS[final];
  if (!name) return null;
  const mods = Number(parts[1] ?? 1) - 1;
  return {
    type: "key",
    name,
    ...(mods & 1 || final === "Z" ? { shift: true } : {}),
    ...(mods & 2 ? { alt: true } : {}),
    ...(mods & 4 ? { ctrl: true } : {}),
  };
}

function modifiedKey(code: number, modifier: number): InputEvent | null {
  const mods = (modifier || 1) - 1;
  if (code === 13) return { type: "key", name: mods ? "newline" : "enter" };
  if (code === 27) return { type: "key", name: "escape" };
  if (code === 9) return { type: "key", name: "tab", ...(mods & 1 ? { shift: true } : {}) };
  if (code === 127) return { type: "key", name: "backspace", ...(mods & 2 ? { alt: true } : {}) };
  if (code < 32 || code > 0x10ffff || !Number.isInteger(code)) return null;
  const char = String.fromCodePoint(code);
  if (mods & 4) return { type: "key", name: char.toLowerCase(), ctrl: true };
  if (mods & 2) return { type: "key", name: char.toLowerCase(), alt: true };
  return { type: "text", text: char };
}

function controlKey(code: number): InputEvent | null {
  if (code === 13) return { type: "key", name: "enter" };
  if (code === 10) return { type: "key", name: "newline" };
  if (code === 9) return { type: "key", name: "tab" };
  if (code === 127 || code === 8) return { type: "key", name: "backspace" };
  if (code >= 1 && code <= 26) return { type: "key", name: String.fromCharCode(code + 96), ctrl: true };
  return null;
}
