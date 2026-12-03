import type { CoreApplicationPersistencePort } from "../application/ports/index.js";
import type { RunEvent, RunEventMap, RunEventType, TaskRun } from "@tagent/execution/domain";
import type {
  ArtifactSinkPort,
  AttemptExecutionToken,
  FencedRuntimeMutationContext,
  RuntimeCapabilityCatalog,
  RuntimeEventSink,
  RuntimeMessage,
  ToolCapabilityApplicationPort,
  WorkspaceEditPort,
} from "@tagent/execution/ports";
import type { AccessContext, MemoryFacade, MemoryKind } from "@tagent/memory";
import { effectiveTaskExecutionPolicy } from "@tagent/governance/domain";
import { composeWorkspaceTools } from "@tagent/workspace-local/tools";
import type { ToolProvider } from "@tagent/execution/composition";
import { createLocalSubprocessPort } from "@tagent/workspace-local/local-subprocess";

export type AdditionalToolProviderFactory = (
  capabilities: ToolCapabilityApplicationPort,
) => readonly ToolProvider[];

export interface RuntimeHostOptions {
  persistence: Pick<
    CoreApplicationPersistencePort,
    "attempts" | "runtime" | "runtimeMutations" | "taskRuns" | "workspaceGoals"
    | "approvals" | "transcript"
  >;
  token: AttemptExecutionToken;
  workspace: string;
  onActivity: () => void;
  onEvent: (event: RunEvent) => void;
  memory?: MemoryFacade;
  memoryScopeId: string;
  memorySubjectId: string;
  artifactSink?: ArtifactSinkPort;
  workspaceEdit?: WorkspaceEditPort;
  additionalToolProviders?: AdditionalToolProviderFactory;
  requestExternalActionApproval?: (
    toolCallId: string,
    toolName: string,
  ) => { approvalId: string; reason: string };
}

export interface RuntimeHost {
  capabilities: RuntimeCapabilityCatalog;
  eventSink: RuntimeEventSink;
  dispose(): Promise<void> | void;
}

