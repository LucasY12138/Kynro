import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { MAX_REVIEW_ROUNDS } from "@kynro/protocol";
import type {
  AgentMessage,
  DataClassification,
  MessageKind,
  MessageReceipt,
  ProviderId,
  ReviewRecord,
  TaskEvidence,
} from "@kynro/protocol";
import type { SessionStore } from "@kynro/store";
import { PolicyEngine } from "@kynro/policy";

export interface DeliveryTransport {
  deliver(
    receiver: string,
    message: AgentMessage,
  ): Promise<{ delivered: boolean; supportsReadReceipt: boolean; read?: boolean; error?: string }>;
}

export interface SendMessageResult {
  ok: boolean;
  deduplicated: boolean;
  message?: AgentMessage;
  receipts: MessageReceipt[];
  replies?: Array<{ from: string; body: string }>;
  reason?: string;
}

export interface DiscussResult {
  threadId: string;
  roundsCompleted: number;
  stoppedReason: "completed" | "max_rounds" | "duplicate_loop_detected";
  messages: AgentMessage[];
}

export class CommsAndReviewEngine {
  private readonly store: SessionStore;
  private readonly sessionId: string;
  private readonly artifactsDir: string;
  private readonly transport: DeliveryTransport | null;

  constructor(opts: {
    store: SessionStore;
    sessionId: string;
    artifactsDir?: string;
    transport?: DeliveryTransport | null;
  }) {
    this.store = opts.store;
    this.sessionId = opts.sessionId;
    const snap = opts.store.getSessionSnapshot(opts.sessionId);
    this.artifactsDir = opts.artifactsDir ?? join(snap?.projectRoot ?? process.cwd(), ".kynro", "artifacts");
    this.transport = opts.transport ?? null;
  }

  private resolveProvider(actorOrInstanceId: string): ProviderId | null {
    const members = this.store.listTeamMembers(this.sessionId);
    const found = members.find((m) => m.instanceId === actorOrInstanceId);
    if (found) return found.provider;
    if (actorOrInstanceId.includes("#")) {
      return actorOrInstanceId.split("#")[0] as ProviderId;
    }
    return actorOrInstanceId as ProviderId;
  }

  /**
   * Phase 3.1: Reliable transactional message delivery with cross-provider data-scope check,
   * deduplication, outbox persistence, and strict receipt transitions.
   */
  async sendMessage(params: {
    from: string;
    recipients: readonly string[];
    body: string;
    kind?: MessageKind;
    threadId?: string;
    taskId?: string | null;
    replyTo?: string | null;
    classification?: DataClassification;
    dataTag?: string;
    dedupeKey?: string;
    transport?: DeliveryTransport;
  }): Promise<SendMessageResult> {
    const snap = this.store.getSessionSnapshot(this.sessionId);
    if (!snap) throw new Error(`Session not found: ${this.sessionId}`);

    if (params.recipients.length === 0) {
      return { ok: false, deduplicated: false, receipts: [], reason: "No recipients specified." };
    }

    // Check cross-provider data-sharing policy for every recipient BEFORE enqueueing!
    const policy = new PolicyEngine({
      projectRoot: snap.projectRoot,
      allowedProviders: snap.allowedProviders,
      dataScopes: snap.dataScopes,
      forbidExtraCost: snap.forbidExtraCost,
    });

    const authorizedRecipients: string[] = [];
    const blockedReasons: string[] = [];
    for (const r of params.recipients) {
      const provider = this.resolveProvider(r);
      if (provider && r !== "user" && r !== "cli") {
        const decision = policy.authorize({
          actorId: params.from,
          masterEpoch: snap.masterEpoch,
          kind: "data_share",
          provider,
          dataTag: params.dataTag ?? "workspace",
        });
        if (decision.decision !== "allow") {
          blockedReasons.push(`${r}: ${decision.reason}`);
          continue;
        }
      }
      authorizedRecipients.push(r);
    }

    if (authorizedRecipients.length === 0) {
      this.store.appendEvent(this.sessionId, "tool.denied", params.from, {
        kind: "data_share",
        reasons: blockedReasons,
      });
      return {
        ok: false,
        deduplicated: false,
        receipts: [],
        reason: `Blocked by data-sharing policy: ${blockedReasons.join("; ")}`,
      };
    }

    const threadId = params.threadId ?? `thr_${randomUUID().slice(0, 6)}`;
    const dedupeKey =
      params.dedupeKey ??
      createHash("sha256")
        .update(`${threadId}:${params.from}:${authorizedRecipients.join(",")}:${params.body}:${randomUUID()}`)
        .digest("hex");

    const enqueued = this.store.enqueueMessageTransactional({
      sessionId: this.sessionId,
      taskId: params.taskId ?? null,
      threadId,
      from: params.from,
      recipients: authorizedRecipients,
      kind: params.kind ?? (authorizedRecipients.length > 1 ? "broadcast" : "question"),
      replyTo: params.replyTo ?? null,
      classification: params.classification ?? "workspace",
      dedupeKey,
      body: params.body,
    });

    if (!enqueued.inserted) {
      return {
        ok: true,
        deduplicated: true,
        message: enqueued.message,
        receipts: enqueued.receipts,
      };
    }

    this.store.appendEvent(this.sessionId, "message.sent", params.from, {
      messageId: enqueued.message.id,
      threadId,
      recipients: authorizedRecipients,
      kind: enqueued.message.kind,
    });

    const transport = params.transport ?? this.transport;
    if (transport) {
      for (const receiver of authorizedRecipients) {
        const res = await transport.deliver(receiver, enqueued.message);
        if (res.delivered) {
          this.store.updateReceiptStrict(enqueued.message.id, receiver, "delivered");
          this.store.appendEvent(this.sessionId, "message.delivered", receiver, {
            messageId: enqueued.message.id,
          });
          if (res.supportsReadReceipt && res.read) {
            this.store.updateReceiptStrict(enqueued.message.id, receiver, "read");
            this.store.appendEvent(this.sessionId, "message.read", receiver, {
              messageId: enqueued.message.id,
            });
          } else if (!res.supportsReadReceipt) {
            // Explicitly mark read status as Unknown — NEVER infer read from echo!
            this.store.updateReceiptStrict(enqueued.message.id, receiver, "unknown");
          }
        } else {
          this.store.incrementOutboxRetry(enqueued.message.id, receiver);
          this.store.updateReceiptStrict(enqueued.message.id, receiver, "failed");
        }
      }
    }

    return {
      ok: true,
      deduplicated: false,
      message: enqueued.message,
      receipts: this.store.listReceipts(enqueued.message.id),
      ...(blockedReasons.length > 0
        ? { reason: `Partial scope block: ${blockedReasons.join("; ")}` }
        : {}),
    };
  }

