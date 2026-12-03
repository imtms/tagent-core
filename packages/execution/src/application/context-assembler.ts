import { estimateMessageTokens, estimateTextTokens, projectHistoricalToolContent } from "../ports/runtime-history.js";
import { createHash } from "node:crypto";
import type { RuntimeMessage, RuntimeMessagePart } from "../ports/attempt-runtime.js";
import type { ContextManifestItem } from "../domain/task-run.js";

export type ContextSource = "session" | "transcript";

export interface ContextAssemblerOptions {
  contextWindow: number;
  maxOutputTokens: number;
  maxTurns: number;
  historicalToolResultChars?: number;
  historicalTaskRunReceiptChars?: number;
}

export interface ContextAssembly {
  messages: RuntimeMessage[];
  droppedMessages: RuntimeMessage[];
  contextItems: ContextManifestItem[];
  systemContentHash: string;
  promptContentHash: string;
  stats: {
    source: ContextSource;
    contextWindow: number;
    systemTokens: number;
    promptTokens: number;
    originalMessages: number;
    originalTurns: number;
    keptMessages: number;
    keptTurns: number;
    estimatedMessageTokens: number;
    compressedTurns: number;
    droppedTurns: number;
  };
}

interface ContextEntry {
  message: RuntimeMessage;
  sourceId: string;
}

interface Turn {
  entries: ContextEntry[];
  compressed: boolean;
}

export class ContextAssembler {
  constructor(private readonly options: ContextAssemblerOptions) {}

  assemble(
    source: ContextSource,
    messages: RuntimeMessage[],
    systemPrompt: string,
    prompt: string,
    sourceIds: string[] = [],
    attemptContext = "",
    liveContext = "",
  ): ContextAssembly {
    const contextWindow = this.options.contextWindow;
    // Runtime contexts are not part of the system prompt, but both consume the
    // provider budget and must participate in history pruning.
    const systemTokens = estimateTextTokens(systemPrompt)
      + estimateTextTokens(attemptContext)
      + estimateTextTokens(liveContext);
    const promptTokens = estimateTextTokens(prompt);
    const fixedTokens = systemTokens + promptTokens + this.options.maxOutputTokens;
    if (fixedTokens > contextWindow) {
      throw new Error(`Current Attempt context exceeds the model window before history: required=${fixedTokens}, contextWindow=${contextWindow}, system=${systemTokens}, prompt=${promptTokens}, reservedOutput=${this.options.maxOutputTokens}`);
    }
    const entries = messages.map((message, index) => ({ message, sourceId: sourceIds[index] || synthesizedMessageIdentity(message, index) }));
    const originalTurns = identifyTurns(entries);
    const turnLimited = originalTurns.slice(-Math.max(1, this.options.maxTurns));
    const prepared = turnLimited.map((turn, index) => this.prepareHistoricalTurn(turn, index === turnLimited.length - 1));
    const messageBudget = contextWindow - fixedTokens;
    const kept: Turn[] = [];
    let estimatedMessageTokens = 0;
    for (let index = prepared.length - 1; index >= 0; index -= 1) {
      const turn = prepared[index];
      const remaining = Math.max(0, messageBudget - estimatedMessageTokens);
      const tokens = estimateTurnTokens(turn);
      if (tokens > remaining) {
        if (kept.length) continue;
        const projected = projectTurnToBudget(turn, remaining);
        if (!projected) continue;
        kept.unshift(projected);
        estimatedMessageTokens += estimateTurnTokens(projected);
        continue;
      }
      kept.unshift(turn);
      estimatedMessageTokens += tokens;
    }
    const keptSourceIds = new Set(kept.flatMap((turn) => turn.entries.map((entry) => entry.sourceId)));
    const keptEntries = kept.flatMap((turn) => turn.entries);
    const droppedEntries = originalTurns.flatMap((turn) => turn.entries).filter((entry) => !keptSourceIds.has(entry.sourceId));
    const selectedKind: ContextManifestItem["kind"] = source === "session" ? "session_message" : "transcript_message";
    const contextItems: ContextManifestItem[] = [
      ...keptEntries.map(({ message, sourceId }) => ({ kind: selectedKind, sourceId, role: message.role, selected: true, reason: "selected by recent-turn policy", estimatedTokens: estimateMessageTokens(message), projectedContentHash: hashProjection(JSON.stringify(message)), sourceRevision: sourceId })),
      ...droppedEntries.map(({ message, sourceId }) => ({ kind: selectedKind, sourceId, role: message.role, selected: false, reason: "dropped by turn limit or context-window policy", estimatedTokens: estimateMessageTokens(message), sourceRevision: sourceId })),
    ];
    return {
      messages: keptEntries.map((entry) => entry.message),
      droppedMessages: droppedEntries.map((entry) => entry.message),
      contextItems,
      systemContentHash: hashProjection(JSON.stringify({ systemPrompt, attemptContext, liveContext })),
      promptContentHash: hashProjection(prompt),
      stats: {
        source,
        contextWindow,
        systemTokens,
        promptTokens,
        originalMessages: messages.length,
        originalTurns: originalTurns.length,
        keptMessages: keptEntries.length,
        keptTurns: kept.length,
        estimatedMessageTokens,
        compressedTurns: kept.filter((turn) => turn.compressed).length,
        droppedTurns: originalTurns.length - kept.length,
      },
    };
  }

