import { spawn } from "node:child_process";
import { Context, Deferred, Effect, Layer, Ref } from "effect";
import {
  checkCookieAccessEffect,
  inspectVideoEffect,
  runTool,
} from "../engine";
import { ProcessRunnerLive } from "../effect/services";
import type { Queue } from "../queue";
import type {
  Browser,
  CookieAccess,
  Options,
  Snapshot,
  VideoInfo,
} from "../types";
import {
  FinderError,
  LookupCancelled,
  TooManyRequests,
  messageOf,
} from "./errors";

/** Application state shared by every route. The queue keeps its imperative
 * API; routes reach it only through this service. */
export class AppState extends Context.Service<
  AppState,
  {
    readonly queue: Queue;
    readonly snapshot: () => Snapshot;
    /** Random per-process value mixed into API ETags so a restart never
     * produces a false `304`. */
    readonly epoch: string;
  }
>()("nixi/http/AppState") {}

/** macOS Finder integration (`/usr/bin/open`). */
export class Finder extends Context.Service<
  Finder,
  {
    readonly open: (
      path: string,
      options?: { readonly reveal?: boolean },
    ) => Effect.Effect<void, FinderError>;
  }
>()("nixi/http/Finder") {
  static readonly layer: Layer.Layer<Finder> = Layer.succeed(
    Finder,
    Finder.of({
      open: (path, options) =>
        Effect.callback<void, FinderError>((resume, signal) => {
          if (process.platform !== "darwin") {
            resume(
              Effect.fail(
                new FinderError({
                  message: "Opening Finder is only available on macOS.",
                }),
              ),
            );
            return;
          }
          const child = spawn(
            "/usr/bin/open",
            options?.reveal ? ["-R", path] : [path],
            { stdio: "ignore" },
          );
          let settled = false;
          const finish = (result: Effect.Effect<void, FinderError>) => {
            if (!settled) {
              settled = true;
              resume(result);
            }
          };
          child.once("error", (error) =>
            finish(Effect.fail(new FinderError({ message: messageOf(error) }))),
          );
          child.once("close", (code) =>
            finish(
              code === 0
                ? Effect.void
                : Effect.fail(
                    new FinderError({
                      message: "Finder could not open this path.",
                    }),
                  ),
            ),
          );

          // Effect.async runs this finalizer when the fiber is interrupted. Kill
          // first, then await close so the OS child cannot outlive the effect.
          return Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                if (child.exitCode !== null || child.signalCode !== null) {
                  resolve();
                } else {
                  child.once("close", () => resolve());
                  child.kill("SIGTERM");
                }
              }),
          ).pipe(Effect.interruptible).pipe(Effect.asVoid);

        }),
    }),
  );
}

export type InspectError = Effect.Error<ReturnType<typeof inspectVideoEffect>>;

/** Read-only media lookups backed by yt-dlp: link previews and the browser
 * cookie access check. */
export class MediaLookup extends Context.Service<
  MediaLookup,
  {
    readonly inspect: (
      url: string,
      options: Options,
    ) => Effect.Effect<VideoInfo, InspectError>;
    /** Never fails: tool failures are reported inside `CookieAccess`. */
    readonly checkCookies: (browser: Browser) => Effect.Effect<CookieAccess>;
  }
>()("nixi/http/MediaLookup") {
  static readonly layer: Layer.Layer<MediaLookup> = Layer.succeed(
    MediaLookup,
    MediaLookup.of({
      inspect: (url, options) =>
        inspectVideoEffect(url, options).pipe(
          Effect.provide(ProcessRunnerLive(runTool)),
        ),
      checkCookies: (browser) =>
        checkCookieAccessEffect(browser).pipe(
          Effect.provide(ProcessRunnerLive(runTool)),
          Effect.catch((error) =>
            Effect.succeed<CookieAccess>({
              browser,
              ok: false,
              count: 0,
              message: messageOf(error, "Could not check browser cookies."),
            }),
          ),
        ),
    }),
  );
}

/**
 * Bounds concurrent previews and cookie checks, and cancels the in-flight
 * ones when nixi shuts down. A request is rejected with `TooManyRequests`
 * rather than queued, so the UI can tell the user to retry.
 */
export class LookupLimiter extends Context.Service<
  LookupLimiter,
  {
    /** Cheap pre-check, run before reading the request body. */
    readonly ensureAvailable: (
      busy: string,
    ) => Effect.Effect<void, TooManyRequests>;
    /** Runs `effect` while holding one slot. Fails with `TooManyRequests` if
     * no slot is free, or `LookupCancelled` if nixi starts shutting down. */
    readonly run: <A, E, R>(
      effect: Effect.Effect<A, E, R>,
      busy: string,
    ) => Effect.Effect<A, E | TooManyRequests | LookupCancelled, R>;
    readonly active: Effect.Effect<number>;
    /** Cancels running lookups and rejects new ones. Idempotent. */
    readonly shutdown: Effect.Effect<void>;
  }
>()("nixi/http/LookupLimiter") {
  static readonly layer = (limit = 3): Layer.Layer<LookupLimiter> =>
    Layer.effect(LookupLimiter, makeLookupLimiter(limit));
}

const makeLookupLimiter = Effect.fnUntraced(function* (limit: number) {
  const active = yield* Ref.make(0);
  const stopping = yield* Deferred.make<void>();
  const shutdown = Effect.asVoid(Deferred.succeed(stopping, undefined));
  yield* Effect.addFinalizer(() => shutdown);

  const ensureAvailable = (busy: string) =>
    Effect.flatMap(Ref.get(active), (count) =>
      count >= limit
        ? Effect.fail(new TooManyRequests({ message: busy }))
        : Effect.void,
    );
  const acquire = (busy: string) =>
    Effect.flatMap(
      Ref.modify(active, (count): [boolean, number] =>
        count >= limit ? [false, count] : [true, count + 1],
      ),
      (acquired) =>
        acquired
          ? Effect.void
          : Effect.fail(new TooManyRequests({ message: busy })),
    );
  const cancelled = Effect.andThen(
    Deferred.await(stopping),
    Effect.fail(
      new LookupCancelled({
        message: "nixi is stopping. Try again in a moment.",
      }),
    ),
  );

  return LookupLimiter.of({
    ensureAvailable,
    run: (effect, busy) =>
      Effect.acquireUseRelease(
        acquire(busy),
        () => Effect.raceFirst(effect, cancelled),
        () => Ref.update(active, (count) => count - 1),
      ),
    active: Ref.get(active),
    shutdown,
  });
});
