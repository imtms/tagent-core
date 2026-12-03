import { createModels, createProvider, type Api, type Model, type MutableModels, type ProviderStreams } from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import type { AttemptRuntimeSpec, RuntimeModelSpec } from "@tagent/execution/ports";
import { withProviderIdleTimeout } from "./provider-transport.js";

export function toPiModel(spec: RuntimeModelSpec): Model<Api> {
  return {
    id: spec.id,
    name: spec.id,
    api: spec.api,
    provider: spec.provider,
    baseUrl: spec.baseUrl,
    reasoning: spec.reasoning ?? false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: spec.contextWindow,
    maxTokens: spec.maxTokens,
    ...(spec.api === "openai-completions" ? {
      // Unknown endpoints frequently reject the OpenAI-only `store` field.
      // Leave every provider-specific field unset so pi-ai can auto-detect
      // DeepSeek, ZAI, Moonshot, Together, OpenRouter, NVIDIA, and other dialects.
      compat: {
        supportsStore: false,
      },
    } : {}),
  };
}

export function buildModels(
  options: Pick<AttemptRuntimeSpec, "credential" | "providerTimeoutMs"> & { models?: MutableModels; acceptJsonResponse?: boolean },
  models: Model<Api>[],
  ownWork: (work: Promise<unknown>) => void,
): MutableModels {
  if (options.models) return options.models;
  const collection = createModels();
  const grouped = new Map<string, Model<Api>[]>();
  for (const model of models) grouped.set(model.provider, [...(grouped.get(model.provider) ?? []), model]);
  for (const [providerId, providerModels] of grouped) {
    const api: Record<string, ProviderStreams> = {};
    for (const name of new Set(providerModels.map((model) => model.api))) {
      const openAi = name === "openai-completions";
      if (!openAi && name !== "anthropic-messages") throw new Error(`Unsupported Pi runtime API: ${name}`);
      api[name] = withProviderIdleTimeout(openAi ? openAICompletionsApi() : anthropicMessagesApi(),
        options.providerTimeoutMs, openAi, Boolean(options.acceptJsonResponse));
    }
    collection.setProvider(createProvider({
      id: providerId,
      name: providerId,
      baseUrl: providerModels[0]?.baseUrl,
      models: providerModels,
      auth: {
        apiKey: {
          name: `${providerId} API key`,
          resolve: async () => {
            const lookup = options.credential && Promise.resolve(options.credential.resolver.resolve(options.credential.reference));
            if (lookup) ownWork(lookup);
            const apiKey = await lookup;
            return apiKey ? { auth: { apiKey } } : undefined;
          },
        },
      },
      api,
    }));
  }
  return collection;
}
