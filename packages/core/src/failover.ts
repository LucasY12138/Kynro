import type { ProviderId, SessionSnapshot } from "@kynro/protocol";
import type { SessionStore } from "@kynro/store";
import { PolicyEngine } from "@kynro/policy";
import type { AdapterRegistry } from "@kynro/adapters";
import type { SessionCore } from "./session-core.js";

export type FailoverReason = "quota_exhausted" | "disconnect" | "timeout" | "error";

export interface FailoverOutcome {
  switched: boolean;
  paused: boolean;
  recoveredInPlace?: boolean;
  previousMaster: ProviderId | null;
  newMaster: ProviderId | null;
  newEpoch: number;
  invalidatedApprovalIds: string[];
  preservedApprovalIds: string[];
  skippedCandidates: Array<{ provider: ProviderId; reason: string }>;
  reason: string;
  recoveryHint?: string;
}

export class FailoverManager {
  private readonly store: SessionStore;
  private readonly core: SessionCore;
  private readonly registry: AdapterRegistry;
  private readonly sessionId: string;
  private readonly maxFailovers: number;
  private readonly maxHealthRetries: number;
  private readonly allowExperimental: boolean;
  private failoverCount = 0;

  constructor(opts: {
    store: SessionStore;
    core: SessionCore;
    registry: AdapterRegistry;
    sessionId: string;
    maxFailovers?: number;
    maxHealthRetries?: number;
    allowExperimental?: boolean;
  }) {
    this.store = opts.store;
    this.core = opts.core;
    this.registry = opts.registry;
    this.sessionId = opts.sessionId;
    this.maxFailovers = opts.maxFailovers ?? 3;
    this.maxHealthRetries = opts.maxHealthRetries ?? 2;
    this.allowExperimental = opts.allowExperimental ?? false;
  }

