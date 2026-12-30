import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { redactText } from "@kynro/store";
import { graphemes, sanitizeTerminalText, visibleWidth } from "./theme.js";

const MAX_HISTORY = 500;

/** Prompt history, stored one JSON string per line. Secrets are redacted before saving. */
export class PromptHistory {
  private entries: string[] = [];

  constructor(private readonly file?: string) {
    if (!file) return;
    try {
      for (const line of readFileSync(file, "utf8").split("\n")) {
        try {
          const entry: unknown = JSON.parse(line);
          if (typeof entry === "string" && entry) this.entries.push(entry);
        } catch {
          // Skip blank or damaged lines.
        }
      }
      this.entries = this.entries.slice(-MAX_HISTORY);
    } catch {
      // No history yet.
    }
  }

  get length(): number {
    return this.entries.length;
  }

  at(index: number): string | undefined {
    return this.entries[index];
  }

  add(text: string): void {
    const entry = redactText(text, 20_000);
    if (!entry.trim() || entry === this.entries.at(-1)) return;
    this.entries = [...this.entries, entry].slice(-MAX_HISTORY);
    if (!this.file) return;
    try {
      mkdirSync(dirname(this.file), { recursive: true });
      writeFileSync(this.file, this.entries.map((e) => `${JSON.stringify(e)}\n`).join(""), { mode: 0o600 });
    } catch {
      // History is a convenience; never fail a prompt because of it.
    }
  }
}

interface Row {
  text: string;
  start: number;
  end: number;
}

/** Multi-line prompt editor. The cursor is a string offset that always sits on a grapheme boundary. */
export class Composer {
  private value = "";
  private cursor = 0;
  private historyIndex: number | null = null;
  private draft = "";
  private width = 80;

  constructor(private readonly history = new PromptHistory()) {}

  get text(): string {
    return this.value;
  }

  get browsingHistory(): boolean {
    return this.historyIndex !== null;
  }

  setText(text: string): void {
    this.value = text;
    this.cursor = text.length;
    this.historyIndex = null;
  }

  insert(raw: string): void {
    const text = sanitizeTerminalText(raw);
    this.value = this.value.slice(0, this.cursor) + text + this.value.slice(this.cursor);
    this.cursor += text.length;
    this.historyIndex = null;
  }

  /** Returns the prompt and clears the editor, or null when Enter only continued the line. */
  submit(): string | null {
    if (this.value.slice(0, this.cursor).endsWith("\\")) {
      this.value = `${this.value.slice(0, this.cursor - 1)}\n${this.value.slice(this.cursor)}`;
      return null;
    }
    const text = this.value.trim();
    if (!text) return null;
    this.history.add(text);
    this.setText("");
    return text;
  }

  backspace(): void {
    this.remove(this.previous(this.cursor), this.cursor);
  }

  delete(): void {
    this.remove(this.cursor, this.next(this.cursor));
  }

  deleteWord(): void {
    this.remove(this.wordStart(), this.cursor);
  }

  deleteToLineStart(): void {
    this.remove(this.lineStart(), this.cursor);
  }

  deleteToLineEnd(): void {
    this.remove(this.cursor, this.lineEnd());
  }

  left(): void {
    this.cursor = this.previous(this.cursor);
  }

  right(): void {
    this.cursor = this.next(this.cursor);
  }

  wordLeft(): void {
    this.cursor = this.wordStart();
  }

  wordRight(): void {
    this.cursor += /^\s*\S*/.exec(this.value.slice(this.cursor))![0].length;
  }

  home(): void {
    this.cursor = this.lineStart();
  }

  end(): void {
    this.cursor = this.lineEnd();
  }

  /** Moves up one visual row, or to the previous history entry from the first row. */
  up(): void {
    if (this.moveRow(-1)) return;
    const index = (this.historyIndex ?? this.history.length) - 1;
    if (index < 0) return;
    if (this.historyIndex === null) this.draft = this.value;
    this.recall(index, this.history.at(index)!);
  }

  down(): void {
    if (this.moveRow(1) || this.historyIndex === null) return;
    const index = this.historyIndex + 1;
    if (index >= this.history.length) this.setText(this.draft);
    else this.recall(index, this.history.at(index)!);
  }

  /** Lays the text out for `width` columns, showing at most `maxRows` rows around the cursor. */
  render(width: number, maxRows: number): { rows: string[]; row: number; col: number } {
    this.width = Math.max(2, width);
    const rows = this.layout();
    const at = this.cursorRow(rows);
    const first = Math.max(0, Math.min(at - maxRows + 1, rows.length - maxRows));
    return {
      rows: rows.slice(first, first + maxRows).map((r) => r.text),
      row: at - first,
      col: visibleWidth(this.value.slice(rows[at]!.start, this.cursor)),
    };
  }

  private recall(index: number, text: string): void {
    this.setText(text);
    this.historyIndex = index;
  }

  private remove(from: number, to: number): void {
    if (from === to) return;
    this.value = this.value.slice(0, from) + this.value.slice(to);
    this.cursor = from;
    this.historyIndex = null;
  }

  private previous(at: number): number {
    const last = graphemes(this.value.slice(0, at)).at(-1);
    return at - (last?.length ?? 0);
  }

  private next(at: number): number {
    return at + (graphemes(this.value.slice(at, at + 64))[0]?.length ?? 0);
  }

  private wordStart(): number {
    return this.cursor - /\S*\s*$/.exec(this.value.slice(0, this.cursor))![0].length;
  }

  private lineStart(): number {
    return this.cursor === 0 ? 0 : this.value.lastIndexOf("\n", this.cursor - 1) + 1;
  }

  private lineEnd(): number {
    const end = this.value.indexOf("\n", this.cursor);
    return end === -1 ? this.value.length : end;
  }

  private layout(): Row[] {
    const rows: Row[] = [];
    let offset = 0;
    for (const line of this.value.split("\n")) {
      let start = offset;
      let text = "";
      let used = 0;
      let at = offset;
      for (const g of graphemes(line)) {
        const shown = g === "\t" ? " " : g;
        const w = visibleWidth(shown);
        if (used + w > this.width - 1) {
          rows.push({ text, start, end: at });
          start = at;
          text = "";
          used = 0;
        }
        text += shown;
        used += w;
        at += g.length;
      }
      rows.push({ text, start, end: at });
      offset += line.length + 1;
    }
    return rows;
  }

  private cursorRow(rows: readonly Row[]): number {
    for (let i = rows.length - 1; i >= 0; i--) if (rows[i]!.start <= this.cursor) return i;
    return 0;
  }

  private moveRow(delta: 1 | -1): boolean {
    const rows = this.layout();
    const at = this.cursorRow(rows);
    const target = rows[at + delta];
    if (!target) return false;
    const goal = visibleWidth(this.value.slice(rows[at]!.start, this.cursor));
    let offset = target.start;
    let used = 0;
    for (const g of graphemes(this.value.slice(target.start, target.end))) {
      const w = visibleWidth(g);
      if (used + w > goal) break;
      used += w;
      offset += g.length;
    }
    this.cursor = offset;
    return true;
  }
}
