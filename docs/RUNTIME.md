# Runtime

## Boundary

The production runtime is `TAGENT_RUNTIME=in-process`, implemented by `@tagent/runtime-pi`. Its Attempt loop uses `@earendil-works/pi-ai@1.7.0` through TAgent-owned execution ports.

All Pi-owned types are contained in the runtime adapter. `@tagent/workspace-local` supplies Execution-owned `RuntimeTool` values and `@tagent/core-service` supplies `RuntimeModelSpec`; the adapter performs the concrete `pi-ai` conversion.

`@tagent/runtime-pi` owns the ephemeral model/tool loop, bounded retry, context compaction, Skill exposure/invocation, and in-memory steering/follow-up queues within one bounded `Attempt`. TAgent Core owns:

- durable `TaskRun` and `Attempt` identity and transitions;
- execution leases, fencing, checkpoints, transcripts, and event sequence;
- input admission, continuation limits, timeouts, cancellation, steering, and follow-up delivery;
- operation idempotency and effect receipts;
- workspace/capability policy, approvals, evidence, and final settlement.
- Skill upload, validation, immutable revisions, Session selection, and TaskRun snapshots.

The runtime cannot mark a TaskRun complete or grant itself capability.

## Dependency and compatibility boundary

Only `@tagent/runtime-pi` imports `pi-ai` in production. Other workspaces use TAgent-owned execution contracts. The adapter:

- executes one self-contained Attempt loop directly on `pi-ai` models, streaming, retry, validation, and overflow primitives;
- converts `RuntimeTool` and `RuntimeModelSpec` only at the adapter edge;
- coordinates bounded full-turn retry, threshold/overflow/manual compaction, configured model fallback, and durable control admission;
- resolves provider credentials by opaque reference for each outbound operation instead of retaining a plaintext key in Core configuration;
- persists the final provider-dialect request payload as a hash-verified Attempt request envelope before transport dispatch;
- projects the exact stable Attempt context and current bounded authority tail into each assistant request without persisting either into durable history;
- excludes failed, aborted, empty, and overflow responses from subsequent active context; only committed eligible messages enter the Core transcript, while failure events and billed usage remain audited;
- enforces response-header and body-chunk idle timeouts, including zero-as-disabled mode and compaction cancellation;
- omits the optional OpenAI `store` field while preserving `pi-ai` dialect detection;
- projects only historical tool output and TaskRun receipts, preserving the complete current turn.

Architecture, package and runtime contract tests enforce this dependency boundary plus text/thinking streaming, tool ordering and guards, steering/follow-up, retry/fallback ordering, compaction, cancellation and provider transport behavior.

## Execution flow

```text
submission -> TaskRun -> execution lease -> Attempt -> PiRuntime (pi-ai) model/tool loop
                                            |
                                            v
                 durable request envelope -> provider dispatch
                                            |
                                            v
                             candidate -> Supervisor settlement
                                            |
                      complete | continue | approval | blocked
```

Each resume, retry, or automatic continuation creates/uses the next bounded Attempt under durable authority. Continuations retain the TaskRun contract and selected durable context; they are not independent tasks. If resume transcript, project context, or Context Manifest preparation fails after the new Attempt transition commits but before Runtime launch, the dedicated context-preparation authority terminalizes that same Attempt and TaskRun as `failed` and persists `run.failed`; Core never leaves a running Attempt without a Runtime or watchdog.

When a TaskRun has frozen Skills, Execution passes runtime-neutral Skill projections to `@tagent/runtime-pi`. For an explicitly selected Skill, the adapter invokes it with `<skill>` framing and emits `skill.invoked`; for multi-Skill Workspaces, the adapter exposes model-invocable Skill metadata (`name`, `description`, `location`) in `<available_skills>`. Skills do not grant tools or bypass approval, receipts, path guards, or settlement policy.

## Context and compaction

Before an Attempt starts, Core persists an immutable Context Manifest describing selected Session messages, transcript material, TaskRun contract, prompt, Core Memory, dynamic Memory records, Cold Topics, omissions, token estimates, and projection hashes. Every selected item carries a `projectedContentHash` and durable `sourceRevision`; the system entry hashes Core's `{systemPrompt, attemptContext, liveContext}` projection and does not claim to be the provider-payload hash. Selected Memory projections are atomically copied into a private append-only evidence-source ledger with the same revision and hash, so later Supervisor quotes resolve the exact bytes used by that Run even if live Memory changes. Raw bytes are not exposed through the ordinary Context Manifest API. Runtime input is assembled from these bounded projections, not by letting the provider read the database.

