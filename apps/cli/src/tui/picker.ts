import type { InputEvent } from "./keys.js";
import { graphemes, oneLine, style, truncateVisible, visibleWidth } from "./theme.js";

export interface PickerOption<T> {
  label: string;
  description?: string;
  value: T;
  /** Why this option cannot be chosen. It stays visible so the user learns what to fix. */
  disabled?: string;
}

export interface PickerSpec<T> {
  title: string;
  /** One line under the title. */
  note?: string;
  options: ReadonlyArray<PickerOption<T>>;
  /** Index to start on. */
  initial?: number;
  /** Typing narrows the list instead of leaving the picker. */
  filter?: boolean;
  /** What Esc does, for the key hint. */
  escLabel?: string;
}

export type PickerResult<T> =
  | { type: "none" }
  | { type: "picked"; value: T }
  | { type: "blocked"; reason: string }
  | { type: "closed" }
  /** The user started typing a request instead of choosing. */
  | { type: "typed"; text: string };

/** A list of choices, shown in place of the prompt. */
export class Picker<T> {
  private index: number;
  private query = "";

  constructor(readonly spec: PickerSpec<T>) {
    this.index = Math.max(0, Math.min(spec.initial ?? 0, spec.options.length - 1));
  }

  private get shown(): ReadonlyArray<PickerOption<T>> {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return this.spec.options;
    return this.spec.options.filter((o) => {
      const text = `${o.label} ${o.description ?? ""}`.toLowerCase();
      return words.every((w) => text.includes(w));
    });
  }

  get selected(): PickerOption<T> | undefined {
    return this.shown[this.index];
  }

  onInput(event: InputEvent): PickerResult<T> {
    if (event.type === "wheel") return { type: "none" };
    if (event.type === "text" || event.type === "paste") {
      if (this.spec.filter) {
        this.query += oneLine(event.text);
        this.index = 0;
        return { type: "none" };
      }
      if (event.type === "text" && /^[1-9]$/.test(event.text)) {
        const option = this.shown[Number(event.text) - 1];
        return option ? this.choose(option) : { type: "none" };
      }
      return { type: "typed", text: event.text };
    }
    const count = this.shown.length;
    const back = event.name === "up" || (event.ctrl && event.name === "p");
    if ((back || event.name === "down" || (event.ctrl && event.name === "n")) && count > 0) {
      this.index = (this.index + (back ? -1 : 1) + count) % count;
    } else if (event.name === "enter") {
      if (this.selected) return this.choose(this.selected);
    } else if (event.name === "escape") {
      if (!this.query) return { type: "closed" };
      this.query = "";
      this.index = 0;
    } else if (event.name === "backspace" && this.query) {
      this.query = graphemes(this.query).slice(0, -1).join("");
      this.index = 0;
    }
    return { type: "none" };
  }

  private choose(option: PickerOption<T>): PickerResult<T> {
    return option.disabled ? { type: "blocked", reason: option.disabled } : { type: "picked", value: option.value };
  }

  render(width: number, maxRows: number): string[] {
    const { title, note, filter, escLabel } = this.spec;
    const options = this.shown;
    const inner = Math.max(4, width - 4);
    const head = [style.bold(title)];
    if (filter) head.push(this.query ? `${style.muted("Filter:")} ${this.query}` : style.muted("Type to filter"));
    if (note) head.push(style.muted(note));
    // Borders and the key hint take three rows; the options matter more than the note.
    while (head.length > 1 && maxRows - 3 - head.length < Math.min(3, options.length)) head.pop();
    const room = Math.max(1, maxRows - 3 - head.length);

    const first = Math.max(0, Math.min(this.index - room + 1, options.length - room));
    const labelWidth = Math.min(Math.max(0, ...options.map((o) => visibleWidth(o.label))), Math.floor(inner * 0.6));
    const rows = options.slice(first, first + room).map((o, i) => {
      const active = first + i === this.index;
      const number = filter ? "" : `${first + i + 1}. `;
      const label = truncateVisible(o.label, labelWidth);
      const tone = o.disabled ? style.muted : active ? (s: string) => style.bold(style.accent(s)) : style.text;
      const detail = oneLine(o.disabled ?? o.description ?? "");
      const gap = " ".repeat(Math.max(0, labelWidth - visibleWidth(label)) + 2);
      return `${active ? style.accent("❯") : " "} ${tone(number + label)}${detail ? gap + style.muted(detail) : ""}`;
    });
    if (rows.length === 0) rows.push(style.muted("  No match"));
    const more = options.length > room ? ` · ${this.index + 1}/${options.length}` : "";
    const keys = style.muted(`↑↓ select · enter confirm · esc ${this.query ? "clear filter" : (escLabel ?? "later")}${more}`);

    const line = "─".repeat(Math.max(0, width - 2));
    const body = [...head, ...rows, keys].map((text) => {
      const shown = truncateVisible(text, inner);
      return `${style.accent("│")} ${shown}${" ".repeat(Math.max(0, inner - visibleWidth(shown)))} ${style.accent("│")}`;
    });
    return [style.accent(`╭${line}╮`), ...body, style.accent(`╰${line}╯`)];
  }
}
