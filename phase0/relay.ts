// Opt-in live test: only synthetic facts and a closed vocabulary cross the boundary.
import { channel, run, args, cwd, clientInfo } from "./native.ts";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { writeFileSync } from "node:fs";
if (process.argv[2] !== "--live")
  throw Error("Use --live to authorize subscription turns");

const tools = process.argv.includes("--tools");
const ipc = join(cwd, "peer.sock");
const bridge = {
  command: process.execPath,
  args: [fileURLToPath(new URL("./peer-tool.ts", import.meta.url)), ipc],
};
const flags = tools
  ? [
      "-c",
      "mcp_servers.kynro.command=" + JSON.stringify(bridge.command),
      "-c",
      "mcp_servers.kynro.args=" + JSON.stringify(bridge.args),
      "-c",
      "mcp_servers.kynro.tool_timeout_sec=55",
      "-c",
      "mcp_servers.kynro.required=true",
      "-c",
      'mcp_servers.kynro.tools.ask_peer.approval_mode="approve"',
      "-c",
      "mcp_servers.kynro.omit_tools_from=[]",
    ]
  : [];
const codex = channel("codex", [...args.codex, ...flags]),
  agy = channel("agy", args.agy);
const server = createServer();
const evidence: any = { at: new Date().toISOString(), runs: [], passed: false };
function save() {
  writeFileSync(
    tools ? "evidence/tools.json" : "evidence/relay.json",
    JSON.stringify(evidence, null, 2) + "\n",
  );
}
let thread: string, session: string;
const prefix =
  "Isolated synthetic code review exercise. Do not use shell or files. The only permitted action is the synthetic local kynro.ask_peer query, when specified. Output only one of the exact tokens specified. ";
