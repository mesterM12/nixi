import { Context, Effect, Schedule, Schema } from "effect";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { toolPaths, subprocessEnv } from "./config";
import { cookieBrowserSpec, cookieError } from "./browser-cookies";
import { optionsForUrl } from "./lib/youtube";
import type { Browser, CookieAccess, Options, VideoInfo } from "./types";
import {
  ProcessRunner,
  ProcessRunnerLive,
  ToolExecutionError,
  ToolSpawnError,
  isRetryableToolError,
  withProcess,
  type RunningProcess,
} from "./effect/services";

export type { RunningProcess } from "./effect/services";

export const META = "NIXI_META:";

// nixi owns preview retries; yt-dlp gets one attempt per Effect retry. The
// outer timeout is the total preview budget, not a per-attempt budget.
const PREVIEW_ATTEMPT_TIMEOUT = "30 seconds";
const PREVIEW_TOTAL_TIMEOUT = "90 seconds";

/** Retry policy for preview lookups. Kept in the Effect environment so tests
 * can use a finite, non-jittered schedule with TestClock. */
export const PreviewRetryPolicy = Context.Reference<
  Schedule.Schedule<unknown, Error | ToolExecutionError>
>("nixi/engine/PreviewRetryPolicy", {
  defaultValue: () =>
    Schedule.exponential("250 millis").pipe(
      Schedule.jittered,
      Schedule.upTo({ times: 2 }),
    ),
});

export const PROGRESS = "NIXI_PROGRESS:";
export const FILE = "NIXI_FILE:";

/**
 * yt-dlp's own retry budget per invocation. Previews are retried by an Effect
 * policy (`inspectVideoEffect`), so yt-dlp must not retry them as well or the
 * two budgets multiply. Downloads have no outer retry (a failed download is
 * retried by the user), so they keep yt-dlp's network and extractor retries.
 */
export const lookupRetryArgs = [
  "--retries",
  "0",
  "--extractor-retries",
  "0",
] as const;
export const downloadRetryArgs = [
  "--retries",
  "3",
  "--extractor-retries",
  "2",
] as const;

export function commonArgs(
  options: Options,
  retries: readonly string[] = lookupRetryArgs,
): string[] {
  const args = [
    "--ignore-config",
    "--no-color",
    "--encoding",
    "utf-8",
    "--socket-timeout",
    "30",
    ...retries,
  ];
  if (toolPaths.ffmpeg) args.push("--ffmpeg-location", toolPaths.ffmpeg);
  if (toolPaths.runtime)
    args.push("--js-runtimes", `node:${toolPaths.runtime}`);
  const browser = cookieBrowserSpec(options.cookiesBrowser);
  if (browser) args.push("--cookies-from-browser", browser);
  return args;
}
export function downloadArgs(
  url: string,
  options: Options,
  directory: string,
): string[] {
  const args = [
    ...commonArgs(optionsForUrl(url, options), downloadRetryArgs),
    options.playlist ? "--yes-playlist" : "--no-playlist",
    "--newline",
    "--progress",
    "--progress-delta",
    "0.5",
    "--no-simulate",
    "--no-overwrites",
    "--trim-filenames",
    "180",
    "--paths",
    directory,
    "--output",
    "%(title).140B [%(id).40B].%(ext)s",
    "--print",
    `before_dl:${META}%(title)j\t%(extractor_key)j\t%(thumbnail)j`,
    "--print",
    `after_move:${FILE}%(filepath)j`,
    "--progress-template",
    `download:${PROGRESS}%(progress)j`,
  ];
  if (options.format === "video" || options.format === "original") {
    const limit =
      options.quality === "best" ? "" : `[height<=?${options.quality}]`;
    if (options.format === "video") {
      args.push(
        "--format",
        `bv${limit}[vcodec^=avc1]+ba[acodec^=mp4a]/b${limit}[vcodec^=avc1][acodec^=mp4a]/bv*${limit}+ba/b${limit}${limit ? "/bv*+ba/b" : ""}`,
        "--merge-output-format",
        "mp4",
        "--remux-video",
        "mp4",
      );
    } else
      args.push(
        "--format",
        `bv*${limit}+ba/b${limit}${limit ? "/bv*+ba/b" : ""}`,
      );
  } else
    args.push(
      "--format",
      "ba/b",
      "--extract-audio",
      "--audio-format",
      options.format,
      "--audio-quality",
      "0",
    );
  if (options.subtitles)
    args.push(
      "--write-subs",
      "--write-auto-subs",
      "--sub-langs",
      "en.*,en",
      "--sub-format",
      "srt/best",
      "--convert-subs",
      "srt",
    );
  args.push("--", url);
  return args;
}
export function runYtDlp(
  args: string[],
  onLine: (line: string) => void,
  timeout?: number,
): RunningProcess {
  if (!toolPaths.ytDlp)
    throw new Error(
      "yt-dlp is missing. Run pnpm run setup in the nixi folder, then restart nixi.",
    );
  return runTool(toolPaths.ytDlp, args, onLine, timeout);
}

