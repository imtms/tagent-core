import type { AttemptRuntimeSpec, RuntimeModelSpec, RuntimeUsage } from "@tagent/execution/ports";
import { buildModels, toPiModel } from "./provider-models.js";
import { describeProviderFailure, isRetryableProviderFailure } from "./provider-errors.js";

export interface TextCompletion {
  text: string;
  model: string;
  stopReason: string;
  usage: RuntimeUsage;
  failure?: { kind: string; retryable: boolean; message: string };
}

/** One completed provider call. Business parsing and fallback belong to its caller. */
export async function completeText(input: {
  model: RuntimeModelSpec;
  credential: NonNullable<AttemptRuntimeSpec["credential"]>;
  prompt: string;
  system?: string;
  maxTokens?: number;
  jsonObject?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
}): Promise<TextCompletion> {
  input.signal.throwIfAborted();
  if (input.jsonObject && input.model.api !== "openai-completions") throw new Error("JSON-object completion requires openai-completions");
  const model = toPiModel(input.model);
  const credentialTasks: Promise<unknown>[] = [];
  const models = buildModels({ credential: input.credential, providerTimeoutMs: input.timeoutMs, acceptJsonResponse: true },
    [model], (work) => { credentialTasks.push(work); });
  // Pi may cancel its auth waiter before a trusted resolver finishes. The caller
  // still owns that resolver, including any cleanup it performs after cancellation.
  const response = await models.completeSimple(model, {
    ...(input.system ? { systemPrompt: input.system } : {}),
    messages: [{ role: "user", content: input.prompt, timestamp: 0 }],
  }, {
    signal: input.signal, maxRetries: 0, temperature: 0, maxTokens: input.maxTokens ?? model.maxTokens,
    ...(input.jsonObject ? { samplingParams: { response_format: { type: "json_object" } } } : {}),
  }).finally(async () => { await Promise.allSettled(credentialTasks); });
  const text = response.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  const failure = describeProviderFailure(response, model.contextWindow, input.maxTokens ?? model.maxTokens);
  return {
    text, model: response.model, usage: response.usage, stopReason: response.stopReason,
    ...(failure ? { failure: { kind: failure.kind, retryable: isRetryableProviderFailure(failure.kind, response), message: response.errorMessage ?? `Provider returned ${failure.kind}` } }
      : response.stopReason !== "stop" || !text.trim()
        ? { failure: { kind: "invalid_completion", retryable: false, message: `Provider returned no complete text (stopReason=${response.stopReason})` } } : {}),
  };
}
