import { Console, Effect, Schedule, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { Concurrency, DownloadDir } from "../effect/validation";
import { isActive } from "../lib/library";
import { parseUrls, videoUrl } from "../lib/links";
import { browsers, formats, qualities } from "../types";
import * as client from "./client";

const print = (value: unknown) => Console.log(JSON.stringify(value));
const output = (request: Effect.Effect<unknown, client.CliError>) =>
  Effect.flatMap(request, print);

// Undefined keys disappear during JSON encoding. False explicitly overrides a saved true.
const optional = Flag.withDefault(undefined);
const options = {
  format: Flag.Literals("format", formats).pipe(
    Flag.withDescription("Video container or audio format"),
    optional,
  ),
  quality: Flag.Literals("quality", qualities).pipe(
    Flag.withDescription("Maximum video height or best available"),
    optional,
  ),
  playlist: Flag.Boolean("playlist").pipe(
    Flag.withDescription(
      "Include the playlist; --no-playlist for a single video",
    ),
    optional,
  ),
  subtitles: Flag.Boolean("subtitles").pipe(
    Flag.withDescription(
      "Include English subtitles; --no-subtitles to disable",
    ),
    optional,
  ),
  cookiesBrowser: Flag.Literals("cookies-browser", browsers).pipe(
    Flag.withDescription(
      "Browser name for local access, or none to stay signed out",
    ),
    optional,
  ),
};
const id = Argument.String("id").pipe(Argument.withSchema(client.JobId));
const status = Command.make("status", {}, () => output(client.status())).pipe(
  Command.withDescription("Check service readiness, queue size and progress"),
);
const list = Command.make(
  "list",
  {
    filter: Flag.Literals("filter", [
      "all",
      "active",
      "completed",
      "failed",
    ]).pipe(
      Flag.withDescription("Failed includes cancelled jobs"),
      Flag.withDefault("all"),
    ),
    search: Flag.String("search").pipe(
      Flag.withDescription("Match title, site or URL"),
      Flag.withDefault(""),
    ),
    limit: Flag.Int("limit").pipe(
      Flag.withSchema(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 })),
      ),
      Flag.withDescription("Results per page (1–100, default 20)"),
      Flag.withDefault(20),
    ),
    offset: Flag.Int("offset").pipe(
      Flag.withSchema(Schema.Natural),
      Flag.withDescription("Number of results to skip"),
      Flag.withDefault(0),
    ),
  },
  (query) => output(client.list(query)),
).pipe(Command.withDescription("Search the queue and capture history"));
const preview = Command.make(
  "preview",
  {
    url: Argument.String("url").pipe(
      Argument.mapTryCatch(videoUrl, () => "Expected an HTTP(S) video link"),
    ),
    options,
  },
  ({ url, options }) => output(client.preview(url, options)),
).pipe(
  Command.withDescription("Read metadata for one link without queuing it"),
);
const capture = Command.make(
  "capture",
  {
    urls: Argument.String("url").pipe(
      Argument.atLeast(1),
      Argument.mapTryCatch(
        parseUrls,
        () => "Expected 1–100 HTTP(S) video links",
      ),
    ),
    options,
  },
  ({ urls, options }) => output(client.capture(urls, options)),
).pipe(
  Command.withDescription(
    "Queue 1–100 links with saved defaults and return job IDs and skipped count",
  ),
  Command.withExamples([
    {
      command:
        "nixi capture 'https://example.com/video' --format mp3 --no-playlist",
      description:
        "Queue a single audio capture; use wait with the returned ID",
    },
  ]),
);

const wait = Command.make(
  "wait",
  {
    id,
    timeout: Flag.Int("timeout").pipe(
      Flag.withSchema(
        Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 86400 })),
      ),
      Flag.withDescription(
        "Seconds to wait (1–86400, default 300); never cancels the job",
      ),
      Flag.withDefault(300),
    ),
  },
  Effect.fnUntraced(function* ({ id, timeout }) {
    const result = yield* client.job(id).pipe(
      Effect.repeat({ while: isActive, schedule: Schedule.spaced("1 second") }),
      Effect.timeoutOrElse({
        duration: timeout * 1000,
        orElse: () =>
          new client.CliError({
            code: 1,
            message: `Timed out waiting for ${id}. Check nixi job ${id}; the job was not cancelled.`,
          }),
      }),
    );
    yield* print(result);
    if (result.status !== "completed")
      return yield* new client.CliError({
        code: 1,
        message: `Job ${id} ${result.status}.`,
      });
  }),
).pipe(
  Command.withDescription(
    "Wait for one job and return saved paths; exits 1 on failure, cancellation or timeout",
  ),
);

const set = Command.make(
  "set",
  {
    ...options,
    downloadDir: Flag.String("download-dir").pipe(
      Flag.withDescription("Absolute download folder or ~/path"),
      Flag.withSchema(DownloadDir),
      optional,
    ),
    concurrency: Flag.Int("concurrency").pipe(
      Flag.withDescription("Number of parallel downloads (1–4)"),
      Flag.withSchema(Concurrency),
      optional,
    ),
  },
  (patch) =>
    Object.values(patch).some((value) => value !== undefined)
      ? output(client.setDefaults(patch))
      : Effect.fail(
          new client.CliError({
            code: 2,
            message:
              "Provide at least one setting. See nixi defaults set --help.",
          }),
        ),
).pipe(
  Command.withDescription(
    "Save only the specified preferences for all Nixi clients",
  ),
);

const defaults = Command.make("defaults", {}, () =>
  output(client.defaults()),
).pipe(
  Command.withDescription(
    "Run nixi defaults to read shared preferences, or nixi defaults set to change them",
  ),
  Command.withSubcommands([set]),
);

export const cli = Command.make("nixi").pipe(
  Command.withDescription(
    "Control the local Nixi service (NIXI_PORT, default 43174). Results are compact JSON; diagnostics go to stderr.",
  ),
  Command.withSubcommands([
    status,
    list,
    preview,
    capture,
    Command.make("job", { id }, ({ id }) => output(client.job(id))).pipe(
      Command.withDescription(
        "Read one job's status, progress and saved paths",
      ),
    ),
    wait,
    Command.make("retry", { id }, ({ id }) =>
      output(client.job(id, "retry")),
    ).pipe(Command.withDescription("Requeue a failed or cancelled job")),
    Command.make("cancel", { id }, ({ id }) =>
      output(client.job(id, "cancel")),
    ).pipe(Command.withDescription("Cancel an active or queued job")),
    defaults,
  ]),
);