// Downloads, probing and encoding share process-group cancellation and draining.
export function runTool(
  executable: string,
  args: string[],
  onLine: (line: string) => void,
  timeout?: number,
): RunningProcess {
  const child: ChildProcess = spawn(executable, args, {
    env: subprocessEnv(),
    detached: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  let killed = false;
  let closed = false;
  let hardKill: ReturnType<typeof setTimeout> | undefined;
  let outputFailed = false;
  let settle!: () => void;
  const settled = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const cancel = () => {
    if (killed || closed) return;
    killed = true;
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, signal);
      } catch {
        /* Already stopped. */
      }
    };
    kill("SIGTERM");
    hardKill = setTimeout(() => kill("SIGKILL"), 3000);
    hardKill.unref();
  };
  const done = new Promise<{ code: number; stderr: string }>(
    (resolve, reject) => {
      const timer = timeout ? setTimeout(cancel, timeout) : undefined;
      const cleanup = () => {
        clearTimeout(timer);
        clearTimeout(hardKill);
        // The parent may close before ffmpeg; finish terminating its process group.
        if (killed && child.pid) {
          try {
            process.kill(-child.pid, "SIGKILL");
          } catch {
            /* Already stopped. */
          }
        }
      };
      for (const [stream, isError] of [
        [child.stdout!, false],
        [child.stderr!, true],
      ] as const) {
        let buffer = "";
        stream.setEncoding("utf8");
        stream.on("data", (chunk: string) => {
          if (isError) stderr = (stderr + chunk).slice(-24_000);
          buffer += chunk;
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || "";
          try {
            for (const line of lines) onLine(line);
          } catch (error) {
            outputFailed = true;
            cancel();
            reject(error);
            return;
          }
          if (buffer.length > 8_000_000) {
            cancel();
            reject(new Error("The video response was too large."));
          }
        });
        stream.on("end", () => {
          if (!buffer || outputFailed) return;
          try {
            onLine(buffer);
          } catch (error) {
            outputFailed = true;
            cancel();
            reject(error);
          }
        });
      }
      child.once("error", (error) => {
        cleanup();
        // A spawn failure means there is no child to wait for. Any other
        // error (for example a failed kill) leaves a live child: `settled`
        // waits for its "close" instead.
        if (child.pid === undefined) settle();
        reject(error);
      });
      child.once("close", (code) => {
        closed = true;
        cleanup();
        settle();
        resolve({
          code: code ?? 1,
          stderr:
            killed && timeout
              ? "The video lookup timed out. Try again."
              : stderr,
        });
      });
    },
  );
  // `done` is always observed by its owner, except when an interruption lands
  // right after spawning (the owner then only awaits `settled`). Never let
  // that turn a spawn failure into an unhandled rejection.
  done.catch(() => {});
  return { done, settled, cancel };
}
export function explainError(stderr: string, browser?: Browser): string {
  const cookies = cookieError(stderr, browser);
  if (cookies) return cookies;
  const lines = stderr
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const line =
    [...lines].reverse().find((l) => l.startsWith("ERROR:")) ||
    lines.at(-1) ||
    "yt-dlp could not complete this download.";
  let message = line.replace(/^ERROR:\s*/, "");
  if (
    /sign in|log[ -]?in|private|cookies|age.restrict|guest token|429/i.test(
      message,
    )
  )
    message +=
      " Try choosing your signed-in browser under Cookies, then retry.";
  return message.slice(0, 2000);
}
/** The subset of yt-dlp's `--dump-single-json` response used by previews.
 * Unknown fields are intentionally ignored, but fields we read are checked so
 * an extractor response cannot silently become a malformed `VideoInfo`. */
