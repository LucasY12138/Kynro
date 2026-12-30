import { sanitizeTerminalText, style, visibleWidth, wrapVisible } from "./theme.js";

function inline(text: string): string {
  // Code spans first, so that markers inside them stay literal.
  return text
    .split(/(`[^`]+`)/)
    .map((part) =>
      part.length > 2 && part.startsWith("`") && part.endsWith("`")
        ? style.accent(part.slice(1, -1))
        : part
            .replace(/\*\*(\S(?:.*?\S)?)\*\*/g, (_, s: string) => style.bold(s))
            .replace(/(^|[\s(])\*(\S(?:[^*]*\S)?)\*(?=$|[\s).,;:!?])/g, (_, pre: string, s: string) => pre + style.italic(s))
            .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, (_, label: string, url: string) =>
              label === url ? style.underline(url) : `${label} (${style.underline(url)})`,
            ),
    )
    .join("");
}

function hanging(prefix: string, body: string, width: number): string[] {
  const indent = visibleWidth(prefix);
  return wrapVisible(body, Math.max(8, width - indent)).map((l, i) => (i === 0 ? prefix : " ".repeat(indent)) + l);
}

function codeLine(line: string, diff: boolean): string {
  if (!diff) return line;
  if (line.startsWith("@@")) return style.accent(line);
  if (line.startsWith("+")) return style.success(line);
  if (line.startsWith("-")) return style.error(line);
  return line;
}

/** Renders the Markdown subset agents commonly use. An unclosed code fence (while streaming) is fine. */
export function renderMarkdown(source: string, width: number): string[] {
  const out: string[] = [];
  let fence: { marker: string; diff: boolean } | null = null;
  for (const line of sanitizeTerminalText(source).split("\n")) {
    const open = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(line);
    if (fence) {
      if (open && open[1]!.startsWith(fence.marker) && !open[2]) {
        fence = null;
        continue;
      }
      const { diff } = fence;
      const rail = `${style.border("│")} `;
      for (const row of wrapVisible(line, Math.max(8, width - 2))) out.push(rail + codeLine(row, diff));
      continue;
    }
    if (open) {
      fence = { marker: open[1]!, diff: open[2] === "diff" || open[2] === "patch" };
      if (open[2]) out.push(style.subtle(`│ ${open[2]}`));
      continue;
    }
    const heading = /^#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      out.push(...wrapVisible(style.bold(style.brand(heading[1]!.replace(/\*\*|`/g, ""))), width));
      continue;
    }
    if (/^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      out.push(style.border("─".repeat(Math.min(width, 40))));
      continue;
    }
    const quote = /^\s*>\s?(.*)$/.exec(line);
    if (quote) {
      for (const row of wrapVisible(inline(quote[1]!), Math.max(8, width - 2))) out.push(`${style.border("▌")} ${row}`);
      continue;
    }
    const item = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/.exec(line);
    if (item) {
      const bullet = /\d/.test(item[2]!) ? item[2]! : "•";
      const task = /^\[([ xX])\]\s+(.*)$/.exec(item[3]!);
      const body = task ? `${task[1] === " " ? "☐" : "☑"} ${inline(task[2]!)}` : inline(item[3]!);
      out.push(...hanging(`${item[1]!.replace(/\t/g, "  ").slice(0, 12)}${style.accent(bullet)} `, body, width));
      continue;
    }
    out.push(...wrapVisible(inline(line), width));
  }
  return out;
}
