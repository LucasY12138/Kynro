import test from "node:test";
import assert from "node:assert/strict";
import { OK_TEST, project } from "./helpers.mjs";

const ask = (...questions) => ({ action: "ask", message: "Before we start:", questions });
const database = { question: "Which database?", options: [{ label: "SQLite", description: "No server" }, "PostgreSQL"] };

test("the Master asks with options, and decides by itself after two rounds", async (t) => {
  const seen = [];
  let reply;
  const { cli } = project(t, { "ok.test.mjs": OK_TEST }, (input, { prompt }) => {
    if (input.goal) return { plan: "", tasks: [{ id: "a", title: "a", ownerInstanceId: "codex#1", dependsOn: [], claimedPaths: ["a.mjs"] }] };
    seen.push({ input, prompt });
    return reply(input);
  });
  await cli.executeInput("/dev codex:implementer");
  await cli.executeInput("/settings confirm-plan on");

  reply = () => ask(database, { question: "Only one choice?", options: ["Yes"] }, null, database, database);
  const first = await cli.executeInput("Build a chat app");
  assert.equal(first.goal, undefined, "nothing is planned before the answer");
  assert.deepEqual(first.questions, [{ question: "Which database?", options: [{ label: "SQLite", description: "No server" }, { label: "PostgreSQL" }] }],
    "only questions with a real choice among the first three");
  assert.match(first.output, /Before we start:\n1\. Which database\?\n   a\) SQLite \(recommended\) - No server\n   b\) PostgreSQL\nAnswer in your own words/);
  assert.equal((await cli.tasks()).length, 0);

  // The Master remembers what it asked. After two rounds it is told to decide, and its recommendations do if it asks again.
  const second = await cli.executeInput("1b");
  assert.match(seen.at(-1).input.conversation[0].master, /b\) PostgreSQL/);
  assert.doesNotMatch(seen.at(-1).prompt, /Do not ask again/);
  assert.ok(second.questions);
  reply = (input) => input.message.includes("→ SQLite")
    ? { action: "delegate", message: "Starting", goal: "Chat with SQLite", assumptions: ["SQLite, because it needs no server", 5, ""] }
    : ask(database);
  const third = await cli.executeInput("You choose");
  assert.match(seen.at(-1).prompt, /Do not ask again/);
  assert.equal(seen.at(-1).input.message, "Which database? → SQLite");
  assert.equal(third.goal, "Chat with SQLite");
  assert.match(third.output, /Assumptions:\n- SQLite, because it needs no server\n\S/);

  // A new request may ask again. Questions that cannot be shown become a plain message.
  reply = () => ask(database);
  assert.ok((await cli.executeInput("Add rooms")).questions);
  assert.doesNotMatch(seen.at(-1).prompt, /Do not ask again/);
  reply = () => ({ action: "ask", message: "What do you mean?", questions: "none" });
  const plain = await cli.executeInput("Hm");
  assert.equal(plain.questions, undefined);
  assert.equal(plain.output, "[master] What do you mean?");
});
