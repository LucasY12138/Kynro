import { performance } from "node:perf_hooks";
import { channel, args, clientInfo } from "./native.ts";
const bins = ["codex", "claude", "agy"] as const;
const start = performance.now();
const agents = bins.map((bin) => channel(bin, args[bin]));
const ms = () => Math.round(performance.now() - start);
const initMs: Record<string, number> = {},
  stopMs: Record<string, number> = {};
let ready = 0;
try {
  await Promise.all(
    agents.map(async (a, i) => {
      const bin = bins[i];
      await a.request(
        "initialize",
        bin === "agy"
          ? { clientInfo, protocolVersion: 1, clientCapabilities: {} }
          : bin === "codex"
            ? { clientInfo }
            : {},
        35000,
      );
      if (bin === "codex") a.send({ method: "initialized" });
      initMs[bin] = ms();
    }),
  );
  ready = ms();
} finally {
  const at = ms();
  await Promise.all(
    agents.map(async (a, i) => {
      await a.close();
      stopMs[bins[i]] = ms() - at;
    }),
  );
}
const groupsGone = agents.every((a) => {
  try {
    process.kill(-a.pid!, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH";
  }
});
console.log(JSON.stringify({ initMs, ready, stopMs, groupsGone }, null, 2));
if (!groupsGone) process.exitCode = 1;
