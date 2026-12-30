import { randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { createInterface } from "node:readline";
import {
  PROTOCOL_VERSION,
  type SessionEvent,
  type WorkerFrame,
  type WorkerMethod,
  type WorkerRequest,
  type WorkerResponse,
} from "@kynro/protocol";

export interface WorkerClientOptions {
  socketPath: string;
  token: string;
  controllerId?: string;
}

export class WorkerClient {
  readonly controllerId: string;
  private readonly socketPath: string;
  private readonly token: string;
  private socket: Socket | null = null;
  private readonly pending = new Map<
    string,
    { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void; timer: NodeJS.Timeout | undefined }
  >();
  private readonly eventListeners = new Set<(event: SessionEvent) => void>();

  constructor(opts: WorkerClientOptions) {
    this.socketPath = opts.socketPath;
    this.token = opts.token;
    this.controllerId = opts.controllerId ?? `cli_${randomUUID().slice(0, 8)}`;
  }

  async connect(): Promise<void> {
    if (this.socket && !this.socket.destroyed) return;
    await new Promise<void>((resolve, reject) => {
      const sock = connect(this.socketPath);
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.off("error", reject);
        // A worker can exit while a request is in flight. The close handler rejects it.
        sock.on("error", () => sock.destroy());
        this.socket = sock;
        const rl = createInterface({ input: sock });
        rl.on("error", () => {});
        rl.on("line", (line) => this.handleLine(line));
        sock.on("close", () => {
          for (const entry of this.pending.values()) {
            clearTimeout(entry.timer);
            entry.reject(new Error("Worker IPC socket closed"));
          }
          this.pending.clear();
        });
        resolve();
      });
    });
  }

  onEvent(listener: (event: SessionEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private handleLine(line: string): void {
    let frame: WorkerFrame;
    try {
      frame = JSON.parse(line) as WorkerFrame;
    } catch {
      return;
    }
    if ("kind" in frame && frame.kind === "event") {
      for (const listener of this.eventListeners) {
        listener(frame.event);
      }
      return;
    }
    const resp = frame as WorkerResponse;
    const entry = this.pending.get(resp.id);
    if (entry) {
      clearTimeout(entry.timer);
      this.pending.delete(resp.id);
      entry.resolve(resp);
    }
  }

  async call<T = unknown>(
    method: WorkerMethod,
    params?: Record<string, unknown>,
    /** 0 waits until the worker answers or the socket closes. */
    timeoutMs = 125000,
  ): Promise<T> {
    if (!this.socket || this.socket.destroyed) {
      await this.connect();
    }
    const id = `req_${randomUUID().slice(0, 8)}`;
    const request: WorkerRequest = {
      protocolVersion: PROTOCOL_VERSION,
      id,
      token: this.token,
      controllerId: this.controllerId,
      method,
      ...(params ? { params } : {}),
    };

    const resp = await new Promise<WorkerResponse>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`Worker RPC '${method}' timed out`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.socket!.write(`${JSON.stringify(request)}\n`);
    });

    if (!resp.ok) {
      const err = new Error(resp.error?.message ?? `Worker RPC '${method}' failed`);
      (err as Error & { code?: string }).code = resp.error?.code;
      throw err;
    }
    return resp.result as T;
  }

  close(): void {
    if (this.socket && !this.socket.destroyed) {
      this.socket.destroy();
    }
    this.socket = null;
  }
}
