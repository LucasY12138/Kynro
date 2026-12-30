import { channel, run, args, cwd, clientInfo } from "./native.ts";
const result: any = {
  date: new Date().toISOString(),
  os: process.platform,
  arch: process.arch,
  node: process.version,
};
for (const bin of ["codex", "claude", "agy"] as const) {
  const row: any = (result[bin] = {});
  try {
    row.version = run(bin, "--version").match(/\d+\.\d+\.\d+/)?.[0];
    if (!row.version) throw Error();
    if (bin === "claude") {
      const s = JSON.parse(run(bin, "auth", "status"));
      row.subscriptionLogin = !!s.loggedIn && s.authMethod === "claude.ai";
    }
    if (bin === "agy") {
      row.googleLogin = run(bin, "login", "--status").includes("Google OAuth");
      const u = JSON.parse(run(bin, "usage", "--json"));
      row.usageReadable =
        u.status === "SUCCESS" && /Remaining\s+\d+%/.test(u.response);
    }
  } catch {
    row.discovery = "unconfirmed";
  }
  if (!row.version) continue;
  const c = channel(bin, args[bin]);
  try {
    if (bin === "codex") {
      await c.request("initialize", { clientInfo });
      c.send({ method: "initialized" });
      row.initialize = true;
      const a = await c.request("account/read", { refreshToken: false });
      row.chatGPTLogin = a.account?.type === "chatgpt";
      const r = await c.request("account/rateLimits/read", {});
      row.usageReadable =
        typeof r.rateLimits?.primary?.usedPercent === "number";
    } else if (bin === "agy") {
      const r = await c.request("initialize", {
        protocolVersion: 1,
        clientInfo,
        clientCapabilities: {},
      });
      row.initialize = r.protocolVersion === 1;
      row.loadAdvertised = !!r.agentCapabilities?.loadSession;
      const s = await c.request("session/new", { cwd, mcpServers: [] });
      row.newSession = !!s.sessionId;
      row.loadConfirmed = !!(
        row.loadAdvertised &&
        (await c.request("session/load", {
          cwd,
          mcpServers: [],
          sessionId: s.sessionId,
        }))
      );
    } else {
      const s = await c.request("initialize", {});
      row.initialize = !!s;
      row.modelList = Array.isArray(s?.models);
    }
  } catch (e) {
    row.incomplete = (e as Error).message.slice(0, 56);
  } finally {
    await c.close();
  }
}
console.log(JSON.stringify(result, null, 2));