const PreviewFormat = Schema.Struct({
  height: Schema.optional(Schema.NullOr(Schema.Number)),
});
const PreviewEntry = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
  uploader: Schema.optional(Schema.NullOr(Schema.String)),
  extractor_key: Schema.optional(Schema.NullOr(Schema.String)),
  extractor: Schema.optional(Schema.NullOr(Schema.String)),
  thumbnail: Schema.optional(Schema.NullOr(Schema.String)),
  duration: Schema.optional(Schema.NullOr(Schema.Number)),
  formats: Schema.optional(Schema.NullOr(Schema.Array(PreviewFormat))),
});
export const PreviewMetadata = Schema.Struct({
  title: Schema.optional(Schema.NullOr(Schema.String)),
  uploader: Schema.optional(Schema.NullOr(Schema.String)),
  extractor_key: Schema.optional(Schema.NullOr(Schema.String)),
  extractor: Schema.optional(Schema.NullOr(Schema.String)),
  thumbnail: Schema.optional(Schema.NullOr(Schema.String)),
  duration: Schema.optional(Schema.NullOr(Schema.Number)),
  formats: Schema.optional(Schema.NullOr(Schema.Array(PreviewFormat))),
  entries: Schema.optional(
    Schema.NullOr(Schema.Array(Schema.NullOr(PreviewEntry))),
  ),
  playlist_count: Schema.optional(Schema.NullOr(Schema.Number)),
  n_entries: Schema.optional(Schema.NullOr(Schema.Number)),
});
export const PreviewMetadataJson = Schema.fromJsonString(PreviewMetadata);
type PreviewMetadataValue = Schema.Schema.Type<typeof PreviewMetadata>;
type PreviewEntryValue = Schema.Schema.Type<typeof PreviewEntry>;

const previewInfo = (info: PreviewMetadataValue): VideoInfo => {
  // -J may return a multi-video post even when --no-playlist was requested.
  const entry: PreviewEntryValue =
    info.entries?.find((item): item is PreviewEntryValue => Boolean(item)) ||
    info;
  return {
    title: info.title || entry.title || "Untitled video",
    uploader: info.uploader || entry.uploader || null,
    site:
      info.extractor_key || info.extractor || entry.extractor_key || "Video",
    thumbnail: entry.thumbnail || null,
    duration: entry.duration || null,
    heights: [
      ...new Set<number>(
        (entry.formats || [])
          .map((f) => f.height)
          .filter((h): h is number => typeof h === "number" && h > 0),
      ),
    ].sort((a, b) => b - a),
    entries: Array.isArray(info.entries)
      ? info.playlist_count || info.n_entries || info.entries.length
      : null,
  };
};

/** The preview document: `--dump-single-json` prints one JSON object per
 * line, so the first line that starts with `{` is the response. Shared by
 * the synchronous and Effect decoders so both read the same line. */
const previewLine = (lines: ReadonlyArray<string>) =>
  lines.find((value) => value.startsWith("{"));
/** Synchronous compatibility helper. Preview processes use the Effect decoder
 * below so malformed external data becomes a typed tool failure. */