  /**
   * Phase 4.1: Automatic Master failover with bounded health-checks, candidate ranking,
   * anti-thrashing limit, approval reconciliation, and fail-closed pause when no safe candidate exists.
   */
  async handleFailure(params: {
    reason: FailoverReason;
    candidateOrder?: readonly ProviderId[];
    healthCheck?: (provider: ProviderId, attempt: number) => Promise<boolean>;
    reassignPendingApprovals?: boolean;
  }): Promise<FailoverOutcome> {
    const snap = this.core.getSnapshot();
    const currentMaster = snap.masterProvider;

    // 1. For transient disconnect/timeout: stop new dispatch & run bounded health checks first!
    if ((params.reason === "disconnect" || params.reason === "timeout") && currentMaster && params.healthCheck) {
      for (let attempt = 1; attempt <= this.maxHealthRetries; attempt++) {
        const healthy = await params.healthCheck(currentMaster, attempt);
        if (healthy) {
          return {
            switched: false,
            paused: false,
            recoveredInPlace: true,
            previousMaster: currentMaster,
            newMaster: currentMaster,
            newEpoch: snap.masterEpoch,
            invalidatedApprovalIds: [],
            preservedApprovalIds: snap.pendingApprovals.map((a) => a.id),
            skippedCandidates: [],
            reason: `Master '${currentMaster}' recovered on health check attempt ${attempt}; no switch needed.`,
          };
        }
      }
    }

    // 2. Anti-thrashing guard
    if (this.failoverCount >= this.maxFailovers) {
      return this.failClosedPause(
        snap,
        [],
        `Reached maximum automatic failover limit (${this.maxFailovers}) to prevent thrashing.`,
      );
    }

    // 3. Build ranked candidate list excluding the failed current Master
    const defaultOrder = snap.allowedProviders.length > 0
      ? snap.allowedProviders
      : this.registry.listProviders();
    const candidates = (params.candidateOrder ?? defaultOrder).filter((p) => p !== currentMaster);

    const policy = new PolicyEngine({
      projectRoot: snap.projectRoot,
      allowedProviders: snap.allowedProviders,
      dataScopes: snap.dataScopes,
      forbidExtraCost: snap.forbidExtraCost,
    });

    const skippedCandidates: Array<{ provider: ProviderId; reason: string }> = [];

    for (const candidate of candidates) {
      const adapter = this.registry.get(candidate);
      if (!adapter) {
        skippedCandidates.push({ provider: candidate, reason: "Adapter not registered" });
        continue;
      }

      const sharing = policy.authorize({
        kind: "data_share", actorId: "failover", provider: candidate, masterEpoch: snap.masterEpoch, dataTag: "workspace",
      });
      if (sharing.decision !== "allow" || (snap.backgroundConsent && !snap.backgroundConsent.allowedProviders.includes(candidate))) {
        skippedCandidates.push({ provider: candidate, reason: "Outside authorized sharing or background scope" });
        continue;
      }
      const probe = await adapter.probe().catch(() => null);
      if (!probe?.available) {
        skippedCandidates.push({ provider: candidate, reason: "Provider unavailable" });
        continue;
      }
      const eligibility = policy.checkMasterSwitchEligibility({
        provider: candidate,
        capabilities: probe.capabilities,
        usage: probe.usage,
        allowExperimental: this.allowExperimental,
      });

      if (!eligibility.ok) {
        skippedCandidates.push({ provider: candidate, reason: eligibility.reason });
        continue;
      }

      // Unknown remaining quota is allowed ONLY if login is verified and overageRisk is not 'possible'
      if (
        snap.forbidExtraCost &&
        probe.usage.remainingPercent === null &&
        probe.usage.overageRisk === "unknown"
      ) {
        skippedCandidates.push({
          provider: candidate,
          reason: `Cannot rule out overage billing while remaining quota is Unknown and forbidExtraCost is enabled.`,
        });
        continue;
      }

      // Attempt atomic switch (bumps master_epoch so returning old Master is rejected!)
      const switched = await this.core.switchMaster({
        provider: candidate,
        reason: `auto_failover:${params.reason}`,
      });
      if (!switched.ok) {
        skippedCandidates.push({ provider: candidate, reason: switched.reason ?? "Switch failed" });
        continue;
      }

      this.failoverCount += 1;

      // Reconcile pending approvals: preserve if original actor keeps ownership, invalidate if reassigned
      const invalidatedApprovalIds: string[] = [];
      const preservedApprovalIds: string[] = [];
      for (const appr of snap.pendingApprovals) {
        if (params.reassignPendingApprovals && appr.actorId !== candidate) {
          this.store.transitionApproval(
            appr.id,
            ["pending"],
            "invalidated",
            `Reassigned from ${appr.actorId} to ${candidate} during failover`,
          );
          this.store.appendEvent(this.sessionId, "approval.invalidated", "failover", {
            approvalId: appr.id,
            reason: "actor_reassigned_on_failover",
          });
          invalidatedApprovalIds.push(appr.id);
        } else {
          preservedApprovalIds.push(appr.id);
        }
      }

      this.store.appendEvent(this.sessionId, "failover.triggered", "failover", {
        reason: params.reason,
        previousMaster: currentMaster,
        newMaster: candidate,
        newEpoch: switched.snapshot.masterEpoch,
        skippedCandidates,
      });

      return {
        switched: true,
        paused: false,
        previousMaster: currentMaster,
        newMaster: candidate,
        newEpoch: switched.snapshot.masterEpoch,
        invalidatedApprovalIds,
        preservedApprovalIds,
        skippedCandidates,
        reason: `Auto-failover (${params.reason}): switched Master ${currentMaster ?? "none"} -> ${candidate} (epoch ${switched.snapshot.masterEpoch}).`,
      };
    }

    // 4. No eligible safe candidate -> FAIL CLOSED (pause session, zero unauthorized calls)
    return this.failClosedPause(
      snap,
      skippedCandidates,
      `No authorized/within-budget fallback Master available after '${params.reason}'.`,
    );
  }

  private failClosedPause(
    snap: SessionSnapshot,
    skippedCandidates: Array<{ provider: ProviderId; reason: string }>,
    reason: string,
  ): FailoverOutcome {
    this.store.updateSessionStatus(this.sessionId, "paused", null);
    const recoveryHint =
      "Progress saved and dispatch paused. Run `/doctor` to inspect logins/quotas, adjust `/settings`, or manually select a Master with `/model <provider>`.";
    this.store.appendEvent(this.sessionId, "failover.paused", "failover", {
      reason,
      skippedCandidates,
      recoveryHint,
    });
    return {
      switched: false,
      paused: true,
      previousMaster: snap.masterProvider,
      newMaster: snap.masterProvider,
      newEpoch: snap.masterEpoch,
      invalidatedApprovalIds: [],
      preservedApprovalIds: snap.pendingApprovals.map((a) => a.id),
      skippedCandidates,
      reason,
      recoveryHint,
    };
  }
}
