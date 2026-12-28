# Testing handoff

This document captures the current test-system baseline, the recommended optimization plan, and the Effect testing patterns to use for future work.

## Scope

The test system covers four layers:

| Layer | Location | Purpose |
| --- | --- | --- |
| Unit | `tests/unit/` and `raycast/tests/` | Pure logic, queue behavior, validation, Effect services and media state machines |
| Components | `tests/components/` | React behavior through Testing Library and jsdom |
| Integration | `tests/integration/` | HTTP contracts, queue lifecycle, real files, browser cookies and media tools |
| E2E | `tests/e2e/` | User workflows through Playwright, including desktop and mobile layouts |

The production Effect boundaries are primarily in:

- `src/effect/services.ts` — process execution and typed process errors
- `src/effect/job-store.ts` — persistence service and scoped SQLite ownership
- `src/effect/job-executor.ts` — download/conversion service composition
- `src/effect/lifecycle.ts` — server startup, shutdown and scopes
- `src/http/events.ts` — scoped SSE streams
- `src/media.ts` — media probing, conversion, verification and cleanup
- `src/queue.ts` — queue state and compatibility-edge integration

## Current baseline

Measured locally from the repository:

| Command | Result | Wall time |
| --- | ---: | ---: |
| `pnpm test:unit` | 22 files, 170 tests passed | 5.6s |
| `pnpm test:components` | 8 files, 36 tests passed | 3.8s |
| `pnpm test:integration` | 8 files, 57 tests passed | 27.6s |
| `pnpm test:coverage` | 38 files, 263 tests passed | 31.7s |
| `pnpm test:e2e` | 88 tests passed across Chromium and mobile | 2m 12s |

Coverage is already above the configured gates:

- Statements: 92.24%
- Branches: 84.93%
- Functions: 90.49%
- Lines: 93.45%

The main performance issue is the browser suite. `tests/e2e/formats.spec.ts` runs a 34-case real media matrix in both browser projects, producing 68 browser media tests. The same media behavior is also covered by `tests/integration/formats.test.ts`.

## Recommended test tiers

Add explicit tiers so local feedback does not require the complete release check:

```json
{
  "test:fast": "pnpm run check && pnpm run test:unit && pnpm run test:components",
  "test:pr": "pnpm run test:fast && pnpm run test:integration",
  "test:full": "pnpm run check && pnpm run build && pnpm run test:coverage && pnpm run test:e2e",
  "test:nightly": "pnpm run test:full && pnpm --dir raycast run check && pnpm --dir raycast run lint && pnpm --dir raycast run build"
}
```

Suggested usage:

- Local iteration: `test:unit`, `test:components`, or `test:fast`
- Backend/API pull requests: `test:pr`
- Main branch or release validation: `test:full`
- Scheduled compatibility checks: `test:nightly`, `test:macos`, and live-site checks

Coverage should remain an explicit command rather than part of every local test loop.

## Highest-value optimization plan

### 1. Reduce duplicated E2E media coverage

Keep the exhaustive format matrix in integration tests, where the queue, tools, files and API are directly exercised. Keep only representative format cases in Playwright:

- one standard video case;
- one constrained-resolution video case;
- one audio case;
- one Original/companion case.

The browser suite should verify selection, submission and user-visible completion. `ffprobe`, full decoding and native decoder checks belong in the integration/macOS media suites.

This should remove approximately 60 expensive browser tests without removing backend format coverage.

### 2. Remove fixed browser sleeps

`tests/e2e/nixi.spec.ts` currently contains fixed waits such as:

```ts
await page.waitForTimeout(2400);
await page.waitForTimeout(300);
```

Replace them with assertions against observable state, such as DOM attributes, dialog visibility, or request counts. Fixed waits increase runtime and can still be flaky.

### 3. Replace polling sleeps with explicit coordination

Integration tests currently use `sleep(20)`, `sleep(50)`, `sleep(100)` and `sleep(500)` in several places. Prefer an explicit event, `Deferred`, or a shared bounded `waitFor` helper with a short polling interval only at compatibility edges.

### 4. Make Playwright worker-safe before enabling workers

`playwright.config.ts` currently uses one worker and fixed ports. Do not turn on parallel workers until the E2E fixture has:

- per-worker temporary directories;
- dynamically allocated ports;
- isolated queue/history state;
- worker-specific `baseURL` configuration.

After isolation, enable two or more workers in CI and measure the result.

## Effect testing patterns

### Service replacement with layers

Use `Layer.succeed` to replace process, persistence and media boundaries. This is preferred over mocking imported implementation modules:

```ts
const fake = Layer.succeed(
  JobStore,
  JobStore.of({
    jobs: Effect.succeed([]),
    save: (job) => Effect.sync(() => saved.push(job.id)),
    remove: () => Effect.void,
    settings: Effect.succeed(custom),
    saveSettings: () => Effect.fail(storeError),
  }),
);

const result = await Effect.runPromise(program.pipe(Effect.provide(fake)));
```

Keep fakes typed as the actual service so missing behavior is caught by TypeScript.

### Contract tests across implementations

The `JobStore` contract in `tests/unit/effect-store.test.ts` is the model to follow. Run one domain program against both memory and SQLite layers and assert the same result. Use this for any production layer that has an in-memory or scripted equivalent.

### Typed failures versus defects

