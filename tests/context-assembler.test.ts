import { describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import type { RuntimeMessage } from "@tagent/execution/ports";
import { ContextAssembler, estimateTextTokens } from "@tagent/execution/composition";

function assistant(text: string, content?: Extract<RuntimeMessage, { role: "assistant" }>["content"]): RuntimeMessage {
  return {
    role: "assistant",
    content: content ?? [{ type: "text", text }],
    api: "openai-completions",
    provider: "test",
    model: "test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "stop",
    timestamp: Date.now(),
  };
}

describe("ContextAssembler", () => {
  it("estimates CJK text more conservatively than ASCII text", () => {
    expect(estimateTextTokens("中文中文中文中文")).toBeGreaterThan(estimateTextTokens("abcdefgh"));
  });

  it("reports context usage inside the Core token budget", () => {
    const result = new ContextAssembler({ contextWindow: 20_000, maxOutputTokens: 4_000, maxTurns: 10 }).assemble("session", [], "S".repeat(400), "Q".repeat(200));
    expect(result.stats).toMatchObject({ contextWindow: 20_000, originalMessages: 0, keptMessages: 0 });
    expect(result.stats).not.toHaveProperty("messageBudgetTokens");
  });

  it("fails before provider dispatch when fixed context and the current prompt exceed the model window", () => {
    const assembler = new ContextAssembler({ contextWindow: 500, maxOutputTokens: 100, maxTurns: 10 });
    expect(() => assembler.assemble("session", [], "system", "当前输入".repeat(1_000)))
      .toThrow(/Current Attempt context exceeds the model window before history/);
  });

  it("reserves the exact stable Attempt context and live tail used at runtime", () => {
    const system = "system";
    const attempt = "attempt-stable";
    const live = "live-tail";
    const result = new ContextAssembler({ contextWindow: 20_000, maxOutputTokens: 4_000, maxTurns: 10 })
      .assemble("session", [], system, "prompt", [], attempt, live);
    expect(result.stats.systemTokens).toBe(
      estimateTextTokens(system) + estimateTextTokens(attempt) + estimateTextTokens(live),
    );
  });

  it("preserves stable durable source IDs through selection and omission", () => {
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old", timestamp: 1 }, assistant("old answer"),
      { role: "user", content: "new", timestamp: 2 }, assistant("new answer"),
    ];
    const result = new ContextAssembler({ contextWindow: 50_000, maxOutputTokens: 1_000, maxTurns: 1 })
      .assemble("session", messages, "system", "prompt", ["message:10", "message:11", "message:12", "message:13"]);
    expect(result.contextItems.filter((item) => item.selected).map((item) => item.sourceId)).toEqual(["message:12", "message:13"]);
    expect(result.contextItems.filter((item) => !item.selected).map((item) => item.sourceId)).toEqual(["message:10", "message:11"]);
    const selected = result.contextItems.filter((item) => item.selected);
    expect(selected.map((item) => item.sourceRevision)).toEqual(["message:12", "message:13"]);
    expect(selected[0]?.projectedContentHash).toBe(createHash("sha256").update(JSON.stringify(result.messages[0])).digest("hex"));
    expect(result.contextItems.find((item) => !item.selected)).not.toHaveProperty("projectedContentHash");
  });

  it("commits system/runtime and current-prompt projections independently", () => {
    const systemPrompt = "system"; const attemptContext = "attempt"; const liveContext = "live"; const prompt = "prompt";
    const result = new ContextAssembler({ contextWindow: 20_000, maxOutputTokens: 1_000, maxTurns: 5 })
      .assemble("session", [], systemPrompt, prompt, [], attemptContext, liveContext);
    expect(result.systemContentHash).toBe(createHash("sha256").update(JSON.stringify({ systemPrompt, attemptContext, liveContext })).digest("hex"));
    expect(result.promptContentHash).toBe(createHash("sha256").update(prompt).digest("hex"));
  });

  it("keeps original source IDs when a tool-heavy turn is compressed", () => {
    const result = new ContextAssembler({ contextWindow: 2_500, maxOutputTokens: 500, maxTurns: 20 })
      .assemble("transcript", [{ role: "user", content: "question", timestamp: 1 }, assistant("final", [
        { type: "thinking", thinking: "R".repeat(2_000) },
        { type: "toolCall", id: "call-1", name: "write", arguments: { content: "X".repeat(8_000) } },
        { type: "text", text: "final" },
      ])], "system", "prompt", ["transcript:run-1:7", "transcript:run-1:8"]);
    expect(result.contextItems.map((item) => item.sourceId)).toEqual(["transcript:run-1:7", "transcript:run-1:8"]);
  });

  it("enforces the maximum complete-turn limit", () => {
    const messages: RuntimeMessage[] = [];
    for (let index = 0; index < 5; index += 1) messages.push({ role: "user", content: `u${index}`, timestamp: index }, assistant(`a${index}`));
    const result = new ContextAssembler({ contextWindow: 50_000, maxOutputTokens: 1_000, maxTurns: 3 })
      .assemble("session", messages, "system", "prompt");
    expect(result.messages).toHaveLength(6);
    expect(result.messages[0]).toMatchObject({ role: "user", content: "u2" });
    expect(result.stats).toMatchObject({ originalTurns: 5, keptTurns: 3, droppedTurns: 2 });
    expect(result.contextItems.filter((item) => item.selected)).toHaveLength(6);
    expect(result.contextItems.filter((item) => !item.selected)).toHaveLength(4);
    expect(result.contextItems.find((item) => !item.selected)?.reason).toContain("turn limit");
  });

  it("projects an oversized recent turn inside the hard token budget", () => {
    const messages = [
      { role: "user", content: "do work", timestamp: 1 },
      assistant("final answer", [{ type: "thinking", thinking: "R".repeat(2_000) }, { type: "toolCall", id: "call-1", name: "write", arguments: { content: "X".repeat(5_000) } }, { type: "text", text: "final answer" }]),
    ] as RuntimeMessage[];
    const result = new ContextAssembler({ contextWindow: 1_000, maxOutputTokens: 100, maxTurns: 1 }).assemble("transcript", messages, "system", "prompt");
    expect(result.messages).toHaveLength(2);
    expect(result.stats.keptTurns).toBe(1);
    expect(result.stats.estimatedMessageTokens).toBeLessThanOrEqual(898);
    expect(JSON.stringify(result.messages)).toContain("contextProjection");
  });
  it("removes historical thinking while preserving the latest active turn", () => {
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old", timestamp: 1 }, assistant("old answer", [{ type: "thinking", thinking: "private old reasoning" }, { type: "text", text: "old answer" }]),
      { role: "user", content: "latest", timestamp: 2 }, assistant("latest answer", [{ type: "thinking", thinking: "current reasoning" }, { type: "text", text: "latest answer" }]),
    ];
    const result = new ContextAssembler({ contextWindow: 50_000, maxOutputTokens: 1_000, maxTurns: 10 }).assemble("transcript", messages, "system", "prompt");
    expect((result.messages[1] as Extract<RuntimeMessage, { role: "assistant" }>).content.some((part) => part.type === "thinking")).toBe(false);
    expect((result.messages[3] as Extract<RuntimeMessage, { role: "assistant" }>).content.some((part) => part.type === "thinking")).toBe(true);
  });

});

