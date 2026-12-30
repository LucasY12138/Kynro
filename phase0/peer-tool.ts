// Single-use MCP stdio fixture. Only two question IDs can leave the agent.
import { createInterface } from "node:readline";
import { connect } from "node:net";
const input = createInterface({ input: process.stdin });
for await (const line of input) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result: any;
  if (method === "initialize")
    result = {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "kynro_fixture", version: "0.0.1" },
    };
  else if (method === "tools/list")
    result = {
      tools: [
        {
          name: "ask_peer",
          description: "Ask the other reviewer for the missing acceptance rule",
          inputSchema: {
            type: "object",
            properties: { topic: { type: "string", enum: ["age", "size"] } },
            required: ["topic"],
            additionalProperties: false,
          },
        },
      ],
    };
  else if (
    method === "tools/call" &&
    params.name === "ask_peer" &&
    ["age", "size"].includes(params.arguments.topic)
  ) {
    const answer = await new Promise<string>((resolve) => {
      const s = connect(process.argv[2], () => s.write(params.arguments.topic));
      s.setTimeout(48000, () => s.destroy());
      s.on("data", (data) => resolve(data.toString()));
      s.on("error", () => resolve("unavailable"));
      s.on("close", () => resolve("unavailable"));
    });
    result = { content: [{ type: "text", text: answer }] };
  } else if (method === "ping") result = {};
  else {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: "Unknown" },
      }),
    );
    continue;
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