The adapter initializes the Attempt's active context from the bounded transcript. For each assistant request, it projects the exact Context-Assembler-budgeted Attempt snapshot before the conversation and the latest bounded live authority after it. The snapshot contains execution policy, contract, Goal/Roadmap direction, Skill metadata and recalled Memory. The live tail contains phase/status, concise plan/check/Artifact/gate state and current external authorization. Both enter the provider payload and request envelope, but neither enters durable history. A changed live tail replaces the previous projection; unchanged retries preserve payload identity. Compaction therefore cannot summarize away current Core authority.

`@tagent/runtime-pi` performs threshold, overflow, and manual compaction over active conversation history via one tool-free `pi-ai` summary request while keeping tool-call/result pairs intact. Core configures reserve and retention for the real model window, accounts for system/tool/Attempt/live input, and rechecks fixed input before each assistant dispatch. Historical tool output and TaskRun receipts retain the existing bounded projection; current-turn tool results stay complete. A response normalized as context overflow is excluded and triggers at most one compact-and-retry recovery cycle per turn. Failed automatic compaction fails the turn and cannot publish an earlier streamed answer as a final candidate.

Manual compaction interrupts any active provider turn or retry backoff, runs one compaction summary over active history, retains queued steering and follow-up controls, and resumes execution. Runtime disposal aborts active work and joins all owned provider, credential-resolution, and tool promises before returning. A failed disposal retains execution ownership and prevents downstream lease/resource release.

Compaction changes the active Attempt context. Only a complete summary can replace history. Restored Bash executions and branch summaries remain model-visible. Core owns the durable Transcript and Context Manifest. Transcript rows are append-only so an exact-sequence Evidence Quote cannot be invalidated by retention or editing; long-term compaction never deletes quoted source rows. Because a summary can omit an exact path, identifier, failure code, or middle-of-output fact, `history_search` exposes bounded, case-sensitive literal search and Unicode full-text term search over only the current TaskRun's durable Transcript. Search supports Attempt, durable role, rendered kind, and durable write-time filters, uses an exclusive `beforeSeq` cursor, returns `nextBeforeSeq` for stable backward pagination, and excludes the tool call's own or any future Transcript entry. `action=get` retrieves one exact earlier sequence for quote verification. Public Transcript paging exposes the same filters while preserving tool-call/result pairing. Every mode remains same-Run only and cannot enable regex or an arbitrary result limit.

## Provider configuration

Core configuration stores only `apiCredentialReference` and a non-sensitive configured flag. The trusted composition root resolves that reference when Router, Supervisor, Roadmap, or the Pi provider performs an outbound request; the resolved value is not placed in TaskRun state, events, transcripts, request envelopes, or public runtime configuration. `TAGENT_API_KEY_ENV` may select a different environment-variable name without copying its value into `AppConfig`.

Immediately before each assistant or summary provider call, after provider dialect conversion and every model-visible transform are complete, Runtime persists an Attempt request envelope. The exact provider request body is the single replay truth; the envelope adds only Attempt/request identity, model metadata, schema version, timestamp, Context Manifest identity, and hashes rather than maintaining duplicate prompt, message, tool, Skill, or reasoning projections that could drift from the transmitted body. SQLite verifies that the referenced manifest belongs to the same Run and Attempt, records the manifest-to-envelope usage link, then reads the row back and verifies both the provider-payload hash and complete envelope hash. Any missing, changed, cross-Run, cross-Attempt, or corrupt read aborts before network dispatch. The provider awaits this guard before sending the request. Summary and rejected-response usage is recorded through the same Attempt fence without adding failed text to the deliverable transcript. The manifest exposes only envelope IDs; it never copies provider payload bytes. `request.envelope.persisted` exposes hashes and identity only, never authorization material.

The main runtime accepts an ordered comma-separated `TAGENT_MODEL` chain. The Web Console may select the primary model only from that configured allowlist and may set `minimal`, `low`, `medium`, `high`, `xhigh`, or `max` reasoning; new Workspaces default to the configured primary model and `medium`. Core snapshots both values onto the TaskRun before launching its first Attempt, so recovery and continuations retain the same execution profile. Non-reasoning models are forced to `off`. A rate-limit or model-cooldown response may switch to another configured model without restarting the Attempt.

