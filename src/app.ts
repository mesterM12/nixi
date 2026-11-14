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

/** Maximum concurrent previews and cookie checks. */
export const lookupLimit = 3;

export function createApp(
  store = new Store(),
  webDir = join(root, "out"),
  services: AppServices = {},
) {
  const queue = new Queue(store);
  // Construction owns the queue and store until the returned app takes over.
  // Keep that ownership explicit so a synchronous migration/layer failure does
  // not leave the queue's executor resources (or the database) open.
  let runtime: ManagedRuntime.ManagedRuntime<any, never> | undefined;
  let snapshot!: () => Snapshot;
  const rollback = () => {
    // createApp is intentionally synchronous, so it cannot await rollback. The
    // queue owns asynchronous executor shutdown; retain that ownership until
    // it settles, close the store afterward, and consume failures so startup
    // errors never turn cleanup into an unhandled rejection.
    const cleanup = queue.shutdown().then(
      () => store.close(),
      (error) => {
        store.close();
        throw error;
      },
    );
    cleanup.catch(() => undefined);
    runtime = undefined;
  };
  try {
    // Legacy folder migration is deliberately synchronous and happens before
    // the server starts queue processing. A failure aborts app construction, so
    // no download can begin with partially migrated history.
    migrateCaptureFolders(queue.jobs, (job) => queue.store.save(job));
    const dependencies = {
    ytDlp: dependency(toolPaths.ytDlp, "--version"),
    ffmpeg: dependency(toolPaths.ffmpeg, "-version"),
    ffprobe: dependency(toolPaths.ffprobe, "-version"),
    runtime: dependency(toolPaths.runtime, "--version"),
  };
  snapshot = (): Snapshot => ({
    jobs: queue.jobs,
    settings: queue.settings,
    system: {
      ...dependencies,
      ready: Boolean(
        dependencies.ytDlp.version &&
        dependencies.ffmpeg.version &&
        dependencies.ffprobe.version,
      ),
      active: queue.active,
      queued: queue.queued,
      progress: queue.progress,
    },
  });
  const state = Layer.succeed(
    AppState,
    AppState.of({ queue, snapshot, epoch: crypto.randomUUID() }),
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
    rollback();
    throw error;
  }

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
  /**
   * Fetch-compatible handler for `@hono/node-server`. Each request runs as
   * its own fiber; aborting `request.signal` (client disconnect) interrupts
   * it, which cancels body reads and any yt-dlp lookup it started.
   */
  const fetch = async (request: Request): Promise<Response> => {
    if (stopped) return json({ error: "nixi is stopping." }, 503);
    const exit = await runtime!.runPromiseExit(handle(request), {
      signal: request.signal,
    });
    return Exit.isSuccess(exit) ? exit.value : causeResponse(exit.cause);
  };
  return {
    fetch,
    queue,
    snapshot,
    async shutdown() {
      if (stopped) return;
      stopped = true;
      // Close SSE streams and cancel lookups first so clients see them end,
      // then drain downloads, then release the store and remaining layers.
      await runtime!.runPromise(
        Effect.all([
          EventStreams.use((streams) => streams.closeAll),
          LookupLimiter.use((limiter) => limiter.shutdown),
        ]),
      );
      await queue.shutdown();
      store.close();
      await runtime!.dispose();
    },
  };
}
