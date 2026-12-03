import {
  retryAssistantCall, validateToolArguments,
  type Api, type AssistantMessage, type Message, type Model, type MutableModels, type SimpleStreamOptions, type Tool,
} from "@earendil-works/pi-ai";
import { setTimeout as delay } from "node:timers/promises";
import {
  buildCompactionUserPrompt, COMPACTION_SYSTEM_PROMPT, estimateContextTokens,
  projectRuntimeHistory, restoreContext, selectCompactionCut, textOf, toModelMessages,
} from "./history.js";
import { describeProviderFailure, EMPTY_RESPONSE_ERROR, isRetryableProviderFailure, providerRetryAfterHeaderMs, type ProviderFailureKind } from "./provider-errors.js";
import { buildModels, toPiModel } from "./provider-models.js";
import {
  classifyToolError, createAttemptRequestEnvelope, estimateMessageTokens, estimateTextTokens, requestHash, structuredToolErrorFromDetails,
  type AttemptRuntimePort, type AttemptRuntimeSpec, type RunEventMap, type RunEventType,
  type RuntimeMessage, type RuntimeProviderFailure, type RuntimeTool, type StructuredToolError,
} from "@tagent/execution/ports";

const COOLDOWN_REFUSAL = "Provider cooldown exceeds the remaining Attempt budget";
const MANUAL_COMPACT_ABORT = Symbol("manual-compact-abort");
const DEFAULT_RESERVE_TOKENS = 16_384;
const DEFAULT_KEEP_RECENT_TOKENS = 20_000;

export interface PiRuntimeOptions extends AttemptRuntimeSpec {
  /** Test-only injection of providers implementing the Pi onPayload contract. */
  models?: MutableModels;
}

type ToolCallPart = Extract<AssistantMessage["content"][number], { type: "toolCall" }>;

const xmlValue = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const userMessage = (text: string): RuntimeMessage => ({ role: "user", content: [{ type: "text", text }], timestamp: Date.now() });
const modelUserMessage = (text: string): Message => ({ role: "user", content: [{ type: "text", text }], timestamp: 0 });
const toolErrorMessage = (call: ToolCallPart, error: StructuredToolError): Extract<RuntimeMessage, { role: "toolResult" }> => ({
  role: "toolResult", toolCallId: call.id, toolName: call.name,
  content: [{ type: "text", text: error.message }], details: { error },
  isError: true, error, timestamp: Date.now(),
});

