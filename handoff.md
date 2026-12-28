# Effect Review Handoff (historical)

This review predates the follow-up fixes. It records the original findings
and priorities, not a list of current defects.

## Scope

A full Effect usage review was completed for this repository after reading:

- `node_modules/effect/agents.md`
- Effect-related source under `src/`
- Effect tests and integration tests
- Runtime, service, layer, process, validation, lifecycle, queue, and persistence code

No source files were modified during the review.

## Verification

All checks passed:

- `pnpm run check`
- `pnpm test` — 38 files, 263 tests
- `pnpm run build`
- Working tree was clean after review

## Overall assessment

Effect is used substantially and correctly in the most important operational paths:

- `Effect.gen` and `Effect.fn`
- `Schema.TaggedError`
- Context services and Layers
- `ManagedRuntime`
- scoped resource management
- `acquireUseRelease`
- `Ref`, `Deferred`, `Semaphore`, and `FiberSet`
- cancellation and interruption propagation
- retry schedules
- structured application shutdown
- request and persistence validation

The main remaining gaps concern external JSON validation, time handling, process cleanup contracts, and the synchronous compatibility boundary around the queue and store.

## Prioritized findings

### P1 — Validate external yt-dlp JSON with Schema

**Location:** `src/engine.ts:268-294`

`parseInfo()` uses raw `JSON.parse()` and treats the result as a trusted structure. Syntactically valid but structurally invalid yt-dlp output can produce values that violate the declared `VideoInfo` type.

Recommended action:

- Define a Schema for the relevant yt-dlp metadata.
- Decode with `Schema.decodeUnknownEffect` inside the preview Effect.
- Map schema failures to a typed preview/tool error.

### P1 — Clarify/enforce process settlement guarantees

**Location:** `src/effect/services.ts:94-118`

`stopProcess()` cancels a process, waits for `settlementOf`, then ignores the timeout result. A custom `ProcessRunner` with a never-resolving `settled` promise could let the Effect complete while the process remains alive.

The production `runTool` normally escalates to SIGKILL after three seconds, but the service contract does not enforce this invariant.

Recommended action:

- Make settlement guarantees explicit in the service contract, or
- return a typed cleanup failure when the bound expires, or
- document cleanup as best effort and test that behavior.

Add a test for a process whose settlement promise never resolves.

### P2 — Schema-validate queue child-process protocol

**Location:** `src/queue.ts:466-517`

`META`, `PROGRESS`, and `FILE` messages are parsed with raw `JSON.parse()`. Progress fields are accessed without schema validation.

Recommended action:

- Add schemas for metadata, progress, and file protocol payloads.
- Decode them at the Effect boundary.
- Decide whether malformed-progress diagnostics must be persisted immediately; currently logs are updated in memory but may not be saved before a crash/hang.

### P2 — Use testable Effect-based time

Relevant locations:

- `src/queue.ts:78,88,186,203,494-496`
- `src/folders.ts:14,55`
- `src/components/nixi/job-details.tsx:60`

The Effect guidance recommends `Clock`/`DateTime` instead of `Date` and `Date.now()` for Effect programs. Current code uses wall-clock APIs for queue ordering, revisions, timestamps, throttling, folder naming, persisted-date parsing, and UI formatting.

Recommended action:

- Use Effect `Clock`/`DateTime` inside Effect programs.
- Introduce an injected clock/time provider for the synchronous queue compatibility surface.
- Validate persisted timestamp strings with Schema.

### P2 — Effect service adoption stops at a synchronous bridge

Relevant locations:

- `src/effect/job-store.ts:140-148`
- `src/queue.ts:93-138`
- `src/app.ts:96-142`

`JobStore` is converted back into synchronous `StorePort` operations using `Effect.runSync`. The queue also creates its own unsafe scope and builds `JobExecutor` imperatively.

This is valid for the current synchronous implementations, but the service types allow arbitrary Effects. An asynchronous implementation would fail at runtime through `runSync`.

Recommended action:

- Prefer an Effect-native queue constructor consuming `JobStore` and `JobExecutor` inside the application scope, or
- explicitly narrow/document the synchronous-only contract and test it.

There is also a construction edge case: if `new Queue(store)` acquires resources and throws before returning, `createApp()` cannot shut down that partially constructed queue.

### P2 — Cleanup failures are mostly discarded

Examples:

- `src/media.ts:446-459` logs temporary-file cleanup failures but allows conversion to succeed.
- `src/effect/services.ts:100-106` ignores process-stop timeout.
- `src/effect/lifecycle.ts:168-175` logs app shutdown failures and suppresses them.
- `src/effect/lifecycle.ts:200-201` starts a detached logging fiber without observing its result.

Some suppression is appropriate for finalizers, but there is no structured diagnostic or metric for leaked temporary files or failed process cleanup.

Recommended action:

- Preserve non-failing finalizer behavior where needed.
- Add structured logs, annotations, or metrics for cleanup failures.
- Observe detached logging fibers if their failure is important.

### P3 — Initial request JSON parse is outside Schema

**Location:** `src/http/body.ts:29-35`

The body reader uses `JSON.parse()` and `Predicate.isObject()` before route-specific Schema validation. The incremental reader, size limit, cancellation, and cleanup are sound.

Recommended action:

Use a Schema-based JSON boundary where practical, or document this as an intentionally minimal streaming parse before route-specific decoding.

### P3 — Persisted schemas lack semantic constraints

**Location:** `src/effect/validation.ts:76-98`

Several persisted fields are only primitive-type checked:

- `url`
- `createdAt` and `updatedAt`
- `progress`
- `speed` and `eta`
- `thumbnail`
- `DownloadFile.name`

Recommended action:

Add filters for valid HTTP(S) URLs, ISO timestamps, finite/ranged progress, finite/non-negative speed and ETA, valid thumbnail URLs, and safe file names. Keep filesystem containment checks as a separate security boundary.

## Strong areas

- Typed domain errors use `Schema.TaggedError`.
- Request and persistence boundaries broadly use Schema.
- Process ownership uses `Effect.acquireUseRelease`.
- Media conversion uses scoped temporary files, verification, and atomic rename.
- SQLite acquisition is scoped.
- Lifecycle startup and shutdown ordering is carefully managed.
- Request bodies are incrementally read, size-limited, interruptible, and cleaned up.
- Lookup concurrency uses `Ref`, `Deferred`, and managed slot release.
- Queue jobs use fibers, `FiberSet`, semaphore slots, `onExit`, and final settlement.
- Retry classification is explicit and conservative.
- Existing tests cover layers, cancellation, process settlement, retries, queue concurrency, cleanup, and lifecycle ordering.

## Suggested implementation order

1. Add Schema validation for yt-dlp preview metadata.
2. Add Schema validation for queue progress/meta/file messages.
3. Decide and test the process settlement contract.
4. Improve persisted semantic validation.
5. Introduce an injectable/testable time service.
6. Consider migrating queue/store construction to fully Effect-native layers.
7. Add structured diagnostics for cleanup failures.

## Important files

- `src/engine.ts`
- `src/effect/services.ts`
- `src/queue.ts`
- `src/effect/validation.ts`
- `src/effect/job-store.ts`
- `src/effect/job-executor.ts`
- `src/effect/lifecycle.ts`
- `src/media.ts`
- `src/http/body.ts`
- `src/app.ts`