describe("historical tool-result projection", () => {
  const toolResult = (text: string, toolCallId = "call-1", timestamp = 2): RuntimeMessage => ({
    role: "toolResult",
    toolCallId,
    toolName: "read",
    content: [{ type: "text", text }],
    details: {},
    isError: false,
    timestamp,
  });

  it("truncates old tool results while preserving the latest turn", () => {
    const large = "X".repeat(20_000);
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old", timestamp: 1 }, assistant("calling", [{ type: "toolCall", id: "call-1", name: "read", arguments: {} }]), toolResult(large),
      { role: "user", content: "latest", timestamp: 3 }, assistant("calling latest", [{ type: "toolCall", id: "call-2", name: "read", arguments: {} }]), toolResult(large, "call-2", 4),
    ];
    const result = new ContextAssembler({ contextWindow: 100_000, maxOutputTokens: 1_000, maxTurns: 10, historicalToolResultChars: 1_000 }).assemble("transcript", messages, "system", "prompt");
    const oldResult = result.messages[2] as Extract<RuntimeMessage, { role: "toolResult" }>;
    const latestResult = result.messages[5] as Extract<RuntimeMessage, { role: "toolResult" }>;
    expect(oldResult.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("Historical tool result projected") });
    expect((latestResult.content[0] as { type: "text"; text: string }).text).toHaveLength(20_000);
  });
  it("projects historical task_run receipts to compact state summaries", () => {
    const receipt = JSON.stringify({ ok: true, action: "check", runId: "run-1", status: "running", phase: "verify", completionGate: { passed: false, failures: [{ kind: "plan", key: "work", reason: "pending" }] }, counts: { plan: 4, checks: 7, artifacts: 2 }, padding: "X".repeat(5_000) });
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old", timestamp: 1 },
      assistant("calling", [{ type: "toolCall", id: "call-1", name: "task_run", arguments: { action: "check", evidence: "X".repeat(5_000) } }]),
      { role: "toolResult", toolCallId: "call-1", toolName: "task_run", content: [{ type: "text", text: receipt }], details: {}, isError: false, timestamp: 2 },
      { role: "user", content: "latest", timestamp: 3 }, assistant("latest answer"),
    ];
    const result = new ContextAssembler({ contextWindow: 100_000, maxOutputTokens: 1_000, maxTurns: 10, historicalToolResultChars: 4_000, historicalTaskRunReceiptChars: 400 }).assemble("transcript", messages, "system", "prompt");
    const oldAssistant = result.messages[1] as Extract<RuntimeMessage, { role: "assistant" }>;
    const oldResult = result.messages[2] as Extract<RuntimeMessage, { role: "toolResult" }>;
    expect(JSON.stringify(oldAssistant.content)).toContain("historicalSummary");
    expect((oldResult.content[0] as { type: "text"; text: string }).text).toContain('"historicalReceipt":true');
    expect((oldResult.content[0] as { type: "text"; text: string }).text.length).toBeLessThan(400);
    expect(result.stats.compressedTurns).toBe(1);
    const restored = new ContextAssembler({ contextWindow: 100_000, maxOutputTokens: 1_000, maxTurns: 10 })
      .assemble("transcript", result.messages, "system", "resume");
    expect(restored.messages[2]).toEqual(oldResult);
  });

  it("drops older turns that exceed the effective context window", () => {
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old ".repeat(500), timestamp: 1 }, assistant("old answer ".repeat(500)),
      { role: "user", content: "latest", timestamp: 2 }, assistant("latest answer"),
    ];
    const result = new ContextAssembler({ contextWindow: 500, maxOutputTokens: 100, maxTurns: 10 }).assemble("transcript", messages, "system", "continue");
    expect(result.messages[0]).toMatchObject({ role: "user", content: "latest" });
    expect(result.stats.droppedTurns).toBe(1);
  });

  it("keeps projection markers within small configured history limits", () => {
    const assembler = new ContextAssembler({ contextWindow: 4_000, maxOutputTokens: 500, maxTurns: 4,
      historicalToolResultChars: 24, historicalTaskRunReceiptChars: 24 });
    const messages: RuntimeMessage[] = [
      { role: "user", content: "old", timestamp: 1 }, toolResult("old file contents".repeat(100)),
      { ...toolResult("invalid receipt ".repeat(100)) as Extract<RuntimeMessage, { role: "toolResult" }>, toolName: "task_run" },
      { role: "user", content: "current", timestamp: 2 },
    ];
    const result = assembler.assemble("transcript", messages, "system", "resume");
    for (const item of result.messages) {
      if (item.role === "toolResult" && item.content[0].type === "text") expect(item.content[0].text.length).toBeLessThanOrEqual(24);
    }
  });

});
