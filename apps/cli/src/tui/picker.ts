import type { InputEvent } from "./keys.js";
import { graphemes, oneLine, sanitizeTerminalText, style, truncateVisible, visibleWidth, wrapVisible } from "./theme.js";

export interface PickerOption<T> {
  label: string;
  description?: string;
  value: T;
  /** Why this option cannot be chosen. It stays visible so the user learns what to fix. */
  disabled?: string;
}

export interface PickerSpec<T> {
  title: string;
  /** Supporting text, wrapped below the title when space permits. */
  note?: string;
  options: ReadonlyArray<PickerOption<T>>;
  /** Index to start on. */
  initial?: number;
  /** Reserve a second line for each description, even in a wide terminal. */
  stacked?: boolean;
  /** Typing narrows the list instead of leaving the picker. Text replaces the usual hint. */
  filter?: boolean | string;
  /** Offers an extra option for what was typed into the filter. */
  create?: (text: string) => PickerOption<T> | null;
  /** Tab swaps the menu for another version of itself, keeping the place in the list. */
  tab?: { label: string; spec: () => PickerSpec<T> };
  /** What typing does in a list without a filter. Otherwise the text goes to the prompt. */
  onType?: (text: string) => T;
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

  constructor(private current: PickerSpec<T>) {
    const spec = current;
    this.index = Math.max(0, Math.min(spec.initial ?? 0, spec.options.length - 1));
  }

  get spec(): PickerSpec<T> {
    return this.current;
  }

  private get shown(): ReadonlyArray<PickerOption<T>> {
    const words = this.query.toLowerCase().split(/\s+/).filter(Boolean);
    if (words.length === 0) return this.spec.options;
    const created = this.spec.create?.(this.query);
    // Names come before mentions in a description.
    const rank = ({ label }: PickerOption<T>) => {
      const name = label.toLowerCase();
      return name.startsWith(words.join(" ")) ? 0 : words.every((w) => name.includes(w)) ? 1 : 2;
    };
    const found = this.spec.options
      .filter((o) => {
        const text = `${o.label} ${o.description ?? ""}`.toLowerCase();
        return words.every((w) => text.includes(w));
      })
      .sort((a, b) => rank(a) - rank(b));
    return created ? [...found, created] : found;
  }

  get selected(): PickerOption<T> | undefined {
    return this.shown[this.index];
  }

  onInput(event: InputEvent): PickerResult<T> {
    if (event.type === "wheel") return { type: "none" };
    if (event.type === "text" || event.type === "paste") {
      if (this.spec.filter) {
        this.query += sanitizeTerminalText(event.text).replace(/\s+/g, " ");
        this.index = 0;
        return { type: "none" };
      }
      if (event.type === "text" && /^[1-9]$/.test(event.text)) {
        const option = this.shown[Number(event.text) - 1];
        return option ? this.choose(option) : { type: "none" };
      }
      if (this.spec.onType && !event.text.startsWith("/")) return { type: "picked", value: this.spec.onType(event.text) };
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
    } else if (event.name === "tab" && this.spec.tab) {
      this.current = this.spec.tab.spec();
      this.index = Math.max(0, Math.min(this.index, this.shown.length - 1));
    }
    return { type: "none" };
  }

  private choose(option: PickerOption<T>): PickerResult<T> {
    return option.disabled ? { type: "blocked", reason: option.disabled } : { type: "picked", value: option.value };
  }

  hints(width: number): string {
    const esc = this.query ? "clear filter" : this.spec.escLabel ?? "later";
    const count = this.shown.length;
    const more = count ? ` · ${this.index + 1}/${count}` : "";
    const tab = this.spec.tab ? ` · tab ${this.spec.tab.label}` : "";
    const keys = `↑↓ select · enter confirm${tab} · esc ${esc}`;
    if (visibleWidth(keys + more) <= width) return keys + more;
    return `${tab ? "enter OK" : "↑↓ move · enter OK"}${tab} · esc ${esc}`;
  }

  render(width: number, maxRows: number): string[] {
    const { title, note, filter } = this.spec;
    const options = this.shown;
    const inner = Math.max(4, width - 4);
    const titles = wrapVisible(oneLine(title), inner);
    const head = titles.slice(0, Math.max(1, maxRows - 8)).map(style.bold);
    if (filter) head.push(this.query ? `${style.muted("Filter:")} ${this.query}` : style.muted(typeof filter === "string" ? filter : "Type to filter"));
    const stacked = this.spec.stacked || (width < 66 && options.some((o) => o.description || o.disabled));
    const stride = stacked && maxRows - 2 - head.length >= 2 ? 2 : 1;
    const notes = note ? wrapVisible(oneLine(note), inner) : [];
    const available = Math.max(0, maxRows - 2 - head.length - stride);
    if (notes.length <= available) head.push(...notes.map(style.muted));
    const room = Math.max(1, Math.floor((maxRows - 2 - head.length) / stride));
    const first = Math.max(0, Math.min(this.index - room + 1, options.length - room));
    const labelWidth = Math.min(Math.max(0, ...options.map((o) => visibleWidth(o.label))), Math.floor(inner * 0.6));
    const rows = options.slice(first, first + room).flatMap((o, i) => {
      const active = first + i === this.index;
      const number = filter ? "" : `${first + i + 1}. `;
      const tone = o.disabled ? style.muted : active ? (s: string) => style.bold(style.accent(s)) : style.text;
      const detail = oneLine(o.disabled ?? o.description ?? "");
      const label = truncateVisible(oneLine(o.label), stride === 2 || !detail ? inner - 2 - number.length : labelWidth);
      const name = `${active ? style.accent("❯") : " "} ${tone(number + label)}`;
      if (stride === 2) return [name, `  ${style.muted(detail)}`];
      const gap = " ".repeat(Math.max(0, labelWidth - visibleWidth(label)) + 2);
      return [name + (detail ? gap + style.muted(detail) : "")];
    });
    if (rows.length === 0) rows.push(style.muted("  No match"));

    const line = "─".repeat(Math.max(0, width - 2));
    const body = [...head, ...rows].map((text) => {
      const shown = truncateVisible(text, inner);
      return `${style.accent("│")} ${shown}${" ".repeat(Math.max(0, inner - visibleWidth(shown)))} ${style.accent("│")}`;
    });
    return [style.accent(`╭${line}╮`), ...body, style.accent(`╰${line}╯`)];
  }
}
