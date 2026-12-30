import { padVisibleEnd, style, truncateVisible } from "./theme.js";

export interface CommandInfo {
  name: string;
  args: string;
  description: string;
  aliases?: readonly string[];
  section: "Session & Models" | "Multi-Agent Dev Team" | "Controls & Safety";
}

/** Every slash command; shared by the menu, tab completion and /help. */
export const COMMANDS: readonly CommandInfo[] = [
  { name: "/model", args: "[provider[/model]]", description: "Change AI agent or model", aliases: ["switch", "llm"], section: "Session & Models" },
  { name: "/doctor", args: "", description: "Check installation and login", aliases: ["diagnose", "check"], section: "Session & Models" },
  { name: "/connect", args: "[provider]", description: "Set up an AI agent", aliases: ["login", "signin", "install"], section: "Session & Models" },
  { name: "/status", args: "", description: "View session and permissions", aliases: ["workspace"], section: "Session & Models" },
  { name: "/usage", args: "", description: "Check remaining limits", aliases: ["quota", "limits"], section: "Session & Models" },
  { name: "/resume", args: "[sessionId]", description: "Continue previous work", aliases: ["history", "sessions"], section: "Session & Models" },
  { name: "/dev", args: "[provider[/model]:role[:plan] ...]", description: "Start a development team", aliases: ["build", "collaborate"], section: "Multi-Agent Dev Team" },
  { name: "/agents", args: "", description: "List team members", section: "Multi-Agent Dev Team" },
  { name: "/team", args: "[model|role|mode <id> <value>]", description: "Change models, roles or modes", aliases: ["members"], section: "Multi-Agent Dev Team" },
  { name: "/role", args: "[add|remove <name> ...]", description: "Manage custom roles", section: "Multi-Agent Dev Team" },
  { name: "/solo", args: "<message>", description: "Ask without using the team", section: "Multi-Agent Dev Team" },
  { name: "/plan", args: "[--auto <goal> | --show]", description: "Plan a change", aliases: ["goal"], section: "Multi-Agent Dev Team" },
  { name: "/assign", args: "[taskId instanceId]", description: "Assign a task and reserve its files", section: "Multi-Agent Dev Team" },
  { name: "/tasks", args: "", description: "View progress and next steps", aliases: ["progress"], section: "Multi-Agent Dev Team" },
  { name: "/run", args: "[--all | --ready | <taskId>]", description: "Continue the plan, or run single tasks", aliases: ["execute"], section: "Multi-Agent Dev Team" },
  { name: "/review", args: "[taskId reviewerId]", description: "Review and apply changes", aliases: ["diff"], section: "Multi-Agent Dev Team" },
  { name: "/chat", args: "<instanceId> <message>", description: "Message one team member", section: "Multi-Agent Dev Team" },
  { name: "/broadcast", args: "<message>", description: "Message the whole team", section: "Multi-Agent Dev Team" },
  { name: "/discuss", args: "<topic>", description: "Discuss a topic with the team", section: "Multi-Agent Dev Team" },
  { name: "/approvals", args: "", description: "Review pending actions", aliases: ["pending"], section: "Controls & Safety" },
  { name: "/approve", args: "<id>", description: "Approve a pending action", section: "Controls & Safety" },
  { name: "/deny", args: "<id> [reason]", description: "Deny a pending action", section: "Controls & Safety" },
  { name: "/background", args: "[min] --confirm", description: "Keep working after exit", section: "Controls & Safety" },
  { name: "/settings", args: "[key value]", description: "Manage project permissions", aliases: ["config", "policy"], section: "Controls & Safety" },
  { name: "/help", args: "", description: "Show all commands", section: "Controls & Safety" },
  { name: "/stop", args: "", description: "Stop the session and exit", section: "Controls & Safety" },
  { name: "/quit", args: "", description: "Detach from the session and exit", section: "Controls & Safety" },
];

/** Suggest a single edit or transposition. A typo must never execute a command. */
export function suggestCommand(input: string): string | undefined {
  if (input.length < 4 || input.length > 16) return;
  return COMMANDS.find(({ name }) => {
    if (Math.abs(name.length - input.length) > 1) return false;
    let i = 0;
    while (i < input.length && input[i] === name[i]) i++;
    if (name.length !== input.length) {
      const [long, short] = name.length > input.length ? [name, input] : [input, name];
      return long.slice(i + 1) === short.slice(i);
    }
    return name.slice(i + 1) === input.slice(i + 1) ||
      (name[i] === input[i + 1] && name[i + 1] === input[i] && name.slice(i + 2) === input.slice(i + 2));
  })?.name;
}

export interface MenuContext {
  needsSetup?: boolean;
  pending?: boolean;
  team?: boolean;
  tasks?: boolean;
}

function search(text: string, context: MenuContext): readonly CommandInfo[] {
  const term = text.slice(1).toLowerCase();
  if (!term) {
    const suggested = [
      ...(context.pending ? ["/approvals"] : []),
      ...(context.needsSetup ? ["/connect", "/doctor"] : []),
      ...(context.tasks ? ["/tasks"] : []),
      ...(context.team ? ["/team", "/plan"] : ["/dev"]),
      "/model", "/resume", "/help",
    ];
    const rank = (c: CommandInfo) => {
      const index = suggested.indexOf(c.name);
      return index < 0 ? suggested.length : index;
    };
    return [...COMMANDS].sort((a, b) => rank(a) - rank(b));
  }
  const matches = COMMANDS.filter((c) => c.name.startsWith("/" + term));
  if (matches.length) {
    const exact = "/" + term;
    return matches.sort((a, b) => Number(b.name === exact) - Number(a.name === exact));
  }
  if (term === "exit") return []; // Existing alias for /quit.
  if (term.length < 2) return [];
  const aliases = COMMANDS.filter((c) => c.aliases?.some((word) => word.startsWith(term)));
  return aliases.length ? aliases : COMMANDS.filter((c) => c.description.toLowerCase().includes(term));
}

/** Filtered command list shown while the first word of the prompt is a slash command. */
export class CommandMenu {
  private matches: readonly CommandInfo[] = [];
  private index = 0;
  private query = "";
  private dismissed = false;

  get isOpen(): boolean {
    return this.matches.length > 0;
  }

  get selected(): CommandInfo | undefined {
    return this.matches[this.index];
  }

  update(text: string, enabled = true, context: MenuContext = {}): void {
    if (text !== this.query) {
      this.query = text;
      this.index = 0;
      this.dismissed = false;
    }
    this.matches =
      enabled && !this.dismissed && /^\/\S*$/.test(text)
        ? search(text, context)
        : [];
  }

  dismiss(): void {
    this.dismissed = true;
    this.matches = [];
  }

  move(delta: 1 | -1): void {
    this.index = (this.index + delta + this.matches.length) % this.matches.length;
  }

  render(width: number, maxRows: number): string[] {
    const first = Math.max(0, Math.min(this.index - maxRows + 1, this.matches.length - maxRows));
    return this.matches.slice(first, first + maxRows).map((c, i) => {
      const active = first + i === this.index;
      const name = active ? style.bold(style.accent(c.name)) : c.name;
      return truncateVisible(`${active ? style.accent("›") : " "} ${padVisibleEnd(name, 12)} ${style.muted(c.description)}`, width);
    });
  }
}
