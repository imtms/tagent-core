import type { RuntimeModelSpec } from "@tagent/execution/ports";

export function testModel(overrides: Partial<RuntimeModelSpec> = {}): RuntimeModelSpec {
  return { id: "test-model", provider: "test", api: "openai-completions", baseUrl: "https://model.test/v1", contextWindow: 128_000, maxTokens: 2_048, ...overrides };
}

/** A complete Chat Completions stream for consumer business-policy tests. */
export function modelResponse(text: string, usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number }) {
  const chunk = { id: "test-response", object: "chat.completion.chunk", created: 1, model: "test-model",
    choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: "stop" }], ...(usage ? { usage } : {}) };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
}

export function requestText(body: unknown): string {
  const messages = (JSON.parse(String(body)) as { messages: Array<{ content: string | Array<{ type: string; text: string }> }> }).messages;
  const content = messages.at(-1)!.content;
  return typeof content === "string" ? content : content.filter((part) => part.type === "text").map((part) => part.text).join("");
}