  confirmReceipt(
    messageId: string,
    receiver: string,
    status: "delivered" | "read" | "unknown",
  ): { ok: boolean; reason?: string } {
    const res = this.store.updateReceiptStrict(messageId, receiver, status);
    if (res.ok) {
      this.store.appendEvent(
        this.sessionId,
        status === "read" ? "message.read" : "message.delivered",
        receiver,
        { messageId, status },
      );
    }
    return res;
  }

  /**
   * Bounded multi-agent discussion with loop detection and hard round cap.
   */
  async runBoundedDiscussion(params: {
    topic: string;
    participants: readonly string[];
    maxRounds?: number;
    respond: (participant: string, round: number, history: readonly AgentMessage[]) => Promise<string>;
  }): Promise<DiscussResult> {
    const maxRounds = Math.min(Math.max(params.maxRounds ?? 2, 1), 6);
    const threadId = `disc_${randomUUID().slice(0, 6)}`;
    const seenFingerprints = new Set<string>();
    const history: AgentMessage[] = [];
    let roundsCompleted = 0;

    for (let round = 1; round <= maxRounds; round++) {
      for (const participant of params.participants) {
        const reply = await params.respond(participant, round, history);
        const fp = `${participant}:${reply.trim().toLowerCase()}`;
        if (seenFingerprints.has(fp)) {
          return {
            threadId,
            roundsCompleted,
            stoppedReason: "duplicate_loop_detected",
            messages: history,
          };
        }
        seenFingerprints.add(fp);

        const others = params.participants.filter((p) => p !== participant);
        const sent = await this.sendMessage({
          from: participant,
          recipients: others.length > 0 ? others : [participant],
          threadId,
          kind: round === 1 ? "question" : "answer",
          body: reply,
        });
        if (sent.message) history.push(sent.message);
      }
      roundsCompleted = round;
    }

    return {
      threadId,
      roundsCompleted,
      stoppedReason: "max_rounds",
      messages: history,
    };
  }

