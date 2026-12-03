# Decision: Minimal pi-ai runtime kernel

Status: implemented
Kind: simplification

## Problem

The previous agent runtime added a second owner for queues, session storage and turn events inside the Attempt adapter. Core already owns durable execution and SQLite state. Router, Supervisor and Roadmap also previously duplicated provider request construction and SSE decoding.

## Decision

Remove the `@earendil-works/pi-agent-core` dependency, its adapter, its behavioral fixtures and its import exemption. Boundary tests reject imports of the retired package. Production imports of `@earendil-works/pi-ai@1.7.0` belong to `@tagent/runtime-pi`. The root devDependency supports offline provider tests. The Attempt execution loop in `adapters/runtime-pi/src/pi-runtime.ts` and `adapters/runtime-pi/src/history.ts` uses Pi streaming, retry, tool-argument validation, and overflow detection.

| Behavior | Owner |
| --- | --- |
| Provider streaming, dialect normalization, retry backoff, argument validation, overflow detection | `@earendil-works/pi-ai@1.7.0` |
| Bounded Attempt turn loop, steering/follow-up queues, Skill catalog/invocation, per-batch tool scheduling, compaction, fallback | `@tagent/runtime-pi` (`PiRuntime`) |
| Single text completion for Router, Supervisor and Roadmap | `@tagent/runtime-pi` (`completeText`) |
| Durable TaskRun/Attempt state, leases, fencing, governed tools, receipts, context provenance and settlement | TAgent Core (`@tagent/execution`, `@tagent/governance`, `@tagent/persistence-sqlite`) |

`PiRuntime` maintains one in-memory Attempt transcript and active context window without a second session database. Purely parallel batches execute concurrently and publish results in call order. A mixed batch persists each result before the next guard can pause the Attempt. Duplicate IDs reject the batch before any tool starts. Core settlement errors stop execution. Token-truncated tool calls (`stopReason === "length"`) are rejected with structured tool errors before execution. Tool arguments are prepared and validated via `validateToolArguments` before `beforeToolCall` and execution so guard hashes and operation receipts see identical canonical arguments.

The `onPayload` callback checks Attempt authority and the applicable model and endpoint deadlines, then persists and verifies the exact provider request envelope before assistant or summary dispatch. Pi’s `onResponse` supplies HTTP cooldown headers and its response classifier determines transport retryability. Supervisor receives that classification when settling a failed Attempt. `provider-transport.ts` enforces header/body idle timeouts and OpenAI `[DONE]` sentinel checks.

Core projects its stable `attemptContext` before conversation history and latest `liveContext` tail after it on every assistant request without persisting either into the durable transcript or summarizing them during compaction. Context assembly and request dispatch share one historical tool and receipt projection. Reprojecting a receipt preserves its failure count. Compaction budgets count the fixed prefix once and invalidate usage measured against a replaced prefix. Automatic threshold, overflow (single recovery cycle per turn), and active-turn manual compaction summarize older messages via a single `completeSimple` call without tools, preserving tool-call/result pairing.

Only eligible settled non-empty `stop` responses emit `message.completed`. A summary must also finish successfully before it can replace history. Every billed response is counted once, including failures replaced by inline retries. Failed, aborted, empty, and overflow responses are excluded from active context while retaining failure events and billed usage audits. Cancellation aborts active turns and the runtime lifetime, clears and audits pending queues, and joins all active provider, credential-resolution, and tool work before disposal completes.

## Alternatives considered

**Adopt Pi 1.7.0 `pi-durable` / `chord`.** Rejected because `pi-durable` introduces a full durable actor/event-log runtime that duplicates and conflicts with TAgent Core's SQLite UoW, writer fencing, and TaskRun settlement authority.

**Keep the previous agent runtime.** This would retain two queue and session owners and the code needed to synchronize them.

**Integrate `codex-cli` (`codex app-server`).** Rejected because an out-of-process JSON-RPC harness breaks TAgent's in-process request-envelope hash verification, deterministic tool-guard fencing, and exact Context Manifest provenance.

## Verification

`tests/pi-session.test.ts` exercises `PiRuntime` with offline `pi-ai` faux providers and a local wire-fault HTTP server across guarded assistant/summary dispatch, request envelope verification, `Retry-After` cooldowns, startup/terminal control races, manual/threshold/overflow compaction, Skills, argument validation, structured tool errors, sequential/parallel batching, truncated tool-call rejection, fallback budgeting, and quiescent cancellation.

`tests/runtime.test.ts`, `tests/complete-text.test.ts`, `tests/provider-errors.test.ts`, `tests/runtime-pi-workspace-package.test.ts`, `tests/eslint-boundaries.test.ts`, and `tests/workspace-architecture.test.ts` verify runtime settlement, shared completions, error classification, package exports, and strict `@earendil-works/pi-ai` containment (with `@earendil-works/pi-agent-core` forbidden in every workspace).

Validation runs `npm run lint`, `npm run check`, the targeted and workspace architecture Vitest suites, `npm run build`, `npm run benchmark:compaction`, and `git diff --check`.

## Consequences

Core maintains the Attempt loop and can validate each provider request, tool effect and settlement at its existing authority boundary. Router, Supervisor and Roadmap share the same single-call path, including compatibility with complete JSON replies and ownership of pending credential resolution during shutdown. See [Runtime](../../../docs/RUNTIME.md), [Skills](../../../docs/SKILLS.md) and [Supervisor](../../../docs/SUPERVISOR.md).

The pinned Anthropic SDK accepts `standardwebhooks@1.3.0` for its symmetric webhook API. Its scoped override excludes the unused Ed25519 dependency introduced in `standardwebhooks@1.4`. Recheck this override on the next SDK upgrade. [Upstream advisory](https://github.com/advisories/GHSA-x3ff-w252-2g7j)
