import { padVisibleEnd, style, truncateVisible } from "./theme.js";

export interface CommandInfo {
  name: string;
  args: string;
  description: string;
  section: "Session & Models" | "Multi-Agent Dev Team" | "Controls & Safety";
}

/** Every slash command; shared by the menu, tab completion and /help. */
export const COMMANDS: readonly CommandInfo[] = [
  { name: "/model", args: "[provider[/model]]", description: "Choose the Master agent and its model", section: "Session & Models" },
  { name: "/doctor", args: "", description: "Diagnose native CLIs, versions, logins & quotas", section: "Session & Models" },
  { name: "/connect", args: "[provider]", description: "Show official login instructions", section: "Session & Models" },
  { name: "/status", args: "", description: "Show session state, team and approvals", section: "Session & Models" },
  { name: "/usage", args: "", description: "Show 5-hour and weekly limits per provider", section: "Session & Models" },
  { name: "/resume", args: "[sessionId]", description: "List saved sessions or resume one", section: "Session & Models" },
  { name: "/dev", args: "[provider[/model]:role ...]", description: "Choose a team & open live agent monitors", section: "Multi-Agent Dev Team" },
  { name: "/agents", args: "", description: "List team members", section: "Multi-Agent Dev Team" },
  { name: "/team", args: "[model|role <id> <value>]", description: "Change a member's model or role", section: "Multi-Agent Dev Team" },
  { name: "/role", args: "[add|remove <name> ...]", description: "Create and edit your own roles", section: "Multi-Agent Dev Team" },
  { name: "/solo", args: "<message>", description: "Ask the Master directly, without the team", section: "Multi-Agent Dev Team" },
  { name: "/plan", args: "[--auto <goal> | --show]", description: "Write a detailed plan, or show it", section: "Multi-Agent Dev Team" },
  { name: "/assign", args: "[taskId instanceId]", description: "Assign a task and reserve its files", section: "Multi-Agent Dev Team" },
  { name: "/tasks", args: "", description: "Show tasks and choose the next step", section: "Multi-Agent Dev Team" },
  { name: "/run", args: "[--ready | <taskId>]", description: "Execute ready tasks in isolated worktrees", section: "Multi-Agent Dev Team" },
  { name: "/review", args: "[taskId reviewerId]", description: "Cross-review & apply a verified diff", section: "Multi-Agent Dev Team" },
  { name: "/chat", args: "<instanceId> <message>", description: "Message one team member", section: "Multi-Agent Dev Team" },
  { name: "/broadcast", args: "<message>", description: "Message the whole team", section: "Multi-Agent Dev Team" },
  { name: "/discuss", args: "<topic>", description: "Run a bounded team discussion", section: "Multi-Agent Dev Team" },
  { name: "/approve", args: "<id>", description: "Approve a pending action", section: "Controls & Safety" },
  { name: "/deny", args: "<id> [reason]", description: "Deny a pending action", section: "Controls & Safety" },
  { name: "/background", args: "[min] --confirm", description: "Keep working after you disconnect", section: "Controls & Safety" },
  { name: "/settings", args: "[key value]", description: "View or update policy settings", section: "Controls & Safety" },
  { name: "/help", args: "", description: "Show all commands", section: "Controls & Safety" },
  { name: "/stop", args: "", description: "Stop the session and exit", section: "Controls & Safety" },
  { name: "/quit", args: "", description: "Detach from the session and exit", section: "Controls & Safety" },
];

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

  update(text: string, enabled = true): void {
    if (text !== this.query) {
      this.query = text;
      this.index = 0;
      this.dismissed = false;
    }
    this.matches =
      enabled && !this.dismissed && /^\/\S*$/.test(text)
        ? COMMANDS.filter((c) => c.name.startsWith(text.toLowerCase()))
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
      const usage = `${c.name}${c.args ? ` ${c.args}` : ""}`;
      const name = active ? style.bold(style.accent(usage)) : usage;
      return truncateVisible(`${active ? style.accent("›") : " "} ${padVisibleEnd(name, 32)} ${style.muted(c.description)}`, width);
    });
  }
}
