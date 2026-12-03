import type { ProviderStreams, SimpleStreamOptions, StreamOptions } from "@earendil-works/pi-ai";

const DISABLED_SDK_TIMEOUT_MS = 2_147_483_647;
const OPENAI_DONE_SENTINEL = /(?:^|[\r\n])data:[ \t]*\[DONE\][ \t]*[\r\n]/;

class ProviderIdleTimeoutError extends Error {
  constructor(readonly idleTimeoutMs: number) {
    super(`Provider stream was idle for ${idleTimeoutMs}ms`);
    this.name = "ProviderIdleTimeoutError";
  }
}

class ProviderIncompleteStreamError extends Error {
  constructor() {
    super("OpenAI-compatible SSE stream ended without a data: [DONE] sentinel");
    this.name = "ProviderIncompleteStreamError";
  }
}

function wrapResponseBody(
  response: Response,
  createSource: (reader: ReadableStreamDefaultReader<Uint8Array>, releaseReader: () => void) => NonNullable<ConstructorParameters<typeof ReadableStream<Uint8Array>>[0]>,
): Response {
  if (!response.body) return response;
  const reader = response.body.getReader();
  let readerReleased = false;
  const releaseReader = () => {
    if (readerReleased) return;
    readerReleased = true;
    reader.releaseLock();
  };
  return new Response(new ReadableStream<Uint8Array>(createSource(reader, releaseReader)), {
    headers: response.headers,
    status: response.status,
    statusText: response.statusText,
  });
}

function withOpenAiCompletionValidation(baseFetch: typeof fetch, acceptJsonResponse: boolean): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    if (!response.body || !response.ok) return response;
    if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
      if (!acceptJsonResponse) return response;
      // Some Chat Completions endpoints return a complete JSON message even
      // when streaming was requested. Let pi-ai decode its usage and disposition.
      const reply = await response.json() as { choices?: { message?: unknown; finish_reason?: string }[] };
      const choice = reply.choices?.[0];
      const choices = choice?.message ? [{ delta: choice.message, finish_reason: choice.finish_reason ?? "stop", index: 0 }] : [];
      const chunk = { ...reply, choices };
      return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "content-type": "text/event-stream" } });
    }
    const decoder = new TextDecoder();
    let tail = "";
    let sawDone = false;
    return wrapResponseBody(response, (reader, releaseReader) => ({
      async pull(controller) {
        try {
          const chunk = await reader.read();
          if (chunk.done) {
            sawDone ||= OPENAI_DONE_SENTINEL.test(tail + decoder.decode() + "\n");
            releaseReader();
            if (!sawDone) controller.error(new ProviderIncompleteStreamError());
            else controller.close();
            return;
          }
          const window = tail + decoder.decode(chunk.value, { stream: true });
          sawDone ||= OPENAI_DONE_SENTINEL.test(window);
          tail = window.slice(-256);
          controller.enqueue(chunk.value);
        } catch (error) {
          releaseReader();
          controller.error(error);
        }
      },
      async cancel(reason) {
        await reader.cancel(reason).catch(() => undefined);
        releaseReader();
      },
    }));
  };
}

function withIdleTimeout(baseFetch: typeof fetch, idleTimeoutMs: number): typeof fetch {
  return async (input, init) => {
    const timeoutController = new AbortController();
    const signal = init?.signal ? AbortSignal.any([timeoutController.signal, init.signal]) : timeoutController.signal;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = undefined;
    };
    const armTimer = () => {
      clearTimer();
      timer = setTimeout(() => {
        timedOut = true;
        timeoutController.abort(new ProviderIdleTimeoutError(idleTimeoutMs));
      }, idleTimeoutMs);
      timer.unref?.();
    };

    armTimer();
    let response: Response;
    try {
      response = await baseFetch(input, { ...init, signal });
    } catch (error) {
      throw timedOut ? new ProviderIdleTimeoutError(idleTimeoutMs) : error;
    } finally {
      clearTimer();
    }
    return wrapResponseBody(response, (reader, releaseReader) => ({
      async pull(controller) {
        armTimer();
        try {
          const chunk = await reader.read();
          clearTimer();
          if (timedOut) {
            const error = new ProviderIdleTimeoutError(idleTimeoutMs);
            await reader.cancel(error).catch(() => undefined);
            releaseReader();
            controller.error(error);
            return;
          }
          if (chunk.done) {
            releaseReader();
            controller.close();
            return;
          }
          controller.enqueue(chunk.value);
        } catch (error) {
          clearTimer();
          releaseReader();
          controller.error(timedOut ? new ProviderIdleTimeoutError(idleTimeoutMs) : error);
        }
      },
      async cancel(reason) {
        clearTimer();
        timeoutController.abort(reason);
        await reader.cancel(reason).catch(() => undefined);
        releaseReader();
      },
    }));
  };
}

export function withProviderIdleTimeout(
  streams: ProviderStreams,
  idleTimeoutMs: number | undefined,
  openAi: boolean,
  acceptJsonResponse: boolean,
): ProviderStreams {
  let transportFetch: typeof fetch | undefined;
  if (idleTimeoutMs !== undefined && idleTimeoutMs > 0) transportFetch = withIdleTimeout(globalThis.fetch, idleTimeoutMs);
  if (openAi) transportFetch = withOpenAiCompletionValidation(transportFetch ?? globalThis.fetch, acceptJsonResponse);
  const streamOptions = <T extends StreamOptions | SimpleStreamOptions>(options: T | undefined): T => ({
    ...options,
    ...(transportFetch ? { fetch: transportFetch } : {}),
    // SDK timeouts are absolute deadlines. The transport wrapper above enforces
    // the intended header/body inactivity timeout and refreshes it on every chunk.
    // A configured value of zero disables the idle watchdog.
    ...(idleTimeoutMs !== undefined ? { timeoutMs: DISABLED_SDK_TIMEOUT_MS } : {}),
  }) as T;
  return {
    stream: (model, context, options) => streams.stream(model, context, streamOptions(options)),
    streamSimple: (model, context, options) => streams.streamSimple(model, context, streamOptions(options)),
  };
}
