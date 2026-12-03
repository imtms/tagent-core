import type { RuntimeMessage } from "./attempt-runtime.js";
import type {
  RunCheckpoint,
  RunEvent,
  RunPhase,
  UserInputField,
  UserInputRequest,
} from "../domain/task-run.js";
import type {
  Attempt,
  CandidateResult,
  ExecutionLease,
  TerminalAttemptStatus,
} from "../domain/index.js";
import type { Artifact, PlanItem, RunCheck } from "@tagent/governance/domain";
import type { OperationRecord, OperationUpdate } from "@tagent/governance/ports";

export type ToolAttemptStatus = "running" | "succeeded" | "failed" | "outcome_unknown";

export interface AttemptRepository {
  getAttempt(attemptId: string): Attempt | undefined;
  getAttemptForRun(runId: string, ordinal: number): Attempt | undefined;
  getActiveAttempt(runId: string): Attempt | undefined;
  listAttempts(runId: string): Attempt[];
  getCandidateForAttempt(attemptId: string): CandidateResult | undefined;
  acquireExecutionLease(input: {
    attemptId: string;
    expectedVersion: number;
    ownerId: string;
    leaseMs: number;
    timestamp?: number;
  }): ExecutionLease;
  renewExecutionLease(input: {
    attemptId: string;
    ownerId: string;
    leaseToken: string;
    fence: number;
    leaseMs: number;
    timestamp?: number;
  }): ExecutionLease;
  releaseExecutionLease(input: {
    attemptId: string;
    ownerId: string;
    leaseToken: string;
    fence: number;
    timestamp?: number;
  }): boolean;
  recordCandidateResult(input: {
    id: string;
    attemptId: string;
    expectedVersion: number;
    leaseToken: string;
    fence: number;
    response: string;
    timestamp?: number;
  }): CandidateResult;
  settleAttempt(input: {
    attemptId: string;
    expectedVersion: number;
    leaseToken: string;
    fence: number;
    candidateResultId: string;
    supervisorDecisionId: string;
    status: TerminalAttemptStatus;
    reason: string;
    timestamp?: number;
  }): Attempt;
  reAdjudicateBlockedCandidate(input: {
    attemptId: string;
    expectedVersion: number;
    candidateResultId: string;
    candidateResponseHash: string;
    previousSupervisorDecisionId: string;
    supervisorDecisionId: string;
    gateEvaluationIds: string[];
    acceptedUncertaintyIds: string[];
    reason: string;
    timestamp?: number;
  }): { attempt: Attempt; event: RunEvent };
  settleRetriedSupervisorReview(input: {
    attemptId: string;
    expectedVersion: number;
    candidateResultId: string;
    candidateResponseHash: string;
    previousSupervisorDecisionId: string;
    supervisorDecisionId: string;
    gateEvaluationIds: string[];
    status: "completed" | "blocked";
    reason: string;
    actorId: string;
    commandReason: string;
    timestamp?: number;
  }): { attempt: Attempt; event: RunEvent };
  recoverInterruptedAttempt(input: {
    attemptId: string;
    expectedVersion: number;
    ownerId: string;
    leaseToken: string;
    fence: number;
    reason: string;
    supervisorDecisionId?: string;
    timestamp?: number;
  }): { attempt: Attempt; event?: RunEvent; recovered: boolean };
  cancelAttempt(input: {
    attemptId: string;
    reason: string;
    timestamp?: number;
  }): { attempt: Attempt; event?: RunEvent; cancelled: boolean };
}

export interface FencedRuntimeMutationContext {
  attemptId: string;
  expectedVersion: number;
  leaseToken: string;
  fence: number;
  timestamp?: number;
}

export type TaskRunStateMutation =
  | { action: "phase"; phase: "discover" | "plan" | "implement" | "verify" | "review" }
  | { action: "plan"; item: Omit<PlanItem, "runId"> }
  | { action: "check"; check: RunCheck }
  | { action: "mark_checks_stale" }
  | { action: "artifact"; artifact: Omit<Artifact, "runId" | "createdAt"> };

/** Runtime-originated writes that validate the execution fence in the same SQLite transaction as the mutation. */
export interface FencedRuntimeMutationPort {
  appendEvent<TType extends import("../domain/task-run.js").RunEventType>(context: FencedRuntimeMutationContext, type: TType, data: import("../domain/task-run.js").RunEventMap[TType]): RunEvent<TType>;
  appendTranscript(context: FencedRuntimeMutationContext, message: RuntimeMessage): number;
  recordModelUsage(context: FencedRuntimeMutationContext, model: string, usage: import("./task-run-repository.js").ModelUsage): void;
  setRunPhase(context: FencedRuntimeMutationContext, phase: RunPhase): boolean;
  advanceRunPhase(
    context: FencedRuntimeMutationContext,
    phase: Exclude<RunPhase, "done" | "blocked" | "waiting_input">,
  ): boolean;
  requestUserInput(
    context: FencedRuntimeMutationContext,
    prompt: string,
    fields: UserInputField[],
    toolCallId: string,
  ): { request: UserInputRequest; event: RunEvent; toolAttemptCompleted: true };
  upsertCheckpoint(
    context: FencedRuntimeMutationContext,
    checkpoint: Omit<RunCheckpoint, "runId" | "attempt" | "updatedAt"> & { updatedAt?: number },
  ): RunCheckpoint;
  claimOperation(
    context: FencedRuntimeMutationContext,
    id: string,
    operationType: string,
    payload: unknown,
  ): OperationRecord & { claimed: boolean };
  updateOperation(context: FencedRuntimeMutationContext, id: string, update: OperationUpdate): OperationRecord;
  recordToolAttempt(
    context: FencedRuntimeMutationContext,
    toolCallId: string,
    toolName: string,
    args: unknown,
  ): {
    argsHash: string;
    created: boolean;
    status: ToolAttemptStatus;
    guard: { blocked: boolean; reason: string };
  };
  completeToolAttempt(
    context: FencedRuntimeMutationContext,
    toolCallId: string,
    success: boolean,
    error?: string,
  ): boolean;
  completeControlDelivery(
    context: FencedRuntimeMutationContext,
    itemId: string,
    status: "delivered" | "rejected",
    error?: string,
  ): { completed: true; event: RunEvent };
  completeSupervisorDecision(
    context: FencedRuntimeMutationContext,
    decisionId: string,
    status: "executed" | "failed",
    error: string,
    data: Record<string, unknown>,
  ): { completed: true; event: RunEvent };
  upsertPlanItem(context: FencedRuntimeMutationContext, item: Omit<PlanItem, "runId">): void;
  markChecksStale(context: FencedRuntimeMutationContext): number;
  upsertCheck(context: FencedRuntimeMutationContext, check: RunCheck): void;
  applyTaskRunBatch(context: FencedRuntimeMutationContext, mutations: TaskRunStateMutation[]): void;
  addArtifact(
    context: FencedRuntimeMutationContext,
    artifact: Omit<Artifact, "runId" | "createdAt">,
  ): Artifact;
}