Use the Effect result/error channel for expected domain failures:

```ts
const result = await Effect.runPromise(Effect.result(program));
expect(Result.isFailure(result)).toBe(true);
```

Use `Effect.flip` when the error is the value being inspected, `Effect.catchTag` when testing recovery, and `Effect.runPromiseExit` plus `Cause`/`Exit` when testing interruption or defects. Do not reduce every failure assertion to `rejects.toThrow`; that loses the distinction between typed failure, interruption and defect.

### Scope and finalizer tests

Every resource-owning layer should be tested on both success and failure paths. The existing `JobStore` and lifecycle tests demonstrate the pattern:

```ts
const exit = await Effect.runPromiseExit(
  program.pipe(Effect.scoped),
);

expect(Exit.isFailure(exit)).toBe(true);
expect(close).toHaveBeenCalledTimes(1);
```

Apply this to stores, queues, processes, HTTP servers, SSE streams and temporary media files. Assert ordering where it matters, not only eventual cleanup.

### Interruption tests

Use a forked fiber and await its interrupted exit:

```ts
const fiber = Effect.runFork(program);
const exit = await Effect.runPromise(
  Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
);

expect(Exit.hasInterrupts(exit)).toBe(true);
```

For Nixi, interruption tests should assert that:

- the process cancellation function is called;
- process settlement is awaited;
- queue slots are released only after cleanup;
- temporary media files are removed;
- no later queue work starts too early.

### Deferred coordination

Replace manually controlled Promise gates with `Deferred` for Effect code. This keeps test coordination interruptible and inside the Effect runtime. It is especially appropriate for process completion, queue jobs, HTTP shutdown and SSE readers.

### TestClock and injectable schedules

Retry policies are already injectable in media tests through `MediaProbeRetryPolicy`. Continue this pattern for retry and timeout policies. Use zero-delay schedules for ordinary unit tests and `TestClock` for the small number of tests that need to verify actual time progression.

The current SSE heartbeat uses native `setInterval` in `src/http/events.ts`, so it cannot be controlled by `TestClock`. If heartbeat behavior needs deterministic testing, move it to an Effect fiber driven by an Effect schedule and interrupt that fiber during stream disposal.

### Deterministic state-machine fakes

The `world()` helper in `tests/unit/media-effect.test.ts` and the scripted executor in `tests/unit/queue-effect.test.ts` are the preferred patterns for stateful tests. A good fake world should:

- keep state in memory;
- script success, failure and hanging operations;
- record calls and arguments;
- expose explicit completion/cancellation controls;
- make cleanup observable.

Avoid sleeping to create state transitions when a fake can expose a completion control.

## Coverage priorities

Global coverage is healthy. Future effort should target behavior gaps rather than increasing already-high module percentages.

Current weaker areas include:

- `src/components/nixi/workspace.tsx`
- `src/components/nixi/preferences.tsx`
- `src/hooks/use-library.ts`
- `src/http/events.ts`
- branch-heavy paths in `src/http/routes.ts`

Recommended tests:

1. Preferences save failures and recovery.
2. Workspace loading, empty, error and reconnect states.
3. Library polling, stale request cancellation and hidden-tab behavior.
4. SSE abort, cancellation, heartbeat and `closeAll` behavior.
5. HTTP route validation and error-to-status branches.

Do not lower thresholds to accommodate untested behavior. Add targeted tests or explicitly exclude code that is not meaningful to cover.

## Proposed test organization

As the suite grows, split large files by behavior:

```text
tests/unit/queue/
  lifecycle.test.ts
  retry.test.ts
  shutdown.test.ts
  persistence.test.ts

tests/integration/http/
  jobs.test.ts
  settings.test.ts
  events.test.ts
  contracts.test.ts

tests/e2e/
  workspace.spec.ts
  downloads.spec.ts
  preferences.spec.ts
  connectivity.spec.ts
```

The current large files are `tests/unit/queue-effect.test.ts`, `tests/integration/http-contract.test.ts`, `tests/unit/media-effect.test.ts` and `tests/e2e/nixi.spec.ts`.

## Acceptance criteria for the next testing pass

A future optimization pass is complete when:

- `test:fast` is available and remains free of real media subprocesses;
- exhaustive format coverage still runs in integration/macOS suites;
- the default E2E run no longer duplicates every format case on mobile;
- fixed E2E sleeps have been removed or justified;
- new Effect tests use layers, typed failures, scopes and explicit coordination;
- process and queue interruption tests prove settlement and cleanup;
- E2E worker parallelism is only enabled after fixture isolation;
- coverage remains above 85% statements/lines and 80% branches/functions;
- `pnpm run test:all` remains the release-level command.

## Useful commands

```sh
pnpm run test:unit
pnpm run test:components
pnpm run test:integration
pnpm run test:coverage
pnpm run test:e2e
pnpm run test:macos
pnpm run test:live
pnpm run test:all
```

Run through mise when it is not already active:

```sh
mise exec -- pnpm run test:fast
```

Reports are written to:

- `coverage/index.html`
- `playwright-report/index.html`
- `test-results/playwright/`
- `test-results/macos-formats.json`

## Handoff status

No production or test implementation changes were made as part of this handoff. The repository was inspected and the existing unit, component, integration, coverage and E2E suites were run successfully against the baseline above.
