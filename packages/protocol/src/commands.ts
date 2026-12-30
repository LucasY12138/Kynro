import type { ParsedCliCommand } from "./types.js";

export function parseCliInput(rawInput: string): ParsedCliCommand {
  const trimmed = rawInput.trim();
  if (!trimmed.startsWith("/")) {
    return { kind: "prompt", text: trimmed };
  }

  const parts = trimmed.split(/\s+/);
  const cmd = (parts[0] ?? "").toLowerCase();
  const rest = parts.slice(1);

  switch (cmd) {
    case "/help":
      return { kind: "help" };
    case "/doctor":
      return { kind: "doctor" };
    case "/connect":
      return rest[0] ? { kind: "connect", provider: rest[0] } : { kind: "connect" };
    case "/model":
      return rest[0] ? { kind: "model", target: rest.join(" ") } : { kind: "model" };
    case "/dev":
      return { kind: "dev", args: rest };
    case "/agents":
      return { kind: "agents" };
    case "/team":
      return { kind: "team", args: rest };
    case "/plan":
      return { kind: "plan", args: rest };
    case "/assign":
      return {
        kind: "assign",
        ...(rest[0] ? { taskId: rest[0] } : {}),
        ...(rest[1] ? { instanceId: rest[1] } : {}),
      };
    case "/tasks":
      return { kind: "tasks" };
    case "/chat":
      return {
        kind: "chat",
        ...(rest[0] ? { to: rest[0] } : {}),
        ...(rest.length > 1 ? { message: rest.slice(1).join(" ") } : {}),
      };
    case "/broadcast":
      return rest.length > 0 ? { kind: "broadcast", message: rest.join(" ") } : { kind: "broadcast" };
    case "/discuss":
      return rest.length > 0 ? { kind: "discuss", topic: rest.join(" ") } : { kind: "discuss" };
    case "/run":
      return { kind: "run", args: rest };
    case "/review":
      return {
        kind: "review",
        ...(rest[0] ? { taskId: rest[0] } : {}),
        ...(rest[1] ? { reviewerId: rest[1] } : {}),
      };
    case "/background":
      return { kind: "background", args: rest };
    case "/status":
      return { kind: "status" };
    case "/usage":
      return { kind: "usage" };
    case "/resume":
      return rest[0] ? { kind: "resume", sessionId: rest[0] } : { kind: "resume" };
    case "/stop":
      return rest[0] ? { kind: "stop", target: rest.join(" ") } : { kind: "stop" };
    case "/settings":
      return { kind: "settings", args: rest };
    case "/approve":
      return rest[0] ? { kind: "approve", approvalId: rest[0] } : { kind: "approve" };
    case "/deny":
      return {
        kind: "deny",
        ...(rest[0] ? { approvalId: rest[0] } : {}),
        ...(rest.length > 1 ? { reason: rest.slice(1).join(" ") } : {}),
      };
    case "/exit":
    case "/quit":
      return { kind: "quit" };
    default:
      return { kind: "unknown", command: cmd, raw: trimmed };
  }
}

export function parseProviderModelTarget(target: string): {
  provider: string;
  model: string | null;
} {
  const trimmed = target.trim();
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx === -1) {
    return { provider: trimmed.toLowerCase(), model: null };
  }
  const provider = trimmed.slice(0, slashIdx).trim().toLowerCase();
  const model = trimmed.slice(slashIdx + 1).trim();
  return { provider, model: model.length > 0 ? model : null };
}
