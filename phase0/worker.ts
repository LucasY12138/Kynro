import { args, clientInfo, channel, cwd } from "./native.ts";
import { createServer } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const [dir, mode] = process.argv.slice(2);
const agents = [channel("codex", args.codex), channel("agy", args.agy)];
const [c, a] = agents;
const file = (key: string) => join(dir, key);
let stopped = false;
const server = createServer((socket) => {
  socket.on("error", () => {});
  socket.once("data", async (data) => {
    if (data.toString() === "stop") {
      socket.end();
      await stop();
      return;
    }
    try {
      const r = await c.request("account/read", { refreshToken: false });
      const s = await a.request("session/new", { cwd, mcpServers: [] }, 30000);
      socket.end(
        r.account?.type === "chatgpt" && s.sessionId ? "alive" : "failed",
      );
    } catch {
      socket.end("failed");
    }
  });
});
async function stop() {
  if (stopped) return;
  stopped = true;
  server.close();
  await Promise.all(agents.map((c) => c.close()));
  writeFileSync(file("done"), "stopped");
  clearTimeout(watchdog);
}
const watchdog = setTimeout(stop, 90000);
process.on("SIGTERM", stop);
if (mode === "foreground") process.stdin.resume().on("end", stop);
try {
  await Promise.all([
    c.request("initialize", { clientInfo }),
    a.request("initialize", {
      protocolVersion: 1,
      clientInfo,
      clientCapabilities: {},
    }),
  ]);
  c.send({ method: "initialized" });
  if (!stopped)
    server.listen(file("ipc"), () =>
      writeFileSync(file("ready"), JSON.stringify(agents.map((x) => x.pid))),
    );
} catch {
  await stop();
  process.exitCode = 1;
}
