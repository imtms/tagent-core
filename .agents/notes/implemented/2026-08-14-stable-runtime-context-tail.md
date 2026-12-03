# Decision: Stable system and Attempt context with a live runtime tail

Status: implemented
Kind: architecture

## Problem

The system prompt embedded mutable TaskRun state, execution policy, Workspace Goal direction, and recalled Memory. Phase, status, Attempt, or other state changes therefore changed the earliest provider-request prefix. Moving all of that data to a per-request tail fixed the prefix, but repeated a large contract, Goal, Skill, and Memory snapshot on every provider call and allowed context budgeting to use a different recomputed string from the runtime request.

## Decision

`RunContextService.buildSystemPrompt` accepts no TaskRun or Memory arguments. Its fixed content is limited to Core instructions, the Workspace path, and the selected project-rule snapshot.

Context preparation builds one exact Attempt-stable projection containing policy, contract, bounded Workspace Goal direction, stable Skill metadata, and recalled Memory. Context assembly budgets that same string, and Execution passes it with the prepared history rather than rebuilding it at runtime. The adapter projects it before the conversation on each assistant request without appending a transcript entry. It is provider-visible and request-enveloped but absent from public runtime messages and the durable transcript.

The request projection adds only the latest bounded live authority after the conversation. It contains status, phase, concise plan/check/Artifact/gate state and current external-action authorization. The projection is request-enveloped and absent from both runtime and durable history. Changed authority replaces the previous tail; unchanged retries retain payload identity. Full check commands/evidence and non-target Goal/Roadmap detail remain accessible through Core tools and exact durable recall. Native compaction cannot remove the stable snapshot or current authority, and each transform rechecks whether fixed Core input fits the model window.

## Alternatives considered

**Keep mutable state in the system prompt.** Rejected because every state change destabilizes the request prefix and stale long-lived prompts can disagree with durable authority.

**Append the entire runtime context once at Attempt start.** Rejected because tools and control events can change authoritative phase, completion, and authorization state between provider requests. Only immutable or Attempt-stable data is fixed.

**Repeat the complete durable snapshot before every request.** Rejected because it wastes context, weakens provider-prefix reuse, and can drift from the snapshot used for history budgeting.

**Persist each generated tail in transcript history.** Rejected because repeated snapshots would grow durable history and cause later requests to carry obsolete authority alongside the current projection.

## Verification

`tests/runtime.test.ts` proves the system prompt excludes Active TaskRun state and remains identical across Attempts under the same Workspace/project rules. `tests/pi-session.test.ts` proves the stable Attempt projection appears once before the real prompt, the live tail follows the conversation, changed authority replaces only the projected live tail, unchanged retries remain byte-identical, and neither context form enters public or durable transcript history. `tests/context-assembler.test.ts` covers budgeting both exact strings. Package-boundary tests cover ownership.

## Consequences

Large immutable context has one Attempt-local owner and a stable provider prefix, while mutable authority has one current request-local projection. Project-rule or Workspace changes may still change the prefix intentionally. Compaction remains Attempt-local, and old authority checkpoints no longer accumulate in Session history. Nested task strings in both projections remain untrusted data.
