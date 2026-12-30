import { spawn, execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const cwd = mkdtempSync(join(tmpdir(), "kynro-native-"));
process.once("exit", () => rmSync(cwd, { recursive: true, force: true }));
const env = Object.fromEntries(
  ["HOME", "PATH", "USER", "LOGNAME", "LANG", "TMPDIR", "SHELL"].map((k) => [
    k,
    process.env[k],
  ]),
);
export function run(bin: string, ...args: string[]) {
  return execFileSync(bin, args, {
    cwd,
    env,
    encoding: "utf8",
    timeout: 15000,
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}
export function channel(bin: string, args: string[]) {
  const p = spawn(bin, args, {
    env,
    cwd,
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });
  let id = 0,
    closed = false;
  const waiting = new Map<string | number, (x: any) => void>();
  const events = new Set<(x: any) => void>();
  function stop(signal: NodeJS.Signals) {
    try {
      process.kill(-p.pid!, signal);
    } catch {}
  }
  p.stdin.on("error", () => {});
  p.on("error", () => {
    closed = true;
  });
  p.on("exit", () => {
    closed = true;
    for (const cb of waiting.values()) cb(null);
  });
  function send(msg: unknown) {
    p.stdin.write(JSON.stringify(msg) + "\n");
  }
  createInterface({ input: p.stdout }).on("line", (line) => {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (m.method && m.id != null) {
      if (m.method === "session/request_permission")
        send({
          jsonrpc: "2.0",
          id: m.id,
          result: { outcome: { outcome: "cancelled" } },
        });
      else
        send({
          jsonrpc: "2.0",
          id: m.id,
          error: { code: -32601, message: "Disabled in probe" },
        });
      return;
    }
    for (const cb of events) cb(m);
    waiting.get(m.id ?? m.response?.request_id)?.(m);
  });
  function request(method: string, params: unknown, ms = 18000): Promise<any> {
    if (closed) return Promise.reject(Error("not running"));
    const key = bin === "claude" ? String(++id) : ++id;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        waiting.delete(key);
        reject(Error(method + " timeout"));
      }, ms);
      waiting.set(key, (m) => {
        clearTimeout(t);
        waiting.delete(key);
        if (!m || m.error || m.response?.subtype === "error")
          reject(Error(method + " failed " + (m?.error?.code ?? "")));
        else resolve(m.result ?? m.response?.response);
      });
      send(
        bin === "claude"
          ? {
              type: "control_request",
              request_id: key,
              request: { subtype: method, ...(params as object) },
            }
          : { jsonrpc: "2.0", method, id: key, params },
      );
    });
  }
  async function close() {
    if (!closed) {
      const exited = once(p, "exit").catch(() => {});
      p.stdin.end();
      const timer = setTimeout(() => stop("SIGTERM"), 600);
      const kill = setTimeout(() => stop("SIGKILL"), 2200);
      await exited;
      clearTimeout(timer);
      clearTimeout(kill);
    }
    stop("SIGKILL");
  }
  return { send, request, events, close, pid: p.pid };
}
export const args = {
  codex: ["app-server", "--forced-login-method", "chatgpt", "--stdio"],
  claude: [
    "-p",
    "--safe-mode",
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--verbose",
    "--tools",
    "",
    "--permission-mode",
    "dontAsk",
    "--no-session-persistence",
  ],
  agy: [
    "acp",
    "--sandbox",
    "--process-per-session",
    "--include-default-customizations=false",
  ],
};
export const clientInfo = { name: "kynro_phase0", version: "0.0.1" };
