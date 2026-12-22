# @auto-pi-lot/core

The deterministic, provider-neutral domain: wire schemas and canonical identity, graph spec
and validation, run state vocabulary, journal events, the pure run reducer and replay,
evidence records, check profiles and project configuration, the worker report formats, and
the session port. Imports only `zod` and `node:crypto` — no workspace
dependency, no provider SDK, no I/O. See [docs/architecture.md](../../docs/architecture.md)
for how this package fits the rest of the workspace and how that boundary is enforced.

## Modules

`src/index.ts` re-exports every module below unless it is marked internal. Import from the package root
(`@auto-pi-lot/core`) for the domain, or from `@auto-pi-lot/core/session` for the session port
alone; `packages/pi` may use only the latter.

| Module                | Owns                                                                                                                                                                                           |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `wire.ts`             | `SchemaVersionSchema`, `IdSchema`, `ValidationIssue`, `parseDto`                                                                                                                               |
| `canonical.ts`        | `canonicalJson`/`digest`: one canonical JSON encoding and its SHA-256 identity                                                                                                                 |
| `graph/spec.ts`       | `Role`, `isWriterRole`, `isCheckerRole`, `NodeLimitsSchema`, `NodeSpec` (with `checks` and `instructions`), `DependencyCondition`, `GraphSpec`                                                 |
| `graph/lint.ts`       | `lintGraph`, `losableReviews`                                                                                                                                                                  |
| `graph/waits.ts`      | `waitGraph`: what must happen before what in a run (internal, not exported)                                                                                                                    |
| `graph/validate.ts`   | `ValidatedGraph`, `validateGraph`, `topologicalOrder`, `parseGraphSpec`                                                                                                                        |
| `run/status.ts`       | `ExecutionState`, `ResultDisposition`, `FailureCategory`, `NodeStatus`, `isDependencySatisfied`                                                                                                |
| `run/evidence.ts`     | `ResultProposal`, `CheckReceipt`, `ReviewReceipt`, `AcceptanceRecord`, the `EvidenceRecord` union by `kind`, `identifyEvidence`                                                                |
| `run/run-evidence.ts` | `readRunEvidence`: a run's evidence, limited to what journaled results lead to                                                                                                                 |
| `run/execution.ts`    | `ExecutionManifest`, `RunVerificationResult`, check profiles and model route schemas                                                                                                           |
| `run/checks.ts`       | `CheckProfile`, `ProjectConfig` (the `auto-pi-lot.json` file), `ModelRoute`, `validateGraphChecks`                                                                                             |
| `run/report.ts`       | `WorkReportSchema`, `ReviewReportSchema` (what a worker's final message must contain), `extractJsonBlock`                                                                                      |
| `run/events.ts`       | `JournalEvent` discriminated union, `RunPolicy` (with `maxConcurrentWriters`, `writerSlotsOf`), `parseJournalEvent`                                                                            |
| `run/state.ts`        | `RunState`, `NodeRunState`, `AttemptState`, `initialState`, `freshNodeState`, `isTerminalStatus`                                                                                               |
| `run/commands.ts`     | `Command` (`dispatch`, `evaluate_acceptance`, `cancel_attempt`, `verify_run`, `cancel_verification`, `complete_run`)                                                                           |
| `run/readiness.ts`    | `getReadyNodes`                                                                                                                                                                                |
| `run/decide.ts`       | `decide`: the pure run reducer                                                                                                                                                                 |
| `run/replay.ts`       | `replay`                                                                                                                                                                                       |
| `run/ports.ts`        | `JournalStore`, `WorkerPort`, `AcceptanceGate`, `EvidenceStore`, `ArtifactStore`, `RunVerifier` and their request and outcome types: the interfaces the host needs, implemented outside `core` |
| `session.ts`          | `SessionEvent`, `CodingSession` (also the `./session` subpath)                                                                                                                                 |

## Wire identity

Every persisted or exchanged DTO carries a `schemaVersion` literal (currently `1`), distinct
from a graph's `revision` (plan content history). `canonicalJson` sorts object keys, keeps
array order, normalizes `-0` to `0`, and throws on `undefined` property values, non-finite
numbers, `bigint`, functions, symbols, sparse arrays, and non-plain objects (`Date`, `Map`,
class instances) rather than silently guessing an encoding. `digest` hashes the canonical
form with SHA-256, prefixed `sha256:`.

## Execution versus acceptance

`ExecutionState` (`pending`, `ready`, `running`, `waiting_children`, `waiting_input`,
`waiting_approval`, `result_ready`, `failed`, `cancelled`, `exhausted`) tracks a node's own
progress. `ResultDisposition` (`unverified`, `verifying`, `accepted`, `rejected`,
`invalidated`) tracks host trust in a produced result. They are independent dimensions,
combined in a `NodeStatus`.

A `DependencyCondition` on each edge (`result_ready` or `accepted`, required, no default)
states what a consumer needs from its producer. `isDependencySatisfied` is the single pure
rule: `accepted` requires `disposition === "accepted"`; `result_ready` requires
`execution === "result_ready"` and `disposition` in `{unverified, verifying, accepted}`.
A verifier can consume a `result_ready` edge from an unverified implementer; a consumer that
needs trusted output must wait on an `accepted` edge. Rejected, invalidated, or failed
producers never satisfy either condition. `getReadyNodes` (`run/readiness.ts`) applies this
rule over a `ValidatedGraph` and a map of `NodeStatus` to compute the topologically ordered
set of nodes ready to dispatch; it does not dispatch work or allocate permits itself.

## Proposal versus acceptance record

`ResultProposal` is a worker's own claim: summary, output artifact IDs, claims, limitations,
requested checks, an input fingerprint, and the workspace fingerprints before and after the
attempt (`baseRevision`, `resultRevision`). It has no `status`/`accepted` field, so a worker
cannot self-accept its own output. `CheckReceipt` records one deterministic check execution
(profile/version, executable/args identity, environment/input/source digests, exit code,
outcome, optional test counts, the attempt it ran for). `ReviewReceipt` records independent
criterion verdicts about one candidate attempt and proposal digest, distinguishable from a
measured check. Only `AcceptanceRecord` is the host's own decision: it cites the candidate's
proposal digest and input fingerprint, requires at least one check or review receipt ID when
`decision === "accepted"`, and carries the deciding policy revision, the gate's `reasons` and
an optional invalidation. Every record carries a `kind`; together they form
`EvidenceRecordSchema`, and `identifyEvidence` gives a record its `id`, the digest of its
content without the id, so a record cannot change without changing its identity. These are the
records that a journal `result_proposed` event's `proposalDigest` (the proposal's id) and an
`acceptance_decided` event's `receiptIds` refer to (decision 0010).