  private prepareHistoricalTurn(turn: Turn, isLatest: boolean): Turn {
    if (isLatest) return turn;
    const limit = this.options.historicalToolResultChars ?? 4_000;
    const taskRunReceiptLimit = this.options.historicalTaskRunReceiptChars ?? 600;
    let compressed = turn.compressed;
    const entries = turn.entries.map((entry) => {
      const projected = projectHistoricalToolContent(entry.message, limit, taskRunReceiptLimit);
      compressed ||= projected !== entry.message;
      return { ...entry, message: projected };
    });
    return { compressed, entries };
  }
}

function hashProjection(value: string) { return createHash("sha256").update(value).digest("hex"); }

function projectTurnToBudget(turn: Turn, tokenBudget: number): Turn | undefined {
  if (tokenBudget <= 0) return undefined;
  const project = (characterLimit: number): Turn => ({
    compressed: true,
    entries: turn.entries.map((entry) => ({
      ...entry,
      message: projectMessageContent(entry.message, characterLimit),
    })),
  });
  let low = 0;
  let high = Math.max(1, ...turn.entries.map((entry) => JSON.stringify(entry.message).length));
  let selected: Turn | undefined;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate = project(middle);
    if (estimateTurnTokens(candidate) <= tokenBudget) {
      selected = candidate;
      low = middle + 1;
    } else high = middle - 1;
  }
  return selected;
}

function projectMessageContent(message: RuntimeMessage, limit: number): RuntimeMessage {
  const bounded = (value: string) => value.length <= limit ? value : `${value.slice(0, Math.max(0, limit - 26))}[context content truncated]`;
  if (message.role === "user") {
    if (typeof message.content === "string") return { ...message, content: bounded(message.content) };
    return { ...message, content: message.content.map((part) => part.type === "text" ? { ...part, text: bounded(part.text) } : part) };
  }
  if (message.role === "assistant") {
    const content: RuntimeMessagePart[] = [];
    for (const part of message.content) {
      if (part.type === "thinking") continue;
      if (part.type === "text") content.push({ ...part, text: bounded(part.text) });
      else content.push({ ...part, arguments: limit ? { contextProjection: true, originalChars: JSON.stringify(part.arguments).length } : {} });
    }
    return { ...message, content } as RuntimeMessage;
  }
  if (message.role === "toolResult") return { ...message, content: message.content.map((part) => part.type === "text" ? { ...part, text: bounded(part.text) } : part) };
  if (message.role === "custom" && typeof message.content !== "string") return { ...message, content: message.content.map((part) => part.type === "text" ? { ...part, text: bounded(part.text) } : part) };
  if ("content" in message && typeof message.content === "string") return { ...message, content: bounded(message.content) } as RuntimeMessage;
  if (message.role === "branchSummary") return { ...message, summary: bounded(message.summary) };
  if (message.role === "compactionSummary") return { ...message, summary: bounded(message.summary) };
  if (message.role === "bashExecution") return { ...message, command: bounded(message.command), output: bounded(message.output) };
  return message;
}

function identifyTurns(entries: ContextEntry[]): Turn[] {
  const turns: Turn[] = [];
  for (const entry of entries) {
    if (entry.message.role === "user" || turns.length === 0) turns.push({ entries: [entry], compressed: false });
    else turns.at(-1)!.entries.push(entry);
  }
  return turns;
}

function estimateTurnTokens(turn: Turn) {
  return turn.entries.reduce((sum, entry) => sum + estimateMessageTokens(entry.message), 0);
}

function synthesizedMessageIdentity(message: RuntimeMessage, index: number) {
  const timestamp = "timestamp" in message && typeof message.timestamp === "number" ? message.timestamp : 0;
  return `synthesized:${message.role}:${timestamp}:${index}`;
}