export function parseInfo(output: string): VideoInfo {
  const line = previewLine(output.trim().split("\n"));
  if (!line) throw new Error("No video information was returned.");
  return previewInfo(Schema.decodeUnknownSync(PreviewMetadataJson)(line));
}
/**
 * Effect-native preview program. It requires ProcessRunner so tests can supply
 * a deterministic implementation without mocking Node's child-process module.
 */
const inspectVideoProgram = Effect.fn("inspectVideo")(function* (
  url: string,
  options: Options,
): Effect.fn.Return<VideoInfo, Error | ToolExecutionError, ProcessRunner> {
  const lines: string[] = [];
  if (!toolPaths.ytDlp)
    return yield* new ToolSpawnError({
      executable: "yt-dlp",
      message:
        "yt-dlp is missing. Run pnpm run setup in the nixi folder, then restart nixi.",
      retryable: false,
    });
  const ytDlp = toolPaths.ytDlp;
  // Spawning happens inside the bracket's acquire step, so an interruption
  // (timeout, disconnect, shutdown) cannot orphan the child.
  return yield* withProcess(
    ProcessRunner.use((runner) =>
      runner.run(
        ytDlp,
        [
          ...commonArgs(optionsForUrl(url, options)),
          "--no-playlist",
          "--skip-download",
          "--playlist-end",
          "1",
          "--dump-single-json",
          "--",
          url,
        ],
        (line) => {
          if (line.startsWith("{")) lines.push(line);
        },
      ),
    ),
    (process) =>
      Effect.tryPromise({
        try: () => process.done,
        catch: (error) =>
          error instanceof Error ? error : new Error(String(error)),
      }).pipe(
        Effect.timeoutOrElse({
          duration: PREVIEW_ATTEMPT_TIMEOUT,
          orElse: () =>
            Effect.fail(
              new ToolExecutionError({
                message: "The video lookup timed out. Try again.",
                retryable: true,
              }),
            ),
        }),
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.gen(function* () {
                const line = previewLine(lines);
                if (!line)
                  return yield* new ToolExecutionError({
                    message: "No video information was returned.",
                    retryable: false,
                  });
                const metadata = yield* Schema.decodeUnknownEffect(
                  PreviewMetadataJson,
                )(line).pipe(
                  Effect.mapError(
                    () =>
                      new ToolExecutionError({
                        message: "yt-dlp returned invalid video information.",
                        retryable: false,
                      }),
                  ),
                );
                return previewInfo(metadata);
              })
            : Effect.fail(
                new ToolExecutionError({
                  message: explainError(result.stderr, options.cookiesBrowser),
                  retryable:
                    /timed out|timeout|temporar|503|network|video response was too large/i.test(
                      explainError(result.stderr, options.cookiesBrowser),
                    ) && !/429|too many requests/i.test(result.stderr),
                }),
              ),
        ),
      ),
  );
}, Effect.withSpan("nixi.preview"));

export const inspectVideoEffect = (url: string, options: Options) =>
  Effect.flatMap(PreviewRetryPolicy, (schedule) =>
    inspectVideoProgram(url, options).pipe(
      Effect.retry({ schedule, while: isRetryableToolError }),
    ),
  ).pipe(
    Effect.timeoutOrElse({
      duration: PREVIEW_TOTAL_TIMEOUT,
      orElse: () =>
        Effect.fail(
          new ToolExecutionError({
            message: "The video lookup timed out. Try again.",
            retryable: false,
          }),
        ),
    }),
  );

/** Promise boundary used by Hono and the legacy callers. The Effect program
 * remains separately exported for composition and layer-based tests. */
export async function inspectVideo(
  url: string,
  options: Options,
  signal?: AbortSignal,
): Promise<VideoInfo> {
  const program = inspectVideoEffect(url, options).pipe(
    Effect.provide(ProcessRunnerLive(runTool)),
  );
  return Effect.runPromise(program, { signal });
}

