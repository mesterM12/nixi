import { Context, Deferred, Effect, Layer, Ref } from "effect";
import {
  checkCookieAccessEffect,
  inspectVideoEffect,
  runTool,
} from "../engine";
import {
  ProcessRunner,
  ProcessRunnerLive,
  runProcessEffect,
  ToolSpawnError,
} from "../effect/services";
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
  ServiceUnavailable,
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

const FINDER_FAILED = "Finder could not open this path.";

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
  /**
   * Runs `executable` (normally `/usr/bin/open`) through `ProcessRunner`, so
   * it shares the process lifecycle of every other tool: interrupting the
   * request (client disconnect, shutdown) stops the process group, escalates
   * to SIGKILL, and waits for the child to exit before the effect completes.
   */
  static readonly make = Effect.fnUntraced(function* (
    executable = "/usr/bin/open",
    platform: NodeJS.Platform = process.platform,
  ) {
    const context = yield* Effect.context<ProcessRunner>();
    return Finder.of({
      open: (path, options) =>
        platform !== "darwin"
          ? Effect.fail(
              new FinderError({
                message: "Opening Finder is only available on macOS.",
              }),
            )
          : runProcessEffect(
              executable,
              options?.reveal ? ["-R", path] : [path],
              () => {},
              "30 seconds",
            ).pipe(
              Effect.provideContext(context),
              Effect.asVoid,
              Effect.mapError(
                (error) =>
                  new FinderError({
                    message:
                      error._tag === "ToolSpawnError"
                        ? error.message
                        : FINDER_FAILED,
                  }),
              ),
            ),
    });
  });

  /** Finder over the `ProcessRunner` in context (tests inject one). */
  static readonly layerWith = (
    executable?: string,
    platform?: NodeJS.Platform,
  ): Layer.Layer<Finder, never, ProcessRunner> =>
    Layer.effect(Finder, Finder.make(executable, platform));

  static readonly layer: Layer.Layer<Finder> = Finder.layerWith().pipe(
    Layer.provide(ProcessRunnerLive(runTool)),
  );
}

/** Preview failures. A tool that cannot be started (yt-dlp missing) is
 * `ServiceUnavailable`, like `POST /api/jobs` without its tools. */
export type InspectError =
  Effect.Error<ReturnType<typeof inspectVideoEffect>> | ServiceUnavailable;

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
  /** Media lookup over the supplied runner. Keeping the runner in the layer's
   * environment makes lookups composable and straightforward to test. */
  static readonly layerWith = (): Layer.Layer<MediaLookup, never, ProcessRunner> =>
    Layer.effect(
      MediaLookup,
      Effect.gen(function* () {
        const context = yield* Effect.context<ProcessRunner>();
        return MediaLookup.of({
          inspect: (url, options) =>
            inspectVideoEffect(url, options).pipe(
              Effect.provideContext(context),
              Effect.mapError((error) =>
                error instanceof ToolSpawnError
                  ? new ServiceUnavailable({ message: error.message })
                  : error,
              ),
            ),
          checkCookies: (browser) =>
            checkCookieAccessEffect(browser).pipe(
              Effect.provideContext(context),
              Effect.catch((error) =>
                Effect.succeed<CookieAccess>({
                  browser,
                  ok: false,
                  count: 0,
                  message: messageOf(error, "Could not check browser cookies."),
                }),
              ),
            ),
        });
      }),
    );

  static readonly layer: Layer.Layer<MediaLookup> = MediaLookup.layerWith().pipe(
    Layer.provide(ProcessRunnerLive(runTool)),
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
