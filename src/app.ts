import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { Effect, Exit, Layer, ManagedRuntime } from "effect";
import { root, toolPaths, subprocessEnv } from "./config";
import { Queue } from "./queue";
import { migrateCaptureFolders } from "./folders";
import { Store } from "./store";
import type { Dependency, Snapshot } from "./types";
import { StaticAssets } from "./http/assets";
import { Forbidden, causeResponse, errorResponse, json } from "./http/errors";
import { EventStreams } from "./http/events";
import { routes } from "./http/routes";
import { AppState, Finder, LookupLimiter, MediaLookup } from "./http/services";

function dependency(path: string | null, flag: string): Dependency {
  if (!path) return { path: null, version: null };
  try {
    const result = spawnSync(path, [flag], {
      env: subprocessEnv(),
      timeout: 10_000,
    });
    return {
      path,
      version:
        result.status === 0
          ? result.stdout?.toString().trim().split("\n")[0].slice(0, 160)
          : null,
    };
  } catch {
    return { path, version: null };
  }
}
export function allowedRequest(
  request: Request,
  developmentOrigin?: string,
): boolean {
  const host = request.headers.get("host");
  if (!host || !/^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host))
    return false;
  const origin = request.headers.get("origin");
  const mutation = !["GET", "HEAD"].includes(request.method);
  if (request.headers.get("sec-fetch-site") === "cross-site") return false;
  if (mutation && !origin) return false;
  const localDevelopment =
    developmentOrigin &&
    /^http:\/\/(127\.0\.0\.1|localhost):\d+$/.test(developmentOrigin) &&
    origin === developmentOrigin;
  if (origin && origin !== `http://${host}` && !localDevelopment) return false;
  return true;
}
/** Replaceable side-effect services. Tests substitute fakes so HTTP
 * contracts can be checked without Finder, yt-dlp, or a real limit. */
export type AppServices = {
  readonly finder?: Layer.Layer<Finder>;
  readonly media?: Layer.Layer<MediaLookup>;
  readonly lookupLimiter?: Layer.Layer<LookupLimiter>;
};

/** The application runtime has no required services or expected failures once
 * its layers have been assembled. Keeping this alias concrete prevents `any`
 * from leaking into callers and makes dependency injection type-safe. */
type AppRuntime = ManagedRuntime.ManagedRuntime<
  StaticAssets | AppState | Finder | MediaLookup | LookupLimiter | EventStreams,
  never
>;

/** Maximum concurrent previews and cookie checks. */
export const lookupLimit = 3;

/**
 * Releases what a failed `createApp` had already acquired. Construction is
 * synchronous and the queue never started, so no job fiber can still write to
 * the store: it is closed immediately. The queue's executor scope and the
 * runtime's layer scope are released asynchronously; their failures are
 * consumed so cleanup can never become an unhandled rejection.
 */
function rollbackStartup(resources: {
  readonly store: { close(): void };
  readonly queue?: Queue;
  readonly runtime?: AppRuntime;
}): Promise<void> {
  const pending: Promise<unknown>[] = [];
  const attempt = (release: () => Promise<unknown> | void) => {
    try {
      const result = release();
      if (result) pending.push(result);
    } catch (error) {
      pending.push(Promise.reject(error));
    }
  };
  if (resources.queue) attempt(() => resources.queue!.shutdown());
  if (resources.runtime) attempt(() => resources.runtime!.dispose());
  attempt(() => resources.store.close());
  return Promise.allSettled(pending).then(() => undefined);
}

