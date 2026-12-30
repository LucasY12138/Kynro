/** Credentials recognizable by their own format, whatever surrounds them. */
const CREDENTIAL_PATTERNS: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{12,}\b/g,
  /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bBearer\s+[A-Za-z0-9._-]{16,}\b/gi,
  /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z]+ )*PRIVATE KEY-----/g,
];

const SECRET_PATTERNS: readonly RegExp[] = [
  ...CREDENTIAL_PATTERNS,
  /((?:api[_-]?key|token|secret|password|passwd|auth)\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi,
];

export function redactText(input: string, maxLength = 4000): string {
  let out = input;
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.source.startsWith("((?:api")) {
      out = out.replace(pattern, "$1[REDACTED]");
    } else {
      out = out.replace(pattern, "[REDACTED]");
    }
  }
  return truncate(out, maxLength);
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  return `${text.slice(0, maxLength)}...[truncated ${text.length - maxLength} chars]`;
}

/**
 * For source code and specifications. `redactText` also hides whatever follows words such as `token =`,
 * which would damage ordinary code like `const token = createToken(user)`.
 */
export function redactCredentials(input: string, maxLength = 4000): string {
  return truncate(CREDENTIAL_PATTERNS.reduce((out, pattern) => out.replace(pattern, "[REDACTED]"), input), maxLength);
}

export function containsCredential(text: string): boolean {
  return CREDENTIAL_PATTERNS.some((pattern) => text.search(pattern) !== -1);
}

export function redactValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[DEPTH_LIMIT]";
  if (typeof value === "string") return redactText(value);
  if (Array.isArray(value)) return value.map((item) => redactValue(item, depth + 1));
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (/(secret|token|password|api_?key|credential|private_?key|authorization)/i.test(key)) {
        out[key] = "[REDACTED]";
      } else {
        out[key] = redactValue(val, depth + 1);
      }
    }
    return out;
  }
  return value;
}
