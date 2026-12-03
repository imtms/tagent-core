# Decision: Durable provider cooldown recovery

Status: implemented
Kind: bug-fix

## Problem

Providers can reject an otherwise valid model request with `model_cooldown` and a reset duration. Treating that response like an ordinary completion-gate failure either retries too early, loses the delay on process restart, or trips repeated-gate-state protection even though TaskRun evidence did not regress.

## Decision

`@tagent/runtime-pi` applies Pi’s bounded same-Attempt retry and preserves configured fallback order. An explicit `model_cooldown` reset applies to that model. An HTTP `Retry-After` applies to every model on the endpoint, including summary calls. The final dispatch guard enforces the later applicable deadline after Pi’s backoff. A refused dispatch retains the original deadline. When the delay exceeds the Attempt budget, Supervisor uses the runtime’s typed failure and Execution persists the remaining delay in the continuation’s `notBefore` field.

Continuation claim and restart recovery both require `not_before <= now`. The recovery timer considers queued due times as well as expired running leases. Provider-retry continuations are excluded from repeated completion-gate stagnation detection, while manual Resume cancels the queued retry through the existing supersession path.

## Alternatives considered

**Sleep for every cooldown inside the failed Attempt.** Rejected because a provider window that does not fit the Attempt watchdog would hold in-memory ownership and disappear on process restart. A bounded inline retry remains valid only when the complete provider window fits.

**Retry every cooldown immediately.** Rejected because it violates provider guidance and can amplify throttling.

**Treat cooldown like an ordinary gate continuation.** Rejected because unchanged TaskRun evidence is expected for an external availability failure and should not be classified as stalled work.

## Verification

`tests/provider-errors.test.ts` covers cooldown and reset parsing. `tests/pi-session.test.ts` covers model-only and endpoint-wide delays, budget limits, permanent quota failures, and a real `Retry-After` response whose second request cannot start early. The summary regression checks that a refused retry preserves its category and remaining deadline. `tests/runtime.test.ts` covers delayed continuation creation after a budget refusal. `tests/store.test.ts` covers due-time claim and restart persistence. `tests/supervisor.test.ts` covers local failure classification and independent review fallback after an incomplete stream.

## Consequences

Reset delays are bounded to one hour, and a cooldown without a usable duration defaults to sixty seconds. Provider guidance can lengthen but never shorten local backoff. A window larger than the inline watchdog budget moves recovery to the durable continuation path rather than causing an early request. The continuation limit remains authoritative, so recovery is durable but not unbounded.