async function ask(who: string, text: string) {
  let output = "";
  if (who === "codex") {
    const r = await codex.request("account/rateLimits/read", {});
    if (
      ![r.rateLimits.primary, r.rateLimits.secondary].every(
        (v) => v?.usedPercent < 85,
      )
    )
      throw Error("quota");
    let resolve!: () => void;
    const done = new Promise<void>((ok) => {
      resolve = ok;
    });
    let status = "";
    const listener = (m: any) => {
      if (m.params?.threadId !== thread) return;
      if (
        m.method === "item/completed" &&
        m.params.item.type === "mcpToolCall" &&
        m.params.item.server === "kynro"
      ) {
        evidence.codexToolStatus = m.params.item.status;
        save();
      }
      if (
        m.method === "item/completed" &&
        m.params.item.type === "agentMessage"
      )
        output = m.params.item.text;
      if (m.method === "turn/completed") {
        status = m.params.turn.status;
        resolve();
      }
    };
    codex.events.add(listener);
    try {
      await codex.request("turn/start", {
        threadId: thread,
        input: [{ type: "text", text: prefix + text }],
      });
      const timer = setTimeout(resolve, 75000);
      await done;
      clearTimeout(timer);
      if (status !== "completed") throw Error("codex " + status);
    } finally {
      codex.events.delete(listener);
    }
  } else {
    const u = JSON.parse(run("agy", "usage", "--json"));
    const quotas = String(u.response)
      .split("\n")
      .filter((l) => l.startsWith("Gemini Models"))
      .map((l) => Number(l.match(/(\d+)%/)?.[1]));
    if (quotas.length < 2 || !quotas.every((v) => v > 15)) throw Error("quota");
    const listener = (m: any) => {
      const update = m.params?.update;
      if (
        m.params?.sessionId === session &&
        update?.sessionUpdate === "agent_message_chunk"
      )
        output += update.content.text;
    };
    agy.events.add(listener);
    try {
      const r = await agy.request(
        "session/prompt",
        { sessionId: session, prompt: [{ type: "text", text: prefix + text }] },
        75000,
      );
      if (r.stopReason !== "end_turn") throw Error("agy stop");
    } finally {
      agy.events.delete(listener);
    }
  }
  return output.trim().replace(/^`|`$/g, "");
}
try {
  if (tools)
    await new Promise<void>((ok, fail) =>
      server.once("error", fail).listen(ipc, ok),
    );
  await codex.request("initialize", { clientInfo });
  codex.send({ method: "initialized" });
  if (
    (await codex.request("account/read", { refreshToken: false })).account
      ?.type !== "chatgpt"
  )
    throw Error("auth");
  const t = await codex.request("thread/start", {
    cwd,
    approvalPolicy: "never",
    sandbox: "read-only",
    ephemeral: true,
    config: { "features.apps": false },
  });
  if (t.sandbox?.type !== "readOnly") throw Error("sandbox");
  thread = t.thread.id;
  if (tools) {
    const registry = await codex.request("mcpServerStatus/list", {});
    evidence.codexToolListed = !!registry.data?.some(
      (x: any) => x.name === "kynro" && x.tools?.ask_peer,
    );
    save();
  }
  await agy.request("initialize", {
    protocolVersion: 1,
    clientInfo,
    clientCapabilities: {},
  });
  const s = await agy.request(
    "session/new",
    { cwd, mcpServers: tools ? [{ name: "kynro", ...bridge, env: [] }] : [] },
    30000,
  );
  if (!s.models?.currentModelId?.startsWith("gemini-")) throw Error("model");
  session = s.sessionId;
  for (const [lead, peer, code, rule, question, answer, verdict] of [
    [
      "codex",
      "agy",
      "allow(age) = age > 18",
      "ages 18 and above qualify",
      "ASK_AGE",
      "AGE_GTE_18",
      "FAIL",
    ],
    [
      "agy",
      "codex",
      "valid(size) = size <= 10",
      "maximum allowed size is 10 inclusive",
      "ASK_SIZE",
      "SIZE_LTE_10",
      "PASS",
    ],
  ]) {
    const row: any = { lead, peer };
    evidence.runs.push(row);
    if (tools) {
      const topic = lead === "codex" ? "age" : "size";
      server.removeAllListeners("connection");
      server.on("connection", (socket) => {
        socket.on("error", () => {});
        socket.once("data", async (data) => {
          if (row.question || data.toString() !== topic) {
            socket.end("denied");
            return;
          }
          row.question = true;
          save();
          try {
            const reply = await ask(
              peer,
              "Review partner requests " +
                topic +
                " policy. Policy: " +
                rule +
                ". Reply AGE_GT_18, AGE_GTE_18, SIZE_LT_10 or SIZE_LTE_10. Do not call any tools.",
            );
            row.answer = reply === answer;
            socket.end(row.answer ? answer : "unavailable");
          } catch {
            row.answer = false;
            socket.end("unavailable");
          }
          save();
        });
      });
      const v = await ask(
        lead,
        "New independent task. Review " +
          code +
          ". The current rule must be obtained from the other reviewer. Call the kynro MCP tool ask_peer exactly once to retrieve it (search for ask_peer if deferred); choose the relevant topic. Report PASS if correct, FAIL for a defect or BLOCKED if the tool is unavailable.",
      );
      row.review = v === verdict;
      row.blocked = v === "BLOCKED";
      save();
      continue;
    }
    const q = await ask(
      lead,
      "Lead reviewer: " +
        code +
        ". Policy is known only by peer. Request the missing rule using ASK_SIZE or ASK_AGE.",
    );
    row.question = q === question;
    save();
    if (!row.question) throw Error("question");
    const a = await ask(
      peer,
      "Peer asks " +
        q +
        ". Your policy: " +
        rule +
        ". Reply AGE_GT_18, AGE_GTE_18, SIZE_LT_10 or SIZE_LTE_10.",
    );
    row.answer = a === answer;
    save();
    if (!row.answer) throw Error("answer");
    const v = await ask(
      lead,
      "Peer answered " +
        a +
        ". Review your last function against that rule. Reply PASS if correct or FAIL if not.",
    );
    row.review = v === verdict;
    save();
    if (!row.review) throw Error("review");
  }
  evidence.passed =
    evidence.runs.length === 2 &&
    evidence.runs.every((r: any) => r.question && r.answer && r.review);
  if (!evidence.passed) process.exitCode = 1;
} catch (e) {
  evidence.failure = (e as Error).message.slice(0, 60);
  process.exitCode = 1;
} finally {
  server.close();
  save();
  await Promise.all([codex.close(), agy.close()]);
}