// Simulated metadata forces yt-dlp's real cookie reader without a network
// request or exporting cookie contents. Only this non-secret metadata hits disk.
export const checkCookieAccessEffect = Effect.fn("checkCookieAccess")(
  function* (
    browser: Browser,
  ): Effect.fn.Return<CookieAccess, Error, ProcessRunner> {
    if (browser === "none")
      return {
        browser,
        ok: true,
        count: 0,
        message: "Browser cookies are turned off.",
      };

    const ytDlp = toolPaths.ytDlp;
    if (!ytDlp)
      return yield* new ToolSpawnError({
        executable: "yt-dlp",
        message:
          "yt-dlp is missing. Run pnpm run setup in the nixi folder, then restart nixi.",
        retryable: false,
      });
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => mkdtemp(join(tmpdir(), "nixi-cookie-check-")),
        catch: (error) =>
          error instanceof Error ? error : new Error(String(error)),
      }),
      (dir) =>
        Effect.gen(function* () {
          const path = join(dir, "check.json");
          yield* Effect.tryPromise({
            try: () =>
              writeFile(
                path,
                JSON.stringify({
                  id: "nixi-cookie-check",
                  title: "Cookie access check",
                  url: "https://example.invalid/nixi-cookie-check.mp4",
                  webpage_url: "https://example.invalid/nixi-cookie-check.mp4",
                  ext: "mp4",
                  extractor: "generic",
                }),
                { mode: 0o600 },
              ),
            catch: (error) =>
              error instanceof Error ? error : new Error(String(error)),
          });
          let count = 0;
          const args = yield* Effect.try({
            try: () => [
              ...commonArgs({
                cookiesBrowser: browser === "zen-youtube" ? "zen" : browser,
                format: "video",
                quality: "best",
                playlist: false,
                subtitles: false,
              }),
              "--simulate",
              "--skip-download",
              "--load-info-json",
              path,
            ],
            catch: (error) =>
              error instanceof Error ? error : new Error(String(error)),
          });
          const result = yield* withProcess(
            ProcessRunner.use((runner) =>
              runner.run(
                ytDlp,
                args,
                (line) => {
                  const match = /Extracted (\d+) cookies/.exec(line);
                  if (match) count = Number(match[1]);
                },
                10000,
              ),
            ),
            (process) =>
              Effect.tryPromise({
                try: () => process.done,
                catch: (error) =>
                  error instanceof Error ? error : new Error(String(error)),
              }),
          );
          if (result.code !== 0)
            return {
              browser,
              ok: false,
              count: 0,
              message: explainError(result.stderr, browser),
              permissionRequired:
                /Operation not permitted|Permission denied|EACCES|EPERM/i.test(
                  result.stderr,
                ),
              toolPath: toolPaths.ytDlp || undefined,
              runtimePath: process.execPath,
            };
          return {
            browser,
            ok: count > 0,
            count,
            message:
              count > 0
                ? `Cookie access works. ${count} cookies loaded. A site's sign-in may still need refreshing in your browser.`
                : "The cookie store is readable but empty. Open your browser, sign in to the video site, then check again.",
          };
        }),
      (directory) =>
        Effect.tryPromise({
          try: () => rm(directory, { recursive: true, force: true }),
          catch: (error) =>
            error instanceof Error ? error : new Error(String(error)),
        }),
    );
  },
);

export async function checkCookieAccess(
  browser: Browser,
  signal?: AbortSignal,
): Promise<CookieAccess> {
  const program = checkCookieAccessEffect(browser).pipe(
    Effect.provide(ProcessRunnerLive(runTool)),
    Effect.catch((error) =>
      Effect.succeed({
        browser,
        ok: false,
        count: 0,
        message:
          error instanceof Error
            ? error.message
            : "Could not check browser cookies.",
      }),
    ),
  );
  return Effect.runPromise(program, { signal }).catch((error) => {
    if (signal?.aborted)
      return {
        browser,
        ok: false,
        count: 0,
        message: "Cookie access check was cancelled.",
      };
    throw error;
  });
}
