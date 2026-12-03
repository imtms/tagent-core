import { testModel, modelResponse } from "./support/model-response.js";
import { describe, expect, it, vi } from "vitest";
import { mkdtempSync, symlinkSync, unlinkSync } from "node:fs";
import type { RuntimeMessage, RuntimeTool } from "@tagent/execution/ports";
import { createCoreApplication } from "@tagent/core-service/application";
import { loadConfig } from "@tagent/core-service/config";
import { Store } from "@tagent/persistence-sqlite/store";
import type { RunEventMap, RunEventType } from "@tagent/execution/domain";
import { ExecutionState, RunEventHub, RuntimeRegistry, type ToolProvider } from "@tagent/execution/composition";
import { createEnvironmentCredentialResolver, credentialReference } from "@tagent/execution/ports";
import { TaskRunSupervisor, SupervisorReviewError, TestSupervisorReviewer, passingTestAudit, type SupervisorAudit, type SupervisorReviewer } from "@tagent/core-service/composition";
import type {
  AttemptRuntimeFactory as RuntimeFactory,
  AttemptRuntimePort as AgentRuntime,
} from "@tagent/execution/ports";
import type { MemoryFacade } from "@tagent/memory";
import { corePersistence, transitionTaskRun } from "./support/test-persistence.js";
import { upsertTrustedCheck } from "./support/trusted-evidence.js";
import { blockCandidateForUncertainty } from "./support/blocked-candidate.js";

function assistantMessage(text: string, stopReason: "stop" | "length" = "stop"): RuntimeMessage {
  return { role: "assistant", content: [{ type: "text", text }], api: "openai-completions", provider: "test", model: "test", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason, timestamp: Date.now() };
}

function continuationAudit(reason = "More work is required."): SupervisorAudit {
  const failure = { kind: "contract", key: "completion", reason, disposition: "auto_fixable" as const };
  const failed = { passed: false, failures: [failure], summary: reason };
  const passed = { passed: true, failures: [], summary: "Passed." };
  return { action: "start_continuation", reasonCode: "auto_fixable_gate_failures", rationale: reason, confidence: 1, gates: { progress: passed, evidence: passed, contract: failed, completion: failed, continuation: passed } };
}
function transportUnavailableAudit(criteria: string[] = []): SupervisorAudit {
  const failure = {
    kind: "supervisor", key: "semantic_review_unavailable",
    reason: "Semantic Supervisor transport is unavailable.", disposition: "external_dependency" as const,
  };
  const passed = { passed: true, failures: [], summary: "Deterministic prerequisites passed." };
  const blocked = { passed: false, failures: [failure], summary: failure.reason };
  return {
    action: "block_taskrun",
    reasonCode: "supervisor_transport_unavailable",
    rationale: "The Candidate is preserved while review transport is unavailable.",
    confidence: 1,
    evaluator: "system",
    evaluatorModel: "deterministic-transport-recovery-v1",
    gates: {
      progress: passed,
      evidence: blocked,
      contract: {
        ...blocked,
        criterionCoverage: criteria.map((criterion) => ({
          criterion, status: "blocked" as const, evidenceRefs: [], reason: failure.reason,
        })),
      },
      completion: blocked,
      continuation: blocked,
    },
  };
}
function reviewer(...audits: SupervisorAudit[]) { return new TestSupervisorReviewer(audits); }

class CheckpointRuntime implements AgentRuntime {
  private resolvePrompt?: () => void;
  constructor(private readonly options: Parameters<RuntimeFactory>[0]) {}
  prompt() { return new Promise<void>((resolve) => { this.resolvePrompt = resolve; }); }
  async steer() { return "accepted" as const; }
  abort() { this.resolvePrompt?.(); }
  async dispose() { await this.abort(); }
  getMessages(): RuntimeMessage[] { return []; }
  getError() { return undefined; }
  emit<TType extends RunEventType>(type: TType, data: RunEventMap[TType]) {
    this.options.eventSink.publish(type, data);
  }
}

class ControlledRuntime implements AgentRuntime {
  private resolvePrompt?: () => void;
  private rejectPrompt?: (error: Error) => void;
  constructor(private readonly messages: RuntimeMessage[]) {}
  prompt() { return new Promise<void>((resolve, reject) => { this.resolvePrompt = resolve; this.rejectPrompt = reject; }); }
  async steer() { return "accepted" as const; }
  abort() { this.resolvePrompt?.(); }
  async dispose() { await this.abort(); }
  resolve() { this.resolvePrompt?.(); }
  reject(error: Error) { this.rejectPrompt?.(error); }
  getMessages() { return this.messages; }
  getError(): string | undefined { return undefined; }
}

class FakeRuntime implements AgentRuntime {
  aborted = false;
  steered: string[] = [];
  prompts: string[] = [];
  constructor(private readonly messages: RuntimeMessage[]) {}
  async prompt(query: string) { this.prompts.push(query); }
  async steer(instruction: string) { this.steered.push(instruction); return "accepted" as const; }
  abort() { this.aborted = true; }
  async dispose() { await this.abort(); }
  getMessages() { return this.messages; }
  getError(): string | undefined { return undefined; }
}

class CooldownRuntime extends FakeRuntime {
  override getError() { return "Provider cooldown exceeds the remaining Attempt budget"; }
  getProviderFailure() { return { kind: "model_cooldown", retryable: true, retryAfterMs: 60_000 }; }
}

class RejectingDisposeRuntime extends FakeRuntime {
  override async dispose() { throw new Error("runtime disposer failed"); }
}

class InboxRuntime implements AgentRuntime {
  private resolvePrompt?: () => void;
  delivered: Array<{ kind: string; content: string }> = [];
  prompt() { return new Promise<void>((resolve) => { this.resolvePrompt = resolve; }); }
  async steer(content: string) { this.delivered.push({ kind: "steer", content }); return "accepted" as const; }
  async followUp(content: string) { this.delivered.push({ kind: "follow_up", content }); return "accepted" as const; }
  abort() { this.resolvePrompt?.(); }
  async dispose() { await this.abort(); }
  getMessages() { return []; }
  getError() { return undefined; }
}

class BlockingControlRuntime implements AgentRuntime {
  private resolvePrompt?: () => void;
  private resolveSteer?: (result: "accepted") => void;
  steerStarted = false;
  prompt() { return new Promise<void>((resolve) => { this.resolvePrompt = resolve; }); }
  steer() {
    this.steerStarted = true;
    return new Promise<"accepted">((resolve) => { this.resolveSteer = resolve; });
  }
  releaseSteer() { this.resolveSteer?.("accepted"); }
  abort() { this.resolveSteer?.("accepted"); this.resolvePrompt?.(); }
  async dispose() { await this.abort(); }
  getMessages() { return []; }
  getError() { return undefined; }
}

class BlockingSupervisorSteerRuntime extends BlockingControlRuntime {
  constructor(private readonly options: Parameters<RuntimeFactory>[0]) { super(); }
  emit<TType extends RunEventType>(type: TType, data: RunEventMap[TType]) {
    this.options.eventSink.publish(type, data);
  }
}

class CallbackRuntime implements AgentRuntime {
  prompts: string[] = [];
  constructor(private readonly message: RuntimeMessage, private readonly onPrompt: (query: string) => void = () => {}) {}
  async prompt(query: string) { this.prompts.push(query); this.onPrompt(query); }
  async steer() { return "accepted" as const; }
  abort() {}
  async dispose() { await this.abort(); }
  getMessages() { return [this.message]; }
  getError() { return undefined; }
}

class SkillRuntime extends CallbackRuntime {
  invoked: Array<{ name: string; query: string }> = [];
  override async prompt(): Promise<void> { throw new Error("Selected Skill must use explicit runtime invocation"); }
  async invokeSkill(name: string, query: string) { this.invoked.push({ name, query }); }
}

class DeferredRuntime implements AgentRuntime {
  aborted = false;
  private rejectPrompt?: (error: Error) => void;
  prompt() { return new Promise<void>((_resolve, reject) => { this.rejectPrompt = reject; }); }
  async steer() { return "accepted" as const; }
  abort() { this.aborted = true; this.rejectPrompt?.(new Error("aborted")); }
  async dispose() { await this.abort(); }
  getMessages(): RuntimeMessage[] { return []; }
  getError() { return undefined; }
}

class PromptDeferredRuntime extends DeferredRuntime {
  prompts: string[] = [];
  override prompt(query = "") {
    this.prompts.push(query);
    return super.prompt();
  }
}

class RejectingAbortRuntime extends DeferredRuntime {
  override async abort() {
    super.abort();
    throw new Error("abort cleanup failed");
  }
}

class SlowAbortRuntime extends DeferredRuntime {
  settled = false;
  override async abort() {
    await new Promise((resolve) => setTimeout(resolve, 20));
    super.abort();
    this.settled = true;
  }
}

class ActiveDeferredRuntime extends DeferredRuntime {
  constructor(private readonly emitActivity: () => void, private readonly intervalMs: number) { super(); }
  private timer?: ReturnType<typeof setInterval>;
  override prompt() {
    this.timer = setInterval(this.emitActivity, this.intervalMs);
    return super.prompt().finally(() => { if (this.timer) clearInterval(this.timer); });
  }
  override abort() { if (this.timer) clearInterval(this.timer); super.abort(); }
}

class LatchingDisposeRuntime extends DeferredRuntime {
  disposeStarted = false;
  private release?: () => void;
  private readonly quiescence = new Promise<void>((resolve) => { this.release = resolve; });
  override async dispose() {
    this.disposeStarted = true;
    await this.quiescence;
    await super.dispose();
  }
  reachQuiescence() { this.release?.(); }
}

