import { randomUUID } from "node:crypto";
import type { AttemptExecutionToken, AttemptRuntimePort, RuntimeProviderFailure } from "../ports/attempt-runtime.js";
import type { RunId } from "../domain/task-run.js";
import type { CandidateResult } from "../domain/index.js";
import type { ExecutionStateView } from "./execution-state.js";
import { ensureSettlementApproval } from "./settlement-approval.js";
import { executeRuntimePrompt } from "./runtime-skill.js";
import type {
  RecoveryControlPort,
  RunEventPublisherPort,
  SupervisorPort,
} from "./collaboration-ports.js";

type AttemptSettlementState = ExecutionStateView<
  | "closing" | "continuationOwner" | "persistence",
  | "approvals" | "attempts" | "checkpoints"
  | "continuations" | "events" | "sessions" | "taskRuns" | "taskRunTransitions"
>;

const authoritativeSettlementRejected = Symbol("authoritative-settlement-rejected");
type AuthoritativeSettlementRejection = {
  readonly kind: typeof authoritativeSettlementRejected;
  readonly message: string;
  readonly supervisorDecisionId?: string;
};

function isAuthoritativeSettlementRejection(error: unknown): error is AuthoritativeSettlementRejection {
  return typeof error === "object" && error !== null
    && "kind" in error && error.kind === authoritativeSettlementRejected;
}

export class AttemptSettlementService {
  constructor(
    private readonly state: AttemptSettlementState,
    private readonly dependencies: {
      eventHub: RunEventPublisherPort;
      recovery: RecoveryControlPort;
      supervisor: SupervisorPort;
    },
  ) {}
  public async execute(runId: RunId, token: AttemptExecutionToken, runtime: AttemptRuntimePort, prompt: string, continuationId?: string, onRuntimeSettled: () => void | Promise<void> = () => {}) {
    let candidateResponse = "";
    let candidate: CandidateResult | undefined;
    let providerFailure: RuntimeProviderFailure | undefined;
    try {
      try {
        const contract = this.state.persistence.taskRuns.getRun(runId)?.contract;
        const skills = contract?.skills ?? [];
        await executeRuntimePrompt(runtime, prompt, skills.length === 1 ? skills[0].name : undefined);
      } finally {
        // The Run idle watchdog covers active Agent/runtime work only. Supervisor
        // review has its own bounded SSE idle timeout and must not be raced by it.
        await onRuntimeSettled();
      }
      const runtimeError = runtime.getError();
      providerFailure = runtime.getProviderFailure?.();
      if (runtimeError) throw new Error(runtimeError);
      if (providerFailure) {
        throw new Error(`Runtime provider failure remained after bounded recovery: ${providerFailure.kind}`);
      }
      if (continuationId && !this.state.persistence.continuations.ownsContinuationLease(continuationId, this.state.continuationOwner)) {
        this.dependencies.recovery.recoverContinuations();
        return false;
      }
      const current = this.state.persistence.taskRuns.getRun(runId);
      if (!current || current.status === "waiting_input") return false;
      if (current.status !== "running") return false;
      // Include a newer streaming boundary that has not reached the debounce
      // timer yet, so an older completed event cannot authorize this candidate.
      this.dependencies.eventHub.flushCheckpoint(runId);
      const messages = runtime.getMessages();
      const checkpoint = this.state.persistence.checkpoints.getCheckpoint(runId);
      const boundary = checkpoint?.attempt === token.ordinal
        ? this.state.persistence.events.listEvents(runId, checkpoint.lastEventSeq - 1, 1)[0] : undefined;
      // A streamed checkpoint is progress, not a committed candidate. A runtime
      // may compact its final message view, so retain the verified event fallback.
      const completedResponse = boundary?.seq === checkpoint?.lastEventSeq
        && boundary?.type === "message.completed" && boundary.data.willRetry === false && typeof boundary.data.content === "string"
        ? boundary.data.content.trim() : "";
      const last = messages.filter((message) => message.role !== "compactionSummary").at(-1);
      if (last && (last.role !== "assistant" || last.content.some((part) => part.type === "toolCall")
        || !["stop", "length"].includes(last.stopReason))) {
        throw new Error(`Runtime settled without a transport-complete deliverable candidate (last=${last.role === "assistant" ? last.stopReason : last.role})`);
      }
      const response = last?.content.filter((part) => part.type === "text").map((part) => part.text).join("").trim() || completedResponse;
      if (!response) throw new Error("Runtime settled without a non-empty deliverable candidate after bounded provider recovery");
      candidateResponse = response;
      candidate = this.recordCandidate(token, response);
      const modelOutputTruncated = last?.stopReason === "length";
      if (modelOutputTruncated) {
        throw new Error("Runtime settled with a token-truncated deliverable candidate (stopReason=length)");
      }
      const checkpointSeq = this.state.persistence.checkpoints.getCheckpoint(runId)?.lastEventSeq ?? current.lastEventSeq;
      const review = await this.dependencies.supervisor.reviewSettled(current, checkpointSeq, response, { modelOutputTruncated });
      const decision = review.decision;
      const reviewedRun = this.state.persistence.taskRuns.getRun(runId);
      if (!reviewedRun || reviewedRun.status !== "running" || reviewedRun.attempt !== decision.attempt) {
        this.dependencies.supervisor.markExecuted(decision.id, "superseded");
        return false;
      }
      if (decision.action === "complete_taskrun") {
        return this.settleCandidate(token, candidate, decision.id, decision.action, "completed", "");
      }
      const reason = review.gates.find((gate) => gate.gateType === "completion")?.failures.map((failure) => `${failure.key}: ${failure.reason}`).join("; ") || decision.rationale;
      return this.settleCandidate(token, candidate, decision.id, decision.action, "blocked", reason);
    } catch (error) {
      if (this.state.closing) return false;
      if (isAuthoritativeSettlementRejection(error)) {
        this.recoverInterruptedAttempt(token, error.message, error.supervisorDecisionId);
        return false;
      }
      if (continuationId && !this.state.persistence.continuations.ownsContinuationLease(continuationId, this.state.continuationOwner)) {
        this.dependencies.recovery.recoverContinuations();
        return false;
      }
      const current = this.state.persistence.taskRuns.getRun(runId);
      if (!current || current.status !== "running") return false;
      const message = error instanceof Error ? error.message : String(error);
      const checkpointSeq = this.state.persistence.checkpoints.getCheckpoint(runId)?.lastEventSeq ?? current.lastEventSeq;
      if (this.dependencies.supervisor.isReviewError(error)) {
        const decision = this.dependencies.supervisor.recordReviewFailure(current, checkpointSeq, message);
        return this.runAuthoritativeSettlement(token, () => this.settleCandidate(
          token,
          candidate,
          decision.id,
          decision.action,
          "blocked",
          "Supervisor review failed after bounded internal retries. The candidate result was preserved and the Agent was not rerun.",
        )) ?? false;
      }
      const recorded = this.runAuthoritativeSettlement(token, () => candidate ?? this.recordCandidate(token, candidateResponse));
      if (!recorded) return false;
      candidate = recorded;
      const decision = await this.dependencies.supervisor.reviewAttemptFailure(current, checkpointSeq, message, providerFailure);
      return this.runAuthoritativeSettlement(token, () => this.settleCandidate(token, candidate, decision.id, decision.action, "blocked", message)) ?? false;
    }
  }

