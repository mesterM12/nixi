import { Effect, Schema, SchemaGetter } from "effect";
import {
  DownloadFile,
  JobStatus,
  PersistedJob,
  PersistedSettings,
} from "../effect/validation";
import { environmentValue } from "../lib/identity";
import type { LibraryQuery } from "../lib/library";
import type { Options, Settings } from "../types";

export class CliError extends Schema.TaggedError<CliError>()("CliError", {
  message: Schema.String,
  code: Schema.Literals([1, 2]),
}) {}

const failure = (message: string) => new CliError({ message, code: 1 });
const invalidReply = () =>
  failure(
    "Invalid response from nixi. Check NIXI_PORT and the service version.",
  );

function httpError(status: number, path: string) {
  const hints: Record<number, string> = {
    400: "Check the command options and current state in the nixi panel.",
    404: "Check the job ID with nixi list and verify NIXI_PORT.",
    429: "Wait for other previews to finish.",
    503: "Check nixi status and the local yt-dlp and ffmpeg installation.",
  };
  const hint =
    status === 400 && path === "/info"
      ? "Check the link and browser access in the nixi panel."
      : (hints[status] ?? "Check the nixi service and NIXI_PORT.");
  return failure(`HTTP ${status}. ${hint}`);
}

const request = Effect.fnUntraced(function* <A>(
  path: string,
  schema: Schema.ConstraintDecoder<A>,
  method: "GET" | "POST" | "PUT" = "GET",
  body?: object,
): Effect.fn.Return<A, CliError> {
  const value = environmentValue("PORT") || "43174";
  const port = Number(value);
  if (!/^\d+$/.test(value) || port < 1 || port > 65535)
    return yield* new CliError({
      message: "NIXI_PORT must be an integer from 1 to 65535.",
      code: 2,
    });
  const origin = new URL(`http://127.0.0.1:${port}`).origin;
  const text = yield* Effect.tryPromise({
    try: async (signal) => {
      const response = await fetch(`${origin}/api${path}`, {
        method,
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal,
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw httpError(response.status, path);
      }
      return response.text();
    },
    catch: (error) =>
      error instanceof CliError
        ? error
        : failure(
            `Cannot reach nixi at ${origin}. Start the service or check NIXI_PORT.`,
          ),
  }).pipe(
    Effect.timeoutOrElse({
      duration: path === "/info" ? "95 seconds" : "12 seconds",
      orElse: () =>
        failure(
          "Request timed out. Check nixi list before retrying a capture.",
        ),
    }),
  );
  const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(schema));
  return yield* decode(text).pipe(Effect.mapError(invalidReply));
});

// Extractors sometimes use a link as the display title.
const Metadata = Schema.String.pipe(
  Schema.decode({
    decode: SchemaGetter.transform((text) =>
      text.replace(/https?:\/\/\S+/gi, "[url]"),
    ),
    encode: SchemaGetter.passthrough(),
  }),
);
export const JobId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]+$/));
const Summary = Schema.Struct({
  id: JobId,
  status: JobStatus,
  progress: PersistedJob.fields.progress,
  title: Metadata,
  site: Metadata,
});
const Detail = Schema.Struct({
  ...Summary.fields,
  error: Schema.optional(PersistedJob.fields.error),
  files: Schema.Array(Schema.Struct({ path: DownloadFile.fields.path })),
});
const System = Schema.Struct({
  ready: Schema.Boolean,
  active: Schema.Natural,
  queued: Schema.Natural,
  progress: PersistedJob.fields.progress,
});
const Preview = Schema.Struct({
  title: Metadata,
  uploader: Schema.NullOr(Metadata),
  site: Metadata,
  duration: Schema.NullOr(Schema.Finite),
  heights: Schema.Array(Schema.Finite),
  entries: Schema.NullOr(Schema.Natural),
});

export const status = () =>
  request("/library?limit=1", Schema.Struct({ system: System })).pipe(
    Effect.map(({ system }) => system),
  );

export function list({ filter, search, limit, offset }: LibraryQuery) {
  const params = new URLSearchParams({
    filter,
    search,
    limit: String(limit),
    offset: String(offset),
  });
  return request(
    `/library?${params}`,
    Schema.Struct({ jobs: Schema.Array(Summary), total: Schema.Natural }),
  );
}

export const preview = (url: string, options: Partial<Options>) =>
  request("/info", Preview, "POST", { url, ...options });

export const capture = (urls: readonly string[], options: Partial<Options>) =>
  request(
    "/jobs",
    Schema.Struct({ jobs: Schema.Array(Summary), skipped: Schema.Natural }),
    "POST",
    { urls, ...options },
  );

// Tool errors can contain private links and logs. Emit only fixed hints.
function errorCategory(error?: string | null) {
  const message = error?.replace(/https?:\/\/\S+/gi, "") ?? "";
  if (
    /\b(sign[ -]?in|log[ -]?in|private video|cookie store|cookies)\b/i.test(
      message,
    )
  )
    return "access";
  if (
    /\b(video (?:is )?(?:unavailable|not found)|has been removed|HTTP Error 404)\b/i.test(
      message,
    )
  )
    return "unavailable";
  return "unknown";
}

export const job = Effect.fnUntraced(function* (
  id: string,
  action?: "retry" | "cancel",
) {
  const { files, error, ...summary } = yield* request(
    `/jobs/${id}${action ? `/${action}` : ""}`,
    Detail,
    action ? "POST" : "GET",
  );
  if (summary.id !== id) return yield* invalidReply();
  return {
    ...summary,
    paths: files.map(({ path }) => path),
    ...(summary.status === "failed" && { errorCategory: errorCategory(error) }),
  };
});

export const defaults = () =>
  request(
    "/library?limit=1",
    Schema.Struct({ settings: PersistedSettings }),
  ).pipe(Effect.map(({ settings }) => settings));

export const setDefaults = (settings: Partial<Settings>) =>
  request("/settings", PersistedSettings, "PUT", settings);
