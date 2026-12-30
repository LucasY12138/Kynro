import type { TeamQuestion } from "./types.js";

/** Questions as plain text, for terminals without menus and for the Master's memory. */
export function questionsText(questions: readonly TeamQuestion[]): string {
  return questions
    .map(({ question, options }, i) =>
      [
        `${i + 1}. ${question}`,
        ...options.map(({ label, description }, o) =>
          `   ${"abcd"[o]}) ${label}${o === 0 ? " (recommended)" : ""}${description ? ` - ${description}` : ""}`,
        ),
      ].join("\n"),
    )
    .join("\n");
}

/** The user's answers as a chat message. Questions without an answer take the recommended one. */
export function answersText(questions: readonly TeamQuestion[], answers: readonly string[] = []): string {
  return questions.map((q, i) => `${q.question} → ${answers[i] ?? q.options[0]!.label}`).join("\n");
}
