import { execFile, spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

const ALLOWLISTED_ENV_KEYS = [
  "HOME",
  "PATH",
  "USER",
  "LOGNAME",
  "LANG",
  "LC_ALL",
  "TMPDIR",
  "SHELL",
] as const;

/**
 * Builds a minimal child-process environment without any provider API keys
 * (no OPENAI_API_KEY, ANTHROPIC_API_KEY, GEMINI_API_KEY, etc.).
 */
export function buildSanitizedEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ALLOWLISTED_ENV_KEYS) {
    const val = source[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/** Runs a provider CLI without blocking the worker, which may be streaming another turn. */
export function runSafeCli(
  bin: string,
  args: string[],
  cwd: string,
  timeoutMs = 15000,
): Promise<{ ok: true; stdout: string } | { ok: false; code: string; message: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      bin,
      args,
      { cwd, env: buildSanitizedEnv(), encoding: "utf8", timeout: timeoutMs },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ ok: true, stdout: stdout.trim() });
          return;
        }
        resolve({
          ok: false,
          code: String(err.code ?? "EXEC_FAILED"),
          message: (stderr.trim() || err.message || "command failed").slice(0, 240),
        });
      },
    );
    child.stdin?.on("error", () => {});
    child.stdin?.end();
  });
}

export interface JsonRpcChannel {
  readonly pid: number | undefined;
  readonly isClosed: boolean;
  send(msg: unknown): void;
  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>;
  onEvent(listener: (msg: Record<string, unknown>) => void): () => void;
  onClose(listener: () => void): () => void;
  close(): Promise<void>;
}

export function spawnJsonRpcChannel(
  bin: string,
  args: string[],
  opts: {
    cwd: string;
    protocol: "jsonrpc" | "claude_control";
    onServerRequest?: (msg: Record<string, unknown>, send: (reply: unknown) => void) => void;
  },
): JsonRpcChannel {
  const child: ChildProcessByStdio<Writable, Readable, null> = spawn(bin, args, {
    cwd: opts.cwd,
    env: buildSanitizedEnv(),
    detached: true,
    stdio: ["pipe", "pipe", "ignore"],
  });

  const closeListeners = new Set<() => void>();
  let seqId = 0;
  let closed = false;
  const waiting = new Map<string | number, (msg: Record<string, unknown> | null) => void>();
  const listeners = new Set<(msg: Record<string, unknown>) => void>();

  function killGroup(signal: NodeJS.Signals): void {
    if (!child.pid) return;
    try {
      process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already exited
      }
    }
  }

  child.stdin.on("error", () => {});
  function disconnected(): void {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) listener();
    closeListeners.clear();
    for (const cb of waiting.values()) cb(null);
    waiting.clear();
  }
  child.on("error", disconnected);
  child.on("exit", disconnected);

  function send(msg: unknown): void {
    if (closed) return;
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  }

  createInterface({ input: child.stdout }).on("line", (line) => {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    if (typeof parsed.method === "string" && parsed.id !== undefined) {
      if (opts.onServerRequest) {
        opts.onServerRequest(parsed, send);
      } else if (parsed.method === "session/request_permission") {
        send({
          jsonrpc: "2.0",
          id: parsed.id,
          result: { outcome: { outcome: "cancelled" } },
        });
      } else {
        send({
          jsonrpc: "2.0",
          id: parsed.id,
          error: { code: -32601, message: "Server method not enabled" },
        });
      }
      return;
    }

    for (const listener of listeners) {
      listener(parsed);
    }

    const responseObj = parsed.response as { request_id?: string | number } | undefined;
    const key = (parsed.id as string | number | undefined) ?? responseObj?.request_id;
    if (key !== undefined) {
      const cb = waiting.get(key);
      if (cb) cb(parsed);
    }
  });

  function request(method: string, params: unknown, timeoutMs = 20000): Promise<unknown> {
    if (closed) return Promise.reject(new Error(`${bin} process is not running`));
    const key = opts.protocol === "claude_control" ? String(++seqId) : ++seqId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiting.delete(key);
        reject(new Error(`${bin} ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      waiting.set(key, (msg) => {
        clearTimeout(timer);
        waiting.delete(key);
        if (!msg) {
          reject(new Error(`${bin} exited while awaiting ${method}`));
          return;
        }
        const errObj = msg.error as { code?: number; message?: string } | undefined;
        const respObj = msg.response as { subtype?: string; response?: unknown; error?: string } | undefined;
        if (errObj) {
          reject(new Error(`${method} error (${errObj.code ?? "unknown"}): ${errObj.message ?? "failed"}`));
          return;
        }
        if (respObj?.subtype === "error") {
          reject(new Error(`${method} control error: ${respObj.error ?? "failed"}`));
          return;
        }
        resolve(msg.result ?? respObj?.response ?? msg);
      });

      if (opts.protocol === "claude_control") {
        send({
          type: "control_request",
          request_id: key,
          request: { subtype: method, ...(params as Record<string, unknown>) },
        });
      } else {
        send({ jsonrpc: "2.0", method, id: key, params });
      }
    });
  }

  async function close(): Promise<void> {
    if (!closed) {
      const exited = once(child, "exit").catch(() => {});
      try {
        child.stdin.end();
      } catch {
        // ignore
      }
      const termTimer = setTimeout(() => killGroup("SIGTERM"), 500);
      const killTimer = setTimeout(() => killGroup("SIGKILL"), 2000);
      await exited;
      clearTimeout(termTimer);
      clearTimeout(killTimer);
    }
    killGroup("SIGKILL");
  }

  return {
    get pid() {
      return child.pid;
    },
    get isClosed() {
      return closed;
    },
    send,
    request,
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
    onEvent(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close,
  };
}
