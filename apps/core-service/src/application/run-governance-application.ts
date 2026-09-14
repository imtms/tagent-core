import { createHash, randomUUID } from "node:crypto";
import type { RunEventPublisherPort } from "@tagent/execution/composition";
import type { Attempt, CandidateResult, TaskRun } from "@tagent/execution/domain";
import type { AttemptRepository, TaskRunRepository } from "@tagent/execution/ports";
import type {
  AcceptedUncertainty,
  GateEvaluation,
  RetriedSupervisorReviewResult,
  SupervisorReviewRecovery,
  SupervisorDecision,
} from "@tagent/governance/domain";
import { effectiveGateProfile, stableJson } from "@tagent/governance/domain";
import { enforceCompletionAuditAlgebra } from "@tagent/governance/application";
import type {
  AcceptedUncertaintyRepository,
  SupervisorPersistencePort,
} from "@tagent/governance/ports";

type RunGovernancePersistence = {
  mutations: { run<T>(work: () => T): T };
  taskRuns: Pick<TaskRunRepository, "getRun">;
  attempts: Pick<AttemptRepository,
    "getAttemptForRun" | "getActiveAttempt" | "getCandidateForAttempt"
    | "reAdjudicateBlockedCandidate" | "settleRetriedSupervisorReview">;
  uncertainties: AcceptedUncertaintyRepository;
  supervisor: Pick<SupervisorPersistencePort,
    "getLatestContextManifest" | "listAcceptedUncertainties" | "listControlInbox"
    | "recordGateEvaluation" | "recordSupervisorDecision">;
};

type RunGovernanceDependencies = {
  eventHub: Pick<RunEventPublisherPort, "publish">;
  taskFinalized?: (runId: string) => void;
  supervisor: {
    evaluateSettled(
      run: TaskRun,
      checkpointSeq: number,
      response: string,
      options: { trigger: "manual" },
    ): Promise<{ decision: SupervisorDecision; gates: GateEvaluation[] }>;
  };
};

type EligibleSupervisorReview = {
  recovery: SupervisorReviewRecovery & { eligible: true; reviewRevision: string; failedDecisionId: string };
  run: TaskRun;
  attempt: Attempt;
  candidate: CandidateResult;
  previousDecision: SupervisorDecision;
};
type SupervisorReviewInspection = EligibleSupervisorReview | { recovery: SupervisorReviewRecovery };

function isEligibleSupervisorReview(value: SupervisorReviewInspection): value is EligibleSupervisorReview {
  return value.recovery.eligible && "run" in value;
}

export class SupervisorReviewRetryConflict extends Error {
  constructor(
    readonly code:
      | "task_run.supervisor_review_not_retryable"
      | "task_run.supervisor_review_revision_mismatch"
      | "task_run.supervisor_review_stale",
    message: string,
    readonly details: Record<string, unknown> = {},
  ) {
    super(message);
    this.name = "SupervisorReviewRetryConflict";
  }
}

const gateTypes = ["progress", "evidence", "contract", "completion", "continuation"] as const;

function normalizeEvidenceRefs(values: readonly string[] = []): string[] {
  if (values.length > 100) throw new Error("Accepted uncertainty has too many evidence references");
  const refs = [...new Set(values.map((ref) => ref.trim()).filter(Boolean))];
  if (refs.some((ref) => ref.includes("\0") || ref.length > 2_000)) {
    throw new Error("Accepted uncertainty evidence reference is invalid");
  }
  return refs;
}

/** Authorized control-plane governance decisions; intentionally not exposed through Agent tools. */
export class CoreRunGovernanceApplication {
  constructor(
    private readonly persistence: RunGovernancePersistence,
    private readonly dependencies: RunGovernanceDependencies,
  ) {}

  getSupervisorReviewRecovery(runId: string): SupervisorReviewRecovery {
    return this.inspectSupervisorReviewRecovery(runId).recovery;
  }

