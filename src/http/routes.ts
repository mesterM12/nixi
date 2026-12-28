import { mkdirSync } from "node:fs";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { Effect } from "effect";
import { toolPaths } from "../config";
import {
  decodeInfoRequest,
  decodeJobRequest,
  decodeOptions,
  decodeSettings,
} from "../effect/validation";
import { libraryView, parseLibraryQuery } from "../lib/library";
import type { Job } from "../types";
import { StaticAssets } from "./assets";
import { readJsonObject } from "./body";
import {
  BadRequest,
  NotFound,
  ServiceUnavailable,
  badRequest,
  json,
  securityHeaders,
} from "./errors";
import { EventStreams } from "./events";
import {
  concat,
  mount,
  optional,
  orElse,
  route,
  when,
  type RouteInput,
} from "./router";
import { AppState, Finder, LookupLimiter, MediaLookup } from "./services";

/** Runs a legacy synchronous operation that reports user errors by throwing. */
const attempt = <A>(operation: () => A) =>
  Effect.try({ try: operation, catch: badRequest });

const ok = () => json({ ok: true });

/** `304` when the client already has this representation. */
const conditional = (request: Request, etag: string, body: () => unknown) =>
  request.headers.get("if-none-match") === etag
    ? new Response(null, {
        status: 304,
        headers: { ...securityHeaders, ETag: etag },
      })
    : Response.json(body(), { headers: { ...securityHeaders, ETag: etag } });

const status = route("GET", "/api/status", ({ request, url }) =>
  AppState.use(({ queue, snapshot, epoch }) =>
    Effect.sync(() =>
      conditional(request, `"${epoch}-${queue.revision}-${url.search}"`, () => {
        const value = snapshot();
        const jobs =
          url.searchParams.get("compact") === "1"
            ? value.jobs.map(({ logs, ...job }) => job)
            : value.jobs;
        return { ...value, jobs };
      }),
    ),
  ),
);

const library = route("GET", "/api/library", ({ request, url }) =>
  Effect.gen(function* () {
    const { queue, snapshot, epoch } = yield* AppState;
    const query = yield* attempt(() => parseLibraryQuery(url.searchParams));
    return conditional(
      request,
      `"${epoch}-${queue.revision}-${url.searchParams.toString()}"`,
      () => ({
        ...libraryView(queue.jobs, query),
        settings: queue.settings,
        system: snapshot().system,
        revision: queue.revision,
      }),
    );
  }),
);

const events = route("GET", "/api/events", ({ request }) =>
  EventStreams.use((streams) => streams.open(request)),
);

const createJobs = route("POST", "/api/jobs", ({ request }) =>
  Effect.gen(function* () {
    const { queue, snapshot } = yield* AppState;
    if (!snapshot().system.ready)
      return yield* new ServiceUnavailable({
        message:
          "nixi needs yt-dlp, ffmpeg and ffprobe. Run pnpm run setup, then restart the service.",
      });
    const body = yield* readJsonObject(request);
    const { urls, options } = yield* decodeJobRequest(body, queue.settings);
    return json(yield* attempt(() => queue.add(urls, options)), 201);
  }),
);

const previewBusy = "Other previews are still loading. Try again in a moment.";
const cookiesBusy =
  "Other cookie checks or previews are still running. Try again in a moment.";

const info = route("POST", "/api/info", ({ request }) =>
  Effect.gen(function* () {
    const { queue } = yield* AppState;
    const limiter = yield* LookupLimiter;
    const media = yield* MediaLookup;
    yield* limiter.ensureAvailable(previewBusy);
    const body = yield* readJsonObject(request);
    const { url, options } = yield* decodeInfoRequest(body, queue.settings);
    return json(yield* limiter.run(media.inspect(url, options), previewBusy));
  }),
);

const cookieCheck = route("POST", "/api/cookies/check", ({ request }) =>
  Effect.gen(function* () {
    const { queue } = yield* AppState;
    const limiter = yield* LookupLimiter;
    const media = yield* MediaLookup;
    yield* limiter.ensureAvailable(cookiesBusy);
    const options = yield* decodeOptions(
      yield* readJsonObject(request),
      queue.settings,
    );
    const browser = options.cookiesBrowser;
    const result = yield* limiter
      .run(media.checkCookies(browser), cookiesBusy)
      .pipe(
        Effect.catchTag("LookupCancelled", () =>
          Effect.succeed({
            browser,
            ok: false,
            count: 0,
            message: "Cookie access check was cancelled.",
          }),
        ),
      );
    return json(result);
  }),
);

const cookiePermissions = route("POST", "/api/cookies/permissions", () =>
  Finder.use((finder) =>
    finder.open(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
    ),
  ).pipe(Effect.map(ok)),
);

const revealTool = route("POST", "/api/cookies/reveal-tool", () =>
  Effect.gen(function* () {
    const path = toolPaths.ytDlp;
    if (!path)
      return yield* new BadRequest({
        message: "The download tool is not installed.",
      });
    yield* Finder.use((finder) => finder.open(path, { reveal: true }));
    return ok();
  }),
);