## Check profiles, configuration and reports

`run/checks.ts` holds what an operator configures: a `CheckProfile` is one executable with an
argument list (never a shell string), an optional directory inside the workspace and a timeout;
`ProjectConfig` is the strict shape of the `auto-pi-lot.json` file (profiles, an optional pinned
`ModelRoute`, a thinking level, default `RunPolicy` and final-only `finalChecks`; duplicate profile ids
are rejected); `validateGraphChecks` reports a node whose `checks` name no configured profile
(`unknown_check_profile`).

`run/report.ts` holds what a worker's final message must contain: `WorkReportSchema`
(`summary`, `claims`, `limitations`) for producing roles and `ReviewReportSchema` (one
`verdict` per acceptance criterion with its `evidence`, plus `limitations`) for checking roles,
and `extractJsonBlock`, which takes the last fenced ` ```json ` block of a message. Both
are bounded and neither can carry an acceptance.

## Validation

`validateGraph(input: unknown)` never throws on plain data. It first runs `parseDto` against
`GraphSpecSchema` (strict schema parsing, mapping Zod issues to `schema_invalid`, or
`unsupported_schema_version` when the input's `schemaVersion` differs from the current one).
On success it then checks every semantic invariant and collects the issues rather than
stopping at the first (at most 100, then one `more_issues` entry with the number left out): `duplicate_node`, `unknown_edge_endpoint`, `self_edge`,
`duplicate_edge`, `cycle`, `root_has_owner`, `child_missing_owner`,
`delegation_beyond_depth` (a depth-2 grandchild node cannot request further child graphs), and,
on an acyclic graph, `verifier_waits_for_acceptance` (a verifying node that would wait for its
producer's acceptance while that acceptance waits for it, found exactly and in linear time as a
cycle in the graph of what each result and acceptance waits for).
Each `ValidationIssue` carries a closed `code`, a `path`, and a `message`.

A `ValidatedGraph` is a branded type only `validateGraph` can produce; `getReadyNodes` accepts
only that type and never reparses. `topologicalOrder` runs Kahn's algorithm with ties broken
by node declaration order, giving a deterministic order for both display and scheduling.
`parseGraphSpec` is a throwing wrapper over `validateGraph` for callers that want an
exception; its message lists every issue's code and text.

Cross-graph ownership existence, parent/child depth increments, inherited permissions,
global node limits, budget reservation, and requirement coverage require supervisor state
and are not checked by this package alone.

## Lint

`lintGraph(graph: ValidatedGraph)` returns advisory `GraphWarning`s; a warning never makes a
graph invalid. It is pure, never throws and reports in node order. `isolated_node`: a node in a
graph of several nodes has no incoming and no outgoing edge. `checker_without_input`: a
`verifier`, `falsifier` or `reviewer` has no incoming edge, so it has no producer to check.
`checker_without_candidate`: it has incoming edges but none is `result_ready`, so it has no result
to review and its attempts would fail.
`unverified_producer`: a non-checker node declares no `checks` and has no outgoing
`result_ready` edge to a checker, so the evidence gate has nothing to accept its result on.
`checker_with_checks`: a checker declares checks, which belong on the producer it checks.
`checker_with_many_candidates`: a checker verifies more than one producer; the session worker
reviews one candidate per checker. `checker_under_review`: a checker has a `result_ready` edge to
another checker; a failing review of a review changes nothing. `losable_review`: a checker's other
inputs can be rejected after its candidate was accepted; it then runs again, but its second verdict
no longer reaches the candidate (`losableReviews`; see the limitation in decision 0007). `validate` in the CLI prints these warnings, and `run` with
real workers refuses a graph that has any unless told otherwise.

## The run reducer

`decide(state, event) → { state, commands, rejection? }` (`run/decide.ts`) is a total, pure
state machine for one flat graph, driven by the versioned journal events in `run/events.ts`.
It never throws on an event `parseJournalEvent` accepted; stale, duplicate, or out-of-order events return a typed `rejection` and
leave `state` unchanged. It covers dispatch reservations under a concurrency limit (`RunPolicy`
on `run_started`) and, when the policy sets `maxConcurrentWriters`, a separate bound on how many
writer-role nodes (`implementer`, `integrator`) hold a permit at once, so a host whose workers
share one workspace can serialise writers while readers keep flowing (decision 0011); bounded
retries per node, `result_ready` versus `accepted` dependency
edges, fencing tokens, host acceptance decisions, and cancellation. `decide` emits
reducer-internal `Command`s (`run/commands.ts`: `dispatch`, `evaluate_acceptance`,
`cancel_attempt`, `verify_run`, `cancel_verification`, `complete_run`) for the host to turn into effects and report back as new
events. `replay(events)` (`run/replay.ts`) folds `decide` over a committed event log; this is
the same code path recovery uses to rebuild a run's state.

A node with a `result_ready` edge from producer `P` is a verifying node of `P`. Every attempt
is bound to the current attempt of each of its producers (`consumes`, also carried on the
`dispatch` command). A producer with verifying nodes waits in disposition `verifying`; the
reducer emits `evaluate_acceptance` for it only once every verifying node holds an accepted
result bound to its current attempt, and rejects an earlier accepted decision as
`verification_incomplete`. A rejection applies at any time (fail fast). Rejecting an attempt
invalidates every node bound to it, transitively: a reservation is dropped, an in-flight
attempt gets `cancel_attempt` (a late result from it is `stale_candidate`), and a proposed or
accepted result becomes `invalidated` and its node `pending`. Invalidated attempts do not count
against a node's retries, and the next `dispatch` of the rejected node carries `repairOf`. A
producer whose verifying node can never be accepted is never evaluated and its pending
dependents fail. See decision 0005 and
decision 0007.

When a node is exhausted, its pending dependents, transitively, are failed with
`dependency_failed`; nodes that already started run to their own outcome, but a retry of such a
node fails the same way once its producer is gone. An accepted
`acceptance_decided` must cite at least one receipt, otherwise it is rejected as
`missing_evidence` (see decision 0006).

Acceptance is idempotent per attempt: once an `acceptance_decided` has settled an attempt
(accepted or rejected), a later decision for that same attempt is rejected rather than
re-applied. Cancellation reconciles outstanding acceptance evaluations before becoming
terminal: a cancelling run only reaches `cancelled` once every permit is released and no node
is still awaiting its `evaluate_acceptance` decision. Rejecting a result during cancellation
still invalidates its consumers transitively. Their proposed or accepted results become
`invalidated` and their nodes become `cancelled`, without retrying. Already-stopping workers
retain their permits until they end; unrelated acceptance evaluations still settle normally
(decision 0009).

`RunState` (`run/state.ts`) is plain, readonly, JSON-serializable data: no `Map`/`Set`, and
every optional dimension is `null` rather than an omitted key, so `canonicalJson`/deep-equal
compare two states structurally instead of tripping over `undefined` vs. missing properties.

Scheduling across a graph hierarchy, budgets, and recovery extend this same reducer later;
there is no second state machine.

## Journal events

`run/events.ts` defines the wire vocabulary the reducer consumes: a Zod `discriminatedUnion`
on `type`, `JournalEventSchema`, with a strict schema per event and `parseJournalEvent`
(never throws; typed issues like every other parser here). Every event carries
`schemaVersion`, a globally unique `eventId`, the owning `runId`, and `at` (an `iso.datetime`
the host stamps, never model output).

| Event                | Carries                                                                                                                                                                                      | Meaning                                                                                     |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------- |
| `run_started`        | `graph`, `policy` (`RunPolicy`: `maxConcurrent`, `maxAttemptsPerNode`, optional `maxConcurrentWriters` and `requireFinalVerification`), optional `execution` (the manifest of decision 0014) | The host admitted a run for this graph under this policy                                    |
| `attempt_dispatched` | `nodeId`, `attemptId`, `fencingToken`                                                                                                                                                        | The persisted dispatch intent, recorded before the worker launch effect runs                |
| `result_proposed`    | `attemptId`, `fencingToken`, `proposalDigest`                                                                                                                                                | A worker's own claim about its output; cannot self-accept                                   |
| `acceptance_decided` | `nodeId`, `attemptId`, `decision`, `receiptIds`                                                                                                                                              | The host's own acceptance gate outcome (an input to the reducer, not something it computes) |
| `attempt_failed`     | `attemptId`, `fencingToken`, `category` (`FailureCategory`)                                                                                                                                  | The attempt ended without a result                                                          |
| `lease_expired`      | `attemptId`, `fencingToken`                                                                                                                                                                  | The host declared the attempt's lease lost                                                  |
| `cancel_requested`   | `reason`                                                                                                                                                                                     | Operator- or host-initiated cancellation of the run                                         |
| `attempt_stopped`    | `attemptId`                                                                                                                                                                                  | A worker confirmed it stopped after `cancel_attempt` (cancellation or invalidation)         |
| `run_verified`       | `result` (`outcome`, `sourceDigest`, `checkProfileIds`, `checkReceiptIds`, `reasons`)                                                                                                        | The final verification of the combined tree ended (decision 0014)                           |

Fencing tokens are checked against the exact attempt they were issued to: an event whose
token does not match its attempt's stored token is rejected, never silently accepted. The
dispatch protocol — persist `attempt_dispatched` before running the dispatch effect, report
outcomes only as new events, answer `evaluate_acceptance` with `acceptance_decided` — is
documented on `run/commands.ts`. See decision 0001.

## Session events

`session.ts` defines `SessionEventSchema`, a Zod discriminated union on `type`: `usage`,
`assistant_message`, `tool_call`, `tool_result`, `settled`, and `error`. An
`assistant_message` carries the text of one completed assistant message, bounded to
`MAX_ASSISTANT_TEXT_LENGTH` and flagged `truncated` when cut; the worker reads its report from
the last one. A `usage` event carries a nested
`qualification` of `"reported"` (with `inputTokens`/`outputTokens`, and optional
`cacheReadTokens`/`cacheWriteTokens`) or `"unknown"`; per the budget state machine in the
design document, unknown usage is never reported as zero. Every `usage` event also
carries `source` (`turn` or `compaction`) so accounting can attribute summary calls.
`tool_call` and `tool_result` carry a `callId` and, respectively, a `toolName` or an
`isError` flag. `settled` carries a closed `reason` (`completed`, `aborted`, `error`); it
reports that the underlying session stopped producing output, not that a host accepted any
resulting work. `error` carries a bounded `message` (`MAX_SESSION_ERROR_MESSAGE_LENGTH`, 2000
characters) and is never a place for credentials or raw provider payloads.

`CodingSession` is the provider-neutral surface this package declares and
`@auto-pi-lot/pi` implements: `prompt`, `abort`, `dispose`, and a `subscribe` that returns
an unsubscribe function. `session.ts` imports only `zod` and is also exported as the
`./session` subpath, so consumers that need only the session port never load the run reducer
or graph validation.

`NodeLimits.timeoutMs` optionally bounds an attempt's wall-clock allowance, including setup
and checks. `DEFAULT_ATTEMPT_TIMEOUT_MS` is 30 minutes; `MAX_ATTEMPT_TIMEOUT_MS` is 24 hours.
The session worker implements cancellation at the deadline; the reducer records its typed
`deadline_exceeded` outcome. Real CLI runs require serial execution until immutable reader
snapshots exist (decision 0013); the core scheduler retains its general concurrency contract.

## Run verification

`RunState.status` distinguishes final `verifying` from per-node review. With
`requireFinalVerification`, all accepted nodes request `verify_run` instead of completing the
run. A `run_verified` event must cite every required final profile and receipt against a source
digest before success. Cancellation stays pending until verification settles. Legacy policies
without this flag preserve their replay behavior. New Pi execution manifests require the flag
and include every node check plus any final-only checks. See
[decision 0014](../../docs/decisions/0014-recorded-execution-and-final-verification.md).
