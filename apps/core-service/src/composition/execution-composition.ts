import { createInProcessRuntime } from "@tagent/runtime-pi/factory";
import { completeText } from "@tagent/runtime-pi";
import { TaskRunSupervisor } from "./supervisor.js";
import {
  OpenAiSupervisorReviewer,
  SupervisorReviewError,
  TestSupervisorReviewer,
} from "./supervisor-reviewer.js";
import {
  SessionInputRouter,
  type SessionInputModelPort,
} from "@tagent/admission/composition";
import { AdmissionCoordinator } from "@tagent/admission";
import {
  AttemptExecutor,
  AttemptSettlementService,
  ContinuationScheduler,
  ControlInboxDispatcher,
  ExecutionCoordinator,
  ExecutionLifecycleService,
  ExecutionState,
  RecoveryCoordinator,
  RunContextService,
  RunEventHub,
  RuntimeRegistry,
  createOneShotPort,
  type AttemptLauncherPort,
  type AttemptSettlementPort,
  type ContinuationControlPort,
  type ExecutionCoordinatorStartupOptions,
  type ExecutionRuntimeDefaults,
  type RecoveryControlPort,
  type RunContextPort,
  type SupervisorPort,
} from "@tagent/execution/composition";
import type { AttemptRuntimeFactory, CredentialResolverPort, CredentialReference, RuntimeModelSpec } from "@tagent/execution/ports";
import { createRuntimeHost, type AdditionalToolProviderFactory } from "./runtime-host-adapter.js";
import { createProjectContextSource } from "@tagent/workspace-local/project-context";
import { createWorkspaceArtifactSink } from "@tagent/workspace-local/artifact-file-sink";
import { createWorkspaceEditPort } from "@tagent/workspace-local/snapshot-edit";
import type { CoreApplicationPersistencePort } from "../application/ports/index.js";
import type { MemoryFacade } from "@tagent/memory";
import type { SupervisorReviewer } from "./supervisor-reviewer.js";
import { createExecutionCollaborationAdapters, resolveMemorySubjectId } from "./execution-collaboration-adapters.js";
import {
  createCoreApplicationCoordinator,
  type CoreApplicationCoordinator,
} from "../application/core-application-coordinator.js";
import { CoreWorkspaceGoalApplication, type WorkspaceGoalRoadmapGenerator } from "../application/workspace-goal-application.js";
import { OpenAiWorkspaceGoalRoadmapGenerator } from "./workspace-goal-roadmap-generator.js";
import { CoreSkillApplication } from "../application/skill-application.js";
import { CoreRunGovernanceApplication } from "../application/run-governance-application.js";
import { CoreExternalActionApprovalApplication } from "../application/external-action-approval-application.js";
import { CoreRunFinalizationApplication } from "../application/run-finalization-application.js";

export type CoreRuntimeDefaults = ExecutionRuntimeDefaults & {
  routerModel?: RuntimeModelSpec;
  routerTimeoutMs?: number;
  supervisorModel?: RuntimeModelSpec;
  supervisorTimeoutMs?: number;
  supervisorReviewer?: SupervisorReviewer;
  workspaceGoalRoadmapGenerator?: WorkspaceGoalRoadmapGenerator;
};

export interface ExecutionCompositionOptions {
  persistence: CoreApplicationPersistencePort;
  workspace: string;
  runtimeFactory?: AttemptRuntimeFactory;
  runtimeDefaults?: CoreRuntimeDefaults;
  memory?: MemoryFacade;
  memoryScopeId?: string;
  projectRuleFiles?: string[];
  toolArtifactMaxBytes?: number;
  startupOptions?: ExecutionCoordinatorStartupOptions;
  additionalToolProviders?: AdditionalToolProviderFactory;
}

type CredentialBinding = { reference: CredentialReference; resolver: CredentialResolverPort };

function toModelUsage(usage: import("@tagent/execution/ports").RuntimeUsage) {
  return { ...usage, cost: usage.cost.total };
}

function createSessionInputModelPort(model: RuntimeModelSpec, credential: CredentialBinding, timeoutMs: number, signal: AbortSignal): SessionInputModelPort {
  return { contextWindow: model.contextWindow, maxOutputTokens: model.maxTokens, request: async ({ prompt }) => {
    const result = await completeText({ model, credential, prompt, timeoutMs, signal, jsonObject: true });
    return {
      value: result.text,
      usage: result.usage.totalTokens ? [{ model: model.id, ...toModelUsage(result.usage) }] : [],
      ...(result.failure ? { error: result.failure.message } : {}),
    };
  } };
}