  private runAuthoritativeSettlement<T>(token: AttemptExecutionToken, work: () => T): T | undefined {
    try {
      return work();
    } catch (settlementError) {
      if (isAuthoritativeSettlementRejection(settlementError)) {
        this.recoverInterruptedAttempt(token, settlementError.message, settlementError.supervisorDecisionId);
        return undefined;
      }
      throw settlementError;
    }
  }

  private recordCandidate(token: AttemptExecutionToken, response: string): CandidateResult {
    try {
      const current = this.state.persistence.taskRuns.getRun(token.runId);
      if (!current || current.attempt !== token.ordinal || current.status !== "running") {
        throw new Error(`TaskRun projection is stale for Attempt ${token.attemptId}`);
      }
      return this.state.persistence.attempts.recordCandidateResult({
        id: randomUUID(),
        attemptId: token.attemptId,
        expectedVersion: token.expectedVersion,
        leaseToken: token.leaseToken,
        fence: token.executionFence,
        response,
      });
    } catch (error) {
      throw {
        kind: authoritativeSettlementRejected,
        message: error instanceof Error ? error.message : String(error),
      } satisfies AuthoritativeSettlementRejection;
    }
  }

  private settleCandidate(
    token: AttemptExecutionToken, candidate: CandidateResult | undefined,
    supervisorDecisionId: string, action: string, status: "completed" | "blocked", reason: string,
  ): boolean {
    try {
      const current = this.state.persistence.taskRuns.getRun(token.runId);
      if (!current || current.attempt !== token.ordinal || current.status !== "running") {
        throw new Error(`TaskRun projection is stale for Attempt ${token.attemptId}`);
      }
      if (!candidate || candidate.attemptId !== token.attemptId) {
        throw new Error(`Candidate result is unavailable for Attempt ${token.attemptId}`);
      }
      this.state.persistence.attempts.settleAttempt({
        attemptId: token.attemptId,
        expectedVersion: candidate.attemptVersion,
        leaseToken: token.leaseToken,
        fence: token.executionFence,
        candidateResultId: candidate.id,
        supervisorDecisionId,
        status,
        reason,
      });
      for (const event of this.state.persistence.events.listEvents(token.runId, current.lastEventSeq)) {
        this.dependencies.eventHub.publish(event);
      }
      if (status === "blocked" && action === "pause_for_approval") {
        const approval = ensureSettlementApproval(this.state.persistence.approvals, current, supervisorDecisionId, reason);
        this.dependencies.eventHub.publish(this.state.persistence.events.appendEvent(token.runId, "supervisor.approval.requested", { approvalId: approval.id, decisionId: supervisorDecisionId, reason }));
      }
      return action === "start_continuation" || action === "wait_for_runtime";
    } catch (error) {
      throw {
        kind: authoritativeSettlementRejected,
        message: error instanceof Error ? error.message : String(error),
        supervisorDecisionId,
      } satisfies AuthoritativeSettlementRejection;
    }
  }

  public recoverInterruptedAttempt(token: AttemptExecutionToken, reason: string, supervisorDecisionId?: string): boolean {
    try {
      const recovery = this.state.persistence.attempts.recoverInterruptedAttempt({
        attemptId: token.attemptId,
        expectedVersion: token.expectedVersion,
        ownerId: token.ownerId,
        leaseToken: token.leaseToken,
        fence: token.executionFence,
        reason,
        supervisorDecisionId,
      });
      if (recovery.event) this.dependencies.eventHub.publish(recovery.event);
      return recovery.recovered;
    } catch {
      // A newer Attempt or execution fence owns the Run. Stale callbacks are zero-write.
      return false;
    }
  }

}
