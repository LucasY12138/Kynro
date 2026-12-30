import { renderMarkdown } from "./markdown.js";
import { providerColor, sanitizeTerminalText, style, truncateVisible, wrapVisible } from "./theme.js";

export type BlockKind =
  /** What the user typed. */
  | "user"
  /** Agent response, rendered as Markdown. */
  | "assistant"
  /** Agent reasoning. */
  | "thinking"
  /** One short untrusted line, such as a tool call. */
  | "tool"
  | "notice"
  | "error"
  /** Output already styled by Kynro. */
  | "styled";

interface Block {
  kind: BlockKind;
  text: string;
  label: string;
  /** Overrides `text` when the block must be laid out for the current width. */
  view: ((width: number) => string) | undefined;
  cache: { width: number; lines: string[] } | null;
}

const MAX_BLOCKS = 2000;

/** Scrollable conversation. Stays at the bottom unless the user scrolls up. */
export class Transcript {
  private blocks: Block[] = [];
  /** Lines between the bottom of the viewport and the end; 0 follows new output. */
  private offset = 0;
  private lastTotal = 0;
  private lastWidth = 0;
  private lastHeight = 1;
  private unseen = false;

  get following(): boolean {
    return this.offset === 0;
  }

  get hasUnseen(): boolean {
    return this.unseen;
  }

  get last(): { kind: BlockKind; text: string } | undefined {
    return this.blocks.at(-1);
  }

  clear(): void {
    this.blocks = [];
    this.offset = this.lastTotal = 0;
    this.unseen = false;
  }

  add(kind: BlockKind, text: string, opts: { label?: string; view?: (width: number) => string } = {}): void {
    this.blocks.push({ kind, text, label: opts.label ?? "", view: opts.view, cache: null });
    if (this.blocks.length > MAX_BLOCKS) this.blocks = this.blocks.slice(-MAX_BLOCKS);
  }

  /** Appends streamed text to the last block when it matches, otherwise starts a new one. */
  append(kind: BlockKind, chunk: string, label = ""): void {
    const last = this.blocks.at(-1);
    if (last?.kind === kind && last.label === label) {
      last.text += chunk;
      last.cache = null;
    } else {
      this.add(kind, chunk, { label });
    }
  }

  replaceLast(text: string): void {
    const last = this.blocks.at(-1);
    if (!last) return;
    last.text = text;
    last.cache = null;
  }

  scroll(lines: number): void {
    const max = Math.max(0, this.lastTotal - this.lastHeight);
    this.offset = Math.max(0, Math.min(max, this.offset + lines));
    if (this.offset === 0) this.unseen = false;
  }

  page(direction: 1 | -1): void {
    this.scroll(direction * Math.max(1, this.lastHeight - 2));
  }

  toBottom(): void {
    this.offset = 0;
    this.unseen = false;
  }

  lines(width: number): string[] {
    const out: string[] = [];
    let previous: BlockKind | null = null;
    for (const block of this.blocks) {
      if (block.cache?.width !== width) block.cache = { width, lines: renderBlock(block, width) };
      if (block.cache.lines.length === 0) continue;
      const compact = previous === "tool" && block.kind === "tool";
      if (previous !== null && !compact) out.push("");
      for (const line of block.cache.lines) out.push(line);
      previous = block.kind;
    }
    return out;
  }

  viewport(width: number, height: number): string[] {
    const all = this.lines(width);
    if (this.offset > 0 && width === this.lastWidth && all.length > this.lastTotal) {
      // Keep the text the user is reading in place while new output arrives below.
      this.offset += all.length - this.lastTotal;
      this.unseen = true;
    }
    this.lastTotal = all.length;
    this.lastWidth = width;
    this.lastHeight = Math.max(1, height);
    this.offset = Math.min(this.offset, Math.max(0, all.length - this.lastHeight));
    const end = all.length - this.offset;
    return all.slice(Math.max(0, end - height), end);
  }
}

function renderBlock(block: Block, width: number): string[] {
  if (block.view) return block.view(width).split("\n").map((l) => truncateVisible(l, width));
  const inner = Math.max(8, width - 2);
  const body = () => sanitizeTerminalText(block.text).trim();
  switch (block.kind) {
    case "user":
      return wrapVisible(body(), inner).map((l, i) => `${i === 0 ? style.brand("› ") : "  "}${style.bold(l)}`);
    case "assistant": {
      const lines = renderMarkdown(block.text.trim(), inner);
      if (!block.text.trim()) return [];
      const head = block.label ? [`${providerColor(block.label)("●")} ${providerColor(block.label)(block.label)}`] : [];
      return [...head, ...lines.map((l) => `  ${l}`)];
    }
    case "thinking":
      return body()
        ? [
            style.subtle("✦ Thinking"),
            ...wrapVisible(body(), inner).map((l) => `  ${style.muted(style.italic(l))}`),
          ]
        : [];
    case "tool":
      return [truncateVisible(`  ${style.muted(body().replace(/\s+/g, " "))}`, width)];
    case "notice":
      return wrapVisible(body(), inner).map((l) => `  ${style.muted(l)}`);
    case "error":
      return wrapVisible(body(), inner).map((l, i) => `${i === 0 ? style.error("✗ ") : "  "}${style.error(l)}`);
    case "styled":
      // Boxes were drawn for the width at the time; clip them instead of breaking their borders.
      return block.text
        .split("\n")
        .flatMap((l) => (/[│╭╰]/.test(l) ? [truncateVisible(l, width)] : wrapVisible(l, width)));
  }
}
