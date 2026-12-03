import type { RuntimeMessage } from "./attempt-runtime.js";

export function estimateTextTokens(text: string) {
  if (!text) return 0;
  let nonAscii = 0;
  for (const character of text) if (character.charCodeAt(0) > 127) nonAscii += 1;
  return Math.max(1, Math.ceil(nonAscii * 1.5 + (text.length - nonAscii) * 0.25));
}

export function estimateMessageTokens(message: RuntimeMessage): number {
  if (message.role === "bashExecution") return estimateTextTokens(message.command + message.output);
  if ("summary" in message) return estimateTextTokens(message.summary);
  if (typeof message.content === "string") return estimateTextTokens(message.content);
  let total = 0;
  for (const part of message.content) {
    if (part.type === "text") total += estimateTextTokens(part.text);
    else if (part.type === "image") total += 1_200;
    else if (part.type === "toolCall") total += 50 + estimateTextTokens(JSON.stringify(part.arguments));
    else if (part.type === "thinking") total += estimateTextTokens(part.thinking);
    else total += 30 + estimateTextTokens(JSON.stringify(part));
  }
  return Math.max(1, total);
}

function projectText(text: string, limit: number, marker: string): string {
  if (text.length <= limit) return text;
  const available = limit - marker.length;
  if (available <= 0) return text.slice(0, limit);
  const head = Math.floor(available * .6);
  return text.slice(0, head) + marker + text.slice(-(available - head));
}

export function projectHistoricalToolContent(message: RuntimeMessage, limit: number, taskRunReceiptLimit: number): RuntimeMessage {
  if (message.role !== "assistant" && message.role !== "toolResult") return message;
  let changed = false;
  const content = message.content.flatMap((part) => {
    if (part.type === "thinking") {
      changed = true;
      return [];
    }
    if (part.type === "toolCall") {
      const argumentsJson = JSON.stringify(part.arguments);
      const argumentLimit = part.name === "task_run" ? Math.min(limit, taskRunReceiptLimit) : limit;
      if (argumentsJson.length <= argumentLimit) return part;
      changed = true;
      return { ...part, arguments: { historicalSummary: `${part.name} arguments omitted after ${argumentLimit} of ${argumentsJson.length} chars`, durableTranscript: true } };
    }
    if (message.role === "toolResult" && part.type === "text") {
      if (message.toolName === "task_run") {
        const projected = summarizeTaskRunReceipt(part.text, taskRunReceiptLimit);
        if (projected !== part.text) changed = true;
        return projected === part.text ? part : { ...part, text: projected };
      }
      if (part.text.length > limit) {
        changed = true;
        const artifactUri = message.details && typeof message.details === "object" && "artifactUri" in message.details
          && typeof message.details.artifactUri === "string" ? message.details.artifactUri : undefined;
        const source = artifactUri ? `full output: ${artifactUri}` : "full result remains in durable transcript";
        const marker = `\n[Historical tool result projected: ${part.text.length} chars; ${source}]\n`;
        return { ...part, text: projectText(part.text, limit, marker) };
      }
    }
    return part;
  });
  return changed ? { ...message, content } as RuntimeMessage : message;
}

function summarizeTaskRunReceipt(text: string, limit: number) {
  const marker = "\n[Historical task_run output projected]\n";
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    if (!parsed || typeof parsed !== "object" || parsed.ok !== true || typeof parsed.action !== "string") {
      return projectText(text, limit, marker);
    }
    if (parsed.historicalReceipt === true) return projectText(text, limit, marker);
    const counts = parsed.counts && typeof parsed.counts === "object" ? parsed.counts : undefined;
    const gate = parsed.completionGate && typeof parsed.completionGate === "object"
      ? parsed.completionGate as { passed?: unknown; failures?: unknown[] }
      : undefined;
    const summary = {
      ok: true,
      action: parsed.action,
      status: parsed.status,
      phase: parsed.phase,
      counts,
      completionGate: gate ? { passed: Boolean(gate.passed), failureCount: Array.isArray(gate.failures) ? gate.failures.length : 0 } : undefined,
      historicalReceipt: true,
    };
    const serialized = JSON.stringify(summary);
    return projectText(serialized, limit, marker);
  } catch {
    return projectText(text, limit, marker);
  }
}
