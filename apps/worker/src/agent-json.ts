/**
 * Reads the JSON object an agent was asked for. Agents that use tools often add a sentence before it or
 * wrap it in a code fence, so the text around the object is ignored.
 */
export function parseAgentJson(text: string): Record<string, unknown> {
  const end = text.lastIndexOf("}") + 1;
  let start = text.indexOf("{");
  // Bounded: every failed attempt parses the rest of the reply again.
  for (let attempt = 0; attempt < 50 && start !== -1 && start < end; attempt++) {
    try {
      const value: unknown = JSON.parse(text.slice(start, end));
      if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
    } catch {
      // Not the start of the object.
    }
    start = text.indexOf("{", start + 1);
  }
  throw new Error("The agent did not answer in the requested JSON format");
}
