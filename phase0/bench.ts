import { spawnSync } from "node:child_process";
import { cpus } from "node:os";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { Coordinator } from "./coordinator.ts";

if (process.argv.includes("--sample")) {
  const c = new Coordinator(":memory:");
  c.db.close();
  console.log(process.memoryUsage().rss);
} else {
  const times: number[] = [],
    rss: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const r = spawnSync(
      process.execPath,
      [fileURLToPath(import.meta.url), "--sample"],
      { encoding: "utf8" },
    );
    if (r.status !== 0) throw Error("sample failed");
    times.push(Math.round(performance.now() - start));
    rss.push(+r.stdout);
  }
  const sorted = times.toSorted((a, b) => a - b);
  console.log(
    JSON.stringify(
      {
        platform: process.platform,
        cpu: cpus()[0].model,
        node: process.version,
        workload: "spawn + TypeScript + SQLite in-memory schema + exit, no TUI",
        timesMs: times,
        p50: sorted[14],
        p95: sorted[28],
        maxSampleRssBytes: Math.max(...rss),
      },
      null,
      2,
    ),
  );
}