  async retrySupervisorReview(input: {
    runId: string;
    expectedAttemptId: string;
    expectedReviewRevision: string;
    actorId: string;
    reason: string;
  }): Promise<RetriedSupervisorReviewResult> {
    const snapshot = this.persistence.mutations.run(() => {
      const inspected = this.inspectSupervisorReviewRecovery(input.runId);
      if (!isEligibleSupervisorReview(inspected)) {
        throw new SupervisorReviewRetryConflict(
          "task_run.supervisor_review_not_retryable",
          "TaskRun has no current transport-failure review to retry",
          { reasonCode: inspected.recovery.reasonCode },
        );
      }
      if (inspected.attempt.id !== input.expectedAttemptId) {
        throw new SupervisorReviewRetryConflict(
          "task_run.supervisor_review_stale",
          "Supervisor review retry targets a stale Attempt",
          { expectedAttemptId: input.expectedAttemptId, currentAttemptId: inspected.attempt.id },
        );
      }
      if (inspected.recovery.reviewRevision !== input.expectedReviewRevision) {
        throw new SupervisorReviewRetryConflict(
          "task_run.supervisor_review_revision_mismatch",
          "Supervisor review retry targets a stale review revision",
          { expectedReviewRevision: input.expectedReviewRevision, currentReviewRevision: inspected.recovery.reviewRevision },
        );
      }
      return inspected;
    });

    const checkpointSeq = Math.max(
      snapshot.run.lastEventSeq,
      snapshot.previousDecision.checkpointSeq,
      ...snapshot.run.supervision.latestGates.map((gate) => gate.checkpointSeq),
    ) + 1;
    const evaluated = await this.dependencies.supervisor.evaluateSettled(
      snapshot.run,
      checkpointSeq,
      snapshot.candidate.response,
      { trigger: "manual" },
    );
    const completionGate = evaluated.gates.find((gate) => gate.gateType === "completion");
    if (!completionGate || evaluated.gates.length !== gateTypes.length) {
      throw new Error("Retried Supervisor review returned an incomplete Gate set");
    }
    const transportUnavailable = evaluated.decision.reasonCode === "supervisor_transport_unavailable";
    if (transportUnavailable && completionGate.passed && completionGate.failures.length === 0) {
      throw new Error("Retried Supervisor review reported transport unavailability with a passing Completion Gate");
    }
    const completed = !transportUnavailable && evaluated.decision.action === "complete_taskrun"
      && completionGate.passed && completionGate.failures.length === 0;
    const decision: SupervisorDecision = completed
      ? evaluated.decision
      : { ...evaluated.decision, action: "block_taskrun", instruction: "" };
    const reviewOutcome = transportUnavailable
      ? "transport_unavailable" as const
      : completed ? "completed" as const : "blocked" as const;
    const reason = completionGate.failures
      .map((failure) => `${failure.key}: ${failure.reason}`)
      .join("; ") || decision.rationale;

    const committed = this.persistence.mutations.run(() => {
      const current = this.inspectSupervisorReviewRecovery(input.runId);
      if (!isEligibleSupervisorReview(current)
        || current.recovery.reviewRevision !== snapshot.recovery.reviewRevision
        || current.attempt.id !== snapshot.attempt.id) {
        throw new SupervisorReviewRetryConflict(
          "task_run.supervisor_review_stale",
          "TaskRun changed while the Supervisor review was in progress",
          {
            expectedReviewRevision: snapshot.recovery.reviewRevision,
            currentReviewRevision: current.recovery.reviewRevision,
          },
        );
      }
      for (const gate of evaluated.gates) this.persistence.supervisor.recordGateEvaluation(gate);
      this.persistence.supervisor.recordSupervisorDecision(decision);
      const settled = this.persistence.attempts.settleRetriedSupervisorReview({
        attemptId: current.attempt.id,
        expectedVersion: current.attempt.version,
        candidateResultId: current.candidate.id,
        candidateResponseHash: current.candidate.responseHash,
        previousSupervisorDecisionId: current.previousDecision.id,
        supervisorDecisionId: decision.id,
        gateEvaluationIds: evaluated.gates.map((gate) => gate.id),
        status: completed ? "completed" : "blocked",
        reason,
        actorId: input.actorId,
        commandReason: input.reason,
      });
      const nextRecovery = reviewOutcome === "transport_unavailable"
        ? this.inspectSupervisorReviewRecovery(input.runId).recovery
        : undefined;
      return { settled, nextRecovery };
    });

    this.dependencies.eventHub.publish(committed.settled.event);
    if (completed) this.dependencies.taskFinalized?.(input.runId);
    return {
      taskRunId: input.runId,
      attemptId: snapshot.attempt.id,
      attemptCreated: false,
      reviewOutcome,
      previousDecisionId: snapshot.previousDecision.id,
      decisionId: decision.id,
      completionGatePassed: completionGate.passed,
      taskRunStatus: completed ? "completed" : "blocked",
      ...(committed.nextRecovery?.eligible && committed.nextRecovery.reviewRevision
        ? { nextReviewRevision: committed.nextRecovery.reviewRevision }
        : {}),
    };
  }

