import { afterEach, describe, expect, it, vi } from "vitest";
import { completeText } from "@tagent/runtime-pi";
import { credentialReference } from "@tagent/execution/ports";
import { modelResponse, testModel } from "./support/model-response.js";

const credential = { reference: credentialReference("TEST_KEY"), resolver: { resolve: () => "test-key", configured: () => true } };
afterEach(() => vi.unstubAllGlobals());

describe("shared Pi text completion", () => {
  it("preserves billed text for consumer validation and sends the configured JSON budget", async () => {
    const request = vi.fn<typeof fetch>(async () => modelResponse("invalid JSON", { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 }));
    vi.stubGlobal("fetch", request);
    const result = await completeText({ model: testModel(), credential, prompt: "classify", jsonObject: true,
      maxTokens: 321, timeoutMs: 1_000, signal: new AbortController().signal });
    expect(result).toMatchObject({ text: "invalid JSON", stopReason: "stop", usage: { input: 7, output: 3, totalTokens: 10 } });
    expect(result.failure).toBeUndefined();
    expect(JSON.parse(String(request.mock.calls[0][1]?.body))).toMatchObject({ response_format: { type: "json_object" }, max_completion_tokens: 321, stream: true });
    expect(request).toHaveBeenCalledOnce();
  });

  it("rejects unsupported JSON dialects before dispatch", async () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    await expect(completeText({ model: testModel({ api: "anthropic-messages" }), credential, prompt: "classify", jsonObject: true,
      timeoutMs: 1_000, signal: new AbortController().signal })).rejects.toThrow("requires openai-completions");
    expect(request).not.toHaveBeenCalled();
  });

  it("reads a complete Anthropic Messages stream and its billed usage", async () => {
    const events = [
      { type: "message_start", message: { id: "msg_test", role: "assistant", model: "test-model", content: [], usage: { input_tokens: 7, output_tokens: 0 } } },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "received" } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 3 } },
      { type: "message_stop" },
    ];
    const body = events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join("");
    const request = vi.fn<typeof fetch>(async () => new Response(body, { headers: { "content-type": "text/event-stream" } }));
    vi.stubGlobal("fetch", request);
    const result = await completeText({ model: testModel({ api: "anthropic-messages" }), credential, prompt: "classify",
      timeoutMs: 1_000, signal: new AbortController().signal });
    expect(result).toMatchObject({ text: "received", stopReason: "stop", usage: { input: 7, output: 3, totalTokens: 10 } });
    expect(result.failure).toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
  });

  it.each(["stop", "length"] as const)("reads a non-streamed JSON reply with finish reason %s in one request", async (reason) => {
    const request = vi.fn<typeof fetch>(async () => Response.json({
      choices: [{ message: { role: "assistant", content: '{"result":1}' }, finish_reason: reason }],
      usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 },
    }));
    vi.stubGlobal("fetch", request);
    const result = await completeText({ model: testModel(), credential, prompt: "classify", jsonObject: true,
      timeoutMs: 1_000, signal: new AbortController().signal });
    expect(result).toMatchObject({ text: '{"result":1}', stopReason: reason, usage: { totalTokens: 10 } });
    expect(Boolean(result.failure)).toBe(reason !== "stop");
    expect(request).toHaveBeenCalledOnce();
  });

  it("cancels an active caller-owned request without retrying", async () => {
    const controller = new AbortController();
    let entered!: () => void;
    const ready = new Promise<void>((resolve) => { entered = resolve; });
    const request = vi.fn<typeof fetch>(async (_url, init) => new Promise((_resolve, reject) => {
      const signal = init!.signal!;
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      entered();
    }));
    vi.stubGlobal("fetch", request);
    const pending = completeText({ model: testModel(), credential, prompt: "classify", timeoutMs: 1_000, signal: controller.signal });
    await ready;
    controller.abort();
    expect(await pending).toMatchObject({ failure: { kind: "aborted", retryable: false } });
    expect(request).toHaveBeenCalledOnce();
  });

  it("requires a whole SSE terminator line even when the network splits the line", async () => {
    const prefix = (await modelResponse("incomplete").text()).trimEnd();
    const bytes = new TextEncoder();
    vi.stubGlobal("fetch", async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.encode(prefix));
        controller.enqueue(bytes.encode("-unfinished\n\n"));
        controller.close();
      },
    }), { headers: { "content-type": "text/event-stream" } }));
    const result = await completeText({ model: testModel(), credential, prompt: "classify",
      timeoutMs: 1_000, signal: new AbortController().signal });
    expect(result.failure).toBeDefined();
  });
});