export function createApp(
  store = new Store(),
  webDir = join(root, "out"),
  services: AppServices = {},
) {
  // Construction owns the store, queue and runtime until the returned app
  // takes over; a failure at any step releases whatever already exists.
  let queue: Queue | undefined;
  let runtime: AppRuntime | undefined;
  let snapshot!: () => Snapshot;
  try {
    queue = new Queue(store);
    const owned = queue;
    // Legacy folder migration is deliberately synchronous and happens before
    // the server starts queue processing. A capture that can't be moved keeps
    // its old folder; only history that can't be saved aborts construction.
    migrateCaptureFolders(owned.jobs, (job) => owned.store.save(job));
    const dependencies = {
      ytDlp: dependency(toolPaths.ytDlp, "--version"),
      ffmpeg: dependency(toolPaths.ffmpeg, "-version"),
      ffprobe: dependency(toolPaths.ffprobe, "-version"),
      runtime: dependency(toolPaths.runtime, "--version"),
    };
    snapshot = (): Snapshot => ({
      jobs: owned.jobs,
      settings: owned.settings,
      system: {
        ...dependencies,
        ready: Boolean(
          dependencies.ytDlp.version &&
          dependencies.ffmpeg.version &&
          dependencies.ffprobe.version,
        ),
        active: owned.active,
        queued: owned.queued,
        progress: owned.progress,
      },
    });
    const state = Layer.succeed(
      AppState,
      AppState.of({ queue: owned, snapshot, epoch: crypto.randomUUID() }),
    );
    runtime = ManagedRuntime.make(
      Layer.mergeAll(
        EventStreams.layer,
        StaticAssets.layer(webDir),
        services.finder ?? Finder.layer,
        services.media ?? MediaLookup.layer,
        services.lookupLimiter ?? LookupLimiter.layer(lookupLimit),
      ).pipe(Layer.provideMerge(state)),
    );
    // All layers are synchronous: build now so construction errors surface
    // from createApp, as before, rather than on the first request.
    runtime.runSync(Effect.void);
  } catch (error) {
    void rollbackStartup({ store, queue, runtime });
    throw error;
  }
  const queueOwned = queue;
  const runtimeOwned = runtime;

  const developmentOrigin =
    process.env.NODE_ENV === "development"
      ? process.env.NIXI_DEV_ORIGIN
      : undefined;
  const handle = (request: Request) =>
    Effect.suspend(() => {
      if (!allowedRequest(request, developmentOrigin))
        return Effect.fail(
          new Forbidden({
            message: "This request must come from nixi on this Mac.",
          }),
        );
      const url = new URL(request.url);
      return routes({
        request,
        url,
        method: request.method,
        path: url.pathname,
      });
    }).pipe(Effect.catch((error) => Effect.succeed(errorResponse(error))));

  let stopped = false;
  let stopping: Promise<void> | undefined;
  // Keep every request fiber alive in the registry until its result has been
  // observed. Shutdown closes request-scoped services first, then joins this
  // set before releasing the queue, store, or runtime. A Set of promises is
  // intentional here: `runPromiseExit` preserves the request AbortSignal
  // semantics while making completion observable without changing the public
  // app API.
  const activeRequests = new Set<Promise<Exit.Exit<Response, unknown>>>();
  const waitForRequests = async () => {
    // `stopped` is set before shutdown starts, so no new request can be added
    // while this loop is draining. The loop also tolerates a request settling
    // between the size check and the snapshot.
    while (activeRequests.size) await Promise.allSettled([...activeRequests]);
  };
  /**
   * Fetch-compatible handler for `@hono/node-server`. Each request runs as
   * its own fiber; aborting `request.signal` (client disconnect) interrupts
   * it, which cancels body reads and any yt-dlp lookup it started.
   */
  const fetch = async (request: Request): Promise<Response> => {
    if (stopped) return json({ error: "nixi is stopping." }, 503);
    const running = runtimeOwned.runPromiseExit(handle(request), {
      signal: request.signal,
    });
    activeRequests.add(running);
    try {
      const exit = await running;
      return Exit.isSuccess(exit) ? exit.value : causeResponse(exit.cause);
    } finally {
      activeRequests.delete(running);
    }
  };
  /** Each step runs even if an earlier one fails; the first failure is
   * reported once everything has been released. */
  const stop = async () => {
    const failures: unknown[] = [];
    const step = async (release: () => Promise<unknown> | unknown) => {
      try {
        await release();
      } catch (error) {
        failures.push(error);
      }
    };
    // Close SSE streams and cancel lookups first so clients see them end,
    // then drain downloads, then release the store and remaining layers.
    await step(() =>
      runtimeOwned.runPromise(
        Effect.all([
          EventStreams.use((streams) => streams.closeAll),
          LookupLimiter.use((limiter) => limiter.shutdown),
        ]),
      ),
    );
    // Stop downloads before joining requests: the caller bounds this whole
    // shutdown, and one stalled request must not leave yt-dlp running. A
    // stopped queue still answers requests and saves through the open store.
    await step(() => queueOwned.shutdown());
    // Request cancellation (including the lookup limiter's cancellation)
    // settles each fiber, but it does not release its dependencies by itself.
    // Join all fibers before closing the store and layers they may be using.
    await step(waitForRequests);
    await step(() => store.close());
    await step(() => runtimeOwned.dispose());
    if (failures.length) throw failures[0];
  };
  return {
    fetch,
    queue: queueOwned,
    snapshot,
    /** Idempotent: concurrent and repeated calls share one shutdown. */
    shutdown(): Promise<void> {
      stopped = true;
      return (stopping ??= stop());
    },
  };
}
