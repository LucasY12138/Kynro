import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { SessionWorker, type SessionWorkerOptions } from "@kynro/worker";

process.once("message", async (options: SessionWorkerOptions) => {
  try {
    const worker = new SessionWorker({ ...options, stopOnForegroundDisconnect: true });
    await worker.start();
    const tokenFile = worker.socketPath + ".token";
    writeFileSync(tokenFile, worker.token, { mode: 0o600, flag: "wx" });
    process.on("exit", () => {
      try {
        if (readFileSync(tokenFile, "utf8") === worker.token) rmSync(tokenFile);
      } catch {
        // A new connection may already have removed the expired token.
      }
    });
    process.once("SIGTERM", () => void worker.stop());
    process.once("SIGINT", () => void worker.stop());
    // Reap an orphan if the launching CLI exits before attaching.
    process.once("disconnect", () => {
      if (!worker.hasController) void worker.stop();
    });
    process.send?.({ ready: true });
  } catch (error) {
    process.send?.({ error: (error as Error).message }, () => process.exit(1));
  }
});
