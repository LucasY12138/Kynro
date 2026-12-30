import { PROTOCOL_VERSION, type SessionEventType, type WorkerMethod } from "./types.js";

export interface JsonSchema {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  const?: unknown;
  enum?: readonly unknown[];
  required?: readonly string[];
  properties?: Record<string, JsonSchema>;
  items?: JsonSchema;
  additionalProperties?: boolean;
  minLength?: number;
  minimum?: number;
  nullable?: boolean;
}

export const SESSION_EVENT_TYPES: readonly SessionEventType[] = [
  "session.created",
  "session.resumed",
  "session.paused",
  "session.stopped",
  "master.switched",
  "master.switch_rejected",
  "turn.started",
  "turn.thinking",
  "turn.progress",
  "turn.delta",
  "turn.completed",
  "turn.cancelled",
  "turn.failed",
  "agent.started",
  "agent.thinking",
  "agent.delta",
  "agent.tool",
  "agent.completed",
  "agent.failed",
  "tool.authorized",
  "tool.denied",
  "tool.executed",
  "approval.requested",
  "approval.approved",
  "approval.denied",
  "approval.invalidated",
  "usage.updated",
  "team.updated",
  "team.progress",
  "plan.created",
  "plan.rejected",
  "task.assigned",
  "task.completed",
  "task.verified",
  "message.sent",
  "message.delivered",
  "message.read",
  "review.requested",
  "review.completed",
  "apply.completed",
  "apply.paused",
  "failover.triggered",
  "failover.paused",
  "background.enabled",
  "background.expired",
  "error.raised",
] as const;

export const WORKER_METHODS: readonly WorkerMethod[] = [
  "ping",
  "attach",
  "observe",
  "detach",
  "snapshot",
  "events.since",
  "turn.submit",
  "turn.cancel",
  "master.switch",
  "approval.decide",
  "doctor",
  "usage.read",
  "models.list",
  "settings.get",
  "settings.update",
  "team.dev",
  "team.list",
  "team.update",
  "plan.create",
  "plan.discard",
  "plan.show",
  "team.instruct",
  "team.deliver",
  "workspace.init",
  "roles.list",
  "role.save",
  "role.remove",
  "tasks.list",
  "task.assign",
  "task.run",
  "task.show",
  "message.send",
  "message.broadcast",
  "message.discuss",
  "review.run",
  "background.enable",
  "failover.trigger",
  "session.stop",
] as const;

export const sessionEventSchema: JsonSchema = {
  type: "object",
  required: [
    "protocolVersion",
    "eventId",
    "sessionId",
    "seq",
    "masterEpoch",
    "type",
    "actor",
    "timestamp",
    "payload",
  ],
  additionalProperties: false,
  properties: {
    protocolVersion: { const: PROTOCOL_VERSION },
    eventId: { type: "string", minLength: 1 },
    sessionId: { type: "string", minLength: 1 },
    seq: { type: "integer", minimum: 1 },
    masterEpoch: { type: "integer", minimum: 0 },
    type: { type: "string", enum: SESSION_EVENT_TYPES },
    actor: { type: "string", minLength: 1 },
    timestamp: { type: "string", minLength: 1 },
    payload: { type: "object" },
  },
};

export const workerRequestSchema: JsonSchema = {
  type: "object",
  required: ["protocolVersion", "id", "token", "controllerId", "method"],
  additionalProperties: false,
  properties: {
    protocolVersion: { const: PROTOCOL_VERSION },
    id: { type: "string", minLength: 1 },
    token: { type: "string", minLength: 1 },
    controllerId: { type: "string", minLength: 1 },
    method: { type: "string", enum: WORKER_METHODS },
    params: { type: "object" },
  },
};

export const workerResponseSchema: JsonSchema = {
  type: "object",
  required: ["protocolVersion", "id", "ok"],
  additionalProperties: false,
  properties: {
    protocolVersion: { const: PROTOCOL_VERSION },
    id: { type: "string", minLength: 1 },
    ok: { type: "boolean" },
    result: {},
    error: {
      type: "object",
      required: ["code", "message"],
      additionalProperties: false,
      properties: {
        code: { type: "string", minLength: 1 },
        message: { type: "string", minLength: 1 },
        retryable: { type: "boolean" },
      },
    },
  },
};

export interface ValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateSchema(value: unknown, schema: JsonSchema, path = "$"): ValidationResult {
  const errors: string[] = [];
  check(value, schema, path, errors);
  return { valid: errors.length === 0, errors };
}

function check(value: unknown, schema: JsonSchema, path: string, errors: string[]): void {
  if (schema.nullable && value === null) return;
  if ("const" in schema && value !== schema.const) {
    errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`);
    return;
  }
  if (schema.enum && !schema.enum.includes(value)) {
    errors.push(`${path}: value not in enum [${schema.enum.join(", ")}]`);
    return;
  }
  if (schema.type) {
    switch (schema.type) {
      case "null":
        if (value !== null) errors.push(`${path}: expected null`);
        return;
      case "boolean":
        if (typeof value !== "boolean") errors.push(`${path}: expected boolean`);
        return;
      case "string":
        if (typeof value !== "string") {
          errors.push(`${path}: expected string`);
          return;
        }
        if (schema.minLength !== undefined && value.length < schema.minLength) {
          errors.push(`${path}: string shorter than ${schema.minLength}`);
        }
        return;
      case "number":
      case "integer":
        if (typeof value !== "number" || !Number.isFinite(value)) {
          errors.push(`${path}: expected ${schema.type}`);
          return;
        }
        if (schema.type === "integer" && !Number.isInteger(value)) {
          errors.push(`${path}: expected integer`);
          return;
        }
        if (schema.minimum !== undefined && value < schema.minimum) {
          errors.push(`${path}: value ${value} < minimum ${schema.minimum}`);
        }
        return;
      case "array":
        if (!Array.isArray(value)) {
          errors.push(`${path}: expected array`);
          return;
        }
        if (schema.items) {
          value.forEach((item, idx) => check(item, schema.items!, `${path}[${idx}]`, errors));
        }
        return;
      case "object":
        if (typeof value !== "object" || value === null || Array.isArray(value)) {
          errors.push(`${path}: expected object`);
          return;
        }
        break;
    }
  }
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (schema.required) {
      for (const key of schema.required) {
        if (!(key in obj) || obj[key] === undefined) {
          errors.push(`${path}.${key}: required property missing`);
        }
      }
    }
    if (schema.properties) {
      for (const [key, propSchema] of Object.entries(schema.properties)) {
        if (key in obj && obj[key] !== undefined) {
          check(obj[key], propSchema, `${path}.${key}`, errors);
        }
      }
    }
    if (schema.additionalProperties === false && schema.properties) {
      for (const key of Object.keys(obj)) {
        if (!(key in schema.properties)) {
          errors.push(`${path}.${key}: unexpected additional property`);
        }
      }
    }
  }
}