Router, Supervisor, and Workspace Goal Roadmap generation share the adapter’s single Pi completion function and retain their separately bounded model, context, timeout, output, and JSON validation policies. JSON-object mode requires `openai-completions`. These callers accept both SSE and a complete Chat Completions JSON reply, including its finish reason and usage. Service shutdown aborts these calls and joins the complete use cases, including validation and usage writes. Router input is projected head/tail inside its configured window and deterministic fallback emits at most 12 objectives and 24 criteria. Routing crosses Admission as one explicit `{analysis, usage, provenance}` envelope: source/projection hashes, model attempt/success, bounded failure detail, abstention, and any usage observed before local parse rejection survive object cloning and Inbox edits. Usage is charged to a Run only when the routed action actually targets or creates that Run; an edited queued item keeps provenance without charging an unrelated active Run. The effective routing confidence is the lower of semantic routing and execution-policy confidence; active-Run control below `0.85` and a `new_task` or `parallel_task` below `0.7` remain durably queued as `needs_clarification` until an operator edits or explicitly starts them. The legacy `merge_candidate` value remains readable in durable/public ABI, but model routing cannot produce it without an operator-selected merge target. Credential resolution completes before the transport response-header timer starts, so a slow trusted credential provider is not misclassified as a provider timeout. Pi normalizes header/body transport failures; credential-resolution errors remain separate from the provider idle timeout. Their default transport timeout is 5 seconds unless the owning component documents another value. Common unambiguous admission decisions and known runtime failures are classified locally; settled semantic review follows the call policy in [SUPERVISOR.md](SUPERVISOR.md).

The runtime records provider-reported input, output, cache, total token, cost, and latency data for observability. Token totals do not override wall-clock, continuation, approval, or evidence policy. Core does not install a cumulative Run token cap or hard model/tool-call budget; `TAGENT_MAX_TOKENS` remains a per-provider-response output cap.

## Timeouts and progress

`TAGENT_RUN_TIMEOUT_MS` is an inactivity watchdog refreshed by model chunks, tool progress, and a low-frequency in-memory liveness heartbeat while a bounded tool is still running. `TAGENT_RUN_HARD_TIMEOUT_MS` is the absolute TaskRun wall-clock ceiling. Provider, Router, and Supervisor transports have their own bounded idle/retry settings. An explicit `model_cooldown` permits a different model on the same endpoint. An HTTP `Retry-After` sets a deadline for every model on that endpoint, including summary requests. When both apply, dispatch waits for the later deadline. A delay exceeding the Attempt budget passes to durable continuation scheduling. A permanent quota or billing failure requires operator action. OpenAI-compatible streams require a complete `[DONE]` line. Reset, incomplete, and empty responses follow bounded retry policy. A malformed stream can fail immediately, and failed partial output stays out of the transcript and subsequent requests.

Submission, steer, and follow-up content is limited to 200,000 characters. Context assembly enforces the effective model budget even for the latest turn by projecting historical text/tool arguments while retaining the complete durable source in SQLite or an Artifact. The current runtime prompt, stable Attempt context, live context, reserved output, and real contract wrapper are never silently truncated: if those fixed inputs alone exceed the model window, Core fails before provider dispatch with an explicit budget diagnostic.

Timeout or transport failure is classified through durable Attempt settlement. After bounded same-Attempt retry and configured fallback are exhausted, a provider `model_cooldown` or other retryable response with a reset duration schedules a continuation with a persisted `not_before` deadline. The continuation cannot be claimed early, survives process restart, does not count as repeated completion-gate stagnation, and may be cancelled by manual Resume. Missing user input, permission, approval, or a non-recoverable condition blocks or pauses instead of looping indefinitely. Cancellation signals are required across Runtime tools, subprocesses, workspace edits, Artifacts, Memory recall, context enrichment, and Session history. A same-process operation that has started is cooperatively cancelled and joined; a deadline never reports ownership released while that operation is still running.

## Controls

Steer and follow-up controls enter a bounded durable inbox. Initial prompt or Skill admission commits before startup controls can be delivered. `PiRuntime` keeps a FIFO queue per mode. It checks steering between tool batches and follow-up at the end of a turn, and closes admission at settlement. Delivery means runtime admission, not model consumption. Execution joins delivery bookkeeping before candidate review. Abort clears and audits queued inputs; crash recovery conservatively classifies ambiguous delivery.

## Tools