  acceptRunUncertainty(input: {
    decisionId: string;
    runId: string;
    criterionId: string;
    actorId: string;
    rationale: string;
    scope: string;
    evidenceRefs?: string[];
    expiresAt?: number | null;
  }): AcceptedUncertainty & { runCompleted: boolean } {
    const uncertaintyId = `uncertainty:${input.runId}:${input.decisionId}`;
    const evidenceRefs = normalizeEvidenceRefs(input.evidenceRefs);
    const prior = this.persistence.uncertainties.listAcceptedUncertainties(input.runId)
      .find((item) => item.id === uncertaintyId);
    if (prior) {
      const expected = {
        runId: input.runId, criterionId: input.criterionId, actorId: input.actorId.trim(),
        rationale: input.rationale.trim(), scope: input.scope.trim(),
        evidenceRefs,
        expiresAt: input.expiresAt ?? null,
      };
      const observed = {
        runId: prior.runId, criterionId: prior.criterionId, actorId: prior.actorId,
        rationale: prior.rationale, scope: prior.scope, evidenceRefs: prior.evidenceRefs,
        expiresAt: prior.expiresAt,
      };
      if (stableJson(expected) !== stableJson(observed)) {
        throw new Error("Accepted uncertainty decision id already exists with different content");
      }
      return { ...prior, runCompleted: this.persistence.taskRuns.getRun(input.runId)?.status === "completed" };
    }

    const outcome = this.persistence.mutations.run(() => {
      const run = this.persistence.taskRuns.getRun(input.runId);
      if (!run?.contract) throw new Error("TaskRun has no immutable contract to qualify");
      if (run.status !== "blocked") throw new Error("Accepted uncertainty requires a blocked TaskRun Candidate");
      if (effectiveGateProfile(run.contract) !== "strict") {
        throw new Error("Accepted uncertainty is only valid for a strict completion Gate");
      }
      const latestDecision = run.supervision.latestDecision;
      if (!latestDecision || latestDecision.attempt !== run.attempt
        || latestDecision.action !== "block_taskrun" || latestDecision.status !== "executed") {
        throw new Error("TaskRun has no current executed blocking decision to re-adjudicate");
      }
      const attempt = this.persistence.attempts.getAttemptForRun(run.id, run.attempt);
      const candidate = attempt && this.persistence.attempts.getCandidateForAttempt(attempt.id);
      if (!attempt || attempt.status !== "blocked" || attempt.active
        || !candidate || candidate.status !== "rejected"
        || latestDecision.candidateResponseHash !== candidate.responseHash) {
        throw new Error("TaskRun has no integrity-bound rejected Candidate to re-adjudicate");
      }
      const match = /^ac-([1-9]\d*)$/.exec(input.criterionId);
      const index = match ? Number(match[1]) - 1 : -1;
      const coverage = run.supervision.latestGates.find((gate) => gate.gateType === "contract")?.criterionCoverage?.[index];
      if (!coverage || !["unsupported", "blocked"].includes(coverage.status)) {
        throw new Error("Only a currently unsupported or blocked criterion can receive accepted uncertainty");
      }
      const createdAt = Date.now();
      const uncertainty = this.persistence.uncertainties.acceptUncertainty({
        id: uncertaintyId,
        runId: input.runId,
        criterionId: input.criterionId,
        actorId: input.actorId,
        rationale: input.rationale,
        scope: input.scope,
        evidenceRefs,
        expiresAt: input.expiresAt ?? null,
        createdAt,
      });
      const activeUncertainties = this.persistence.uncertainties.listAcceptedUncertainties(run.id, createdAt);
      const latestGates = new Map(run.supervision.latestGates.map((gate) => [gate.gateType, gate]));
      if (gateTypes.some((type) => !latestGates.has(type))) {
        throw new Error("Blocked Candidate has an incomplete Gate evaluation set");
      }
      const sourceAudit = {
        action: latestDecision.action,
        reasonCode: latestDecision.reasonCode,
        rationale: latestDecision.rationale,
        gates: Object.fromEntries(gateTypes.map((type) => {
          const gate = latestGates.get(type)!;
          return [type, {
            passed: gate.passed,
            failures: structuredClone(gate.failures),
            criterionCoverage: gate.criterionCoverage?.map((item) => structuredClone(item)),
            summary: gate.summary,
          }];
        })) as Parameters<typeof enforceCompletionAuditAlgebra>[0]["gates"],
      };
      const audit = enforceCompletionAuditAlgebra(sourceAudit, "strict", activeUncertainties);
      if (audit.action !== "complete_taskrun" || !audit.gates.completion.passed) {
        return { uncertainty, runCompleted: false, event: undefined };
      }
      const checkpointSeq = run.lastEventSeq + 1;
      const inputManifestHash = createHash("sha256").update(stableJson({
        candidateResponseHash: candidate.responseHash,
        priorGateIds: gateTypes.map((type) => latestGates.get(type)!.id),
        acceptedUncertaintyIds: activeUncertainties.map((item) => item.id),
      })).digest("hex");
      const gates = gateTypes.map((gateType): GateEvaluation => ({
        id: randomUUID(),
        runId: run.id,
        attempt: run.attempt,
        checkpointSeq,
        gateType,
        evaluator: "system",
        evaluatorModel: "accepted-uncertainty-readjudication-v1",
        summary: audit.gates[gateType].summary,
        passed: audit.gates[gateType].passed,
        failures: audit.gates[gateType].failures,
        criterionCoverage: audit.gates[gateType].criterionCoverage,
        inputManifestHash,
        createdAt,
      }));
      for (const gate of gates) this.persistence.supervisor.recordGateEvaluation(gate);
      const decision: SupervisorDecision = {
        id: randomUUID(), runId: run.id, evaluator: "system",
        evaluatorModel: "accepted-uncertainty-readjudication-v1",
        attempt: run.attempt, checkpointSeq, trigger: "manual",
        action: "complete_taskrun", reasonCode: "accepted_uncertainty_readjudicated",
        rationale: "Every remaining unsupported or blocked acceptance criterion is covered by an active operator acceptance; Core re-adjudicated the preserved Candidate without rerunning the Agent.",
        confidence: 1, epistemicStatus: "deterministic", instruction: "",
        candidateResponseHash: candidate.responseHash, status: "proposed", error: "",
        createdAt, executedAt: null,
      };
      this.persistence.supervisor.recordSupervisorDecision(decision);
      const settled = this.persistence.attempts.reAdjudicateBlockedCandidate({
        attemptId: attempt.id,
        expectedVersion: attempt.version,
        candidateResultId: candidate.id,
        candidateResponseHash: candidate.responseHash,
        previousSupervisorDecisionId: latestDecision.id,
        supervisorDecisionId: decision.id,
        gateEvaluationIds: gates.map((gate) => gate.id),
        acceptedUncertaintyIds: activeUncertainties.map((item) => item.id),
        reason: decision.rationale,
        timestamp: createdAt,
      });
      return { uncertainty, runCompleted: true, event: settled.event };
    });
    if (outcome.event) this.dependencies.eventHub.publish(outcome.event);
    if (outcome.runCompleted) this.dependencies.taskFinalized?.(input.runId);
    return { ...outcome.uncertainty, runCompleted: outcome.runCompleted };
  }

