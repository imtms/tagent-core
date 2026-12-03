import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import { estimateMessageTokens, estimateTextTokens, projectHistoricalToolContent, type RuntimeMessage, type RuntimeModelSpec } from "@tagent/execution/ports";
import { describeProviderFailure } from "./provider-errors.js";

export const COMPACTION_SYSTEM_PROMPT =
  "You summarize conversation history for context compaction. Produce a concise, accurate summary preserving active goals, decisions, constraints, file paths, identifiers, completed tool effects, failures, and pending work. Do not invent facts or call tools.";

export function textOf(message: RuntimeMessage | Message | undefined): string {
  if (!message) return "";
  if ("summary" in message) return message.summary;
  if (message.role === "bashExecution") {
    const status = message.cancelled ? "cancelled" : `exit ${message.exitCode ?? "unknown"}`;
    return `$ ${message.command}\n${message.output}\n[${status}${message.truncated ? ", output truncated" : ""}]`;
  }
  if (!("content" in message)) return "";
  return typeof message.content === "string"
    ? message.content
    : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
}

export function restoreContext(messages: readonly RuntimeMessage[], model?: RuntimeModelSpec): RuntimeMessage[] {
  const discardedCalls = new Set<string>();
  return messages.filter((message) => {
    if (message.role === "toolResult") return !discardedCalls.has(message.toolCallId);
    if (message.role !== "assistant") return true;
    discardedCalls.clear();
    const sameModel = message.provider === model?.provider && message.model === model?.id;
    if (message.stopReason !== "pending" && !describeProviderFailure(message as AssistantMessage,
      sameModel ? model?.contextWindow : undefined, sameModel ? model?.maxTokens : undefined)) return true;
    for (const part of message.content) if (part.type === "toolCall") discardedCalls.add(part.id);
    return false;
  });
}

export function estimateContextTokens(messages: readonly RuntimeMessage[], fixedTokens: number, usageStart: number): number {
  let estimated = fixedTokens;
  let measured = 0;
  for (const [index, message] of messages.entries()) {
    const tokens = estimateMessageTokens(message);
    estimated += tokens;
    if (index >= usageStart && message.role === "assistant" && message.usage.totalTokens > 0) {
      // Provider usage already includes system instructions, tools and the live context.
      measured = message.usage.totalTokens;
    } else {
      measured += tokens;
    }
  }
  return Math.max(estimated, measured);
}

export function projectRuntimeHistory(messages: readonly RuntimeMessage[], toolResultLimit: number, taskRunReceiptLimit: number): RuntimeMessage[] {
  const latestUser = messages.findLastIndex((message) => message.role === "user");
  return messages.map((message, index) => index < latestUser ? projectHistoricalToolContent(message, toolResultLimit, taskRunReceiptLimit) : message);
}

/** Choose a safe compaction split index that never separates a toolResult from its assistant toolCall. */
export function selectCompactionCut(messages: readonly RuntimeMessage[], keepRecentTokens: number): number {
  if (messages.length === 0) return 0;
  let keptTokens = 0;
  let cut = messages.length;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const tokens = estimateMessageTokens(messages[i]);
    if (cut < messages.length && keptTokens + tokens > keepRecentTokens) break;
    keptTokens += tokens;
    cut = i;
  }
  while (cut > 0 && messages[cut]?.role === "toolResult") cut -= 1;
  if (cut > 0) return cut;
  const latestUser = messages.findLastIndex((message) => message.role === "user");
  return latestUser > 0 ? latestUser : messages.length;
}

export function buildCompactionUserPrompt(messages: readonly RuntimeMessage[], maxTokens: number, instructions?: string): string {
  const transcript = messages.map((message) => {
    if (message.role === "compactionSummary") return `[Previous summary]\n${message.summary}`;
    if (message.role === "toolResult") return `[Tool ${message.toolName}${message.isError ? " error" : ""}]\n${textOf(message).slice(0, 8_000)}`;
    if (message.role === "assistant") {
      const calls = message.content.filter((part) => part.type === "toolCall").map((part) => `${part.name}(${JSON.stringify(part.arguments).slice(0, 500)})`);
      return `[Assistant]\n${[textOf(message), ...calls].filter(Boolean).join("\n")}`;
    }
    return `[${message.role}]\n${textOf(message).slice(0, 12_000)}`;
  }).join("\n\n");
  const prefix = [
    "Summarize the following conversation segment so work can continue accurately without losing key details.",
    instructions?.trim() ? `Additional compaction instructions: ${instructions.trim()}` : "",
    "<conversation>",
  ].filter(Boolean).join("\n\n") + "\n";
  const suffix = "\n</conversation>";
  const available = maxTokens - estimateTextTokens(prefix + suffix);
  const marker = "\n[Middle omitted; full history remains in the transcript]\n";
  if (available < estimateTextTokens(marker)) throw new Error("Compaction instructions exceed the summary input budget");
  let body = transcript;
  if (estimateTextTokens(body) > available) {
    let low = 0;
    let high = Math.floor(body.length / 2);
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      if (estimateTextTokens(transcript.slice(0, mid) + marker + transcript.slice(-mid)) > available) high = mid - 1;
      else low = mid;
    }
    body = transcript.slice(0, low) + marker + (low ? transcript.slice(-low) : "");
  }
  return prefix + body + suffix;
}

export function toModelMessages(messages: readonly RuntimeMessage[]): Message[] {
  const result: Message[] = [];
  for (const message of messages) {
    if (message.role === "user" || message.role === "custom") {
      const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
      result.push({ role: "user", content, timestamp: message.timestamp });
    } else if (message.role === "assistant") {
      result.push(message as unknown as Message);
    } else if (message.role === "toolResult") {
      const { error: _error, ...rest } = message;
      result.push(rest as unknown as Message);
    } else if (message.role === "compactionSummary" || message.role === "branchSummary" || message.role === "bashExecution") {
      const tag = message.role === "bashExecution" ? "bash_execution" : "context_summary";
      result.push({
        role: "user",
        content: [{ type: "text", text: `<${tag}>\n${textOf(message)}\n</${tag}>` }],
        timestamp: message.timestamp,
      });
    }
  }
  return result;
}