export function createRuntimeHost(options: RuntimeHostOptions): RuntimeHost {
  const { persistence, token } = options;
  const atomicallySettledToolCalls = new Set<string>();
  const mutationContext: Readonly<FencedRuntimeMutationContext> = Object.freeze({
    attemptId: token.attemptId,
    expectedVersion: token.expectedVersion,
    leaseToken: token.leaseToken,
    fence: token.executionFence,
  });
  const currentAttempt = () => {
    const attempt = persistence.attempts.getAttempt(token.attemptId);
    if (!attempt || attempt.runId !== token.runId || attempt.ordinal !== token.ordinal
      || attempt.version !== token.expectedVersion || !attempt.active || attempt.status !== "running") {
      return undefined;
    }
    return attempt;
  };
  const currentRun = (): TaskRun | undefined => {
    if (!currentAttempt()) return undefined;
    const run = persistence.taskRuns.getRun(token.runId);
    return run?.attempt === token.ordinal ? run : undefined;
  };
  const currentRunExecutionState = () => {
    if (!currentAttempt()) return undefined;
    const state = persistence.taskRuns.getRunExecutionState?.(token.runId);
    if (state) return state.attempt === token.ordinal ? state : undefined;
    const run = persistence.taskRuns.getRun(token.runId);
    return run?.attempt === token.ordinal ? {
      id: run.id, status: run.status, phase: run.phase, attempt: run.attempt,
      lastEventSeq: run.lastEventSeq,
      counts: { plan: run.plan.length, checks: run.checks.length, artifacts: run.artifacts.length },
    } : undefined;
  };
  const waitingRun = (): TaskRun | undefined => {
    const attempt = persistence.attempts.getAttempt(token.attemptId);
    if (!attempt || attempt.runId !== token.runId || attempt.ordinal !== token.ordinal
      || attempt.version !== token.expectedVersion + 1 || attempt.active || attempt.status !== "waiting_input") {
      return undefined;
    }
    const run = persistence.taskRuns.getRun(token.runId);
    return run?.attempt === token.ordinal && run.status === "waiting_input" ? run : undefined;
  };
  const publish = <TType extends RunEventType>(type: TType, data: RunEventMap[TType]): RunEvent<TType> | undefined => {
    if (!currentAttempt()) return undefined;
    const event = persistence.runtimeMutations.appendEvent(mutationContext, type, data);
    options.onEvent(event);
    return event as RunEvent<TType>;
  };
  const memorySessionId = currentRun()?.sessionId;
  const memoryAccess: AccessContext = {
    subjectId: options.memorySubjectId,
    scopes: [
      ...(options.memorySubjectId === `session:${memorySessionId}` ? [] : [{ type: "user" as const, id: options.memorySubjectId }]),
      { type: "workspace", id: options.memoryScopeId },
      ...(memorySessionId ? [{ type: "session" as const, id: memorySessionId }] : []),
    ],
    purpose: "agent_recall",
  };
  const toolCapabilities: ToolCapabilityApplicationPort = {
    runId: token.runId,
    artifactSink: options.artifactSink,
    workspaceEdit: options.workspaceEdit,
    getRun: currentRun,
    getRunExecutionState: currentRunExecutionState,
    isCurrentAttempt: () => Boolean(currentAttempt()),
    authorizeWorkspaceMutation: () => persistence.workspaceGoals.authorizeRunMutation(token.runId),
    inspectExternalActionAuthorization: (requireExplicit = false) => requireExplicit
      || effectiveTaskExecutionPolicy(currentRun()?.contract ?? null).mode === "external_action"
      ? persistence.approvals.inspectExternalActionAuthorization(token.runId, token.ordinal)
      : { allowed: true, reason: "TaskRun does not require external-action approval" },
    activateExternalActionAuthorization: (toolCallId, toolName, argsHash, requireExplicit = false) => requireExplicit
      || effectiveTaskExecutionPolicy(currentRun()?.contract ?? null).mode === "external_action"
      ? persistence.approvals.activateExternalActionAuthorization(token.runId, token.ordinal, {
        operationId: `external-action-attempt:${token.runId}:${token.ordinal}`,
        toolCallId,
        toolName,
        argsHash,
      })
      : { allowed: true, reason: "TaskRun does not require external-action approval" },
    requestExternalActionApproval: options.requestExternalActionApproval,
    advanceRunPhase: (phase) => persistence.runtimeMutations.advanceRunPhase(mutationContext, phase),
    setRunPhase: (phase) => persistence.runtimeMutations.setRunPhase(mutationContext, phase),
    claimOperation: (id, operationType, payload) => persistence.runtimeMutations.claimOperation(mutationContext, id, operationType, payload),
    updateOperation: (id, update) => persistence.runtimeMutations.updateOperation(mutationContext, id, update),
    listOperations: (query) => persistence.runtime.listOperations(token.runId, query),
    upsertPlanItem: (item) => persistence.runtimeMutations.upsertPlanItem(mutationContext, item),
    markChecksStale: () => persistence.runtimeMutations.markChecksStale(mutationContext),
    upsertCheck: (check) => persistence.runtimeMutations.upsertCheck(mutationContext, check),
    applyTaskRunBatch: (mutations) => persistence.runtimeMutations.applyTaskRunBatch(mutationContext, mutations),
    addArtifact: (artifact) => persistence.runtimeMutations.addArtifact(mutationContext, artifact),
    requestUserInput: (toolCallId, prompt, fields) => {
      const { request, event, toolAttemptCompleted } = persistence.runtimeMutations.requestUserInput(
        mutationContext,
        prompt,
        fields,
        toolCallId,
      );
      if (toolAttemptCompleted) atomicallySettledToolCalls.add(toolCallId);
      options.onEvent(event);
      return request;
    },
    recordToolAttempt: (toolCallId, toolName, args) => persistence.runtimeMutations.recordToolAttempt(
      mutationContext, toolCallId, toolName, args,
    ),
    completeToolAttempt: (toolCallId, success, error) => persistence.runtimeMutations.completeToolAttempt(
      mutationContext, toolCallId, success, error,
    ),
    consumeAtomicallySettledToolCall: (toolCallId) => atomicallySettledToolCalls.delete(toolCallId),
    publish,
    history: {
      search: async (query, searchOptions, signal) => {
        signal.throwIfAborted();
        const currentSeq = persistence.transcript.getLastTranscriptSeq(token.runId);
        const beforeSeq = searchOptions.beforeSeq === undefined ? currentSeq : Math.min(currentSeq, searchOptions.beforeSeq);
        const options = {
          beforeSeq,
          limit: 8,
          snippetChars: 320,
          attempt: searchOptions.attempt,
          role: searchOptions.role,
          kind: searchOptions.kind,
          createdAfter: searchOptions.createdAfter,
          createdBefore: searchOptions.createdBefore,
        };
        const result = searchOptions.mode === "terms"
          ? persistence.transcript.searchTranscriptTerms(token.runId, query, options)
          : persistence.transcript.searchTranscriptLiteral(token.runId, query, options);
        signal.throwIfAborted();
        return { ...result, beforeSeq, nextBeforeSeq: result.truncated ? result.matches.at(-1)?.seq ?? null : null };
      },
      get: async (seq, signal) => {
        signal.throwIfAborted();
        const currentSeq = persistence.transcript.getLastTranscriptSeq(token.runId);
        if (seq >= currentSeq) return undefined;
        const entry = persistence.transcript.listTranscriptEntries(token.runId, { after: seq - 1, limit: 1 })[0];
        signal.throwIfAborted();
        return entry?.seq === seq ? entry : undefined;
      },
    },
    memory: options.memory ? {
      search: async (query, kinds, maxResults, signal) => {
        signal.throwIfAborted();
        const result = await options.memory!.recall({
          access: memoryAccess,
          cue: query,
          kinds: kinds as MemoryKind[] | undefined,
          maxCards: maxResults ?? 8,
          maxColdTopics: 0,
          signal,
        });
        signal.throwIfAborted();
        return { cards: result.cards, topicIds: result.trace.topicIds, trace: result.trace };
      },
      getTopic: async (topicId, signal) => {
        signal.throwIfAborted();
        const topic = await options.memory!.getColdTopic(memoryAccess, topicId);
        signal.throwIfAborted();
        return topic ? {
          body: topic.body,
          revision: topic.revision.revision,
          checksum: topic.revision.checksum,
        } : undefined;
      },
      getRecord: async (id, signal) => {
        signal.throwIfAborted();
        const record = await options.memory!.getRecord(memoryAccess, id);
        signal.throwIfAborted();
        return record;
      },
      forget: async (input, signal) => {
        signal.throwIfAborted();
        const result = await options.memory!.forget({
          access: { ...memoryAccess, purpose: "memory_admin" },
          scope: { type: "workspace", id: options.memoryScopeId },
          ...input,
        });
        signal.throwIfAborted();
        return result;
      },
    } : undefined,
  };
  const subprocess = createLocalSubprocessPort();
  const toolComposition = composeWorkspaceTools(
    toolCapabilities,
    options.workspace,
    subprocess,
    options.additionalToolProviders?.(toolCapabilities),
  );
  const eventSink: RuntimeEventSink = {
    activity: options.onActivity,
    publish,
    appendTranscript: (message: RuntimeMessage) => currentAttempt()
      ? persistence.runtimeMutations.appendTranscript(mutationContext, message)
      : undefined,
    recordUsage: (model, usage) => {
      if (currentAttempt()) persistence.runtimeMutations.recordModelUsage(mutationContext, model, { ...usage, cost: usage.cost.total });
    },
    isRunning: () => Boolean(currentAttempt()),
    isWaitingForInput: () => Boolean(waitingRun()),
    beforeToolCall: ({ toolCallId, toolName, args }) => toolComposition.pipeline.beforeToolCall(toolCallId, toolName, args),
    afterToolCall: ({ toolCallId, success, error }) => toolComposition.pipeline.afterToolCall(toolCallId, success, error),
  };
  return {
    capabilities: toolComposition.catalog,
    eventSink,
    dispose: () => subprocess.dispose?.(),
  };
}