  /**
   * Phase 3.2: Records verifiable task completion evidence (diff + test output artifacts).
   * Rejects fake "done" claims lacking passing tests or diff hash.
   */
  submitTaskEvidence(params: {
    taskId: string;
    authorInstanceId: string;
    diffText: string;
    diffHash: string;
    testOutput: string;
    testsPassed: boolean;
    testCommands: string[];
  }): { ok: boolean; evidence?: TaskEvidence; reason?: string } {
    const tasks = this.store.listTasks(this.sessionId);
    const task = tasks.find((t) => t.id === params.taskId);
    if (!task) return { ok: false, reason: `Task '${params.taskId}' not found.` };

    if (task.ownerInstanceId && task.ownerInstanceId !== params.authorInstanceId) {
      return { ok: false, reason: "Evidence must come from the assigned author." };
    }
    if (!params.diffText.trim() || !params.diffHash || params.diffHash.trim().length === 0) {
      return { ok: false, reason: "Missing diff hash; self-reported completion without diff is rejected." };
    }
    if (params.testCommands.length === 0) {
      return { ok: false, reason: "Missing test execution evidence; cannot report task complete." };
    }

    const diffArt = this.store.saveArtifact({
      sessionId: this.sessionId,
      taskId: params.taskId,
      kind: "diff",
      content: params.diffText,
      artifactsDir: this.artifactsDir,
    });
    const testArt = this.store.saveArtifact({
      sessionId: this.sessionId,
      taskId: params.taskId,
      kind: "test_output",
      content: params.testOutput,
      artifactsDir: this.artifactsDir,
    });

    const evidence: TaskEvidence = {
      diffHash: params.diffHash,
      diffArtifactId: diffArt.id,
      testOutputArtifactId: testArt.id,
      testsPassed: params.testsPassed,
      testCommands: params.testCommands,
      reportedBy: params.authorInstanceId,
      reportedAt: new Date().toISOString(),
    };

    this.store.updateTask(params.taskId, {
      status: params.testsPassed ? "reported" : "failed",
      evidence,
    }, this.sessionId);

    this.store.appendEvent(this.sessionId, "task.completed", params.authorInstanceId, {
      taskId: params.taskId,
      testsPassed: params.testsPassed,
      diffHash: params.diffHash,
    });

    if (!params.testsPassed) {
      return {
        ok: false,
        evidence,
        reason: "Tests failed; task cannot advance to review or verification until tests pass.",
      };
    }

    return { ok: true, evidence };
  }

  /**
   * Phase 3.2: Independent cross-review verification.
   * - Rejects self-review (`reviewerInstanceId === authorInstanceId`).
   * - Rejects failing or missing test evidence.
   * - Rejects stale evidence (`reviewedDiffHash !== task.evidence.diffHash`).
   * - Enforces max review rounds (default 3) to prevent infinite review loops.
   */
  verifyCrossReview(params: {
    taskId: string;
    reviewerInstanceId: string;
    reviewedDiffHash: string;
    verdict: "approved" | "changes_requested" | "rejected";
    comments: string;
    apply?: () => void;
    maxRounds?: number;
  }): { ok: boolean; verified: boolean; review?: ReviewRecord; reason?: string } {
    const maxRounds = params.maxRounds ?? MAX_REVIEW_ROUNDS;
    const task = this.store.listTasks(this.sessionId).find((t) => t.id === params.taskId);
    if (!task) return { ok: false, verified: false, reason: `Task '${params.taskId}' not found.` };

    const author = task.evidence?.reportedBy ?? task.ownerInstanceId;
    if (!author) {
      return { ok: false, verified: false, reason: "Task has no author or completion evidence." };
    }
    if (params.reviewerInstanceId === author) {
      return {
        ok: false,
        verified: false,
        reason: `Self-review forbidden: author '${author}' cannot cross-review their own task.`,
      };
    }
    if (!task.evidence || !task.evidence.testsPassed) {
      return {
        ok: false,
        verified: false,
        reason: "Cannot verify task: passing test evidence is missing or tests failed.",
      };
    }
    if (task.evidence.diffHash !== params.reviewedDiffHash) {
      return {
        ok: false,
        verified: false,
        reason: `Stale review evidence: reviewed diff (${params.reviewedDiffHash}) does not match latest diff (${task.evidence.diffHash}). Re-verification required.`,
      };
    }

    const nextRound = task.reviewRound + 1;
    if (nextRound > maxRounds) {
      this.store.updateTask(task.id, { status: "paused" }, this.sessionId);
      return {
        ok: false,
        verified: false,
        reason: `Exceeded max review rounds (${maxRounds}); task paused for Master or user decision.`,
      };
    }

    const review = this.store.createReview({
      sessionId: this.sessionId,
      taskId: task.id,
      authorInstanceId: author,
      reviewerInstanceId: params.reviewerInstanceId,
      round: nextRound,
      diffHash: params.reviewedDiffHash,
    });
    this.store.completeReview(review.id, params.verdict, params.comments);

    const verified = params.verdict === "approved";
    if (verified && params.apply) {
      // Keep downstream tasks blocked if the process stops during application.
      this.store.updateTask(task.id, { status: "paused", reviewRound: nextRound }, this.sessionId);
      params.apply();
    }
    this.store.updateTask(task.id, {
      status: verified ? "verified" : "in_review",
      reviewRound: nextRound,
    }, this.sessionId);

    this.store.appendEvent(
      this.sessionId,
      verified ? "task.verified" : "review.completed",
      params.reviewerInstanceId,
      {
        taskId: task.id,
        reviewId: review.id,
        round: nextRound,
        verdict: params.verdict,
      },
    );

    return {
      ok: true,
      verified,
      review: { ...review, verdict: params.verdict, comments: params.comments },
    };
  }
}