const updateSettings = route("PUT", "/api/settings", ({ request }) =>
  Effect.gen(function* () {
    const { queue } = yield* AppState;
    const body = yield* readJsonObject(request);
    const value = yield* decodeSettings(body, queue.settings);
    yield* attempt(() => queue.updateSettings(value));
    return json(queue.settings);
  }),
);

const openFolder = route("POST", "/api/open-folder", () =>
  Effect.gen(function* () {
    const { queue } = yield* AppState;
    const directory = queue.settings.downloadDir;
    yield* attempt(() => mkdirSync(directory, { recursive: true }));
    yield* Finder.use((finder) => finder.open(directory));
    return ok();
  }),
);

const clearHistory = route("POST", "/api/history/clear", () =>
  AppState.use(({ queue }) => attempt(() => queue.clearHistory())).pipe(
    Effect.map(ok),
  ),
);

type JobInput = RouteInput & {
  readonly job: Job;
  readonly action: string | undefined;
  readonly index: string | undefined;
};

const fileGone = () =>
  new NotFound({ message: "This file was moved or is no longer available." });

const contentDisposition = (name: string) =>
  `attachment; filename="download.${
    name
      .split(".")
      .at(-1)
      ?.replace(/[^a-zA-Z0-9]/g, "") || "bin"
  }"; filename*=UTF-8''${encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16)}`)}`;

/**
 * `/api/jobs/:id[/action[/index]]`. The job is resolved before the method is
 * checked, so any method on an unknown job is a `404`; a known job with an
 * unsupported method/action falls through to the static/404 handlers.
 */
const jobs = mount(
  /^\/api\/jobs\/([a-f0-9-]+)(?:\/(cancel|retry|retry-zen|reveal|files)(?:\/(\d+))?)?$/,
  (match) =>
    AppState.use(({ queue }) =>
      Effect.try({
        try: () => queue.get(match[1]),
        catch: () => new NotFound({ message: "Download not found." }),
      }),
    ).pipe(Effect.map((job) => ({ job, action: match[2], index: match[3] }))),
  concat(
    when(
      "GET",
      (input: JobInput) => !input.action,
      ({ job }) => Effect.succeed(json(job)),
    ),
    when(
      "DELETE",
      (input: JobInput) => !input.action,
      ({ job }) =>
        AppState.use(({ queue }) => attempt(() => queue.remove(job.id))).pipe(
          Effect.map(ok),
        ),
    ),
    when(
      "POST",
      (input: JobInput) => input.action === "cancel",
      ({ job }) =>
        AppState.use(({ queue }) => attempt(() => queue.cancel(job.id))).pipe(
          Effect.map(json),
        ),
    ),
    when(
      "POST",
      (input: JobInput) =>
        input.action === "retry" || input.action === "retry-zen",
      ({ job, action }) =>
        AppState.use(({ queue }) =>
          attempt(() =>
            queue.retry(job.id, action === "retry-zen" ? "zen" : undefined),
          ),
        ).pipe(Effect.map(json)),
    ),
    when(
      "POST",
      (input: JobInput) => input.action === "reveal",
      ({ job, index }) =>
        Effect.gen(function* () {
          const { queue } = yield* AppState;
          const file = yield* attempt(() =>
            queue.file(job, Number(index || 0)),
          );
          yield* Finder.use((finder) =>
            finder.open(file.path, { reveal: true }),
          );
          return ok();
        }),
    ),
    when(
      "GET",
      (input: JobInput) =>
        input.action === "files" && input.index !== undefined,
      ({ job, index }) =>
        Effect.gen(function* () {
          const { queue } = yield* AppState;
          // One check-and-open: the descriptor is verified to be the file
          // inside the capture folder, so it is streamed rather than the path.
          const opened = yield* Effect.try({
            try: () => queue.openFile(job, Number(index)),
            catch: fileGone,
          });
          return new Response(
            Readable.toWeb(
              createReadStream(opened.path, { fd: opened.fd, autoClose: true }),
            ) as ReadableStream,
            {
              headers: {
                ...securityHeaders,
                "Content-Disposition": contentDisposition(opened.name),
              },
            },
          );
        }),
    ),
  ),
);

const staticFiles = optional(["GET", "HEAD"], (input) =>
  StaticAssets.use((assets) => assets.serve(input)),
);

/**
 * Every API route, in match order, followed by the exported web panel and a
 * JSON `404`. The resulting program's error channel is the union of typed
 * route failures; `errorResponse` maps it to statuses in one place.
 */
export const routes = orElse(
  concat(
    status,
    library,
    events,
    createJobs,
    info,
    cookieCheck,
    cookiePermissions,
    revealTool,
    updateSettings,
    openFolder,
    clearHistory,
    jobs,
    staticFiles,
  ),
  () => Effect.fail(new NotFound({ message: "Not found." })),
);

export type RoutesError = Effect.Error<ReturnType<typeof routes>>;
export type RoutesContext = Effect.Services<ReturnType<typeof routes>>;