export function composeExecutionApplication(options: ExecutionCompositionOptions): CoreApplicationCoordinator {
  const modelCalls = new AbortController();
  const runtimeFactory = options.runtimeFactory ?? createInProcessRuntime;
  const runtimeDefaults = options.runtimeDefaults ?? {};
  const routerModel = runtimeDefaults.routerModel ?? runtimeDefaults.model as RuntimeModelSpec | undefined;
  const supervisorModel = runtimeDefaults.supervisorModel ?? runtimeDefaults.model as RuntimeModelSpec | undefined;
  if ((runtimeDefaults.routerModel || runtimeDefaults.credential) && routerModel && routerModel.api !== "openai-completions") {
    throw new Error("Router supports only openai-completions; configure TAGENT_ROUTER_API=openai-completions and an explicit TAGENT_ROUTER_API_BASE");
  }
  if ((runtimeDefaults.supervisorModel || (!runtimeDefaults.supervisorReviewer && runtimeDefaults.credential))
    && supervisorModel && supervisorModel.api !== "openai-completions") {
    throw new Error("Supervisor supports only openai-completions; configure TAGENT_SUPERVISOR_API=openai-completions and an explicit TAGENT_SUPERVISOR_API_BASE");
  }
  const supervisorFallbackModel = runtimeDefaults.supervisorModel && runtimeDefaults.model?.api === "openai-completions"
    ? runtimeDefaults.model as RuntimeModelSpec
    : undefined;
  const reviewer = runtimeDefaults.supervisorReviewer ?? (supervisorModel && runtimeDefaults.credential
    ? new OpenAiSupervisorReviewer({
        signal: modelCalls.signal,
        model: supervisorModel,
        fallbackModel: supervisorFallbackModel,
        credential: runtimeDefaults.credential,
        timeoutMs: runtimeDefaults.supervisorTimeoutMs ?? runtimeDefaults.providerTimeoutMs,
        onUsage: (runId, model, usage) => options.persistence.taskRuns.recordModelUsage(runId, "supervisor", model, toModelUsage(usage)),
      })
    : process.env.VITEST ? new TestSupervisorReviewer() : undefined);
  if (!reviewer) throw new Error("LLM Supervisor reviewer requires a configured model and API key");
  const supervisor = new TaskRunSupervisor(options.persistence.supervisor, reviewer);
  const supervisorPort: SupervisorPort = {
    reviewCheckpoint: (...args) => supervisor.reviewCheckpoint(...args),
    reviewSettled: (...args) => supervisor.reviewSettled(...args),
    reviewAttemptFailure: (...args) => supervisor.reviewAttemptFailure(...args),
    recordReviewFailure: (...args) => supervisor.recordReviewFailure(...args),
    markExecuted: (...args) => supervisor.markExecuted(...args),
    isReviewError: (error) => error instanceof SupervisorReviewError,
  };
  const routerTimeoutMs = runtimeDefaults.routerTimeoutMs ?? 5_000;
  const sessionRouter = new SessionInputRouter({
    model: routerModel && runtimeDefaults.credential
      ? createSessionInputModelPort(routerModel, runtimeDefaults.credential, routerTimeoutMs, modelCalls.signal)
      : undefined,
  });
  const projectContextSource = createProjectContextSource(options.workspace, options.projectRuleFiles);
  const artifactSink = createWorkspaceArtifactSink(options.workspace, options.toolArtifactMaxBytes);
  const workspaceEdit = createWorkspaceEditPort(options.workspace);
  const state = new ExecutionState({
    persistence: options.persistence,
    workspace: options.workspace,
    runtimeFactory,
    runtimeDefaults,
  });

  const attemptLauncherRef = createOneShotPort<AttemptLauncherPort>("AttemptLauncherPort");
  const settlementRef = createOneShotPort<AttemptSettlementPort>("AttemptSettlementPort");
  const continuationRef = createOneShotPort<ContinuationControlPort>("ContinuationControlPort");
  const recoveryRef = createOneShotPort<RecoveryControlPort>("RecoveryControlPort");
  const contextRef = createOneShotPort<RunContextPort>("RunContextPort");
  const finalization = new CoreRunFinalizationApplication({
    submissions: options.persistence.submissions,
    taskRuns: options.persistence.taskRuns,
    workspaceGoals: options.persistence.workspaceGoals,
  });

  const eventHub = new RunEventHub(state);
  const externalActionApprovals = new CoreExternalActionApprovalApplication({
    mutations: options.persistence.mutations,
    approvals: options.persistence.approvals,
    attempts: options.persistence.attempts,
    events: options.persistence.events,
    taskRuns: options.persistence.taskRuns,
    taskRunTransitions: options.persistence.taskRunTransitions,
    workspaceGoals: options.persistence.workspaceGoals,
  }, { supervisor, eventHub });
  const collaborators = createExecutionCollaborationAdapters({
    persistence: options.persistence,
    memory: options.memory,
    memoryScopeId: options.memoryScopeId ?? "default",
    publish: (runId, type, data) => eventHub.publish(options.persistence.events.appendEvent(runId, type, data)),
  });
  const runtimeRegistry = new RuntimeRegistry(state, { eventHub });
  const controlInbox = new ControlInboxDispatcher(state, { eventHub });
  const recovery = new RecoveryCoordinator(state, {
    continuation: continuationRef.port,
    eventHub,
  });
  recoveryRef.bind(recovery);
  const settlement = new AttemptSettlementService(state, {
    eventHub,
    recovery: recoveryRef.port,
    supervisor: supervisorPort,
  });
  settlementRef.bind(settlement);
  const contextService = new RunContextService(state, {
    attemptExecutor: attemptLauncherRef.port,
    contextEnrichment: collaborators.contextEnrichment,
    continuation: continuationRef.port,
    externalActionApproval: {
      requestForResume: (input) => externalActionApprovals.requestForResume(input),
      requestAfterUserInput: (input) => externalActionApprovals.requestAfterUserInput(input),
    },
    eventHub,
    recovery: recoveryRef.port,
    runtimeRegistry,
    projectContextSource,
  });
  contextRef.bind(contextService);
  const attemptExecutor = new AttemptExecutor(state, {
    contextService: contextRef.port,
    continuation: continuationRef.port,
    controlInbox,
    eventHub,
    postAttempt: finalization,
    requestEnvelopes: options.persistence.requestEnvelopes,
    recovery: recoveryRef.port,
    runtimeHost: {
      create: (input) => {
        const run = options.persistence.taskRuns.getRun(input.token.runId);
        return createRuntimeHost({
          persistence: options.persistence,
          workspace: state.workspace,
          memory: options.memory,
          memoryScopeId: options.memoryScopeId ?? "default",
          artifactSink,
          workspaceEdit,
          additionalToolProviders: options.additionalToolProviders,
          requestExternalActionApproval: (toolCallId, toolName) => externalActionApprovals.requestForTool({
            runId: input.token.runId,
            attemptId: input.token.attemptId,
            attempt: input.token.ordinal,
            expectedVersion: input.token.expectedVersion,
            toolCallId,
            toolName,
          }),
          ...input,
          memorySubjectId: run
            ? resolveMemorySubjectId(options.persistence, run.sessionId)
            : input.memorySubjectId,
        });
      },
    },
    runtimeRegistry,
    settlement: settlementRef.port,
    supervisor: supervisorPort,
  });
  attemptLauncherRef.bind(attemptExecutor);
  const continuation = new ContinuationScheduler(state, {
    attemptExecutor: attemptLauncherRef.port,
    contextService: contextRef.port,
    eventHub,
    recovery: recoveryRef.port,
    runtimeRegistry,
    settlement: settlementRef.port,
    userMessageObserver: collaborators.userMessageObserver,
  });
  continuationRef.bind(continuation);
  const admission = new AdmissionCoordinator({
    get closing() { return state.closing; },
    persistence: options.persistence,
    recalledMemory: state.recalledMemory,
    preparationTasks: state.preparationTasks,
    runtimes: state.runtimes,
  }, {
    attemptExecutor: attemptLauncherRef.port,
    router: sessionRouter,
    contextService: contextRef.port,
    continuation: continuationRef.port,
    controlInbox,
    eventHub,
    settlement: settlementRef.port,
    supervisor,
    externalActionApprovals,
    workspaceGoalRunReconciled: (runId) => finalization.workspaceGoalRunReconciled(runId),
  });
  const roadmapGenerator = runtimeDefaults.workspaceGoalRoadmapGenerator
    ?? (routerModel && runtimeDefaults.credential ? new OpenAiWorkspaceGoalRoadmapGenerator({ signal: modelCalls.signal, model: routerModel, credential: runtimeDefaults.credential, timeoutMs: routerTimeoutMs }) : undefined);
  const workspaceGoals = new CoreWorkspaceGoalApplication(options.persistence.workspaceGoals, admission, roadmapGenerator, options.persistence.sessions, options.persistence.workspaceGoalOperations);
  finalization.bind({
    dispatchSessionInbox: (sessionId) => admission.dispatchSessionInbox(sessionId),
    recordWorkspaceGoalRunOutcome: (runId, finalizeOptions) => workspaceGoals.recordWorkspaceGoalRunOutcome(runId, finalizeOptions),
  });
  const skills = new CoreSkillApplication(options.persistence.skills, options.persistence.sessions, options.workspace);
  const governance = new CoreRunGovernanceApplication({
    mutations: options.persistence.mutations,
    taskRuns: options.persistence.taskRuns,
    attempts: options.persistence.attempts,
    uncertainties: options.persistence.uncertainties,
    supervisor: options.persistence.supervisor,
  }, {
    eventHub,
    supervisor,
    taskFinalized: (runId) => finalization.taskFinalized(runId),
  });
  const lifecycle = new ExecutionLifecycleService(state, collaborators.backgroundWork);

  for (const port of [attemptLauncherRef, settlementRef, continuationRef, recoveryRef, contextRef]) {
    port.assertBound();
  }
  finalization.assertBound();
  const execution = new ExecutionCoordinator(Object.freeze({
    attemptExecutor,
    settlement,
    continuation,
    controlInbox,
    lifecycle,
    recovery,
    contextService,
    eventHub,
    runtimeRegistry,
  }));
  const coordinator = createCoreApplicationCoordinator(Object.freeze({
    admission,
    execution,
    workspaceGoals,
    skills,
    governance,
  }), () => modelCalls.abort(new Error("Core application is shutting down")));
  if ((options.startupOptions?.startupMode ?? "automatic") === "automatic") {
    coordinator.initialize();
    coordinator.startBackgroundWork();
  }
  return coordinator;
}