export class PiRuntime implements AttemptRuntimePort {
  private readonly lifetime = new AbortController();
  private readonly firstStart = Promise.withResolvers<boolean>();
  private readonly effects = new Set<Promise<unknown>>();
  private readonly cooldowns = new Map<string, { deadline: number; kind: ProviderFailureKind }>();
  private readonly toolMap = new Map<string, RuntimeTool>();
  private readonly piTools: Tool[] = [];
  private readonly systemPrompt: string;
  private readonly steerQueue: string[] = [];
  private readonly followUpQueue: string[] = [];
  private readonly messages: RuntimeMessage[];
  private contextMessages: RuntimeMessage[];
  private usageStart = 0;
  private models?: MutableModels;
  private currentModel?: Model<Api>;
  private staticContextTokens = 0;
  private startedAt = 0;
  private fallbackIndex = 0;
  private requestOrdinal = 0;
  private assistantOrdinal = 0;
  private started = false;
  private settled = false;
  private running?: Promise<void>;
  private idleCompaction?: Promise<void>;
  private turnAbort?: AbortController;
  private manual?: { instructions?: string; completion: ReturnType<typeof Promise.withResolvers<void>> };
  private abortTask?: Promise<void>;
  private disposeTask?: Promise<void>;
  private boundaryError?: Error;
  private lastError?: string;
  private lastProviderFailure?: RuntimeProviderFailure;
  private transportRetryAfterMs?: number;
  private pendingDelta = "";
  private pendingThinking = "";
  private deltaTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly options: PiRuntimeOptions) {
    this.messages = [...(options.initialMessages ?? [])];
    this.contextMessages = restoreContext(this.messages, options.model);
    const catalog = options.skills?.filter((skill) => !skill.disableModelInvocation).map((skill) =>
      `  <skill><name>${xmlValue(skill.name)}</name><description>${xmlValue(skill.description)}</description><location>${xmlValue(skill.filePath)}</location></skill>`).join("\n");
    this.systemPrompt = catalog ? `${options.systemPrompt}\n\n<available_skills>\n${catalog}\n</available_skills>` : options.systemPrompt;
    for (const tool of options.capabilities.tools) {
      this.toolMap.set(tool.name, tool);
      this.piTools.push({ name: tool.name, description: tool.description, parameters: tool.parameters as Tool["parameters"] });
    }
  }

  async initialize(): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    if (this.models) return;
    if (!this.options.model) throw new Error("Pi runtime requires a model");
    this.currentModel = toPiModel(this.options.model);
    this.staticContextTokens = estimateTextTokens([this.systemPrompt, this.options.attemptContext ?? "", JSON.stringify(this.piTools)].join("\n"));
    const allModels = [this.currentModel, ...(this.options.fallbackModels ?? []).map(toPiModel)];
    this.models = buildModels(this.options, allModels, (work) => this.track(work));
  }

  prompt(query: string): Promise<void> { return this.start(query); }

  invokeSkill(name: string, query: string): Promise<void> { return this.start(query, name); }

  steer(instruction: string): Promise<"accepted" | "settled"> { return this.enqueueControl("steer", instruction); }
  followUp(instruction: string): Promise<"accepted" | "settled"> { return this.enqueueControl("followUp", instruction); }

  private async enqueueControl(mode: "steer" | "followUp", instruction: string): Promise<"accepted" | "settled"> {
    if (!this.started && !await this.firstStart.promise) return "settled";
    if (this.settled || !this.canRun()) return "settled";
    (mode === "steer" ? this.steerQueue : this.followUpQueue).push(instruction);
    this.emitQueue();
    return "accepted";
  }

  compact(instructions?: string): Promise<void> {
    if (this.settled) return Promise.reject(new Error("Attempt runtime has settled"));
    if (this.manual) return this.manual.completion.promise;
    if (this.idleCompaction) return this.idleCompaction;
    if (!this.running) {
      return this.idleCompaction = this.initialize().then(() => this.runCompaction("manual", instructions)).finally(() => { this.idleCompaction = undefined; });
    }
    const completion = Promise.withResolvers<void>();
    this.manual = { instructions, completion };
    this.turnAbort?.abort(MANUAL_COMPACT_ABORT);
    return completion.promise;
  }

  abort(): Promise<void> {
    this.settled = true;
    this.firstStart.resolve(false);
    this.lastError ??= "Runtime aborted";
    return this.abortTask ??= (async () => {
      this.lifetime.abort(new Error("Runtime aborted"));
      try {
        this.clearQueue();
      } finally {
        await Promise.allSettled([this.running, this.idleCompaction]);
        while (this.effects.size) await Promise.allSettled([...this.effects]);
      }
    })();
  }

  dispose(): Promise<void> {
    return this.disposeTask ??= this.abort().finally(() => this.flushDeltas());
  }

  getMessages() { return this.messages; }
  getError() { return this.boundaryError?.message ?? this.lastError; }
  getActiveToolNames() { return this.models ? this.options.capabilities.tools.map((tool) => tool.name) : []; }

  getProviderFailure(): RuntimeProviderFailure | undefined {
    if (this.boundaryError) return undefined;
    if (!this.lastProviderFailure?.retryAfterMs) return this.lastProviderFailure;
    const cooldown = this.activeCooldown(this.currentModel);
    const remaining = cooldown?.kind === this.lastProviderFailure.kind ? cooldown.deadline - Date.now() : 0;
    return { ...this.lastProviderFailure, retryAfterMs: Math.max(0, remaining) };
  }

  private start(initialPrompt: string, skillName?: string): Promise<void> {
    if (this.settled) return Promise.reject(new Error("Attempt runtime has settled"));
    if (this.running) return Promise.reject(new Error("Runtime already has an active input"));
    this.startedAt = Date.now();
    this.clearFailure();
    return this.running = this.runLoop(initialPrompt, skillName);
  }

  private clearFailure() { this.lastError = undefined; this.lastProviderFailure = undefined; }

  private async runLoop(initialPrompt: string, skillName?: string): Promise<void> {
    try {
      await this.idleCompaction;
      await this.initialize();
      this.lifetime.signal.throwIfAborted();
      if (!this.canRun()) return;

      if (skillName !== undefined) {
        const skill = this.options.skills?.find((item) => item.name === skillName);
        if (!skill) throw new Error(`Selected Skill is unavailable: ${skillName}`);
        this.emit("skill.invoked", { name: skill.name, sha256: skill.sha256 });
        initialPrompt = `<skill name="${xmlValue(skill.name)}" location="${xmlValue(skill.filePath)}">\n${skill.content}\n</skill>${initialPrompt.trim() ? `\n\n${initialPrompt}` : ""}`;
      }
      this.commitMessage(userMessage(initialPrompt));
      this.started = true;
      this.firstStart.resolve(true);
      await Promise.resolve();
      while (this.drainPendingControl("steer")) { /* fold startup steering after initial prompt */ }

      let overflowRetried = false;
      while (this.canRun()) {
        if (await this.handleManualCompaction()) { overflowRetried = false; continue; }

        if (this.needsCompaction()) {
          await this.runCompaction("threshold");
          if (await this.handleManualCompaction()) continue;
          if (!this.canRun()) break;
        }

        const assistant = await this.callAssistantWithRetry();
        if (await this.handleManualCompaction()) { overflowRetried = false; continue; }
        if (!this.canRun()) break;

        if (this.lastProviderFailure?.kind === "context_overflow") {
          this.lastError = assistant.errorMessage || "Context window overflow";
          if (overflowRetried) break;
          overflowRetried = true;
          await this.runCompaction("overflow");
          if (!this.canRun()) break;
          this.clearFailure();
          continue;
        }

        if (assistant.stopReason === "error" || assistant.stopReason === "aborted") {
          if (this.drainPendingControl()) { this.clearFailure(); overflowRetried = false; continue; }
          if (this.tryFallbackModel()) { overflowRetried = false; continue; }
          break;
        }

        overflowRetried = false;
        const toolCalls = assistant.content.filter((part): part is ToolCallPart => part.type === "toolCall");
        if (new Set(toolCalls.map((call) => call.id)).size !== toolCalls.length) {
          this.recordUsage(this.currentModel!.id, assistant.usage);
          throw new Error("Provider returned duplicate tool call IDs in one response");
        }
        this.commitMessage(assistant as unknown as RuntimeMessage);

        if (assistant.stopReason === "length" && toolCalls.length > 0) {
          for (const call of toolCalls) {
            const error = classifyToolError(new Error("Tool call was truncated by the model output limit and was not executed.")).toJSON();
            this.emit("tool.completed", { toolCallId: call.id, toolName: call.name, isError: true, error });
            this.commitMessage(toolErrorMessage(call, error));
          }
          this.drainPendingControl("steer");
          continue;
        }

        if (toolCalls.length > 0) {
          const terminated = await this.executeToolBatch(toolCalls);
          if (await this.handleManualCompaction()) continue;
          if (terminated || !this.canRun()) break;
          this.drainPendingControl("steer");
          continue;
        }

        if (this.needsCompaction()) {
          await this.runCompaction("threshold");
          if (await this.handleManualCompaction()) continue;
          if (!this.canRun()) break;
        }

        if (this.drainPendingControl()) continue;

        this.settled = true;
        if (assistant.stopReason === "stop" && textOf(assistant).trim()) {
          this.lastError = undefined;
          this.emit("message.completed", { content: textOf(assistant), willRetry: false, ordinal: this.assistantOrdinal });
        }
        break;
      }
    } catch (error) {
      if (!this.lifetime.signal.aborted && error !== MANUAL_COMPACT_ABORT) {
        this.lastError = error instanceof Error ? error.message : String(error);
      }
    } finally {
      this.settled = true;
      this.firstStart.resolve(false);
      if (this.manual) {
        this.manual.completion.reject(new Error("Runtime settled before manual compaction"));
        this.manual = undefined;
      }
      this.running = undefined;
      this.flushDeltas();
      this.clearQueue();
      this.emit("runtime.settled", { pendingMessageCount: 0 });
    }
  }

  private async handleManualCompaction(): Promise<boolean> {
    const manual = this.manual;
    if (!manual) return false;
    try {
      await this.runCompaction("manual", manual.instructions);
      this.clearFailure();
      manual.completion.resolve();
      this.drainPendingControl();
      return true;
    } catch (error) {
      manual.completion.reject(error);
      throw error;
    } finally {
      this.manual = undefined;
    }
  }

  private drainPendingControl(onlyMode?: "steer"): boolean {
    const queue = this.steerQueue.length ? this.steerQueue : (!onlyMode && this.followUpQueue.length ? this.followUpQueue : undefined);
    if (!queue) return false;
    const text = queue.shift()!;
    this.emitQueue();
    this.commitMessage(userMessage(text));
    return true;
  }

  private tryFallbackModel(): boolean {
    if (!this.lastProviderFailure?.retryable) return false;
    const { kind } = this.lastProviderFailure;
    if ((kind !== "rate_limit" && kind !== "model_cooldown") || this.fallbackIndex >= (this.options.fallbackModels?.length ?? 0)) return false;
    const nextModel = toPiModel(this.options.fallbackModels![this.fallbackIndex++]);
    const previousModel = this.currentModel!.id;
    this.lastProviderFailure = undefined;
    this.currentModel = nextModel;
    this.computeBudget(nextModel);
    this.emit("provider.fallback", { kind, previousModel, model: nextModel.id, ordinal: this.fallbackIndex });
    return true;
  }

  private async callAssistantWithRetry(): Promise<AssistantMessage> {
    const maxRetries = this.options.providerMaxRetries ?? 1;
    this.turnAbort = new AbortController();
    const signal = AbortSignal.any([this.lifetime.signal, this.turnAbort.signal]);
    try {
      return await retryAssistantCall(
        () => this.streamSingleAssistantTurn(signal),
        { enabled: maxRetries > 0, maxRetries, baseDelayMs: 1_000 },
        signal,
        {
          onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
            const remaining = Math.max(0, (this.activeCooldown(this.currentModel)?.deadline ?? 0) - Date.now());
            this.emit("provider.retry", { attempt, maxAttempts, delayMs: Math.max(delayMs, remaining), summary: errorMessage.replace(/\s+/g, " ").slice(0, 500) });
            this.emit("message.retrying", { content: "", willRetry: true, ordinal: this.assistantOrdinal });
          },
          onRetryFinished: (success, attempt, finalError) => {
            if (!this.lifetime.signal.aborted && !this.manual) this.emit("provider.retry.completed", { success, attempt, finalError });
          },
        },
      );
    } finally {
      this.turnAbort = undefined;
    }
  }

  private async streamSingleAssistantTurn(signal: AbortSignal): Promise<AssistantMessage> {
    const model = this.currentModel!;
    const live = this.options.liveContext?.().trim() ?? "";
    const fixed = this.options.attemptContext?.trim() ?? "";
    this.computeBudget(model, live);
    const messages: Message[] = [
      ...(fixed ? [modelUserMessage(fixed)] : []),
      ...toModelMessages(this.projectedHistory()),
      ...(live ? [modelUserMessage(live)] : []),
    ];

    this.transportRetryAfterMs = undefined;
    const stream = this.models!.streamSimple(model, { systemPrompt: this.systemPrompt, tools: this.piTools, messages }, this.streamOptions(model, signal));
    const result = this.track(stream.result());
    try {
      for await (const event of stream) {
        this.options.eventSink.activity();
        if (event.type === "start") {
          this.emit("message.started", { ordinal: ++this.assistantOrdinal });
        } else if (event.type === "text_delta") this.bufferDelta(event.delta, "");
        else if (event.type === "thinking_delta") this.bufferDelta("", event.delta);
      }
      return this.observeProviderOutcome(await result, model, true);
    } catch (error) {
      this.failBoundary(error);
      throw error;
    } finally {
      this.flushDeltas();
    }
  }

  private observeProviderOutcome(message: AssistantMessage, model: Model<Api>, emitFailure: boolean): AssistantMessage {
    if (this.boundaryError) return { ...message, stopReason: "error", errorMessage: "Core request boundary failed" };
    if (emitFailure && this.manual) {
      this.recordUsage(model.id, message.usage);
      return { ...message, stopReason: "aborted", errorMessage: "Interrupted for manual compaction" };
    }
    let failure = describeProviderFailure(message, model.contextWindow, model.maxTokens);
    if (failure?.kind === "empty_response" && message.stopReason === "stop") {
      message = { ...message, stopReason: "error", errorMessage: EMPTY_RESPONSE_ERROR };
    }
    // Committed assistant messages charge through appendTranscript. Charge every
    // other provider response here, before the SDK can replace it with a retry.
    const running = this.canRun();
    if (!emitFailure || failure || !running) this.recordUsage(model.id, message.usage);
    if (!running) return message;
    let retryable = failure !== undefined && isRetryableProviderFailure(failure.kind, message);
    if (failure && retryable) {
      this.rememberCooldown(this.cooldownKey(model, failure.kind === "model_cooldown"), failure.kind, failure.retryAfterMs);
      this.rememberCooldown(this.cooldownKey(model), failure.kind, this.transportRetryAfterMs);
    }
    const cooldown = this.activeCooldown(model);
    if (cooldown && (message.errorMessage === COOLDOWN_REFUSAL || (retryable && this.exceedsBudget(cooldown.deadline - Date.now())))) {
      message = { ...message, stopReason: "error", errorMessage: COOLDOWN_REFUSAL };
      failure = { kind: cooldown.kind };
      retryable = true;
    }
    if (failure) {
      this.lastProviderFailure = {
        kind: failure.kind, retryable,
        ...(retryable && cooldown ? { retryAfterMs: Math.max(1, cooldown.deadline - Date.now()) } : {}),
      };
      if (emitFailure) {
        this.emit("provider.failure", { ...this.lastProviderFailure, summary: (message.errorMessage ?? "").replace(/\s+/g, " ").slice(0, 500), stopReason: message.stopReason });
      }
    } else {
      this.lastProviderFailure = undefined;
    }
    if (emitFailure) this.lastError = message.stopReason === "error" || message.stopReason === "aborted" ? message.errorMessage : undefined;
    return message;
  }

  private async runCompaction(reason: "threshold" | "overflow" | "manual", instructions?: string): Promise<void> {
    this.lifetime.signal.throwIfAborted();
    const model = this.currentModel!;
    const budget = this.computeBudget(model);
    const tokensBefore = estimateContextTokens(this.projectedHistory(), budget.fixedTokens, this.usageStart);
    const cut = selectCompactionCut(this.contextMessages, budget.keepRecentTokens);
    const summaryPrompt = buildCompactionUserPrompt(this.contextMessages.slice(0, cut), budget.threshold - estimateTextTokens(COMPACTION_SYSTEM_PROMPT), instructions);
    const kept = this.contextMessages.slice(cut);
    // With only an unanswered prompt, a requested summary can add context but
    // must preserve the exact user instruction when it fits the retained tail.
    const last = this.contextMessages.at(-1);
    if (!kept.length && last?.role === "user" && estimateMessageTokens(last) <= budget.keepRecentTokens) kept.push(last);

    this.emit("context.compaction.started", { reason });
    const maxRetries = this.options.providerMaxRetries ?? 1;
    try {
      const response = await retryAssistantCall(
        async () => {
          this.transportRetryAfterMs = undefined;
          const result = await this.models!.completeSimple(
            model,
            { systemPrompt: COMPACTION_SYSTEM_PROMPT, messages: [modelUserMessage(summaryPrompt)] },
            this.streamOptions(model, this.lifetime.signal, false),
          );
          return this.observeProviderOutcome(result, model, false);
        },
        { enabled: maxRetries > 0, maxRetries, baseDelayMs: 1_000 },
        this.lifetime.signal,
        {
          onRetryScheduled: (attempt, maxAttempts, delayMs, errorMessage) => {
            const remaining = Math.max(0, (this.activeCooldown(this.currentModel)?.deadline ?? 0) - Date.now());
            this.emit("context.summarization.retry", { attempt, maxAttempts, delayMs: Math.max(delayMs, remaining), summary: errorMessage.replace(/\s+/g, " ").slice(0, 500) });
          },
          onRetryAttemptStart: () => this.emit("context.summarization.retry.started", { source: "compaction" }),
          onRetryFinished: () => this.emit("context.summarization.retry.finished", { source: "compaction" }),
        },
      );
      if (response.stopReason === "aborted" || this.lifetime.signal.aborted) {
        this.emit("context.compaction.completed", { reason, aborted: true, willRetry: false });
        throw new Error("Compaction aborted");
      }
      const summary = textOf(response).trim();
      if (response.stopReason !== "stop" || this.lastProviderFailure || !summary) {
        const message = response.errorMessage || `Compaction summary failed (${this.lastProviderFailure?.kind ?? response.stopReason})`;
        this.emit("context.compaction.completed", { reason, aborted: false, willRetry: false, error: message });
        throw new Error(message);
      }
      const entry: RuntimeMessage = { role: "compactionSummary", summary, tokensBefore, timestamp: Date.now() };
      this.commitMessage(entry, false);
      this.contextMessages = [entry, ...kept];
      this.usageStart = this.contextMessages.length;
      this.emit("context.compaction.completed", { reason, aborted: false, willRetry: reason === "overflow" });
    } catch (error) {
      if (this.lifetime.signal.aborted && !(error instanceof Error && error.message === "Compaction aborted")) {
        this.emit("context.compaction.completed", { reason, aborted: true, willRetry: false });
      }
      throw error;
    }
  }

  private async executeToolBatch(calls: ToolCallPart[]): Promise<boolean> {
    if (calls.every((call) => this.toolMap.get(call.name)?.executionMode === "parallel")) {
      const outcomes = await Promise.all(calls.map((call) => this.track(this.executeSingleTool(call))));
      for (const outcome of outcomes) this.commitMessage(outcome.message);
      return outcomes.some((outcome) => outcome.terminate);
    }
    for (const call of calls) {
      const outcome = await this.executeSingleTool(call);
      this.commitMessage(outcome.message);
      if (outcome.terminate || !this.canRun()) return true;
    }
    return false;
  }

  private async executeSingleTool(call: ToolCallPart): Promise<{ message: RuntimeMessage; terminate: boolean }> {
    const tool = this.toolMap.get(call.name);
    this.emit("tool.started", { toolCallId: call.id, toolName: call.name });
    const heartbeat = setInterval(() => {
      try { this.options.eventSink.activity(); } catch (error) { this.failBoundary(error); }
    }, 15_000);
    heartbeat.unref?.();
    let lastProgressAt = 0;
    let message: Extract<RuntimeMessage, { role: "toolResult" }>;
    let terminate = false;

    try {
      this.lifetime.signal.throwIfAborted();
      if (this.boundaryError) throw this.boundaryError;
      if (!tool) throw new Error(`Unknown tool: ${call.name}`);

      const rawArgs = tool.prepareArguments ? tool.prepareArguments(call.arguments) : call.arguments;
      const validatedArgs = validateToolArguments(tool as Tool, { ...call, arguments: rawArgs as ToolCallPart["arguments"] });
      const guard = this.atBoundary(() => this.options.eventSink.beforeToolCall({ toolCallId: call.id, toolName: call.name, args: validatedArgs }));
      if (guard.blocked) {
        const error = classifyToolError(new Error(guard.reason ?? "Tool call blocked"), { code: "NOT_AUTHORIZED" }).toJSON();
        this.emit("tool.guard.blocked", { toolCallId: call.id, toolName: call.name, reason: guard.reason });
        this.emit("tool.completed", { toolCallId: call.id, toolName: call.name, isError: true, error });
        return { message: toolErrorMessage(call, error), terminate: !this.canRun() };
      }

      const result = await tool.execute(call.id, validatedArgs, this.lifetime.signal, () => {
        this.options.eventSink.activity();
        const now = Date.now();
        if (now - lastProgressAt >= 1_000) {
          lastProgressAt = now;
          this.emit("tool.progress", { toolCallId: call.id, toolName: call.name });
        }
      });
      const error = structuredToolErrorFromDetails(result.details);
      const isError = Boolean(error);
      message = {
        role: "toolResult", toolCallId: call.id, toolName: call.name, content: result.content, details: result.details,
        ...(result.usage ? { usage: result.usage } : {}), isError, ...(error ? { error } : {}), timestamp: Date.now(),
      };
      terminate = Boolean(result.terminate);
    } catch (caught) {
      if (this.boundaryError) throw this.boundaryError;
      message = toolErrorMessage(call, classifyToolError(caught, { signal: this.lifetime.signal }).toJSON());
    } finally {
      clearInterval(heartbeat);
    }
    const { toolCallId, toolName, isError, error } = message;
    this.atBoundary(() => this.options.eventSink.afterToolCall({ toolCallId, toolName, success: !isError, error }));
    this.emit("tool.completed", { toolCallId, toolName, isError, error });
    return { message, terminate };
  }

  private streamOptions(model: Model<Api>, signal: AbortSignal, allowReasoning = true): SimpleStreamOptions {
    const reasoning = allowReasoning && model.reasoning ? (this.options.reasoningEffort ?? "high") : undefined;
    return {
      signal, maxRetries: 0,
      ...(reasoning && reasoning !== "off" ? { reasoning } : {}),
      onResponse: ({ status, headers }) => {
        this.transportRetryAfterMs = status >= 400 ? providerRetryAfterHeaderMs(new Headers(headers)) : undefined;
      },
      onPayload: (payload, targetModel) => this.beforeDispatch(payload, targetModel, signal),
    };
  }

  private async beforeDispatch(payload: unknown, model: Model<Api>, signal: AbortSignal): Promise<unknown> {
    signal.throwIfAborted();
    if (this.boundaryError) throw new Error("Core request boundary failed");
    const cooldown = this.activeCooldown(model);
    if (cooldown) {
      const remaining = cooldown.deadline - Date.now();
      if (this.exceedsBudget(remaining)) throw new Error(COOLDOWN_REFUSAL);
      await delay(remaining, undefined, { signal });
    }
    signal.throwIfAborted();
    if (!this.canRun()) throw new Error("Provider dispatch blocked because the TaskRun is paused");
    if (this.boundaryError) throw new Error("Core request boundary failed");
    try {
      if (!this.options.requestEnvelopes) return payload;
      const requestOrdinal = ++this.requestOrdinal;
      const envelope = createAttemptRequestEnvelope({
        runId: this.options.token.runId, attemptId: this.options.token.attemptId, attempt: this.options.token.ordinal,
        requestOrdinal,
        model: { id: model.id, provider: model.provider, api: model.api, baseUrl: model.baseUrl, reasoning: model.reasoning, contextWindow: model.contextWindow, maxTokens: model.maxTokens },
        providerPayload: payload, createdAt: Date.now(), contextManifestId: this.options.contextManifestId,
      });
      this.options.requestEnvelopes.record(envelope);
      const durable = this.options.requestEnvelopes.get(envelope.id);
      const identity = durable && Object.fromEntries(Object.entries(durable).filter(([key]) => key !== "id" && key !== "envelopeHash"));
      if (!durable || durable.id !== envelope.id || requestHash(identity) !== envelope.envelopeHash
        || durable.envelopeHash !== envelope.envelopeHash || requestHash(payload) !== durable.providerPayloadHash
        || requestHash(durable.providerPayload) !== durable.providerPayloadHash) {
        throw new Error(`Provider request does not match durable envelope ${envelope.id}`);
      }
      this.emit("request.envelope.persisted", { envelopeId: durable.id, requestOrdinal, envelopeHash: durable.envelopeHash, providerPayloadHash: durable.providerPayloadHash, model: durable.model.id });
      return durable.providerPayload;
    } catch (error) {
      this.failBoundary(error);
      throw new Error("Core request boundary failed", { cause: error });
    }
  }

  private computeBudget(model: Model<Api>, live = this.options.liveContext?.() ?? "") {
    const fixedTokens = this.staticContextTokens + estimateTextTokens(live);
    if (fixedTokens + model.maxTokens >= model.contextWindow) {
      throw new Error("Fixed Core context and output reserve exceed the model context window");
    }
    const baseReserve = Math.max(model.maxTokens, Math.min(DEFAULT_RESERVE_TOKENS, Math.max(1_024, Math.floor(model.contextWindow * 0.25))));
    const threshold = model.contextWindow - baseReserve;
    return {
      fixedTokens, threshold,
      keepRecentTokens: Math.min(DEFAULT_KEEP_RECENT_TOKENS, Math.max(1_024, Math.floor((threshold - fixedTokens) / 3))),
    };
  }

  private projectedHistory() {
    return projectRuntimeHistory(this.contextMessages, this.options.historicalToolResultChars ?? 4_000, this.options.historicalTaskRunReceiptChars ?? 600);
  }

  private needsCompaction() {
    const { fixedTokens, threshold } = this.computeBudget(this.currentModel!);
    return estimateContextTokens(this.projectedHistory(), fixedTokens, this.usageStart) > threshold;
  }

  private commitMessage(message: RuntimeMessage, pushContext = true) {
    this.messages.push(message);
    if (pushContext) this.contextMessages.push(message);
    const seq = this.options.eventSink.appendTranscript(message);
    if (seq !== undefined) {
      this.emit("transcript.updated", { transcriptSeq: seq, role: message.role, ordinal: message.role === "assistant" ? this.assistantOrdinal : undefined });
    }
  }

  private cooldownKey(model: Model<Api>, modelSpecific = false) {
    return JSON.stringify([model.provider, model.baseUrl.replace(/\/+$/, ""), modelSpecific ? model.id : null]);
  }

  private rememberCooldown(key: string, kind: ProviderFailureKind, duration?: number) {
    if (!duration) return;
    const deadline = Date.now() + duration;
    if (deadline > (this.cooldowns.get(key)?.deadline ?? 0)) this.cooldowns.set(key, { deadline, kind });
  }

  private activeCooldown(model: Model<Api> | undefined) {
    if (!model) return undefined;
    const endpoint = this.cooldowns.get(this.cooldownKey(model));
    const specific = this.cooldowns.get(this.cooldownKey(model, true));
    const entry = endpoint && endpoint.deadline >= (specific?.deadline ?? 0) ? endpoint : specific;
    return entry && entry.deadline > Date.now() ? entry : undefined;
  }

  private exceedsBudget(remaining: number): boolean {
    const hardRemaining = (this.options.runHardTimeoutMs ?? 86_400_000) - (this.startedAt ? Date.now() - this.startedAt : 0);
    return remaining > 0 && remaining >= Math.min(this.options.runTimeoutMs ?? 120_000, hardRemaining);
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.effects.add(promise);
    void promise.finally(() => this.effects.delete(promise)).catch(() => undefined);
    return promise;
  }

  private recordUsage(modelId: string, usage: AssistantMessage["usage"]) {
    if (usage.totalTokens) this.options.eventSink.recordUsage?.(modelId, usage);
  }

  private canRun() { return !this.lifetime.signal.aborted && this.options.eventSink.isRunning() && !this.options.eventSink.isWaitingForInput(); }

  private atBoundary<T>(work: () => T): T {
    try { return work(); }
    catch (error) { this.failBoundary(error); throw error; }
  }

  private failBoundary(error: unknown) {
    this.boundaryError ??= error instanceof Error ? error : new Error(String(error));
    if (!this.lifetime.signal.aborted) void this.abort().catch(() => undefined);
  }

  private bufferDelta(text: string, thinking: string) {
    this.pendingDelta += text;
    this.pendingThinking += thinking;
    if (this.pendingDelta.length + this.pendingThinking.length >= 1024) this.flushDeltas();
    else if (!this.deltaTimer) {
      this.deltaTimer = setTimeout(() => {
        try { this.flushDeltas(); } catch (error) { this.failBoundary(error); }
      }, 150);
      this.deltaTimer.unref?.();
    }
  }

  private flushDeltas() {
    if (this.deltaTimer) clearTimeout(this.deltaTimer);
    this.deltaTimer = undefined;
    if (this.pendingDelta) {
      const delta = this.pendingDelta;
      this.pendingDelta = "";
      this.emit("message.delta", { delta, ordinal: this.assistantOrdinal });
    }
    if (this.pendingThinking) {
      const delta = this.pendingThinking;
      this.pendingThinking = "";
      this.emit("message.thinking.delta", { delta, ordinal: this.assistantOrdinal });
    }
  }

  private emitQueue() {
    this.emit("runtime.queue", { steering: [...this.steerQueue], followUp: [...this.followUpQueue], pendingMessageCount: this.steerQueue.length + this.followUpQueue.length });
  }

  private clearQueue() {
    if (this.steerQueue.length || this.followUpQueue.length) {
      this.emit("runtime.queue.cleared", { steering: this.steerQueue.splice(0), followUp: this.followUpQueue.splice(0) });
    }
  }

  private emit<T extends RunEventType>(type: T, data: RunEventMap[T]) {
    this.atBoundary(() => this.options.eventSink.publish(type, data));
  }
}