Tool execution uses per-batch scheduling in `PiRuntime`. A batch whose tools are all explicitly marked `parallel` runs concurrently; any batch containing a non-parallel tool runs sequentially in emitted order, preserving write/read dependencies and approval ordering. Tool arguments are prepared and validated via `pi-ai`'s `validateToolArguments` before `beforeToolCall` and execution so guard checks and operation receipts observe identical canonical arguments.

`PiRuntime` rejects tool calls from token-truncated responses (`stopReason === "length"`) before execution, including responses that reach the configured output cap. Blocked calls retain Core's structured authorization error in the tool event and durable transcript.

Only a committed text response from a settled `stop` turn can emit `message.completed`. A pending user input or tool call prevents earlier assistant text from settling the Attempt. Stream deltas are progress only. Empty, failed, aborted, or truncated replies cannot become deliverable candidates.

`@tagent/workspace-local` provides contained `ls`, `read`, create-only `write`, snapshot-CAS replacement, snapshot-bound `edit`, atomic multi-file `patch`, `bash`, and bounded same-Run Transcript recall plus TaskRun control integration through the Execution-owned `RuntimeTool` ABI. `write` rejects an existing target unless the caller supplies the current snapshot identity; it therefore cannot silently replace a file observed earlier or never read. Concrete tools are grouped into independent Tool Providers. `ToolRegistry` rejects duplicate names and freezes an Attempt-local catalog snapshot; `ToolExecutionPipeline` is the non-bypassable path for current-Attempt fencing, effect approval, external-action and Workspace Goal guards, tool-attempt records, operation receipts, idempotent replay, check invalidation, and single settlement. `runtime-pi` converts tool schemas to `pi-ai` `Tool` definitions at the adapter edge.

Tool failures retain readable model-facing text and stable machine metadata `{ name, code, message }`. The closed codes distinguish cancellation before dispatch from cancellation after invocation, timeout, path rejection, stale/precondition/argument failures, authorization denial, and unknown failure. The same metadata is persisted on tool results and projected optionally through transcript and tool lifecycle ABI for compatible clients.

`bash` delegates process creation to `SubprocessPort`. Before dispatch, its stage-aware classifier assigns deterministic effects. Proven contained file observations remain approval-free; network access, process control, external mutation, paths outside the workspace, parse uncertainty, and workspace code execution require explicit current-Attempt effect approval. Test runners, linters, build scripts, and plugin-capable verification are recorded as `code_execution`, not as read-only observation, because repository configuration and plugins are executable. Dangerous observation options such as ripgrep preprocessors, Git external diff/textconv/output, sed execution or file-writing programs, and find actions fail out of the observation class. Unknown commands fail closed instead of inheriting a low-risk Run classification. The local adapter builds a new child environment by removing all `TAGENT_*` variables and credential-shaped names (`KEY`, `TOKEN`, `SECRET`, `PASSWORD`, `CREDENTIAL`, authorization, and cookies), then applies only explicit trusted overrides. POSIX children run in their own process group; abort, timeout, Attempt finalization, host disposal, and a main child that exits while descendants survive terminate the whole group with TERM-to-KILL escalation. Process-tree cleanup has a finite total deadline and fails explicitly rather than retaining runtime ownership forever. This is lifecycle and secret containment, not an OS sandbox.

Large output may spill to a durable Artifact with a bounded preview. The temporary capture descriptor and file are closed and removed on success and on every execution, synchronization, or Artifact-persistence failure. Read-only Operations are claimed before dispatch; a timeout, cooperative abort, or failure therefore settles a diagnostic `observation_failed` receipt with an explicit read-only effect, but never invalidates checks or qualifies as completion evidence. Successful Bash results carry a Core operation ID and digest that can bind a TaskRun check; a model-authored success claim cannot replace that receipt. Mutation-capable operations invalidate earlier trusted checks even when the mutation reports failure because partial effects cannot be assumed absent. Failed or timed-out identical Bash commands are fenced from blind re-execution, and composite commands receive split-stage guidance. The stage-aware command classifier does not treat mutation words inside quoted/read-only arguments as effects, while the catastrophic-command matcher recognizes common equivalent flag and wrapper forms. Both path containment and command policy remain guardrails, not an OS sandbox. Operation receipts and approval policy remain Core-owned even when Pi initiated the tool call.

See [EXECUTION_EFFICIENCY.md](EXECUTION_EFFICIENCY.md) for snapshot, Artifact, project-context and context-projection details.

## Web separation

The runtime does not host a browser conversation or Web assets. The independent Web Console observes and controls Core through `/api/v1` using `@tagent/core-client`.