  private inspectSupervisorReviewRecovery(runId: string): SupervisorReviewInspection {
    const run = this.persistence.taskRuns.getRun(runId);
    if (!run) return { recovery: {
      eligible: false, reasonCode: "supervisor_review_state_unavailable",
      failedDecisionId: null, reviewRevision: null,
    } };
    const decision = run.supervision.latestDecision;
    const failedDecisionId = decision?.reasonCode === "supervisor_transport_unavailable" ? decision.id : null;
    const unavailable = (reasonCode: Exclude<SupervisorReviewRecovery["reasonCode"], "supervisor_transport_unavailable">) => ({
      recovery: { eligible: false, reasonCode, failedDecisionId, reviewRevision: null } satisfies SupervisorReviewRecovery,
    });
    if (run.status !== "blocked") return unavailable("task_run_not_blocked");
    const attempt = this.persistence.attempts.getAttemptForRun(run.id, run.attempt);
    if (!attempt) return unavailable("supervisor_review_state_unavailable");
    if (attempt.active || this.persistence.attempts.getActiveAttempt(run.id)) {
      return unavailable("task_run_has_active_execution");
    }
    const pendingControl = this.persistence.supervisor.listControlInbox(run.id)
      .some((item) => item.attempt === run.attempt && ["queued", "delivering"].includes(item.status));
    const pendingInteraction = Boolean(run.pendingUserInput)
      || run.supervision.approvalRequests.some((item) => item.status === "pending")
      || run.continuations.some((item) => ["queued", "running"].includes(item.status));
    if (pendingControl || pendingInteraction) return unavailable("task_run_has_pending_interactions");
    if (!decision || decision.attempt !== run.attempt || decision.action !== "block_taskrun"
      || decision.status !== "executed" || decision.reasonCode !== "supervisor_transport_unavailable") {
      return unavailable("supervisor_review_not_transport_failure");
    }
    const candidate = this.persistence.attempts.getCandidateForAttempt(attempt.id);
    if (attempt.status !== "blocked" || !candidate || candidate.status !== "rejected"
      || candidate.attemptVersion !== attempt.version - 1 || !candidate.response.trim()
      || candidate.responseHash !== decision.candidateResponseHash) {
      return unavailable("supervisor_review_state_unavailable");
    }
    const activeAt = Date.now();
    const acceptedUncertainties = this.persistence.supervisor.listAcceptedUncertainties(run.id, activeAt)
      .map((item) => ({
        id: item.id, criterionId: item.criterionId, contractHash: item.contractHash,
        rationale: item.rationale, scope: item.scope, evidenceRefs: item.evidenceRefs,
        expiresAt: item.expiresAt, createdAt: item.createdAt,
      }))
      .sort((left, right) => left.id.localeCompare(right.id));
    const contextManifest = this.persistence.supervisor.getLatestContextManifest(run.id);
    const revisionPayload = {
      version: "supervisor-review-v1",
      run: {
        id: run.id, status: run.status, attempt: run.attempt, lastEventSeq: run.lastEventSeq,
        contract: run.contract, plan: run.plan, checks: run.checks, completionGate: run.completionGate,
        artifacts: run.artifacts.map((artifact) => ({
          id: artifact.id, kind: artifact.kind, uri: artifact.uri,
          contentHash: createHash("sha256").update(artifact.content).digest("hex"),
        })),
      },
      attempt: {
        id: attempt.id, ordinal: attempt.ordinal, status: attempt.status, active: attempt.active,
        version: attempt.version, eventSequence: attempt.eventSequence,
      },
      candidate: {
        id: candidate.id, attemptVersion: candidate.attemptVersion,
        responseHash: candidate.responseHash, status: candidate.status,
      },
      decision: {
        id: decision.id, attempt: decision.attempt, checkpointSeq: decision.checkpointSeq,
        trigger: decision.trigger, action: decision.action, reasonCode: decision.reasonCode,
        evaluator: decision.evaluator, evaluatorModel: decision.evaluatorModel,
        epistemicStatus: decision.epistemicStatus ?? null,
        candidateResponseHash: decision.candidateResponseHash, status: decision.status,
      },
      gates: run.supervision.latestGates.map((gate) => ({
        id: gate.id, gateType: gate.gateType, checkpointSeq: gate.checkpointSeq,
        inputManifestHash: gate.inputManifestHash, passed: gate.passed,
      })),
      contextManifest: contextManifest ? {
        id: contextManifest.id, attempt: contextManifest.attempt,
        manifestHash: contextManifest.manifestHash ?? null,
      } : null,
      progress: run.supervision.progress ? {
        attempt: run.supervision.progress.attempt,
        checkpointSeq: run.supervision.progress.checkpointSeq,
        meaningfulChanges: run.supervision.progress.meaningfulChanges,
        consecutiveFailures: run.supervision.progress.consecutiveFailures,
        repeatedOperations: run.supervision.progress.repeatedOperations,
        lastDecisionId: run.supervision.progress.lastDecisionId,
      } : null,
      acceptedUncertainties,
      pending: {
        controls: pendingControl,
        interaction: pendingInteraction,
      },
    };
    const reviewRevision = `supervisor-review-v1:${createHash("sha256").update(stableJson(revisionPayload)).digest("hex")}`;
    return {
      recovery: {
        eligible: true,
        reasonCode: "supervisor_transport_unavailable",
        failedDecisionId: decision.id,
        reviewRevision,
      },
      run,
      attempt,
      candidate,
      previousDecision: decision,
    };
  }
}