describe("Core application runtime boundary", () => {
  it("carries a Core-managed Skill from Session binding through the frozen TaskRun into explicit runtime invocation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const skill = store.createSkillRevision({
      name: "release-check", description: "Verify the selected release", content: "Follow the frozen release checklist.",
      filePath: ".tagent/skills/release-check/hash/SKILL.md", sha256: "a".repeat(64), sourceFilename: "SKILL.md",
    });
    store.replaceWorkspaceSkills(session.id, [skill.skillId]);
    let captured: Parameters<RuntimeFactory>[0] | undefined;
    let runtime: SkillRuntime | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        captured = options;
        runtime = new SkillRuntime(assistantMessage("skill executed"));
        return runtime;
      },
      runtimeDefaults: { supervisorReviewer: reviewer(passingTestAudit()) }
    });

    const run = await service.start(session.id, "Check release 1.2.3");
    await vi.waitFor(() => expect(runtime?.invoked).toHaveLength(1));
    expect(store.getRun(run.id)?.contract?.skills).toEqual([expect.objectContaining({ revisionId: skill.id, sha256: "a".repeat(64), content: "Follow the frozen release checklist." })]);
    expect(captured?.skills).toEqual([expect.objectContaining({ name: "release-check", sha256: "a".repeat(64), content: "Follow the frozen release checklist." })]);
    expect(runtime?.invoked[0]).toMatchObject({ name: "release-check" });
    expect(runtime?.invoked[0].query).toContain("Check release 1.2.3");
    await service.closeRuntimes();
    store.close();
  });

  it("persists an admitted user message before asynchronous memory recall completes", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let finishRecall!: (value: Awaited<ReturnType<MemoryFacade["recall"]>>) => void;
    const recall = new Promise<Awaited<ReturnType<MemoryFacade["recall"]>>>((resolve) => { finishRecall = resolve; });
    const memory = { recall: vi.fn(() => recall), enqueueCapture: vi.fn(async () => ({ jobId: "capture-1" })) } as unknown as MemoryFacade;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: {},
      memory: memory,
      memoryScopeId: "test-scope"
    });

    const admitted = await service.enqueueSessionInput(session.id, "visible immediately", "async-memory-admission");

    expect(admitted.run).toMatchObject({ goal: "visible immediately", status: "running" });
    expect(store.listMessages(session.id)).toEqual([expect.objectContaining({ role: "user", content: "visible immediately" })]);
    expect(memory.recall).toHaveBeenCalledOnce();
    finishRecall({
      cards: [],
      coldTopics: [],
      promptSection: "",
      trace: {
        version: 2,
        topicIds: [],
        candidateCount: 0,
        deniedCount: 0,
        embedding: { configured: false, degraded: false },
        policyTransforms: 0,
        coldTopicRoutes: [],
        candidates: [],
      },
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    await service.closeRuntimes();
    store.close();
  });

  it("drains controls accepted while asynchronous runtime preparation is pending", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let finishRecall!: (value: Awaited<ReturnType<MemoryFacade["recall"]>>) => void;
    const recall = new Promise<Awaited<ReturnType<MemoryFacade["recall"]>>>((resolve) => { finishRecall = resolve; });
    const memory = { recall: vi.fn(() => recall), enqueueCapture: vi.fn(async () => ({ jobId: "capture-controls" })) } as unknown as MemoryFacade;
    let runtime: InboxRuntime | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime = new InboxRuntime(),
      memory,
      memoryScopeId: "test-scope",
    });
    const admitted = await service.enqueueSessionInput(session.id, "prepare before controls", "async-control-admission");
    const runId = admitted.run!.id;

    await expect(service.steer(runId, "change direction", "preparation-control-1")).resolves.toMatchObject({ status: "accepted" });
    await expect(service.followUp(runId, "then verify", "preparation-control-2")).resolves.toMatchObject({ status: "accepted" });
    await expect(service.steer(runId, "change direction", "preparation-control-1")).resolves.toMatchObject({ status: "accepted" });
    expect(store.listControlInbox(runId)).toEqual([
      expect.objectContaining({ requestId: "preparation-control-1", status: "queued" }),
      expect.objectContaining({ requestId: "preparation-control-2", status: "queued" }),
    ]);

    finishRecall({
      cards: [], coldTopics: [], promptSection: "",
      trace: { version: 2, topicIds: [], candidateCount: 0, deniedCount: 0, embedding: { configured: false, degraded: false }, policyTransforms: 0, coldTopicRoutes: [], candidates: [] },
    });
    await vi.waitFor(() => expect(runtime?.delivered).toEqual([
      { kind: "steer", content: "change direction" },
      { kind: "follow_up", content: "then verify" },
    ]));
    expect(store.listControlInbox(runId).every((item) => item.status === "delivered")).toBe(true);
    await service.closeRuntimes();
    store.close();
  });

  it("cancels an admitted Run while asynchronous memory preparation is still active", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let recallSignal: AbortSignal | undefined;
    const memory = {
      recall: vi.fn((request: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        recallSignal = request.signal;
        request.signal?.addEventListener("abort", () => reject(request.signal?.reason), { once: true });
      })),
      enqueueCapture: vi.fn(async () => ({ jobId: "capture-cancel" })),
    } as unknown as MemoryFacade;
    const runtimeFactory = vi.fn(() => new DeferredRuntime());
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: runtimeFactory,
      runtimeDefaults: {},
      memory: memory,
      memoryScopeId: "test-scope"
    });

    const admitted = await service.enqueueSessionInput(session.id, "cancel during memory recall", "cancel-preparation");
    expect(service.cancel(admitted.run!.id)).toBe(true);
    await vi.waitFor(() => expect(recallSignal?.aborted).toBe(true));
    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(store.getRun(admitted.run!.id)).toMatchObject({ status: "cancelled" });
    await service.closeRuntimes();
    store.close();
  });

  it("aborts and joins asynchronous preparation before runtime shutdown returns", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let recallCleanupFinished = false;
    const memory = {
      recall: vi.fn((request: { signal?: AbortSignal }) => new Promise((_resolve, reject) => {
        request.signal?.addEventListener("abort", () => {
          setTimeout(() => { recallCleanupFinished = true; reject(request.signal?.reason); }, 20);
        }, { once: true });
      })),
      enqueueCapture: vi.fn(async () => ({ jobId: "capture-close" })),
    } as unknown as MemoryFacade;
    const runtimeFactory = vi.fn(() => new DeferredRuntime());
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: runtimeFactory,
      runtimeDefaults: {},
      memory: memory,
      memoryScopeId: "test-scope"
    });

    const admitted = await service.enqueueSessionInput(session.id, "close during memory recall", "close-preparation");
    await service.closeRuntimes();
    expect(recallCleanupFinished).toBe(true);
    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(store.getRun(admitted.run!.id)).toMatchObject({ status: "interrupted" });
    store.close();
  });

  it("treats rejected adjacent work as settled after joining it during shutdown", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "join rejected preparation");
    const persistence = corePersistence(store);
    const state = new ExecutionState({
      persistence,
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: {},
    });
    const registry = new RuntimeRegistry(state, { eventHub: new RunEventHub(state) });
    const controller = new AbortController();
    state.preparationTasks.set(run.id, {
      controller,
      promise: Promise.reject(new Error("preparation stopped after cancellation")),
    });

    await expect(registry.closeRuntimes()).resolves.toEqual([]);

    expect(controller.signal.aborted).toBe(true);
    expect(state.preparationTasks.size).toBe(0);
    expect(store.getRun(run.id)).toMatchObject({ status: "interrupted" });
    store.close();
  });

  it("reports runtime disposal rejection as a quiescence failure", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "reject runtime disposal");
    const persistence = corePersistence(store);
    const state = new ExecutionState({
      persistence,
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: {},
    });
    const registry = new RuntimeRegistry(state, { eventHub: new RunEventHub(state) });
    state.runtimes.set(run.id, new RejectingDisposeRuntime([]));
    state.lastCheckpointTranscriptSeq.set(run.id, 17);

    await expect(registry.closeRuntimes()).rejects.toThrow("Runtime shutdown failed to reach quiescence");

    expect(state.runtimes.has(run.id)).toBe(true);
    expect(state.lastCheckpointTranscriptSeq.get(run.id)).toBe(17);
    store.close();
  });

  it("retains Attempt ownership when ordinary runtime cleanup cannot prove quiescence", async () => {
    const store = new Store(":memory:");
    const base = corePersistence(store);
    const releaseLease = vi.fn(base.attempts.releaseExecutionLease);
    const persistence = { ...base, attempts: { ...base.attempts, releaseExecutionLease: releaseLease } };
    const runtime = new RejectingDisposeRuntime([assistantMessage("completed response")]);
    const dispose = vi.spyOn(runtime, "dispose");
    const service = createCoreApplication({ persistence, workspace: "/tmp", runtimeFactory: () => runtime });
    try {
      await service.start(store.createSession().id, "complete then fail cleanup");
      await vi.waitFor(() => expect(dispose).toHaveBeenCalled());
      expect(releaseLease).not.toHaveBeenCalled();
      await expect(service.closeRuntimes()).rejects.toThrow("Runtime shutdown failed to reach quiescence");
    } finally { store.close(); }
  });

  it.each(["enqueueSessionInput", "start"] as const)("joins pending Router work from %s before shutdown releases its caller", async (method) => {
    const store = new Store(":memory:");
    const originalFetch = globalThis.fetch;
    let entered!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const credentialReady = new Promise<string>((resolve) => { release = () => resolve("key"); });
    const request = vi.fn<typeof fetch>();
    globalThis.fetch = request;
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp", runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: { routerModel: testModel(), credential: {
        reference: credentialReference("LATCHED_KEY"),
        resolver: { configured: () => true, resolve: () => { entered(); return credentialReady; } },
      } },
    });
    try {
      const pending = service[method](store.createSession().id, "Analyze this integration end to end including the execution paths and verification evidence. ".repeat(5));
      const rejected = pending.catch((error: unknown) => error);
      await ready;
      let closed = false;
      const closing = service.closeRuntimes().then(() => { closed = true; });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(closed).toBe(false);
      release();
      await closing;
      expect(await rejected).toMatchObject({ message: "Service is shutting down" });
      expect(request).not.toHaveBeenCalled();
    } finally { release(); await service.closeRuntimes(); globalThis.fetch = originalFetch; store.close(); }
  });

  it("passes the configured Router output budget and preserves usage through an explicit Gate profile", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const originalFetch = globalThis.fetch;
    let requestBody = "";
    globalThis.fetch = vi.fn(async (_url, init) => {
      requestBody = String(init?.body);
      const analysis = {
        summary: "Analyze and optimize the runtime",
        objectives: [{ summary: "Analyze and optimize the runtime", timing: "current", kind: "change" }],
        intent: "new_task", targetActiveRun: false, priority: 500, urgency: "normal", relation: "independent",
        acceptanceCriteria: ["The runtime is optimized and verified"], scope: "runtime", nonGoals: [], confidence: 1, reason: "Explicit request",
      };
      return modelResponse(JSON.stringify(analysis), { prompt_tokens: 17, completion_tokens: 5, total_tokens: 22 });
    });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: {
        routerModel: testModel({ id: "router-test", api: "openai-completions", baseUrl: "https://router.test/v1", maxTokens: 321 }),
        credential: { reference: credentialReference("TEST_API_KEY"), resolver: createEnvironmentCredentialResolver({ TEST_API_KEY: "test-key" }) },
      }
    });
    try {
      const admitted = await service.enqueueSessionInput(session.id, "Analyze and optimize this runtime end to end, including all performance-sensitive paths and verification evidence. ".repeat(5), "router-budget", undefined, "strict");
      expect(JSON.parse(requestBody)).toMatchObject({ model: "router-test", max_completion_tokens: 321, stream: true });
      expect(store.getRun(admitted.run!.id)?.usage).toMatchObject({ input: 17, output: 5, totalTokens: 22 });
      expect(admitted.item.analysis.routingProvenance).toMatchObject({
        decisionSource: "model", usage: [{ model: "router-test", input: 17, output: 5, totalTokens: 22 }],
        abstention: "none",
      });
      expect(store.getRun(admitted.run!.id)?.contract?.routingProvenance).toEqual(admitted.item.analysis.routingProvenance);

      const queued = store.enqueueSessionInbox(session.id, "Draft queued request", {
        ...admitted.item.analysis,
        summary: "Draft queued request",
        executionPolicy: { ...admitted.item.analysis.executionPolicy!, gateProfile: "relaxed" },
      }, "queued-for-reroute");
      const revision = (store.db.prepare("SELECT revision FROM session_inbox_revisions WHERE session_id=?").get(session.id) as { revision: number }).revision;
      const usageBeforeReroute = store.getRun(admitted.run!.id)!.usage.totalTokens;
      const rerouted = await service.updateSessionInputProfile(session.id, queued.id, "Analyze the newly edited queued request", {
        principalId: "operator", grantedScopes: ["operator:inbox:write"], requestId: "reroute-request",
        idempotencyKey: "reroute-key", canonicalPayload: JSON.stringify({ content: "Analyze the newly edited queued request" }),
        expectedRevision: revision,
      });
      expect(rerouted).toMatchObject({
        status: "succeeded",
        value: { items: [{ id: queued.id, executionPolicy: { gateProfile: "relaxed" }, routingProvenance: { decisionSource: "model", usage: [{ model: "router-test", totalTokens: 22 }] } }] },
      });
      const updated = store.getSessionInboxItem(queued.id)!;
      expect(updated.analysis).toMatchObject({
        executionPolicy: { gateProfile: "relaxed" },
        routingProvenance: { decisionSource: "model", usage: [{ model: "router-test", totalTokens: 22 }] },
      });
      expect(store.getRun(admitted.run!.id)!.usage.totalTokens).toBe(usageBeforeReroute);
    } finally {
      await service.closeRuntimes();
      globalThis.fetch = originalFetch;
      store.close();
    }
  });

  it("holds low effective-confidence intake for clarification until an operator explicitly starts it", async () => {
    const store = new Store(":memory:"); const session = store.createSession();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => modelResponse(JSON.stringify({
      summary: "Investigate an ambiguous integration",
      objectives: [{ summary: "Investigate an ambiguous integration", timing: "current", kind: "investigate" }],
      intent: "new_task", targetActiveRun: false, priority: 500, urgency: "normal", relation: "independent",
      acceptanceCriteria: ["Report the integration findings"], scope: "integration", nonGoals: [], confidence: .95, reason: "The target is ambiguous.",
      executionPolicy: { mode: "read_only_analysis", sideEffectRisk: "read_only", evidencePolicy: "operation_receipt", reviewPolicy: "full", confidence: .5, reason: "The required access is unclear." },
    })));
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp", runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: {
        routerModel: testModel({ id: "router-test", api: "openai-completions", baseUrl: "https://router.test/v1", maxTokens: 512 }),
        credential: { reference: credentialReference("TEST_API_KEY"), resolver: createEnvironmentCredentialResolver({ TEST_API_KEY: "test-key" }) },
      },
    });
    try {
      const admitted = await service.enqueueSessionInput(session.id, "Analyze this ambiguous integration end to end, determine which system is authoritative, and report evidence without making changes. ".repeat(4), "low-confidence-intake");
      expect(admitted).toMatchObject({ run: null, clarificationRequired: true, item: { status: "queued", decision: "needs_clarification", analysis: { confidence: .95, executionPolicy: { confidence: .5 }, routingProvenance: { abstention: "new_task_low_confidence" } } } });
      expect(store.listRuns(session.id)).toEqual([]);
      const started = service.startSessionInputNow(session.id, admitted.item.id);
      expect(started).toMatchObject({ status: "started", run: { status: "running" } });
    } finally {
      await service.closeRuntimes(); globalThis.fetch = originalFetch; store.close();
    }
  });

  it("durably abstains from a low-confidence active-Run control instead of dispatching new work", async () => {
    const store = new Store(":memory:"); const session = store.createSession();
    const runtime = new InboxRuntime();
    const originalFetch = globalThis.fetch;
    globalThis.fetch = vi.fn(async () => modelResponse(JSON.stringify({
      summary: "Possibly change the active investigation",
      objectives: [{ summary: "Possibly change the active investigation", timing: "current", kind: "investigate" }],
      intent: "steer_active", targetActiveRun: true, priority: 800, urgency: "normal", relation: "correction",
      acceptanceCriteria: ["The intended correction is applied"], scope: "active Run", nonGoals: [], confidence: .8,
      reason: "The referent of this correction remains ambiguous.",
      executionPolicy: { mode: "read_only_analysis", sideEffectRisk: "read_only", evidencePolicy: "operation_receipt", reviewPolicy: "full", confidence: .9, reason: "Inspection only." },
    })));
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp", runtimeFactory: () => runtime,
      runtimeDefaults: {
        routerModel: testModel({ id: "router-test", api: "openai-completions", baseUrl: "https://router.test/v1", maxTokens: 512 }),
        credential: { reference: credentialReference("TEST_API_KEY"), resolver: createEnvironmentCredentialResolver({ TEST_API_KEY: "test-key" }) },
      },
    });
    try {
      const active = await service.enqueueSessionInput(session.id, "分析当前模块", "active-abstention-base");
      expect(active.run).toMatchObject({ status: "running" });
      const admitted = await service.enqueueSessionInput(session.id,
        "结合以上所有上下文，对当前正在运行的调查做一个可能相关但指代仍不明确的修正，并保留完整证据。".repeat(6),
        "active-abstention-control");
      expect(admitted).toMatchObject({
        run: null, clarificationRequired: true,
        item: { decision: "needs_clarification", analysis: { routingProvenance: { abstention: "active_control_low_confidence" } } },
      });
      expect(store.listRuns(session.id)).toHaveLength(1);
      expect(runtime.delivered).toEqual([]);
    } finally {
      await service.closeRuntimes(); globalThis.fetch = originalFetch; store.close();
    }
  });

  it("routes active-run corrections into steer instead of a new TaskRun", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new InboxRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime,
      runtimeDefaults: { controlInboxCapacity: 4 }
    });
    const first = await service.enqueueSessionInput(session.id, "发布 0.1.4", "route-base");
    const routed = await service.enqueueSessionInput(session.id, "不要重启服务，端口改成 3220", "route-steer");
    await new Promise((resolve) => setImmediate(resolve));
    expect(store.listRuns(session.id)).toHaveLength(1);
    expect(routed.item).toMatchObject({ status: "routed", decision: "steer", runId: first.run!.id, analysis: { intent: "steer_active" } });
    expect(runtime.delivered).toContainEqual({ kind: "steer", content: "不要重启服务，端口改成 3220" });
    await service.closeRuntimes(); store.close();
  });

  it("splits compound active input into steer, follow-up, and parallel governance actions", async () => {
    const store = new Store(":memory:"); const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    const first = await service.enqueueSessionInput(session.id, "修复 Supervisor", "compound-base");
    const active = first.run!;
    const routed = await service.enqueueSessionInput(session.id, "先不要部署。完成后更新文档。同时并行检查另一个仓库", "compound-route");
    expect(routed.run?.id).toBe(active.id);
    expect((routed as { relatedItems?: unknown[] }).relatedItems).toHaveLength(1);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(store.listControlInbox(active.id)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "steer", content: expect.stringContaining("先不要部署") }), expect.objectContaining({ kind: "follow_up", content: expect.stringContaining("完成后更新文档") })]));
    expect(store.listSessionInbox(session.id)).toEqual([expect.objectContaining({ content: expect.stringContaining("并行检查另一个仓库"), status: "queued", analysis: expect.objectContaining({ relation: "parallel", targetRunId: active.id }) })]);
    await service.closeRuntimes(); store.close();
  });

  it("keeps explicit postponed work deferred", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    const routed = await service.enqueueSessionInput(session.id, "暂时不做", "defer-one");
    expect(routed.run).toBeNull();
    expect(routed.item).toMatchObject({ decision: "defer", analysis: { intent: "defer" } });
    expect(store.listRuns(session.id)).toHaveLength(0);
    await service.closeRuntimes(); store.close();
  });

  it("keeps explicit parallel input as a related queued Session Inbox task", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    const first = await service.enqueueSessionInput(session.id, "修复 Web UI", "parallel-base");
    const routed = await service.enqueueSessionInput(session.id, "同时并行设计另一个独立的移动端客户端", "parallel-child");
    expect(store.listRuns(session.id)).toHaveLength(1);
    expect(routed.item).toMatchObject({ status: "queued", decision: "pending", runId: null, analysis: { relation: "parallel", targetRunId: first.run!.id } });
    expect(store.listSessionInbox(session.id)).toEqual([expect.objectContaining({ id: routed.item.id, status: "queued", analysis: expect.objectContaining({ relation: "parallel", targetRunId: first.run!.id }) })]);
    await service.closeRuntimes(); store.close();
  });

  it("queues continuous Session input and starts the next TaskRun serially", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimes: ControlledRuntime[] = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        const runtime = new ControlledRuntime([assistantMessage(runtimes.length === 0 ? "The first task is complete. The requested first task was executed and its result was verified; there are no remaining blockers or incomplete acceptance criteria." : "The second task is now running and will produce its own complete verified result before TaskRun completion.")]);
        runtimes.push(runtime);
        return runtime;
      }
    });
    const first = await service.enqueueSessionInput(session.id, "first task", "inbox-1");
    const second = await service.enqueueSessionInput(session.id, "second task", "inbox-2");
    expect(first.run).toMatchObject({ goal: "first task", status: "running" });
    expect(second.run).toBeNull();
    expect(store.listSessionInbox(session.id)).toEqual([expect.objectContaining({ content: "second task", status: "queued" })]);
    expect(store.listMessages(session.id).map((item) => item.content)).toEqual(["first task"]);
    store.upsertPlanItem(first.run!.id, { key: "done", title: "Done", status: "done", required: true, position: 1 });
    runtimes[0].resolve();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(store.listRuns(session.id).map((run) => run.goal)).toEqual(["second task", "first task"]);
    expect(store.getActiveRun(session.id)?.goal).toBe("second task");
    expect(store.listMessages(session.id).filter((item) => item.role === "user").map((item) => item.content)).toEqual(["first task", "second task"]);
    await service.closeRuntimes();
    store.close();
  });

  it("keeps later Session input queued while the current TaskRun is blocked for continuation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimes: ControlledRuntime[] = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        const runtime = new ControlledRuntime([assistantMessage("not complete")]);
        runtimes.push(runtime);
        return runtime;
      },
      runtimeDefaults: { maxContinuations: 0, supervisorReviewer: reviewer(continuationAudit()) }
    });
    await service.enqueueSessionInput(session.id, "blocked task", "blocked-1");
    await service.enqueueSessionInput(session.id, "later task", "blocked-2");
    runtimes[0].resolve();
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.listRuns(session.id)).toHaveLength(1);
    expect(store.listSessionInbox(session.id)).toEqual([expect.objectContaining({ content: "later task", status: "queued" })]);
    await service.closeRuntimes();
    store.close();
  });

  it("recovers queued Session Supervisor inbox work after restart", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const blocking = store.createRun(session.id, "old run");
    store.enqueueSessionInbox(session.id, "recover me", {
      summary: "recover me", objectives: [{ id: "objective-1", summary: "recover me", timing: "current", kind: "other" }], intent: "new_task", targetRunId: null, priority: 500,
      urgency: "normal", relation: "independent", acceptanceCriteria: ["recover me"],
      scope: "recover me", nonGoals: [], confidence: 1, reason: "test", routerVersion: "test",
    }, "recover-inbox");
    transitionTaskRun(store, blocking.id, "complete");
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    expect(service.recoverSessionInbox()).toHaveLength(1);
    expect(store.getActiveRun(session.id)?.goal).toBe("recover me");
    await service.closeRuntimes();
    store.close();
  });

  it("persists and serially delivers idempotent control input into Pi runtime queues", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: InboxRuntime;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime = new InboxRuntime(),
      runtimeDefaults: { controlInboxCapacity: 4 }
    });
    const run = await service.start(session.id, "durable controls");
    const [first, duplicate, second] = await Promise.all([
      service.steer(run.id, "change direction", "control-1"),
      service.steer(run.id, "change direction", "control-1"),
      service.followUp(run.id, "then verify", "control-2"),
    ]);
    expect(first.status).toBe("accepted");
    expect(duplicate.status).toBe("accepted");
    expect(second.status).toBe("accepted");
    expect(runtime.delivered).toEqual([
      { kind: "steer", content: "change direction" },
      { kind: "follow_up", content: "then verify" },
    ]);
    expect(store.listControlInbox(run.id)).toEqual([
      expect.objectContaining({ requestId: "control-1", status: "delivered", attempt: 1 }),
      expect.objectContaining({ requestId: "control-2", status: "delivered", attempt: 1 }),
    ]);
    expect(store.listEvents(run.id).some((event) => event.type === "control.duplicate")).toBe(true);
    await service.closeRuntimes();
    store.close();
  });

  it("supersedes a control delivery that returns after its Attempt was cancelled", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new BlockingControlRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    const run = await service.start(session.id, "cancel a delivering control");
    const delivery = service.steer(run.id, "late steering", "late-control");
    for (let index = 0; index < 100 && !runtime.steerStarted; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.steerStarted).toBe(true);
    expect(service.cancel(run.id)).toBe(true);
    const cancelSeq = store.listEvents(run.id).find((event) => event.type === "run.cancelled")!.seq;

    runtime.releaseSteer();
    await delivery;
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(store.listControlInbox(run.id)).toEqual([
      expect.objectContaining({ requestId: "late-control", status: "superseded" }),
    ]);
    expect(store.listEvents(run.id).filter((event) => event.seq > cancelSeq)).toEqual([]);
    expect(store.listEvents(run.id).some((event) => event.type === "control.delivered")).toBe(false);
    await service.closeRuntimes();
    store.close();
  });

  it("does not commit a late Supervisor steer decision after cancellation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: BlockingSupervisorSteerRuntime;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtime = new BlockingSupervisorSteerRuntime(options);
        return runtime;
      }
    });
    const run = await service.start(session.id, "cancel a Supervisor steer");
    for (let index = 1; index <= 3; index += 1) {
      runtime.emit("tool.completed", {
        toolCallId: `failed-${index}`,
        toolName: "read",
        isError: true,
      });
    }
    for (let index = 0; index < 100 && !runtime.steerStarted; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 1));
    }
    expect(runtime.steerStarted).toBe(true);
    expect(store.listSupervisorDecisions(run.id, 1)).toEqual([
      expect.objectContaining({ action: "steer", status: "proposed" }),
    ]);
    expect(service.cancel(run.id)).toBe(true);
    const cancelSeq = store.listEvents(run.id).find((event) => event.type === "run.cancelled")!.seq;

    runtime.releaseSteer();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect(store.listSupervisorDecisions(run.id, 1)).toEqual([
      expect.objectContaining({ action: "steer", status: "superseded" }),
    ]);
    expect(store.listEvents(run.id).filter((event) => event.seq > cancelSeq)).toEqual([]);
    expect(store.listEvents(run.id).some((event) => event.type === "supervisor.decision")).toBe(false);
    await service.closeRuntimes();
    store.close();
  });

  it("requires unified approval before a related parallel Inbox task can start", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    const parent = await service.enqueueSessionInput(session.id, "parent", "parallel-approval-parent");
    const related = await service.enqueueSessionInput(session.id, "同时并行处理独立子任务", "parallel-approval-child");
    expect(service.startSessionInputNow(session.id, related.item.id)).toMatchObject({ status: "approval_required", runId: parent.run!.id });
    const approval = service.requestParallelSessionInputApproval(session.id, related.item.id);
    await service.approveRunApproval(approval.id);
    const [edge] = store.listTaskRunEdges(parent.run!.id);
    expect(edge).toMatchObject({ relation: "parallel" });
    if (!edge) throw new Error("parallel TaskRun edge was not created");
    expect(store.getRun(edge.toRunId)?.contract).toMatchObject({ parentRunId: parent.run!.id, relation: "parallel", sourceInboxIds: [related.item.id] });
    await service.closeRuntimes(); store.close();
  });

  it("pauses external actions before runtime launch and binds approval to the resumed Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const workspace = mkdtempSync("/tmp/tagent-external-approval-");
    let runtimeOptions: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace,
      runtimeFactory: (options) => {
        runtimeOptions = options;
        return new DeferredRuntime();
      }
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-pre-effect-approval");
    const runId = admitted.run!.id;
    expect(store.getRun(runId)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(runtimeOptions).toBeUndefined();
    const approval = store.listApprovalRequests(runId)[0]!;
    expect(approval).toMatchObject({ actionType: "execute_external_action", status: "pending", metadata: { approvedAttempt: 2 } });
    await service.approveRunApproval(approval.id);
    expect(runtimeOptions).toBeDefined();
    expect(runtimeOptions!.eventSink.beforeToolCall({ toolCallId: "external-read", toolName: "read", args: { path: "README.md" } })).toEqual({ blocked: false });
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "approved" });
    expect(runtimeOptions!.eventSink.beforeToolCall({ toolCallId: "external-call", toolName: "write", args: { path: "approved.txt", content: "approved" } })).toEqual({ blocked: false });
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "approved" });
    const write = runtimeOptions!.capabilities.tools.find((tool) => tool.name === "write")!;
    await write.execute("external-call", { path: "approved.txt", content: "approved" }, new AbortController().signal);
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "consumed" });
    expect(store.inspectExternalActionAuthorization(runId, 2)).toMatchObject({ allowed: true, approvalId: approval.id });
    expect(store.inspectExternalActionAuthorization(runId, 3)).toMatchObject({ allowed: false });
    const secondWrite = runtimeOptions!.capabilities.tools.find((tool) => tool.name === "write")!;
    await expect(secondWrite.execute("external-call-2", { path: "approved-2.txt", content: "approved" }, new AbortController().signal)).resolves.toBeDefined();
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "consumed" });
    await service.closeRuntimes();
    store.close();
  });

  it("retries an approved external-action resume without approving twice", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-approval-resume-recovery");
    const runId = admitted.run!.id;
    const approval = store.listApprovalRequests(runId)[0]!;
    store.db.exec(`CREATE TEMP TRIGGER reject_external_approval_resume BEFORE UPDATE OF attempt ON runs
      WHEN NEW.attempt > OLD.attempt BEGIN SELECT RAISE(ABORT,'reject external approval resume'); END`);

    await expect(service.approveRunApproval(approval.id)).rejects.toThrow("reject external approval resume");
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "approved" });
    expect(store.getRun(runId)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(store.listEvents(runId).filter((event) => event.type === "supervisor.approval.approved")).toHaveLength(1);

    store.db.exec("DROP TRIGGER reject_external_approval_resume");
    await expect(service.approveRunApproval(approval.id)).resolves.toMatchObject({ status: "running", attempt: 2 });
    expect(store.listEvents(runId).filter((event) => event.type === "supervisor.approval.approved")).toHaveLength(1);
    await service.closeRuntimes();
    store.close();
  });

  it("atomically activates external-action approval once for one Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-reuse-bounds");
    const runId = admitted.run!.id;
    const approval = store.listApprovalRequests(runId)[0]!;
    await service.approveRunApproval(approval.id);
    const reuseState = () => store.db.prepare(`SELECT status,used_count as usedCount,max_uses as maxUses
      FROM approval_requests WHERE id=?`).get(approval.id) as { status: string; usedCount: number; maxUses: number | null };

    const activation = (operationId: string, toolCallId = operationId) => ({
      operationId,
      toolCallId,
      toolName: "write",
      argsHash: "a".repeat(64),
    });
    const competing = [
      store.activateExternalActionAuthorization(runId, 2, activation("attempt-2-activation")),
      store.activateExternalActionAuthorization(runId, 2, activation("attempt-2-activation")),
    ];
    expect(competing.every((result) => result.allowed)).toBe(true);
    expect(reuseState()).toEqual({ status: "consumed", usedCount: 1, maxUses: 1 });
    expect(store.inspectExternalActionAuthorization(runId, 2)).toMatchObject({ allowed: true, approvalId: approval.id });
    expect(store.activateExternalActionAuthorization(runId, 2, activation("attempt-2-later-tool"))).toMatchObject({ allowed: true, approvalId: approval.id });
    expect(reuseState()).toEqual({ status: "consumed", usedCount: 1, maxUses: 1 });
    expect((store.db.prepare(`SELECT COUNT(*) count FROM approval_receipts
      WHERE approval_id=? AND outcome='allow'`).get(approval.id) as { count: number }).count).toBe(2);
    expect(store.inspectExternalActionAuthorization(runId, 3)).toMatchObject({ allowed: false });

    store.db.prepare(`UPDATE approval_requests SET expires_at=? WHERE id=?`).run(Date.now() - 1, approval.id);
    expect(store.inspectExternalActionAuthorization(runId, 2)).toMatchObject({ allowed: true });
    store.db.prepare(`UPDATE approval_requests SET status='approved',used_count=0 WHERE id=?`).run(approval.id);
    expect(store.inspectExternalActionAuthorization(runId, 2)).toMatchObject({ allowed: false });
    expect(store.activateExternalActionAuthorization(runId, 2, activation("attempt-2-expired"))).toMatchObject({ allowed: false });

    await service.closeRuntimes();
    store.close();
  });

  it("surfaces a real approval card when current-Attempt authority is genuinely unavailable", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeOptions: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions = options;
        return new DeferredRuntime();
      },
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-missing-authority-card");
    const runId = admitted.run!.id;
    const firstApproval = store.listApprovalRequests(runId)[0]!;
    await service.approveRunApproval(firstApproval.id);
    store.db.prepare("UPDATE approval_requests SET expires_at=? WHERE id=?").run(Date.now() - 1, firstApproval.id);

    expect(runtimeOptions!.eventSink.beforeToolCall({
      toolCallId: "expired-write",
      toolName: "write",
      args: { path: "never-written.txt", content: "unsafe" },
    })).toMatchObject({ blocked: true, reason: expect.stringContaining("Approval requested") });
    expect(store.getRun(runId)).toMatchObject({ status: "blocked", attempt: 2, pendingUserInput: null });
    expect(store.listApprovalRequests(runId).find((item) => item.status === "pending")).toMatchObject({
      actionType: "execute_external_action",
      metadata: { approvedAttempt: 3, requestedAttempt: 2, requestedToolName: "write" },
    });
    await service.closeRuntimes();
    store.close();
  });

  it("requires a real fresh approval after user input would create a new external-action Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimeOptions: Array<Parameters<RuntimeFactory>[0]> = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions.push(options);
        return new DeferredRuntime();
      },
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-input-reapproval");
    const runId = admitted.run!.id;
    await service.approveRunApproval(store.listApprovalRequests(runId)[0]!.id);
    expect(runtimeOptions).toHaveLength(1);

    const taskRunTool = runtimeOptions[0]!.capabilities.tools.find((tool) => tool.name === "task_run")!;
    await taskRunTool.execute("need-target", {
      action: "request_user_input",
      prompt: "Choose the deployment target",
      fields: [{ key: "target", label: "Target", required: true }],
    }, new AbortController().signal);
    const request = store.getRun(runId)!.pendingUserInput!;
    expect(store.getRun(runId)).toMatchObject({ status: "waiting_input", attempt: 2 });

    const submitted = await service.submitUserInput(request.id, { target: "production" });
    expect(submitted).toMatchObject({ status: "blocked", attempt: 2, pendingUserInput: null });
    expect(runtimeOptions).toHaveLength(1);
    const reapproval = store.listApprovalRequests(runId).find((item) => item.status === "pending")!;
    expect(reapproval).toMatchObject({
      actionType: "execute_external_action",
      metadata: { approvedAttempt: 3, requestedAttempt: 2, submittedInputRequestId: request.id },
    });

    await service.approveRunApproval(reapproval.id);
    expect(store.getRun(runId)).toMatchObject({ status: "running", attempt: 3 });
    expect(runtimeOptions).toHaveLength(2);
    await service.closeRuntimes();
    store.close();
  });

  it("recovers a submitted external-action input when approval persistence initially fails", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeOptions: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions = options;
        return new DeferredRuntime();
      },
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-input-recovery");
    const runId = admitted.run!.id;
    await service.approveRunApproval(store.listApprovalRequests(runId)[0]!.id);
    const taskRunTool = runtimeOptions!.capabilities.tools.find((tool) => tool.name === "task_run")!;
    await taskRunTool.execute("need-target-recovery", {
      action: "request_user_input",
      prompt: "Choose the deployment target",
      fields: [{ key: "target", label: "Target", required: true }],
    }, new AbortController().signal);
    const request = store.getRun(runId)!.pendingUserInput!;
    store.db.exec(`CREATE TEMP TRIGGER reject_post_input_approval BEFORE INSERT ON approval_requests
      BEGIN SELECT RAISE(ABORT,'reject post-input approval'); END`);

    await expect(service.submitUserInput(request.id, { target: "production" })).rejects.toThrow("reject post-input approval");
    expect(store.getRun(runId)).toMatchObject({ status: "waiting_input", attempt: 2, pendingUserInput: null });
    const messagesAfterFailure = store.listMessages(session.id).length;
    const submittedEventsAfterFailure = store.listEvents(runId).filter((event) => event.type === "run.input.submitted").length;

    await expect(service.submitUserInput(request.id, { target: "staging" }))
      .rejects.toThrow("already submitted with a different response");
    store.db.exec("DROP TRIGGER reject_post_input_approval");
    await expect(service.submitUserInput(request.id, { target: "production" })).resolves.toMatchObject({ status: "blocked", attempt: 2 });
    expect(store.listMessages(session.id)).toHaveLength(messagesAfterFailure);
    expect(store.listEvents(runId).filter((event) => event.type === "run.input.submitted")).toHaveLength(submittedEventsAfterFailure);
    expect(store.listApprovalRequests(runId).filter((item) => item.status === "pending")).toHaveLength(1);
    await service.closeRuntimes();
    store.close();
  });

  it("raises a hard approval when an explicit external tool is discovered inside a workspace-mutation Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimeOptions: Array<Parameters<RuntimeFactory>[0]> = [];
    const runtimes: DeferredRuntime[] = [];
    const externalTool: RuntimeTool = {
      name: "test_external_action",
      label: "Test external action",
      description: "A test-only explicit external action",
      parameters: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "sequential",
      policy: {
        operationType: "test.external_action",
        workspaceAccess: "none",
        invalidatesChecks: false,
        externalAction: "explicit",
      },
      execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "executed" }], details: {} })),
    };
    const provider: ToolProvider = { id: "test.external", provideTools: () => [externalTool] };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions.push(options);
        const runtime = new DeferredRuntime();
        runtimes.push(runtime);
        return runtime;
      },
      additionalToolProviders: () => [provider],
    });
    const admitted = await service.enqueueSessionInput(session.id, "修复本地代码结构", "dynamic-external-approval");
    const runId = admitted.run!.id;
    expect(store.getRun(runId)?.contract?.executionPolicy).toMatchObject({ mode: "workspace_mutation" });

    const blocked = runtimeOptions[0]!.eventSink.beforeToolCall({
      toolCallId: "activate-1",
      toolName: externalTool.name,
      args: {},
    });

    expect(blocked).toMatchObject({ blocked: true, reason: expect.stringContaining("Approval requested") });
    expect(store.getRun(runId)).toMatchObject({ status: "blocked", attempt: 1 });
    const approval = store.listApprovalRequests(runId)[0]!;
    expect(approval).toMatchObject({
      actionType: "execute_external_action",
      status: "pending",
      metadata: {
        approvedAttempt: 2,
        requestedAttempt: 1,
        requestedToolName: externalTool.name,
        requestedToolCallId: "activate-1",
      },
    });
    expect(store.listEvents(runId)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "supervisor.approval.requested", data: expect.objectContaining({ approvalId: approval.id, toolName: externalTool.name }) }),
    ]));

    runtimes[0]!.abort();
    await service.approveRunApproval(approval.id, "Approved with the hard approval control");
    await vi.waitFor(() => expect(runtimeOptions).toHaveLength(2));

    expect(store.getRun(runId)).toMatchObject({ status: "running", attempt: 2 });
    expect(runtimeOptions[1]!.eventSink.beforeToolCall({
      toolCallId: "activate-2",
      toolName: externalTool.name,
      args: {},
    })).toEqual({ blocked: false });
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "approved" });
    await runtimeOptions[1]!.capabilities.tools.find((tool) => tool.name === externalTool.name)!
      .execute("activate-2", {}, new AbortController().signal);
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "consumed" });
    runtimeOptions[1]!.eventSink.afterToolCall({ toolCallId: "activate-2", toolName: externalTool.name, success: true });

    await service.closeRuntimes();
    store.close();
  });

  it("rolls back the complete external-approval boundary when its Attempt transition fails", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeOptions: Parameters<RuntimeFactory>[0] | undefined;
    const externalTool: RuntimeTool = {
      name: "test_atomic_external_action",
      label: "Test atomic external action",
      description: "A test-only explicit external action",
      parameters: { type: "object", additionalProperties: false, properties: {} },
      executionMode: "sequential",
      policy: {
        operationType: "test.atomic_external_action",
        workspaceAccess: "none",
        invalidatesChecks: false,
        externalAction: "explicit",
      },
      execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "executed" }], details: {} })),
    };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions = options;
        return new DeferredRuntime();
      },
      additionalToolProviders: () => [{ id: "test.atomic-external", provideTools: () => [externalTool] }],
    });
    const admitted = await service.enqueueSessionInput(session.id, "修复本地代码结构", "atomic-external-boundary");
    const runId = admitted.run!.id;
    store.db.exec(`CREATE TEMP TRIGGER reject_external_boundary BEFORE UPDATE OF status ON runs
      WHEN OLD.status='running' AND NEW.status='blocked'
      BEGIN SELECT RAISE(ABORT,'reject external boundary'); END`);

    expect(runtimeOptions!.eventSink.beforeToolCall({
      toolCallId: "atomic-external-failed",
      toolName: externalTool.name,
      args: {},
    })).toMatchObject({ blocked: true, reason: expect.stringContaining("approval request failed") });
    expect(store.getRun(runId)).toMatchObject({ status: "running", attempt: 1 });
    expect(store.listApprovalRequests(runId)).toEqual([]);
    expect(store.listSupervisorDecisions(runId)).toEqual([]);
    expect(store.listEvents(runId).filter((event) => event.type === "supervisor.approval.requested")).toEqual([]);

    store.db.exec("DROP TRIGGER reject_external_boundary");
    expect(runtimeOptions!.eventSink.beforeToolCall({
      toolCallId: "atomic-external-retry",
      toolName: externalTool.name,
      args: {},
    })).toMatchObject({ blocked: true, reason: expect.stringContaining("Approval requested") });
    expect(store.listApprovalRequests(runId)).toHaveLength(1);
    expect(store.listSupervisorDecisions(runId)).toHaveLength(1);
    expect(store.listEvents(runId).filter((event) => event.type === "supervisor.approval.requested")).toHaveLength(1);

    await service.closeRuntimes();
    store.close();
  });

  it("keeps external-action approval mandatory when completion Gate is off", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let launched = false;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { launched = true; return new DeferredRuntime(); }
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-gate-off", undefined, "off");
    const run = store.getRun(admitted.run!.id)!;
    expect(run).toMatchObject({ status: "blocked", gateRequired: false, contract: { executionPolicy: { mode: "external_action", gateProfile: "off" } } });
    expect(launched).toBe(false);
    expect(store.listApprovalRequests(run.id)[0]).toMatchObject({ actionType: "execute_external_action", status: "pending" });
    await service.closeRuntimes(); store.close();
  });

  it("normalizes a persisted external-risk policy before runtime admission", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const inconsistentPolicy = { mode: "semantic_delivery", sideEffectRisk: "external_high", evidencePolicy: "semantic", reviewPolicy: "semantic_lite", policyVersion: "inconsistent-test", confidence: 1, reason: "risk mismatch" } as const;
    const analysis = { summary: "external task", objectives: [{ id: "o1", summary: "external task", timing: "current" as const, kind: "other" as const }], intent: "new_task" as const, targetRunId: null, priority: 500, urgency: "normal" as const, relation: "independent" as const, acceptanceCriteria: ["complete"], scope: "external", nonGoals: [], confidence: 1, reason: "test", routerVersion: "test", executionPolicy: inconsistentPolicy };
    store.enqueueSessionInbox(session.id, "external action", analysis, "external-risk");
    let launched = false;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { launched = true; return new DeferredRuntime(); }
    });
    expect(service.recoverSessionInbox()).toHaveLength(1);
    const run = store.listRuns(session.id)[0]!;
    expect(run).toMatchObject({ status: "blocked" });
    expect(store.listApprovalRequests(run.id)[0]).toMatchObject({ actionType: "execute_external_action", status: "pending" });
    expect(launched).toBe(false);
    await service.closeRuntimes();
    store.close();
  });

  it("requires a fresh external-action approval instead of starting an unauthorized continuation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        runtimeCalls += 1;
        return new FakeRuntime([assistantMessage("External action needs more work.")]);
      }
    });
    const admitted = await service.enqueueSessionInput(session.id, "请部署到生产环境。", "external-reapproval");
    const runId = admitted.run!.id;
    await service.approveRunApproval(store.listApprovalRequests(runId)[0]!.id);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runtimeCalls).toBe(1);
    expect(store.getRun(runId)).toMatchObject({ status: "blocked", attempt: 2, continuations: [] });
    expect(store.listApprovalRequests(runId)).toEqual([
      expect.objectContaining({ actionType: "execute_external_action", status: "approved", metadata: expect.objectContaining({ approvedAttempt: 2 }) }),
      expect.objectContaining({ actionType: "execute_external_action", status: "pending", metadata: expect.objectContaining({ approvedAttempt: 3 }) }),
    ]);
    await service.closeRuntimes();
    store.close();
  });

  it("turns manual resume of a blocked external-action Run into a fresh bound approval", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "external_action", sideEffectRisk: "external_high", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "external deployment",
    } as const;
    const contract = {
      sourceInput: "deploy", summary: "deploy", objectives: [{ id: "o1", summary: "deploy", timing: "current" as const, kind: "release" as const }],
      acceptanceCriteria: ["Deployment is verified"], scope: "production", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "deploy", undefined, contract);
    transitionTaskRun(store, run.id, "block", "Supervisor review unavailable");
    const runtimeOptions: Array<Parameters<RuntimeFactory>[0]> = [];
    const runtimes: PromptDeferredRuntime[] = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtimeOptions.push(options);
        const runtime = new PromptDeferredRuntime();
        runtimes.push(runtime);
        return runtime;
      },
    });

    await expect(service.resume(run.id)).resolves.toMatchObject({ status: "blocked", attempt: 1 });
    expect(runtimeOptions).toHaveLength(0);
    const approval = store.listApprovalRequests(run.id).find((item) => item.status === "pending")!;
    expect(approval).toMatchObject({
      actionType: "execute_external_action",
      metadata: {
        approvedAttempt: 2,
        requestedAttempt: 1,
        manualResumeRequested: true,
        resumeActorId: "user",
        resumeReason: "Manual resume requested",
      },
    });
    expect(store.listEvents(run.id).at(-1)).toMatchObject({
      type: "supervisor.approval.requested",
      data: { approvalId: approval.id, requestedAttempt: 1, approvedAttempt: 2, manualResumeRequested: true },
    });
    await expect(service.resume(run.id)).resolves.toMatchObject({ status: "blocked", attempt: 1 });
    expect(store.listApprovalRequests(run.id).filter((item) => item.status === "pending")).toHaveLength(1);
    expect(store.listEvents(run.id).filter((event) => event.type === "supervisor.approval.requested")).toHaveLength(1);

    await expect(service.approveRunApproval(approval.id)).resolves.toMatchObject({ status: "running", attempt: 2 });
    expect(runtimeOptions).toHaveLength(1);
    expect(runtimes[0]!.prompts[0]).toContain("Core has bound external-action approval to current Attempt 2");
    expect(runtimeOptions[0]!.liveContext?.()).toContain('EXTERNAL_ACTION_AUTHORIZATION: {"attempt":2,"status":"approved_for_current_attempt"}');
    expect(runtimeOptions[0]!.liveContext?.()).toContain("do not ask for approval text, IDs, tokens, or receipts");
    await service.closeRuntimes();
    store.close();
  });

  it("approval-resumes an external-action Run after a resumable timeout failure", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "external_action", sideEffectRisk: "external_high", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "external deployment",
    } as const;
    const contract = {
      sourceInput: "deploy", summary: "deploy", objectives: [{ id: "o1", summary: "deploy", timing: "current" as const, kind: "release" as const }],
      acceptanceCriteria: ["Deployment is verified"], scope: "production", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "deploy", undefined, contract);
    transitionTaskRun(store, run.id, "fail", "Run exceeded its idle timeout", { reason: "idle_timeout" });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });

    await expect(service.resume(run.id)).resolves.toMatchObject({ status: "blocked", attempt: 1, resumable: true });
    const approval = store.listApprovalRequests(run.id).find((item) => item.status === "pending")!;
    await expect(service.approveRunApproval(approval.id)).resolves.toMatchObject({ status: "running", attempt: 2 });
    await service.closeRuntimes();
    store.close();
  });

  it("rolls back a timeout resume approval when its blocked boundary fails and retries cleanly", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "external_action", sideEffectRisk: "external_high", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "external deployment",
    } as const;
    const contract = {
      sourceInput: "deploy", summary: "deploy", objectives: [{ id: "o1", summary: "deploy", timing: "current" as const, kind: "release" as const }],
      acceptanceCriteria: ["Deployment is verified"], scope: "production", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "deploy", undefined, contract);
    transitionTaskRun(store, run.id, "fail", "Run exceeded its hard timeout", { reason: "hard_timeout" });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });
    store.db.exec(`CREATE TEMP TRIGGER reject_external_resume_boundary BEFORE UPDATE OF status ON runs
      WHEN NEW.status='blocked' AND OLD.status='failed'
      BEGIN SELECT RAISE(ABORT,'reject external resume boundary'); END`);

    await expect(service.resume(run.id)).rejects.toThrow("reject external resume boundary");
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", attempt: 1 });
    expect(store.listApprovalRequests(run.id)).toEqual([]);
    expect(store.listSupervisorDecisions(run.id)).toEqual([]);
    expect(store.listEvents(run.id).filter((event) => event.type === "supervisor.approval.requested")).toHaveLength(0);
    store.db.exec("DROP TRIGGER reject_external_resume_boundary");

    await expect(service.resume(run.id)).resolves.toMatchObject({ status: "blocked", attempt: 1 });
    const approval = store.listApprovalRequests(run.id).find((item) => item.status === "pending")!;
    expect(store.listApprovalRequests(run.id).filter((item) => item.status === "pending")).toHaveLength(1);
    expect(store.listEvents(run.id).filter((event) => event.type === "supervisor.approval.requested")).toHaveLength(1);
    expect(store.listSupervisorDecisions(run.id).find((decision) => decision.id === approval.decisionId))
      .toMatchObject({ status: "executed" });
    await expect(service.approveRunApproval(approval.id)).resolves.toMatchObject({ status: "running", attempt: 2 });
    await service.closeRuntimes();
    store.close();
  });

  it("rejects a generic resume approval as external-action Attempt authority", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "external_action", sideEffectRisk: "external_high", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "external deployment",
    } as const;
    const contract = {
      sourceInput: "deploy", summary: "deploy", objectives: [{ id: "o1", summary: "deploy", timing: "current" as const, kind: "release" as const }],
      acceptanceCriteria: ["Deployment is verified"], scope: "production", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "deploy", undefined, contract);
    transitionTaskRun(store, run.id, "block", "Approval required");
    const decision = new TaskRunSupervisor(store, reviewer()).proposeExternalActionStart(run.id, "generic resume fixture");
    const generic = store.ensureApprovalRequest(run.id, decision.id, "generic resume approval");
    store.resolveApprovalRequest(generic.id, "approved");
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });

    await expect(service.resume(run.id, { approvalId: generic.id }))
      .rejects.toThrow("requires approval bound to its next Attempt");
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked", attempt: 1 });
    await service.closeRuntimes();
    store.close();
  });

  it("cancels a legacy queued external-action continuation instead of advancing Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "external_action", sideEffectRisk: "external_high", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "external deployment",
    } as const;
    const contract = {
      sourceInput: "deploy", summary: "deploy", objectives: [{ id: "o1", summary: "deploy", timing: "current" as const, kind: "release" as const }],
      acceptanceCriteria: ["Deployment is verified"], scope: "production", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "deploy", undefined, contract);
    transitionTaskRun(store, run.id, "block", "legacy continuation fixture");
    const continuation = store.queueContinuation(run.id, "legacy external continuation");
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new DeferredRuntime(); },
    });

    service.recoverContinuations();
    await vi.waitFor(() => expect(store.listContinuations(run.id)[0]?.status).toBe("cancelled"));
    expect(store.listContinuations(run.id)[0]).toMatchObject({
      id: continuation.id,
      error: "External-action continuation requires a fresh Attempt-bound approval",
    });
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(runtimeCalls).toBe(0);
    expect(store.listEvents(run.id).at(-1)).toMatchObject({
      type: "continuation.stalled",
      data: { reason: "external_action_reapproval_required", attempt: 1 },
    });
    await service.closeRuntimes();
    store.close();
  });

  it("requires fresh approval when a prior Attempt discovered external authority dynamically", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const policy = {
      mode: "workspace_mutation", sideEffectRisk: "workspace", evidencePolicy: "trusted_check",
      reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "local change",
    } as const;
    const contract = {
      sourceInput: "update", summary: "update", objectives: [{ id: "o1", summary: "update", timing: "current" as const, kind: "change" as const }],
      acceptanceCriteria: ["Update is verified"], scope: "workspace", nonGoals: [], sourceInboxIds: [],
      parentRunId: null, relation: "independent" as const, intent: "new_task" as const,
      decisionReason: "test", routerVersion: "test", executionPolicy: policy,
    };
    const run = store.createRun(session.id, "update", undefined, contract);
    const supervisor = new TaskRunSupervisor(store, reviewer());
    const priorDecision = supervisor.proposeExternalActionStart(run.id, "discovered remote publish tool");
    const priorApproval = store.ensureApprovalRequest(run.id, priorDecision.id, "approve discovered remote tool", {
      actionType: "execute_external_action",
      targetType: "taskrun",
      targetId: run.id,
      metadata: { sessionId: session.id, approvedAttempt: 1 },
    });
    store.resolveApprovalRequest(priorApproval.id, "approved");
    transitionTaskRun(store, run.id, "block", "manual reconciliation required");
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });

    await expect(service.resume(run.id)).resolves.toMatchObject({ status: "blocked", attempt: 1 });
    expect(store.listApprovalRequests(run.id).find((approval) => approval.status === "pending")).toMatchObject({
      actionType: "execute_external_action",
      metadata: { approvedAttempt: 2, requestedAttempt: 1, manualResumeRequested: true },
    });
    await service.closeRuntimes();
    store.close();
  });

  it("throttles partial checkpoints and persists tool boundaries immediately", async () => {
    const store = new Store(":memory:");
    const writes = vi.spyOn(store, "upsertCheckpoint");
    const session = store.createSession();
    let runtime!: CheckpointRuntime;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => runtime = new CheckpointRuntime(options)
    });
    const run = await service.start(session.id, "checkpoint stream");
    expect(writes).toHaveBeenCalledTimes(1);
    runtime.emit("runtime.queue", { pendingMessageCount: 0 });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(writes).toHaveBeenCalledTimes(1);
    runtime.emit("message.delta", { delta: "A", ordinal: 1 });
    runtime.emit("message.delta", { delta: "B", ordinal: 1 });
    expect(store.getCheckpoint(run.id)).toMatchObject({ active: true, assistantPartial: "", lastEventSeq: 2 });
    expect(writes).toHaveBeenCalledTimes(1);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(store.getCheckpoint(run.id)).toMatchObject({ assistantPartial: "AB", lastEventSeq: 5 });
    expect(writes).toHaveBeenCalledTimes(2);
    runtime.emit("tool.started", { toolCallId: "call-1", toolName: "read", args: { path: "/private/workspace/credential.json", content: "Bearer secret-token" } });
    expect(store.getCheckpoint(run.id)?.currentTool).toMatchObject({ toolCallId: "call-1", toolName: "read", startedAt: expect.any(Number), lastActivityAt: expect.any(Number) });
    expect(JSON.stringify(store.getCheckpoint(run.id)?.currentTool)).not.toContain("secret-token");
    expect(writes).toHaveBeenCalledTimes(3);
    const startedActivityAt = store.getCheckpoint(run.id)?.currentTool?.lastActivityAt;
    runtime.emit("tool.progress", { toolCallId: "call-1", toolName: "read", summary: "API key: secret-output" });
    expect(store.getCheckpoint(run.id)?.currentTool).toMatchObject({ lastActivityAt: startedActivityAt });
    expect(JSON.stringify(store.getCheckpoint(run.id)?.currentTool)).not.toContain("secret-output");
    expect(writes).toHaveBeenCalledTimes(3);
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(store.getCheckpoint(run.id)?.currentTool).toMatchObject({ lastActivityAt: expect.any(Number) });
    expect(writes).toHaveBeenCalledTimes(4);
    runtime.emit("tool.completed", { toolCallId: "call-1", toolName: "read", isError: false });
    expect(store.getCheckpoint(run.id)?.currentTool).toBeNull();
    expect(writes).toHaveBeenCalledTimes(5);
    await service.closeRuntimes();
    expect(store.getCheckpoint(run.id)?.active).toBe(false);
    store.close();
  });

  it("uses the durable completed message as the final candidate when runtime history ends with an empty assistant shell", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const complete = "Root cause found and fixed. The durable completed response is preserved and the regression test passed.";
    const runtimeFactory: RuntimeFactory = (options) => ({
      async prompt() {
        const active = store.getActiveRun(session.id)!;
        store.upsertPlanItem(active.id, { key: "done", title: "Done", status: "done", required: true, position: 1 });
        upsertTrustedCheck(store, active.id, { key: "verify", title: "Verify", command: "npm test", output: "regression test passed" });
        options.eventSink.publish("message.started", { ordinal: 1 });
        options.eventSink.publish("message.delta", { ordinal: 1, delta: complete });
        options.eventSink.publish("message.completed", { ordinal: 1, content: complete, willRetry: false });
      },
      async steer() { return "accepted" as const; },
      abort() {},
      async dispose() { await this.abort(); },
      getMessages() { return [assistantMessage(complete), assistantMessage("")]; },
      getError() { return undefined; },
    });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: runtimeFactory
    });
    const run = await service.start(session.id, "find and fix the missing final response");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.getRun(run.id)?.status).toBe("completed");
    expect(store.listMessages(session.id).at(-1)).toMatchObject({ role: "assistant", content: complete });
    await service.closeRuntimes(); store.close();
  });

  it.each(["empty reply", "unanswered user", "tool call"] as const)("rejects intermediate text when the final turn ends with %s", async (ending) => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimeFactory: RuntimeFactory = () => ({
      async prompt() {},
      async steer() { return "accepted" as const; },
      abort() {},
      async dispose() {},
      getMessages(): RuntimeMessage[] {
        const previous = assistantMessage("obsolete intermediate response");
        if (ending === "unanswered user") return [previous, { role: "user", content: "pending input", timestamp: 2 }];
        if (ending === "tool call" && previous.role === "assistant") {
          return [{ ...previous, content: [...previous.content, { type: "toolCall", name: "read", id: "read", arguments: {} }] }];
        }
        return [previous, assistantMessage("")];
      },
      getError() { return undefined; },
    });
    const service = createCoreApplication({ persistence: corePersistence(store), workspace: "/tmp", runtimeFactory });
    const admitted = await service.enqueueSessionInput(
      session.id,
      "分析当前实现并给出最终结果",
      "empty-final-assistant-candidate",
      undefined,
      "off",
    );
    await vi.waitFor(() => expect(store.getRun(admitted.run!.id)?.status).toBe("blocked"));
    expect(store.getRun(admitted.run!.id)?.supervision.latestDecision).toMatchObject({
      action: "block_taskrun",
      reasonCode: "runtime_candidate_integrity_failed",
      evaluator: "system",
    });
    expect(store.listMessages(session.id).some((message) => message.role === "assistant")).toBe(false);
    await service.closeRuntimes(); store.close();
  });

  it.each(["empty completion", "newer partial"])("does not promote an uncommitted streamed partial into a Gate-off candidate (%s)", async (boundary) => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimeFactory: RuntimeFactory = (options) => ({
      async prompt() {
        if (boundary === "newer partial") {
          options.eventSink.publish("message.started", { ordinal: 1 });
          options.eventSink.publish("message.completed", { ordinal: 1, content: "older committed answer", willRetry: false });
        }
        options.eventSink.publish("message.started", { ordinal: 1 });
        options.eventSink.publish("message.delta", { ordinal: 1, delta: "uncommitted provider partial" });
        if (boundary === "empty completion") options.eventSink.publish("message.completed", { ordinal: 1, content: "", willRetry: false });
      },
      async steer() { return "settled" as const; },
      abort() {},
      async dispose() {},
      getMessages() { return [assistantMessage("")]; },
      getError() { return undefined; },
    });
    const service = createCoreApplication({ persistence: corePersistence(store), workspace: "/tmp", runtimeFactory });
    try {
      const admitted = await service.enqueueSessionInput(session.id, "give a final response", "uncommitted-partial", undefined, "off");
      await vi.waitFor(() => expect(store.getRun(admitted.run!.id)?.status).toBe("blocked"));
      expect(store.listMessages(session.id).some((message) => message.content === "uncommitted provider partial")).toBe(false);
      expect(store.listMessages(session.id).some((message) => message.content === "older committed answer")).toBe(false);
    } finally { await service.closeRuntimes(); store.close(); }
  });

  it("resets the durable partial when a new assistant message starts", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: CheckpointRuntime;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => runtime = new CheckpointRuntime(options)
    });
    const run = await service.start(session.id, "multi-message stream");
    runtime.emit("message.started", { ordinal: 1 });
    runtime.emit("message.delta", { delta: "first answer", ordinal: 1 });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(store.getCheckpoint(run.id)?.assistantPartial).toBe("first answer");
    runtime.emit("message.started", { ordinal: 2 });
    runtime.emit("message.delta", { delta: "replacement", ordinal: 2 });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(store.getCheckpoint(run.id)?.assistantPartial).toBe("replacement");
    await service.closeRuntimes();
    store.close();
  });

  it("never completes a Gate-off Run with an empty provider candidate", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtimeFactory: RuntimeFactory = () => ({
      async prompt() {},
      async steer() { return "accepted" as const; },
      abort() {},
      async dispose() {},
      getMessages() { return [assistantMessage("")]; },
      getError() { return undefined; },
      getProviderFailure() { return { kind: "empty_response", retryable: true }; },
    });
    const service = createCoreApplication({ persistence: corePersistence(store), workspace: "/tmp", runtimeFactory });
    const admitted = await service.enqueueSessionInput(session.id, "分析当前实现并给出结果", "gate-off-empty-candidate", undefined, "off");
    await new Promise((resolve) => setTimeout(resolve, 20));
    const run = store.getRun(admitted.run!.id)!;
    expect(run.status).toBe("blocked");
    expect(run.supervision.latestDecision).toMatchObject({
      action: "block_taskrun",
      reasonCode: "runtime_candidate_integrity_failed",
      evaluator: "system",
    });
    expect(store.listMessages(session.id).some((message) => message.role === "assistant")).toBe(false);
    store.close();
  });

  it("never completes a Gate-off Run with a token-truncated provider candidate", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let semanticReviews = 0;
    const runtimeFactory: RuntimeFactory = () => ({
      async prompt() {},
      async steer() { return "accepted" as const; },
      abort() {},
      async dispose() {},
      getMessages() { return [assistantMessage("A substantive but truncated result", "length")]; },
      getError() { return undefined; },
    });
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp", runtimeFactory,
      runtimeDefaults: { supervisorReviewer: {
        evaluator: "llm", model: "must-not-run",
        async reviewSettled() { semanticReviews += 1; return passingTestAudit(); },
        async reviewAttemptFailure() { throw new Error("must not classify deterministic candidate integrity"); },
      } },
    });
    const admitted = await service.enqueueSessionInput(session.id, "分析当前实现并给出结果", "gate-off-truncated-candidate", undefined, "off");
    await vi.waitFor(() => expect(store.getRun(admitted.run!.id)?.status).toBe("blocked"));
    const run = store.getRun(admitted.run!.id)!;
    expect(run.supervision.latestDecision).toMatchObject({
      action: "block_taskrun",
      reasonCode: "runtime_candidate_integrity_failed",
      evaluator: "system",
    });
    expect(corePersistence(store).attempts.getCandidateForAttempt(`attempt:${run.id}:1` as never))
      .toMatchObject({ status: "rejected", response: "A substantive but truncated result" });
    expect(semanticReviews).toBe(0);
    expect(store.listMessages(session.id).some((message) => message.role === "assistant")).toBe(false);
    store.close();
  });

  it("retries only the preserved Candidate review and completes the same Attempt without launching another Runtime", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeCalls = 0;
    let reviewCalls = 0;
    const reviewSettled: SupervisorReviewer["reviewSettled"] = async ({ run }) => {
      reviewCalls += 1;
      return reviewCalls === 1
        ? transportUnavailableAudit(run.contract?.acceptanceCriteria ?? [])
        : passingTestAudit();
    };
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp",
      runtimeFactory: () => {
        runtimeCalls += 1;
        return new FakeRuntime([assistantMessage("The preserved Candidate is complete.")]);
      },
      runtimeDefaults: { supervisorReviewer: {
        evaluator: "llm", model: "scripted-reviewer",
        reviewSettled, reviewRelaxed: reviewSettled,
        async reviewAttemptFailure() { throw new Error("unused"); },
      } },
    });

    const admitted = await service.enqueueSessionInput(
      session.id, "Return a complete short result", "supervisor-review-retry-runtime", undefined, "relaxed",
    );
    await vi.waitFor(() => expect(store.getRun(admitted.run!.id)?.status).toBe("blocked"));
    const blockedRun = store.getRun(admitted.run!.id)!;
    const attempt = corePersistence(store).attempts.getAttemptForRun(blockedRun.id, blockedRun.attempt)!;
    const candidate = corePersistence(store).attempts.getCandidateForAttempt(attempt.id)!;
    const recovery = service.getSupervisorReviewRecovery(blockedRun.id);
    expect(recovery).toMatchObject({
      eligible: true,
      reasonCode: "supervisor_transport_unavailable",
      failedDecisionId: blockedRun.supervision.latestDecision?.id,
      reviewRevision: expect.stringMatching(/^supervisor-review-v1:[0-9a-f]{64}$/),
    });

    const result = await service.retrySupervisorReview({
      runId: blockedRun.id,
      expectedAttemptId: attempt.id,
      expectedReviewRevision: recovery.reviewRevision!,
      actorId: "operator:test",
      reason: "The independent reviewer is available again.",
    });

    expect(result).toMatchObject({
      taskRunId: blockedRun.id, attemptId: attempt.id, attemptCreated: false,
      reviewOutcome: "completed", completionGatePassed: true, taskRunStatus: "completed",
      previousDecisionId: recovery.failedDecisionId,
    });
    expect(store.getRun(blockedRun.id)).toMatchObject({ status: "completed", attempt: blockedRun.attempt });
    expect(corePersistence(store).attempts.getCandidateForAttempt(attempt.id)).toMatchObject({
      id: candidate.id, responseHash: candidate.responseHash, status: "accepted",
    });
    expect(store.listSupervisorDecisions(blockedRun.id)).toHaveLength(2);
    expect(new Set(store.listSupervisorDecisions(blockedRun.id).map((item) => item.checkpointSeq)).size).toBe(2);
    expect(store.listEvents(blockedRun.id).at(-1)).toMatchObject({
      type: "run.completed",
      data: {
        attemptId: attempt.id, candidateResultId: candidate.id,
        actorId: "operator:test", supervisorReviewRetried: true,
      },
    });
    expect(store.listMessages(session.id).filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(runtimeCalls).toBe(1);
    expect(reviewCalls).toBe(2);
    await service.closeRuntimes();
    store.close();
  });

  it("keeps the same Candidate retryable after another transport failure and never auto-starts semantic repair", async () => {
    const store = new Store(":memory:");
    const blocked = blockCandidateForUncertainty(store, {
      decision: {
        reasonCode: "supervisor_transport_unavailable",
        rationale: "The independent reviewer transport was unavailable.",
        evaluator: "system",
        evaluatorModel: "deterministic-transport-recovery-v1",
        epistemicStatus: "degraded",
      },
    });
    let runtimeCalls = 0;
    let reviewCalls = 0;
    const audits = [transportUnavailableAudit(blocked.criteria), continuationAudit("A semantic correction is required.")];
    const reviewSettled: SupervisorReviewer["reviewSettled"] = async () => structuredClone(audits[reviewCalls++]!);
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new DeferredRuntime(); },
      runtimeDefaults: { supervisorReviewer: {
        evaluator: "llm", model: "scripted-reviewer",
        reviewSettled, reviewRelaxed: reviewSettled,
        async reviewAttemptFailure() { throw new Error("unused"); },
      } },
    });
    const originalAttempt = corePersistence(store).attempts.getAttemptForRun(blocked.run.id, 1)!;
    const firstRecovery = service.getSupervisorReviewRecovery(blocked.run.id);
    const unavailable = await service.retrySupervisorReview({
      runId: blocked.run.id, expectedAttemptId: originalAttempt.id,
      expectedReviewRevision: firstRecovery.reviewRevision!, actorId: "operator:test",
      reason: "Retry after provider recovery was reported.",
    });
    expect(unavailable).toMatchObject({
      reviewOutcome: "transport_unavailable", taskRunStatus: "blocked", attemptCreated: false,
      nextReviewRevision: expect.stringMatching(/^supervisor-review-v1:[0-9a-f]{64}$/),
    });
    expect(unavailable.nextReviewRevision).not.toBe(firstRecovery.reviewRevision);
    expect(corePersistence(store).attempts.getAttemptForRun(blocked.run.id, 1)).toMatchObject({
      id: originalAttempt.id, version: originalAttempt.version, status: "blocked", active: false,
    });
    expect(corePersistence(store).attempts.getCandidateForAttempt(originalAttempt.id)).toMatchObject({
      id: blocked.candidate.id, status: "rejected", responseHash: blocked.candidate.responseHash,
    });

    const semanticGap = await service.retrySupervisorReview({
      runId: blocked.run.id, expectedAttemptId: originalAttempt.id,
      expectedReviewRevision: unavailable.nextReviewRevision!, actorId: "operator:test",
      reason: "Retry the independent review once more.",
    });
    expect(semanticGap).toMatchObject({
      reviewOutcome: "blocked", taskRunStatus: "blocked", attemptCreated: false,
      completionGatePassed: false,
    });
    expect(semanticGap).not.toHaveProperty("nextReviewRevision");
    expect(store.getRun(blocked.run.id)).toMatchObject({
      status: "blocked", attempt: 1,
      supervision: { latestDecision: { action: "block_taskrun", reasonCode: "auto_fixable_gate_failures", status: "executed" } },
      continuations: [],
    });
    expect(service.getSupervisorReviewRecovery(blocked.run.id)).toMatchObject({
      eligible: false, reasonCode: "supervisor_review_not_transport_failure", reviewRevision: null,
    });
    expect(corePersistence(store).attempts.getCandidateForAttempt(originalAttempt.id)?.status).toBe("rejected");
    expect(runtimeCalls).toBe(0);
    expect(reviewCalls).toBe(2);
    await service.closeRuntimes();
    store.close();
  });

  it("fails closed when persisted review state is incomplete or a transport verdict claims completion", async () => {
    const unavailableStore = new Store(":memory:");
    const unavailable = blockCandidateForUncertainty(unavailableStore, {
      decision: { reasonCode: "supervisor_transport_unavailable" },
    });
    const unavailableService = createCoreApplication({
      persistence: corePersistence(unavailableStore), workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
    });
    unavailableStore.db.prepare("UPDATE runs SET attempt=attempt+1 WHERE id=?").run(unavailable.run.id);
    expect(unavailableService.getSupervisorReviewRecovery(unavailable.run.id)).toMatchObject({
      eligible: false, reasonCode: "supervisor_review_state_unavailable", reviewRevision: null,
    });
    await unavailableService.closeRuntimes();
    unavailableStore.close();

    const contradictoryStore = new Store(":memory:");
    const contradictory = blockCandidateForUncertainty(contradictoryStore, {
      decision: { reasonCode: "supervisor_transport_unavailable" },
    });
    const contradictoryAudit = passingTestAudit();
    contradictoryAudit.reasonCode = "supervisor_transport_unavailable";
    const contradictoryService = createCoreApplication({
      persistence: corePersistence(contradictoryStore), workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime(),
      runtimeDefaults: { supervisorReviewer: reviewer(contradictoryAudit) },
    });
    const recovery = contradictoryService.getSupervisorReviewRecovery(contradictory.run.id);
    await expect(contradictoryService.retrySupervisorReview({
      runId: contradictory.run.id,
      expectedAttemptId: contradictory.attempt.id,
      expectedReviewRevision: recovery.reviewRevision!,
      actorId: "operator:test",
      reason: "Reject an internally contradictory retry verdict.",
    })).rejects.toThrow("transport unavailability with a passing Completion Gate");
    expect(contradictoryStore.getRun(contradictory.run.id)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(contradictoryStore.listSupervisorDecisions(contradictory.run.id)).toHaveLength(1);
    expect(corePersistence(contradictoryStore).attempts.getCandidateForAttempt(contradictory.attempt.id))
      .toMatchObject({ status: "rejected" });
    await contradictoryService.closeRuntimes();
    contradictoryStore.close();
  });

  it("discards a completed review when Resume changes the Attempt during the provider call", async () => {
    const store = new Store(":memory:");
    const blocked = blockCandidateForUncertainty(store, {
      decision: {
        reasonCode: "supervisor_transport_unavailable",
        rationale: "The independent reviewer transport was unavailable.",
        evaluator: "system",
        evaluatorModel: "deterministic-transport-recovery-v1",
        epistemicStatus: "degraded",
      },
    });
    let releaseReview!: () => void;
    let markReviewStarted!: () => void;
    const reviewStarted = new Promise<void>((resolve) => { markReviewStarted = resolve; });
    const reviewSettled: SupervisorReviewer["reviewSettled"] = async () => {
      markReviewStarted();
      await new Promise<void>((resolve) => { releaseReview = resolve; });
      return passingTestAudit();
    };
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new DeferredRuntime(); },
      runtimeDefaults: { supervisorReviewer: {
        evaluator: "llm", model: "latched-reviewer",
        reviewSettled, reviewRelaxed: reviewSettled,
        async reviewAttemptFailure() { throw new Error("unused"); },
      } },
    });
    const attempt = corePersistence(store).attempts.getAttemptForRun(blocked.run.id, 1)!;
    const recovery = service.getSupervisorReviewRecovery(blocked.run.id);
    const retry = service.retrySupervisorReview({
      runId: blocked.run.id, expectedAttemptId: attempt.id,
      expectedReviewRevision: recovery.reviewRevision!, actorId: "operator:test",
      reason: "Retry while another operator action may race.",
    });
    await reviewStarted;
    await expect(service.resume(blocked.run.id)).resolves.toMatchObject({ status: "running", attempt: 2 });
    releaseReview();
    await expect(retry).rejects.toMatchObject({ code: "task_run.supervisor_review_stale" });

    expect(store.getRun(blocked.run.id)).toMatchObject({ status: "running", attempt: 2 });
    expect(store.listSupervisorDecisions(blocked.run.id)).toHaveLength(1);
    expect(store.listLatestGateEvaluations(blocked.run.id).map((gate) => gate.id).sort())
      .toEqual(blocked.gates.map((gate) => gate.id).sort());
    expect(corePersistence(store).attempts.getCandidateForAttempt(attempt.id)).toMatchObject({
      id: blocked.candidate.id, status: "rejected",
    });
    expect(runtimeCalls).toBe(1);
    await service.closeRuntimes();
    store.close();
  });

  it("reconstructs review recovery for a transport-blocked Run persisted before the command existed", async () => {
    const { mkdtemp, rm } = await import("node:fs/promises");
    const directory = await mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/tagent-review-retry-upgrade-`);
    const filename = `${directory}/tagent.db`;
    let service: ReturnType<typeof createCoreApplication> | undefined;
    let reopened: Store | undefined;
    try {
      const original = new Store(filename);
      const blocked = blockCandidateForUncertainty(original, {
        requestId: "persisted-before-review-retry",
        decision: {
          reasonCode: "supervisor_transport_unavailable",
          evaluator: "system",
          evaluatorModel: "deterministic-transport-recovery-v1",
          epistemicStatus: "degraded",
        },
      });
      original.claimTaskRunCommand({
        principalId: "gateway-upgrade-test",
        taskRunId: blocked.run.id,
        commandId: "interrupted-review-command",
        commandType: "task_run.retry_supervisor_review",
        canonicalPayload: JSON.stringify({ type: "task_run.retry_supervisor_review" }),
        targetAttemptId: blocked.attempt.id,
        requestId: "interrupted-review-command",
      });
      original.close();

      reopened = new Store(filename);
      expect(reopened.getTaskRunCommand(
        "gateway-upgrade-test", blocked.run.id, "interrupted-review-command",
      )).toMatchObject({ state: "outcome_unknown" });
      service = createCoreApplication({
        persistence: corePersistence(reopened), workspace: directory,
        runtimeFactory: () => new DeferredRuntime(),
        runtimeDefaults: { supervisorReviewer: reviewer(passingTestAudit()) },
      });
      const recovery = service.getSupervisorReviewRecovery(blocked.run.id);
      expect(recovery).toMatchObject({
        eligible: true, failedDecisionId: blocked.decision.id,
        reviewRevision: expect.stringMatching(/^supervisor-review-v1:[0-9a-f]{64}$/),
      });
      await expect(service.retrySupervisorReview({
        runId: blocked.run.id,
        expectedAttemptId: blocked.attempt.id,
        expectedReviewRevision: recovery.reviewRevision!,
        actorId: "operator:upgrade-test",
        reason: "Retry a Candidate persisted by the prior release.",
      })).resolves.toMatchObject({ reviewOutcome: "completed", attemptCreated: false });
      expect(reopened.getSchemaVersion()).toBe(3);
      expect(reopened.getRun(blocked.run.id)).toMatchObject({ status: "completed", attempt: 1 });
    } finally {
      await service?.closeRuntimes();
      reopened?.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("re-adjudicates the same blocked Candidate after the final uncertainty acceptance without launching an Agent", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const blocked = blockCandidateForUncertainty(store, { sessionId: session.id });
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new DeferredRuntime(); },
    });

    const accepted = service.acceptRunUncertainty({
      decisionId: "accept-final-uncertainty", runId: blocked.run.id, criterionId: "ac-1",
      actorId: "operator:test", rationale: "The upstream remains unavailable.", scope: "This TaskRun only.",
    });

    expect(accepted).toMatchObject({ criterionId: "ac-1", runCompleted: true });
    expect(store.getRun(blocked.run.id)).toMatchObject({
      status: "completed", phase: "done", attempt: 1, blockedReason: "",
      supervision: {
        latestDecision: { action: "complete_taskrun", reasonCode: "accepted_uncertainty_readjudicated", evaluator: "system", status: "executed" },
        unresolvedUncertainties: [],
      },
    });
    expect(corePersistence(store).attempts.getAttemptForRun(blocked.run.id, 1)).toMatchObject({ status: "completed", active: false });
    expect(corePersistence(store).attempts.getCandidateForAttempt(blocked.candidate.attemptId)).toMatchObject({
      id: blocked.candidate.id, status: "accepted", responseHash: blocked.candidate.responseHash,
    });
    expect(store.listEvents(blocked.run.id).map((event) => event.type)).toEqual(expect.arrayContaining(["message.rejected", "run.blocked", "run.completed"]));
    expect(store.listEvents(blocked.run.id).at(-1)).toMatchObject({
      type: "run.completed", data: { candidateResultId: blocked.candidate.id, reAdjudicated: true },
    });
    expect(store.listMessages(session.id).filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(runtimeCalls).toBe(0);
    await expect(service.resume(blocked.run.id)).rejects.toThrow("cannot continue TaskRun from completed");
    await service.closeRuntimes();
    store.close();
  });

  it("keeps a Candidate blocked after partial uncertainty acceptance and completes after the final acceptance", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const blocked = blockCandidateForUncertainty(store, { sessionId: session.id, statuses: ["unsupported", "blocked"] });
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new DeferredRuntime(); },
    });
    const first = service.acceptRunUncertainty({
      decisionId: "accept-one", runId: blocked.run.id, criterionId: "ac-1", actorId: "operator:test",
      rationale: "Criterion one is irreducibly unavailable.", scope: "Criterion one only.",
    });
    expect(first.runCompleted).toBe(false);
    expect(store.getRun(blocked.run.id)?.status).toBe("blocked");
    expect(corePersistence(store).attempts.getCandidateForAttempt(blocked.candidate.attemptId)?.status).toBe("rejected");

    const secondInput = {
      decisionId: "accept-two", runId: blocked.run.id, criterionId: "ac-2", actorId: "operator:test",
      rationale: "Criterion two is blocked by the external source.", scope: "Criterion two only.",
    };
    expect(service.acceptRunUncertainty(secondInput)).toMatchObject({ runCompleted: true });
    expect(service.acceptRunUncertainty(secondInput)).toMatchObject({ runCompleted: true });
    expect(store.listAcceptedUncertainties(blocked.run.id)).toHaveLength(2);
    expect(store.listEvents(blocked.run.id).filter((event) => event.type === "run.completed")).toHaveLength(1);
    expect(store.listMessages(session.id).filter((message) => message.role === "assistant")).toHaveLength(1);
    expect(store.getRun(blocked.run.id)?.supervision.latestGates.find((gate) => gate.gateType === "contract"))
      .toMatchObject({
        evaluator: "system", evaluatorModel: "accepted-uncertainty-readjudication-v1", passed: true,
        criterionCoverage: [{ acceptedUncertaintyId: first.id }, { acceptedUncertaintyId: `uncertainty:${blocked.run.id}:accept-two` }],
      });
    expect(runtimeCalls).toBe(0);
    await service.closeRuntimes();
    store.close();
  });

  it("rolls back uncertainty acceptance when re-adjudication loses atomic authority, and rejects acceptance after resume wins", async () => {
    const store = new Store(":memory:");
    const blocked = blockCandidateForUncertainty(store);
    const service = createCoreApplication({
      persistence: corePersistence(store), workspace: "/tmp", runtimeFactory: () => new DeferredRuntime(),
    });
    store.db.exec(`CREATE TEMP TRIGGER reject_uncertainty_readjudication BEFORE UPDATE OF status ON candidate_results
      WHEN OLD.status='rejected' AND NEW.status='accepted'
      BEGIN SELECT RAISE(ABORT,'reject uncertainty readjudication'); END`);
    const input = {
      decisionId: "atomic-accept", runId: blocked.run.id, criterionId: "ac-1", actorId: "operator:test",
      rationale: "The upstream remains unavailable.", scope: "This TaskRun only.",
    };
    expect(() => service.acceptRunUncertainty(input)).toThrow("reject uncertainty readjudication");
    expect(store.listAcceptedUncertainties(blocked.run.id)).toEqual([]);
    expect(store.getRun(blocked.run.id)?.status).toBe("blocked");
    expect(store.listSupervisorDecisions(blocked.run.id)).toHaveLength(1);
    expect(store.listLatestGateEvaluations(blocked.run.id).every((gate) => gate.evaluatorModel === "fixture-supervisor")).toBe(true);
    store.db.exec("DROP TRIGGER reject_uncertainty_readjudication");

    const resumed = await service.resume(blocked.run.id);
    expect(resumed).toMatchObject({ status: "running", attempt: 2 });
    expect(() => service.acceptRunUncertainty(input)).toThrow("requires a blocked TaskRun Candidate");
    expect(store.listAcceptedUncertainties(blocked.run.id)).toEqual([]);
    await service.closeRuntimes();
    store.close();
  });

  it("clears an inactive partial across restart and starts resume with a fresh checkpoint", async () => {
    const directory = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/tagent-checkpoint-restart-`));
    const filename = `${directory}/tagent.db`;
    const firstStore = new Store(filename);
    const session = firstStore.createSession();
    const run = firstStore.createRun(session.id, "restart checkpoint");
    firstStore.upsertCheckpoint({ runId: run.id, attempt: 1, active: true, assistantPartial: "partial answer", currentTool: { toolCallId: "call-1", toolName: "bash" }, lastEventSeq: 7, lastTranscriptSeq: 2 });
    firstStore.close();

    const secondStore = new Store(filename);
    const service = createCoreApplication({
      persistence: corePersistence(secondStore),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    expect(secondStore.getRun(run.id)).toMatchObject({ status: "interrupted", checkpoint: { active: false, assistantPartial: "", currentTool: null, attempt: 1 } });
    const resumed = await service.resume(run.id);
    expect(resumed).toMatchObject({ status: "running", attempt: 2, checkpoint: { active: true, assistantPartial: "", currentTool: null, attempt: 2 } });
    await service.closeRuntimes();
    secondStore.close();
  });

  it("constructs agents through the injected runtime factory", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new FakeRuntime([assistantMessage("done")]);
    const factory: RuntimeFactory = vi.fn(() => runtime);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: factory,
      runtimeDefaults: { maxContinuations: 0, supervisorReviewer: reviewer(continuationAudit()) }
    });
    const run = await service.start(session.id, "test factory");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(factory).toHaveBeenCalledOnce();
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]).toContain("test factory");
    expect(store.getRun(run.id)?.status).toBe("blocked");
    store.close();
  });

  it("keeps the system prompt stable across Attempts and partitions stable and live Run context", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const systemPrompts: string[] = [];
    const attemptContexts: string[] = [];
    const liveContexts: string[] = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        systemPrompts.push(options.systemPrompt);
        attemptContexts.push(options.attemptContext ?? "");
        liveContexts.push(options.liveContext?.() ?? "");
        return new CallbackRuntime(assistantMessage("candidate"), () => {
          store.upsertPlanItem(options.token.runId, { key: "work", title: "Work", status: "done", required: true, position: 1 });
        });
      },
      runtimeDefaults: { maxContinuations: 0, supervisorReviewer: reviewer(continuationAudit(), passingTestAudit()) }
    });

    const run = await service.start(session.id, "stable-prefix-regression-marker");
    await vi.waitFor(() => expect(store.getRun(run.id)?.status).toBe("blocked"));
    await service.resume(run.id);
    await vi.waitFor(() => expect(systemPrompts).toHaveLength(2));

    expect(systemPrompts).toHaveLength(2);
    expect(systemPrompts[1]).toBe(systemPrompts[0]);
    expect(systemPrompts[0]).not.toContain("Active TaskRun");
    expect(systemPrompts[0]).not.toContain("stable-prefix-regression-marker");
    expect(attemptContexts[0]).toContain('"attempt":1');
    expect(attemptContexts[1]).toContain('"attempt":2');
    expect(attemptContexts[1]).toContain("TAGENT_CORE_ATTEMPT_CONTEXT");
    expect(liveContexts[1]).toContain('"attempt":2');
    expect(liveContexts[1]).toContain("TAGENT_CORE_RUNTIME_CONTEXT");
    await service.closeRuntimes();
    store.close();
  });

  it("persists provider cooldown recovery instead of immediately starting another Attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeCalls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        runtimeCalls += 1;
        return new CooldownRuntime([]);
      },
      runtimeDefaults: { maxContinuations: 2 }
    });

    const run = await service.start(session.id, "provider cooldown recovery");
    await vi.waitFor(() => expect(store.listContinuations(run.id)).toHaveLength(1));
    const continuation = store.listContinuations(run.id)[0];
    expect(store.getRun(run.id)?.status).toBe("blocked");
    expect(continuation).toMatchObject({ status: "queued", notBefore: expect.any(Number) });
    expect(continuation.notBefore).toBeGreaterThan(Date.now() + 50_000);
    expect(continuation.reason).toContain("[provider-retry:model_cooldown:");
    expect(runtimeCalls).toBe(1);
    await service.closeRuntimes();
    store.close();
  });

  it("lets manual Resume supersede a queued provider cooldown continuation", async () => {
    const store = new Store(":memory:");
    const run = store.createRun(store.createSession().id, "manual cooldown override");
    transitionTaskRun(store, run.id, "block", "model_cooldown");
    const delayed = store.queueContinuation(run.id, "delayed provider retry", Date.now() + 60_000);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });

    await service.resume(run.id);
    expect(store.getRun(run.id)).toMatchObject({ status: "running", attempt: 2 });
    expect(store.listContinuations(run.id)).toEqual([expect.objectContaining({ id: delayed.id, status: "cancelled", error: "Superseded by manual resume" })]);
    await service.closeRuntimes();
    store.close();
  });

  it("does not let an expired continuation owner complete the Run", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "expired owner completion");
    transitionTaskRun(store, run.id, "block", "gate");
    store.queueContinuation(run.id, "gate");
    let oldRuntime!: ControlledRuntime;
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        calls += 1;
        if (calls === 1)
          return oldRuntime = new ControlledRuntime([assistantMessage("late")]);
        return new CallbackRuntime(assistantMessage("new owner"), () => {
          store.upsertPlanItem(run.id, { key: "recover", title: "Recover", status: "done", required: true, position: 1 });
        });
      },
      runtimeDefaults: { maxContinuations: 1 }
    });
    service.recoverContinuations();
    await new Promise((resolve) => setTimeout(resolve, 0));
    const active = store.listContinuations(run.id)[0];
    store.db.prepare("UPDATE run_continuations SET lease_until = ? WHERE id = ?").run(Date.now() - 1, active.id);
    oldRuntime.resolve();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(calls).toBe(2);
    expect(store.getRun(run.id)).toMatchObject({ status: "completed", attempt: 3 });
    expect(store.listEvents(run.id).filter((event) => event.type === "run.completed")).toHaveLength(1);
    await service.closeRuntimes();
    store.close();
  });

  it("runs Supervisor restart reconciliation only once per service instance", () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    service.recoverContinuations();
    const run = store.createRun(session.id, "active supervisor decision");
    const decision = new TaskRunSupervisor(store, reviewer(passingTestAudit()), { repeatedFailureThreshold: 1, maxSteersPerAttempt: 1, minEventsBetweenInterventions: 1 }).reviewCheckpoint(run.id, { runId: run.id, seq: 1, type: "tool.completed", data: { toolName: "bash", isError: true }, createdAt: Date.now() });
    expect(decision?.status).toBe("proposed");
    service.recoverContinuations();
    expect(store.listSupervisorDecisions(run.id)[0].status).toBe("proposed");
    store.close();
  });

  it("schedules recovery when a previous owner's continuation lease expires", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "delayed lease recovery");
    transitionTaskRun(store, run.id, "block", "plan missing");
    store.queueContinuation(run.id, "plan missing");
    const old = store.claimContinuation(run.id, "dead-owner", 30_000)!;
    store.db.prepare("UPDATE run_continuations SET lease_until = ? WHERE id = ?").run(Date.now() + 25, old.continuation.id);
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new CallbackRuntime(assistantMessage("recovered"), () => {
        calls += 1;
        store.upsertPlanItem(run.id, { key: "recover", title: "Recover", status: "done", required: true, position: 1 });
      }),
      runtimeDefaults: { maxContinuations: 1 }
    });
    expect(service.recoverContinuations()).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(calls).toBe(1);
    expect(store.getRun(run.id)).toMatchObject({ status: "completed", attempt: 3 });
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.recovered")).toBe(true);
    await service.closeRuntimes();
    store.close();
  });

  it("waits for asynchronous runtime aborts before closing", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new SlowAbortRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    await service.start(session.id, "graceful close");
    const closing = service.closeRuntimes();
    expect(runtime.settled).toBe(false);
    await closing;
    expect(runtime.settled).toBe(true);
    expect(store.getRun((store.listRuns(session.id)[0]).id)?.status).toBe("interrupted");
    store.close();
  });

  it("does not report service shutdown before runtime disposal reaches quiescence", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new LatchingDisposeRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    await service.start(session.id, "quiescent close");

    let closed = false;
    const closing = service.closeRuntimes().then(() => { closed = true; });
    await vi.waitFor(() => expect(runtime.disposeStarted).toBe(true));
    await Promise.resolve();
    expect(closed).toBe(false);
    expect(store.db.open).toBe(true);

    runtime.reachQuiescence();
    await closing;
    expect(closed).toBe(true);
    store.close();
  });

  it("releases a continuation lease instead of failing it during graceful close", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "close continuation");
    transitionTaskRun(store, run.id, "block", "gate");
    store.queueContinuation(run.id, "gate");
    const runtime = new SlowAbortRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    service.recoverContinuations();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.listContinuations(run.id)[0].status).toBe("running");
    await service.closeRuntimes();
    expect(store.listContinuations(run.id)[0]).toMatchObject({ status: "queued", leaseOwner: "" });
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked", phase: "blocked" });
    store.close();
  });

  it("audits an asynchronous runtime abort failure without changing cancelled state", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new RejectingAbortRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    const run = await service.start(session.id, "async abort failure");
    expect(service.cancel(run.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getRun(run.id)?.status).toBe("cancelled");
    expect(store.listEvents(run.id).some((event) => event.type === "runtime.abort.failed" && event.data.error === "abort cleanup failed")).toBe(true);
    store.close();
  });

  it("loads the newest session window when history exceeds the store limit", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const insert = store.db.prepare("INSERT INTO messages (session_id, role, content, created_at) VALUES (?, 'user', ?, ?)");
    const batch = store.db.transaction(() => {
      for (let index = 0; index < 10_002; index += 1) insert.run(session.id, `message-${index}`, index);
    });
    batch();
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return new FakeRuntime([assistantMessage("done")]); },
      runtimeDefaults: { maxContinuations: 0, maxContextTurns: 2 }
    });
    await service.start(session.id, "latest?");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(options?.initialMessages?.at(-1)).toMatchObject({ role: "user", content: "message-10001" });
    expect(JSON.stringify(options?.initialMessages)).not.toContain("message-0\"");
    store.close();
  });

  it("loads session history after reopening the persistent store", async () => {
    const directory = await import("node:fs/promises").then(({ mkdtemp }) => mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/tagent-session-history-`));
    const filename = `${directory}/tagent.db`;
    const firstStore = new Store(filename);
    const session = firstStore.createSession();
    firstStore.appendMessage(session.id, "user", "Persistent fact: release channel is stable");
    firstStore.appendMessage(session.id, "assistant", "The release channel is stable.");
    firstStore.close();

    const secondStore = new Store(filename);
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(secondStore),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return new FakeRuntime([assistantMessage("stable")]); },
      runtimeDefaults: { maxContinuations: 0 }
    });
    await service.start(session.id, "Which release channel did we choose?");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(options?.initialMessages?.[0]).toMatchObject({ role: "user", content: "Persistent fact: release channel is stable" });
    expect(options?.initialMessages?.[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "The release channel is stable." }] });
    secondStore.close();
  });

  it("loads prior session messages into a new run without duplicating the current query", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    store.appendMessage(session.id, "user", "Remember project codename Atlas");
    store.appendMessage(session.id, "assistant", "The project codename is Atlas.");
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const runtime = new FakeRuntime([assistantMessage("Atlas")]);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return runtime; },
      runtimeDefaults: { maxContinuations: 0 }
    });

    const run = await service.start(session.id, "What is the project codename?");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(options?.initialMessages?.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(options?.initialMessages?.[0]).toMatchObject({ role: "user", content: "Remember project codename Atlas" });
    expect(options?.initialMessages?.[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "The project codename is Atlas." }] });
    expect(runtime.prompts).toHaveLength(1);
    expect(runtime.prompts[0]).toContain("What is the project codename?");
    expect(JSON.stringify(options?.initialMessages)).not.toContain("What is the project codename?");
    expect(store.listEvents(run.id).some((event) => event.type === "context.loaded"
      && event.data.source === "session"
      && event.data.keptMessages === 2
      && typeof event.data.systemTokens === "number"
      && typeof event.data.promptTokens === "number"
      && typeof event.data.estimatedMessageTokens === "number")).toBe(true);
    store.close();
  });

  it("prunes session history by complete turns for a new run", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    store.appendMessage(session.id, "user", `old-${"A".repeat(12_000)}`);
    store.appendMessage(session.id, "assistant", `old-${"B".repeat(12_000)}`);
    store.appendMessage(session.id, "user", "latest user fact");
    store.appendMessage(session.id, "assistant", "latest assistant answer");
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return new FakeRuntime([assistantMessage("done")]); },
      runtimeDefaults: { maxContinuations: 0, contextWindow: 2000, maxContextTurns: 1, model: { contextWindow: 2000, maxTokens: 200 } as never }
    });

    const run = await service.start(session.id, "follow up");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(options?.initialMessages?.map((message) => message.role)).toEqual(["user", "assistant"]);
    expect(options?.initialMessages?.[0]).toMatchObject({ content: "latest user fact" });
    expect(store.listEvents(run.id).some((event) => event.type === "context.pruned" && event.data.source === "session" && event.data.originalMessages === 4 && event.data.keptMessages === 2)).toBe(true);
    store.close();
  });

  it("resumes the same durable run through a new runtime attempt", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const first = new FakeRuntime([assistantMessage("needs plan")]);
    const second = new FakeRuntime([assistantMessage("still gated")]);
    const options: Array<Parameters<RuntimeFactory>[0]> = [];
    const factory = vi.fn<RuntimeFactory>((runtimeOptions) => {
      options.push(runtimeOptions);
      return options.length === 1 ? first : second;
    });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: factory,
      runtimeDefaults: { maxContinuations: 0, supervisorReviewer: reviewer(continuationAudit(), continuationAudit()) }
    });
    const started = await service.start(session.id, "resume goal", "stable-request");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.getRun(started.id)?.status).toBe("blocked");

    const resumed = await service.resume(started.id);
    expect(resumed.id).toBe(started.id);
    expect(resumed.requestId).toMatch(/^inbox:/);
    expect(store.getSessionSubmission(session.id, "stable-request")?.runId).toBe(started.id);
    expect(resumed.attempt).toBe(2);
    expect(resumed.resumedAt).toBeTypeOf("number");
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(factory).toHaveBeenCalledTimes(2);
    expect(options[1].initialMessages).toEqual([]);
    expect(second.prompts[0]).toContain("Resume this interrupted or blocked TaskRun");
    expect(second.prompts[0]).toContain("no-side-effect semantic delivery");
    expect(second.prompts[0]).not.toContain("Completion-gate requirements override conflicting instructions");
    expect(second.prompts[0]).toContain("resume goal");
    expect(store.listMessages(session.id).filter((message) => message.role === "user")).toHaveLength(1);
    expect(store.listEvents(started.id).some((event) => event.type === "run.resumed" && event.data.attempt === 2)).toBe(true);
    store.close();
  });

  it("loads persisted transcript into a resumed runtime", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "continue context", "transcript-request");
    const user = { role: "user", content: "remember alpha", timestamp: 1 } as const;
    const assistant = assistantMessage("alpha remembered");
    store.appendTranscript(run.id, 1, user);
    store.appendTranscript(run.id, 1, assistant);
    transitionTaskRun(store, run.id, "block", "gate");
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const runtime = new FakeRuntime([assistantMessage("done")]);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return runtime; }
    });
    await service.resume(run.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(options?.initialMessages).toEqual([user, assistant]);
    expect(runtime.prompts[0]).toContain("persisted pi transcript messages");
    expect(store.listEvents(run.id).find((event) => event.type === "run.resumed")?.data).toMatchObject({ mode: "transcript-continuation", transcriptCount: 2 });
    store.close();
  });

  it("terminalizes a resumed Attempt when context preparation fails before runtime launch", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, `resume ${"context ".repeat(2_000)}`);
    transitionTaskRun(store, run.id, "block", "retry after restart");
    const runtimeFactory = vi.fn(() => new DeferredRuntime());
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory,
      runtimeDefaults: { contextWindow: 2_048, model: { contextWindow: 2_048, maxTokens: 256 } as never },
    });

    await expect(service.resume(run.id)).rejects.toThrow("Current Attempt context exceeds the model window");

    expect(runtimeFactory).not.toHaveBeenCalled();
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", attempt: 2 });
    expect(corePersistence(store).attempts.getAttemptForRun(run.id, 2)).toMatchObject({ status: "failed", active: false });
    expect(store.listEvents(run.id).at(-1)).toMatchObject({
      type: "run.failed",
      data: { reason: "resume_context_preparation_failed", stage: "context_preparation" },
    });
    await service.closeRuntimes();
    store.close();
  });

  it("reconciles a persisted Supervisor continuation decision after a crash gap", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "supervisor crash gap");
    store.upsertPlanItem(run.id, { key: "work", title: "Work", status: "pending", required: true, position: 1 });
    const supervisor = new TaskRunSupervisor(store, reviewer(continuationAudit()));
    const review = await supervisor.reviewSettled(store.getRun(run.id)!, 3, "not done");
    expect(review.decision.action).toBe("start_continuation");
    store.transitionRun(run.id, ["running"], "blocked", "run.blocked", {}, "work pending", 1);
    supervisor.markExecuted(review.decision.id, "executed");
    expect(store.listContinuations(run.id)).toHaveLength(0);
    for (const pending of store.listSupervisorContinuationsNeedingReconcile()) {
      expect(pending.runId).toBe(run.id);
      store.queueContinuation(pending.runId, `Recovered Supervisor continuation decision ${pending.decisionId}`);
    }
    expect(store.listContinuations(run.id)).toEqual([expect.objectContaining({ status: "queued", reason: expect.stringContaining(review.decision.id) })]);
    store.close();
  });

  it("recovers and completes a persisted continuation after restart", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "restart continuation");
    transitionTaskRun(store, run.id, "block", "plan missing");
    const continuation = store.queueContinuation(run.id, "plan missing");
    store.updateContinuation(continuation.id, "running");
    store.resumeRun(run.id);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new CallbackRuntime(assistantMessage("recovered"), () => {
        store.upsertPlanItem(run.id, { key: "recover", title: "Recover", status: "done", required: true, position: 1 });
      }),
      runtimeDefaults: { maxContinuations: 2 }
    });
    expect(service.recoverContinuations()).toEqual([run.id]);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(store.getRun(run.id)).toMatchObject({ status: "completed", attempt: 3 });
    expect(store.listContinuations(run.id)[0]).toMatchObject({ status: "completed", error: "" });
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.recovered")).toBe(true);
    store.close();
  });

  it("safely requeues a claimed continuation when project-context preparation fails", async () => {
    const fs = await import("node:fs/promises");
    const workspace = await fs.mkdtemp(`${process.env.TMPDIR ?? "/tmp"}/tagent-continuation-prep-`);
    await fs.writeFile(`${workspace}/AGENTS.md`, "rules");
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: workspace,
      runtimeFactory: () => {
        calls += 1;
        return new CallbackRuntime(assistantMessage("first candidate"), () => {
          if (calls === 1) {
            unlinkSync(`${workspace}/AGENTS.md`);
            symlinkSync("missing-rules.md", `${workspace}/AGENTS.md`);
          }
        });
      },
      runtimeDefaults: { maxContinuations: 2, supervisorReviewer: reviewer(continuationAudit()) }
    });
    const run = await service.start(session.id, "prepare continuation safely");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(1);
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked" });
    expect(store.getRun(run.id)!.attempt).toBeGreaterThanOrEqual(2);
    expect(store.listContinuations(run.id)[0]).toMatchObject({ status: "queued", leaseOwner: "" });
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.preparation.failed")).toBe(true);
    await service.closeRuntimes();
    store.close();
  });

  it("uses semantic continuation instructions without artificial Bash requirements", async () => {
    const store = new Store(":memory:"); const session = store.createSession();
    const policy = { mode: "semantic_delivery", sideEffectRisk: "none", evidencePolicy: "semantic", reviewPolicy: "semantic_lite", policyVersion: "test", confidence: 1, reason: "translation" } as const;
    const contract = { sourceInput: "translate", summary: "translate", objectives: [{ id: "o1", summary: "translate", timing: "current" as const, kind: "other" as const }], acceptanceCriteria: ["Preserve meaning"], scope: "text", nonGoals: [], sourceInboxIds: [], parentRunId: null, relation: "independent" as const, intent: "new_task" as const, decisionReason: "test", routerVersion: "test", executionPolicy: policy };
    const run = store.createRun(session.id, "translate", undefined, contract);
    transitionTaskRun(store, run.id, "block", "semantic correction required");
    store.queueContinuation(run.id, "semantic correction required");
    let prompt = "";
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new CallbackRuntime(assistantMessage("translated"), (value) => { prompt = value; }),
      runtimeDefaults: { maxContinuations: 1 }
    });
    service.recoverContinuations();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt).toContain("no-side-effect semantic delivery");
    expect(prompt).not.toMatch(/rerun.*Bash|verification command|rebind every required check/i);
    await service.closeRuntimes(); store.close();
  });

  it("tells prerequisite continuations that semantic criteria are unevaluated", async () => {
    const store = new Store(":memory:"); const session = store.createSession();
    const policy = { mode: "read_only_analysis", sideEffectRisk: "read_only", evidencePolicy: "operation_receipt", reviewPolicy: "full", policyVersion: "test", confidence: 1, reason: "research" } as const;
    const contract = { sourceInput: "research", summary: "research", objectives: [{ id: "o1", summary: "research", timing: "current" as const, kind: "investigate" as const }], acceptanceCriteria: ["Deliver the final research report"], scope: "public evidence", nonGoals: [], sourceInboxIds: [], parentRunId: null, relation: "independent" as const, intent: "new_task" as const, decisionReason: "test", routerVersion: "test", executionPolicy: policy };
    const run = store.createRun(session.id, "research", undefined, contract);
    store.upsertPlanItem(run.id, { key: "research", title: "Research evidence", status: "pending", required: true, position: 1 });
    const supervisor = new TaskRunSupervisor(store, new TestSupervisorReviewer());
    await supervisor.reviewSettled(store.getRun(run.id)!, 1, "partial candidate");
    transitionTaskRun(store, run.id, "block", "research: Required plan item is pending");
    store.queueContinuation(run.id, "research: Required plan item is pending");
    let prompt = "";
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new CallbackRuntime(assistantMessage("done"), (value) => { prompt = value; }),
      runtimeDefaults: { maxContinuations: 0 }
    });
    service.recoverContinuations();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(prompt).toContain("Semantic contract coverage has not been evaluated yet");
    expect(prompt).toContain("repair only the listed plan/check prerequisites");
    await service.closeRuntimes(); store.close();
  });

  it("prunes old transcript turns before resume", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "prune context");
    const oldUser = { role: "user", content: "A".repeat(2400), timestamp: 1 } as const;
    const oldAssistant = assistantMessage("B".repeat(2400));
    const newUser = { role: "user", content: "latest", timestamp: 3 } as const;
    const newAssistant = assistantMessage("latest answer");
    for (const message of [oldUser, oldAssistant, newUser, newAssistant]) store.appendTranscript(run.id, 1, message);
    transitionTaskRun(store, run.id, "block", "gate");
    let options: Parameters<RuntimeFactory>[0] | undefined;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (value) => { options = value; return new FakeRuntime([assistantMessage("done")]); },
      runtimeDefaults: { maxContinuations: 0, contextWindow: 10_000, maxContextTurns: 1, model: { contextWindow: 10_000, maxTokens: 100 } as never }
    });
    await service.resume(run.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(options?.initialMessages).toEqual([newUser, newAssistant]);
    expect(store.listEvents(run.id).some((event) => event.type === "context.pruned" && event.data.source === "transcript" && event.data.originalMessages === 4 && event.data.keptMessages === 2)).toBe(true);
    store.close();
  });

  it("automatically continues a gate-blocked run and completes it", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runId = "";
    let calls = 0;
    const runtimes: CallbackRuntime[] = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        calls += 1;
        const runtime = new CallbackRuntime(assistantMessage(calls === 1 ? "blocked" : "done"), () => {
          if (calls === 2) {
            store.upsertPlanItem(runId, { key: "work", title: "Finish work", status: "done", required: true, position: 1 });
            upsertTrustedCheck(store, runId, { key: "verify", title: "Verify work", command: "test", output: "1 test passed" });
          }
        });
        runtimes.push(runtime);
        return runtime;
      },
      runtimeDefaults: { maxContinuations: 2, supervisorReviewer: reviewer(continuationAudit(), passingTestAudit()) }
    });
    const run = await service.start(session.id, "auto continue");
    runId = run.id;
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(2);
    expect(store.getRun(run.id)).toMatchObject({ status: "completed", attempt: 2 });
    expect(store.listContinuations(run.id)[0]).toMatchObject({ ordinal: 1, status: "completed" });
    expect(store.listMessages(session.id).filter((message) => message.role === "assistant").map((message) => message.content)).toEqual(["done"]);
    expect(runtimes[1].prompts[0]).toContain("Automatic continuation 1");
    expect(runtimes[1].prompts[0]).toContain("no-side-effect semantic delivery");
    expect(runtimes[1].prompts[0]).not.toContain("Maintain a concise required plan");
    store.close();
  });

  it("keeps a parallel approval pending when the approved launch cannot be claimed", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new DeferredRuntime()
    });
    const parent = await service.start(session.id, "parent task");
    const queued = await service.enqueueSessionInput(session.id, "parallel task", "parallel-launch-failure");
    store.db.prepare("UPDATE session_supervisor_inbox SET relation='parallel', target_run_id=? WHERE id=?").run(parent.id, queued.item.id);
    const approval = service.requestParallelSessionInputApproval(session.id, queued.item.id);
    store.deleteSessionInboxItem(queued.item.id, session.id);
    await expect(service.approveRunApproval(approval.id)).rejects.toThrow("could not start: not_queued");
    expect(store.getApprovalRequest(approval.id)).toMatchObject({ status: "pending", resolvedAt: null });
    expect(store.listEvents(parent.id).some((event) => event.type === "supervisor.approval.approved" && event.data.approvalId === approval.id)).toBe(false);
    service.cancel(parent.id);
    await service.closeRuntimes();
    store.close();
  });

  it("fails and releases an automatic continuation when its runtime factory throws", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        calls += 1;
        if (calls === 2)
          throw new Error("continuation factory unavailable");
        return new CallbackRuntime(assistantMessage("blocked"), () => {
          store.upsertPlanItem(options.token.runId, { key: "work", title: "Finish work", status: "pending", required: true, position: 1 });
        });
      },
      runtimeDefaults: { maxContinuations: 1, supervisorReviewer: reviewer(continuationAudit()) }
    });
    const run = await service.start(session.id, "continuation factory failure");
    for (let index = 0; index < 100 && store.listContinuations(run.id)[0]?.status !== "failed"; index += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(calls).toBe(2);
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", attempt: 2, blockedReason: "continuation factory unavailable" });
    expect(store.db.prepare("SELECT status, active FROM attempts WHERE run_id = ? AND ordinal = 2").get(run.id)).toMatchObject({ status: "failed", active: 0 });
    expect(store.getCheckpoint(run.id)).toMatchObject({ active: false });
    expect(store.listContinuations(run.id)[0]).toMatchObject({ status: "failed", error: "continuation factory unavailable", leaseOwner: "", leaseUntil: null });
    await service.closeRuntimes();
    store.close();
  });

  it("loads only the previous attempt delta for automatic continuation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    const captured: Array<Parameters<RuntimeFactory>[0]> = [];
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        captured.push(options);
        calls += 1;
        return new CallbackRuntime(assistantMessage(calls === 1 ? "needs one repair" : "repaired and verified"), () => {
          if (calls === 1) {
            store.appendTranscript(options.token.runId, 1, { role: "user", content: "old attempt detail", timestamp: 1 });
            store.appendTranscript(options.token.runId, 1, assistantMessage("latest failed candidate"));
          }
          else {
            store.upsertPlanItem(options.token.runId, { key: "work", title: "Work", status: "done", required: true, position: 1 });
            upsertTrustedCheck(store, options.token.runId, { key: "verify", title: "Verify", command: "test", output: "passed" });
          }
        });
      },
      runtimeDefaults: { maxContinuations: 1, supervisorReviewer: reviewer(continuationAudit(), passingTestAudit()) }
    });
    const run = await service.start(session.id, "continuation delta");
    // Historical attempt zero data must not be replayed into attempt two.
    store.appendTranscript(run.id, 0, { role: "user", content: "ancient unrelated transcript", timestamp: 0 });
    for (let index = 0; index < 50 && captured.length < 2; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(captured).toHaveLength(2);
    expect(JSON.stringify(captured[1].initialMessages)).toContain("old attempt detail");
    expect(JSON.stringify(captured[1].initialMessages)).not.toContain("ancient unrelated transcript");
    expect(store.listEvents(run.id).some((event) => event.type === "context.loaded" && event.data.source === "transcript" && event.data.originalMessages === 2)).toBe(true);
    store.close();
  });

  it("stops repeated continuations when the same gate diagnosis makes no progress", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { calls += 1; return new CallbackRuntime(assistantMessage("continue")); },
      runtimeDefaults: { maxContinuations: 64, runTimeoutMs: 60000, supervisorReviewer: reviewer(continuationAudit(), continuationAudit(), continuationAudit()) }
    });
    const run = await service.start(session.id, "stalled durable run");
    for (let index = 0; index < 100 && !store.listEvents(run.id).some((event) => event.type === "continuation.stalled"); index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(3);
    expect(store.getRun(run.id)?.status).toBe("blocked");
    expect(store.listContinuations(run.id)).toHaveLength(2);
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.stalled" && event.data.reason === "repeated_gate_state")).toBe(true);
    store.close();
  });

  it("allows continuation when the durable gate/evidence state changes even if wording stays similar", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    let runId = "";
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => {
        calls += 1;
        return new CallbackRuntime(assistantMessage("continue"), () => {
          if (calls === 2)
            store.upsertPlanItem(runId, { key: "progress", title: "Progress", status: "done", required: false, position: 2 });
        });
      },
      runtimeDefaults: { maxContinuations: 3, supervisorReviewer: reviewer(continuationAudit(), continuationAudit(), continuationAudit(), continuationAudit()) }
    });
    const run = await service.start(session.id, "changing durable state");
    runId = run.id;
    for (let index = 0; index < 120 && calls < 4; index += 1) await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toBe(4);
    expect(store.listContinuations(run.id)).toHaveLength(3);
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.stalled" && event.data.reason === "repeated_gate_state")).toBe(true);
    store.close();
  });

  it("stops automatic continuation after the configured limit", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { calls += 1; return new CallbackRuntime(assistantMessage("blocked")); },
      runtimeDefaults: { maxContinuations: 1, supervisorReviewer: reviewer(continuationAudit(), continuationAudit()) }
    });
    const run = await service.start(session.id, "stay blocked");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(calls).toBe(2);
    expect(store.getRun(run.id)?.status).toBe("blocked");
    expect(store.listContinuations(run.id)).toHaveLength(1);
    expect(store.listEvents(run.id).some((event) => event.type === "continuation.exhausted" && event.data.reason === "max_continuations")).toBe(true);
    store.close();
  });

  it("keeps token use observational and does not install Core token controls", async () => {
    const store = new Store(":memory:"); const session = store.createSession(); let captured: Parameters<RuntimeFactory>[0] | undefined;
    const config = loadConfig({ TAGENT_MAX_RUN_TOKENS: "1", TAGENT_DYNAMIC_BUDGET: "true", TAGENT_MAX_MODEL_CALLS: "1", TAGENT_MAX_TOOL_CALLS: "1" });
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => { captured = options; return new CallbackRuntime(assistantMessage("observed usage only")); },
      runtimeDefaults: {
        model: { id: config.model.modelId, provider: config.model.provider, api: config.model.api, baseUrl: config.model.baseUrl, contextWindow: config.model.contextWindow, maxTokens: config.model.maxTokens },
      }
    });
    await service.start(session.id, "observe token usage"); await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captured).not.toHaveProperty("maxRunTokens"); expect(captured).not.toHaveProperty("softRunTokens");
    expect(captured).not.toHaveProperty("dynamicBudget"); expect(captured).not.toHaveProperty("maxModelCalls"); expect(captured).not.toHaveProperty("maxToolCalls");
    expect(captured?.model?.maxTokens).toBe(32_768);
    expect(store.listEvents(store.listRuns(session.id, 1)[0]!.id).some((event) => /token_budget|budget_exhausted|call_budget/.test(event.type))).toBe(false); store.close();
  });

  it("launches each TaskRun with its persisted Workspace model and reasoning effort", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    store.updateSession(session.id, { modelId: "fallback-model", reasoningEffort: "xhigh" });
    let captured: Parameters<RuntimeFactory>[0] | undefined;
    const primary = { id: "primary-model", provider: "test", api: "openai-responses", baseUrl: "https://example.test/v1", reasoning: true, contextWindow: 10_000, maxTokens: 1_000 };
    const fallback = { ...primary, id: "fallback-model" };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => { captured = options; return new CallbackRuntime(assistantMessage("profile applied")); },
      runtimeDefaults: { model: primary, fallbackModels: [fallback] }
    });
    await service.start(session.id, "use workspace profile");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(captured).toMatchObject({ model: { id: "fallback-model" }, fallbackModels: [{ id: "primary-model" }], reasoningEffort: "xhigh" });
    store.close();
  });

  it("reports the configured 120-second default when the Run idle watchdog expires", async () => {
    vi.useFakeTimers();
    try {
      const store = new Store(":memory:");
      const session = store.createSession();
      const runtime = new DeferredRuntime();
      const service = createCoreApplication({
        persistence: corePersistence(store),
        workspace: "/tmp",
        runtimeFactory: () => runtime,
        runtimeDefaults: { runTimeoutMs: loadConfig({}).runTimeoutMs, runHardTimeoutMs: 86400000 }
      });
      const run = await service.start(session.id, "default timeout");

      await vi.advanceTimersByTimeAsync(119_999);
      expect(store.getRun(run.id)?.status).toBe("running");
      await vi.advanceTimersByTimeAsync(1);

      expect(runtime.aborted).toBe(true);
      expect(store.getRun(run.id)).toMatchObject({ status: "failed", blockedReason: "Run idle for 120000ms without progress" });
      expect(store.listEvents(run.id).at(-1)?.data).toMatchObject({ reason: "idle_timeout", limitMs: 120_000 });
      store.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a run only after its idle watchdog sees no progress", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new DeferredRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime,
      runtimeDefaults: { runTimeoutMs: 10, runHardTimeoutMs: 1000 }
    });
    const run = await service.start(session.id, "timeout");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtime.aborted).toBe(true);
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", blockedReason: "Run idle for 10ms without progress" });
    expect(store.listEvents(run.id).at(-1)?.data).toMatchObject({ reason: "idle_timeout", limitMs: 10 });
    store.close();
  });

  it("allows an idle-timeout failure to resume after stale runtime cleanup settles", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const first = new SlowAbortRuntime();
    const second = new DeferredRuntime();
    let calls = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => ++calls === 1 ? first : second,
      runtimeDefaults: { runTimeoutMs: 10, runHardTimeoutMs: 1000 }
    });
    const run = await service.start(session.id, "timeout then resume");
    await new Promise((resolve) => setTimeout(resolve, 15));
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", resumable: true });

    const resumed = await service.resume(run.id);

    expect(first.settled).toBe(true);
    expect(resumed).toMatchObject({ id: run.id, status: "running", attempt: 2, resumable: false });
    expect(store.listEvents(run.id).some((event) => event.type === "run.resumed" && event.data.attempt === 2)).toBe(true);
    service.cancel(run.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.close();
  });

  it("does not apply the Run idle watchdog while bounded Supervisor review is in progress", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const slowReviewer: SupervisorReviewer = {
      evaluator: "llm",
      model: "slow-reviewer",
      async reviewSettled() {
        await new Promise((resolve) => setTimeout(resolve, 40));
        return passingTestAudit();
      },
      async reviewAttemptFailure() { return { action: "block_taskrun", reasonCode: "failed", rationale: "failed", confidence: 1 }; },
    };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new CallbackRuntime(assistantMessage("complete candidate")),
      runtimeDefaults: { runTimeoutMs: 10, runHardTimeoutMs: 1000, supervisorReviewer: slowReviewer }
    });
    const run = await service.start(session.id, "slow bounded review");
    await new Promise((resolve) => setTimeout(resolve, 70));
    expect(store.getRun(run.id)).toMatchObject({ status: "completed", blockedReason: "" });
    expect(store.listEvents(run.id).some((event) => event.type === "run.failed" && event.data.reason === "idle_timeout")).toBe(false);
    store.close();
  });

  it("refreshes the idle watchdog while the runtime keeps making progress", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: ActiveDeferredRuntime;
    let activityCount = 0;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtime = new ActiveDeferredRuntime(() => { activityCount += 1; options.eventSink.activity(); }, 5);
        return runtime;
      },
      runtimeDefaults: { runTimeoutMs: 40, runHardTimeoutMs: 1000 }
    });
    const run = await service.start(session.id, "active long run");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.aborted).toBe(false);
    expect(store.getRun(run.id)?.status).toBe("running");
    expect(activityCount).toBeGreaterThan(5);
    service.cancel(run.id);
    await new Promise((resolve) => setTimeout(resolve, 0));
    store.close();
  });

  it("enforces the absolute hard timeout even when progress continues", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: ActiveDeferredRuntime;
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: (options) => {
        runtime = new ActiveDeferredRuntime(() => options.eventSink.activity(), 5);
        return runtime;
      },
      runtimeDefaults: { runTimeoutMs: 40, runHardTimeoutMs: 70 }
    });
    const run = await service.start(session.id, "hard timeout");
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runtime.aborted).toBe(true);
    expect(store.getRun(run.id)).toMatchObject({ status: "failed", blockedReason: "Run exceeded 70ms absolute hard timeout" });
    expect(store.listEvents(run.id).at(-1)?.data).toMatchObject({ reason: "hard_timeout", limitMs: 70 });
    store.close();
  });

  it("does not let a late abort failure overwrite cancelled state", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new DeferredRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    const run = await service.start(session.id, "cancel race");
    expect(service.cancel(run.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(runtime.aborted).toBe(true);
    expect(store.getRun(run.id)?.status).toBe("cancelled");
    expect(store.listEvents(run.id).at(-1)?.type).toBe("run.cancelled");
    store.close();
  });

  it("repairs pending transcript tool calls when a cancelled runtime settles", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const runtime = new DeferredRuntime();
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime
    });
    const run = await service.start(session.id, "cancel repair");
    store.appendTranscript(run.id, 1, {
      role: "assistant", content: [{ type: "toolCall", id: "pending-call", name: "read", arguments: { path: "a.txt" } }], api: "openai-completions", provider: "test", model: "test",
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: Date.now(),
    });
    expect(service.cancel(run.id)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(store.listTranscript(run.id).at(-1)).toMatchObject({ role: "toolResult", toolCallId: "pending-call", isError: true, details: { synthetic: true, reason: "cancelled" } });
    expect(store.listEvents(run.id).some((event) => event.type === "transcript.repaired")).toBe(true);
    store.close();
  });
  it("persists approval and requires a decision before resume", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    const run = store.createRun(session.id, "production deployment");
    store.upsertPlanItem(run.id, { key: "approval", title: "Production deployment approval", status: "blocked", required: true, position: 1 });
    class ApprovalRuntime extends DeferredRuntime {
      override async prompt() {}
      override getMessages() { return [assistantMessage("waiting")]; }
    }
    // Exercise the same durable state produced by settled supervision without relying on provider timing.
    const approvalAudit = { ...continuationAudit("Production approval is required."), action: "pause_for_approval" as const, reasonCode: "approval_required" };
    const decision = (await new TaskRunSupervisor(store, reviewer(approvalAudit)).reviewSettled(store.getRun(run.id)!, 1, "waiting")).decision;
    transitionTaskRun(store, run.id, "block", decision.rationale);
    const approval = store.ensureApprovalRequest(run.id, decision.id, decision.rationale);
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => new ApprovalRuntime()
    });
    await expect(service.resume(run.id)).rejects.toThrow(/approval decision/);
    store.resolveApprovalRequest(approval.id, "rejected", "user", "not now");
    expect(store.getRun(run.id)?.supervision.approvalRequests).toEqual([expect.objectContaining({ status: "rejected" })]);
    await service.closeRuntimes();
    store.close();
  });

  it("does not create an Agent continuation when the Supervisor audit itself fails validation", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtimeCalls = 0;
    const failedReviewer: SupervisorReviewer = {
      evaluator: "llm",
      model: "broken-supervisor",
      async reviewSettled() { throw new SupervisorReviewError("invalid structured audit"); },
      async reviewAttemptFailure() { throw new Error("Supervisor review failures must not be reclassified as Agent runtime failures"); },
    };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => { runtimeCalls += 1; return new FakeRuntime([assistantMessage("candidate result")]); },
      runtimeDefaults: { maxContinuations: 8, supervisorReviewer: failedReviewer }
    });
    const run = await service.start(session.id, "Explain audit failure isolation.");
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(runtimeCalls).toBe(1);
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(store.getRun(run.id)?.continuations).toHaveLength(0);
    expect(store.listSupervisorDecisions(run.id)).toEqual([expect.objectContaining({ reasonCode: "supervisor_review_failed", action: "block_taskrun", evaluator: "llm" })]);
    expect(store.listMessages(session.id)).toEqual([
      expect.objectContaining({ role: "user", content: "Explain audit failure isolation." }),
    ]);
    await service.closeRuntimes();
    store.close();
  });

  it("terminalizes the Run when semantic runtime-failure classification itself throws", async () => {
    const store = new Store(":memory:");
    const session = store.createSession();
    let runtime!: ControlledRuntime;
    let classificationCalls = 0;
    const failedReviewer: SupervisorReviewer = {
      evaluator: "llm",
      model: "broken-failure-supervisor",
      async reviewSettled() { return passingTestAudit(); },
      async reviewAttemptFailure() { classificationCalls += 1; throw new Error("failure classifier unavailable"); },
    };
    const service = createCoreApplication({
      persistence: corePersistence(store),
      workspace: "/tmp",
      runtimeFactory: () => runtime = new ControlledRuntime([]),
      runtimeDefaults: { maxContinuations: 8, supervisorReviewer: failedReviewer }
    });
    const run = await service.start(session.id, "opaque runtime failure");
    runtime.reject(new Error("opaque provider explosion"));
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(classificationCalls).toBe(1);
    expect(store.getRun(run.id)).toMatchObject({ status: "blocked", attempt: 1 });
    expect(store.getRun(run.id)?.continuations).toHaveLength(0);
    expect(store.listSupervisorDecisions(run.id).at(-1)).toMatchObject({ action: "block_taskrun", reasonCode: "runtime_failure_review_unavailable", evaluator: "system" });
    await service.closeRuntimes();
    store.close();
  });

});
