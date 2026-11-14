import { rename, rm } from "node:fs/promises";
import { dirname, join, extname, basename } from "node:path";
import {
  Cause,
  Context,
  Duration,
  Effect,
  Exit,
  Layer,
  Schedule,
  Schema,
} from "effect";
import type { Quality } from "./types";
import { toolPaths } from "./config";
import { runTool, type RunningProcess } from "./engine";
import {
  ProcessRunner,
  ProcessRunnerLive,
  runProcessEffect,
  type ToolExecutionError,
  type ToolSpawnError,
} from "./effect/services";

// ---------------------------------------------------------------------------
// Domain model
// ---------------------------------------------------------------------------

const MediaStreamSchema = Schema.Struct({
  codec_type: Schema.String,
  codec_name: Schema.optional(Schema.String),
  pix_fmt: Schema.optional(Schema.String),
  profile: Schema.optional(Schema.String),
  height: Schema.optional(Schema.Number),
});

export type MediaStream = {
  codec_type: string;
  codec_name?: string;
  pix_fmt?: string;
  profile?: string;
  height?: number;
};

/** ffprobe `-show_streams -of json` output. Extra stream fields are ignored. */
const ProbeOutput = Schema.fromJsonString(
  Schema.Struct({ streams: Schema.Array(MediaStreamSchema) }),
);
const decodeProbeOutput = Schema.decodeUnknownEffect(ProbeOutput);

export type CompatibilityPlan = {
  readonly video: boolean;
  readonly audio: boolean;
};

export type ConversionResult = {
  code: number;
  stderr: string;
  filePath: string;
};

export type NormalizeOptions = {
  destination?: string;
  skipCompatibleMp4?: boolean;
  quality?: Quality;
};

const NO_VIDEO = "The downloaded file has no video stream.";
const TOOLS_MISSING =
  "MP4 compatibility requires ffmpeg and ffprobe. Run pnpm run setup, then restart nixi.";
const CANCELLED = "MP4 conversion cancelled.";
const PROBE_TIMEOUT = 30_000;

// ---------------------------------------------------------------------------
// Typed errors
// ---------------------------------------------------------------------------

export class MediaToolsMissingError extends Schema.TaggedError<MediaToolsMissingError>()(
  "MediaToolsMissingError",
  { message: Schema.String },
) {}

/** ffprobe could not read a file. Only `retryable` failures are retried. */
export class MediaProbeError extends Schema.TaggedError<MediaProbeError>()(
  "MediaProbeError",
  { path: Schema.String, message: Schema.String, retryable: Schema.Boolean },
) {}

export class MediaNoVideoStreamError extends Schema.TaggedError<MediaNoVideoStreamError>()(
  "MediaNoVideoStreamError",
  { path: Schema.String, message: Schema.String },
) {}

/** ffmpeg failed. Conversion writes output, so it is never retried. */
export class MediaConversionError extends Schema.TaggedError<MediaConversionError>()(
  "MediaConversionError",
  { path: Schema.String, message: Schema.String },
) {}

export class MediaVerificationError extends Schema.TaggedError<MediaVerificationError>()(
  "MediaVerificationError",
  { path: Schema.String, message: Schema.String },
) {}

export class MediaFileError extends Schema.TaggedError<MediaFileError>()(
  "MediaFileError",
  {
    operation: Schema.Literals(["rename", "remove"]),
    path: Schema.String,
    message: Schema.String,
  },
) {}

/** Surfaced by the Promise boundary when a conversion is interrupted. */
export class MediaCancelledError extends Schema.TaggedError<MediaCancelledError>()(
  "MediaCancelledError",
  { message: Schema.String },
) {}

export type MediaError =
  | MediaToolsMissingError
  | MediaProbeError
  | MediaNoVideoStreamError
  | MediaConversionError
  | MediaVerificationError
  | MediaFileError;

// ---------------------------------------------------------------------------
// Injected dependencies
// ---------------------------------------------------------------------------

/** Locations of the media tools. Missing tools are reported, never retried. */
export class MediaTools extends Context.Service<
  MediaTools,
  { readonly ffmpeg: string | null; readonly ffprobe: string | null }
>()("nixi/media/MediaTools") {
  static readonly layer = Layer.sync(MediaTools, () =>
    MediaTools.of({ ffmpeg: toolPaths.ffmpeg, ffprobe: toolPaths.ffprobe }),
  );
}

/** The file operations the conversion pipeline performs. */
export class MediaFiles extends Context.Service<
  MediaFiles,
  {
    readonly temporaryPath: (directory: string) => Effect.Effect<string>;
    readonly rename: (
      from: string,
      to: string,
    ) => Effect.Effect<void, MediaFileError>;
    readonly remove: (path: string) => Effect.Effect<void, MediaFileError>;
  }
>()("nixi/media/MediaFiles") {
  static readonly layer = Layer.succeed(
    MediaFiles,
    MediaFiles.of({
      // Hidden, unique, and in the destination directory so rename is atomic.
      temporaryPath: (directory) =>
        Effect.sync(() => join(directory, `.nixi-${crypto.randomUUID()}.mp4`)),
      rename: (from, to) =>
        Effect.tryPromise({
          try: () => rename(from, to),
          catch: (cause) =>
            new MediaFileError({
              operation: "rename",
              path: to,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }),
      remove: (path) =>
        Effect.tryPromise({
          try: () => rm(path, { force: true }),
          catch: (cause) =>
            new MediaFileError({
              operation: "remove",
              path,
              message: cause instanceof Error ? cause.message : String(cause),
            }),
        }),
    }),
  );
}

/**
 * Retry timing for ffprobe. Probing is read-only, so it is the only media
 * operation retried, and only for failures classified as transient. Override
 * this reference in tests or deployments to change timing; the transient-only
 * guard lives in the program and cannot be bypassed by the policy.
 */
export const MediaProbeRetryPolicy = Context.Reference<
  Schedule.Schedule<unknown>
>("nixi/media/MediaProbeRetryPolicy", {
  defaultValue: () =>
    Schedule.exponential("250 millis").pipe(Schedule.upTo({ times: 2 })),
});

export type MediaServices = MediaTools | MediaFiles | ProcessRunner;

export const MediaLive: Layer.Layer<MediaServices> = Layer.mergeAll(
  MediaTools.layer,
  MediaFiles.layer,
  ProcessRunnerLive(runTool),
);

// ---------------------------------------------------------------------------
// Pure planning
// ---------------------------------------------------------------------------

function planStreams(
  streams: readonly MediaStream[],
  maxHeight?: number,
): CompatibilityPlan | undefined {
  const video = streams.find((s) => s.codec_type === "video");
  if (!video) return undefined;
  const audio = streams.find((s) => s.codec_type === "audio");
  return {
    video:
      video.codec_name !== "h264" ||
      video.pix_fmt !== "yuv420p" ||
      (!!maxHeight && Number(video.height) > maxHeight),
    audio: !!audio && (audio.codec_name !== "aac" || audio.profile !== "LC"),
  };
}

export function compatibilityPlan(streams: MediaStream[], maxHeight?: number) {
  const plan = planStreams(streams, maxHeight);
  if (!plan) throw new Error(NO_VIDEO);
  return plan;
}

export function maxHeightFor(quality: Quality): number | undefined {
  return quality === "best" ? undefined : Number(quality);
}

export function needsConversion(
  plan: CompatibilityPlan,
  path: string,
  destination: string,
  skipCompatibleMp4: boolean,
) {
  return (
    plan.video ||
    plan.audio ||
    (destination !== path &&
      !(skipCompatibleMp4 && extname(path).toLowerCase() === ".mp4"))
  );
}

export function probeArgs(path: string) {
  return ["-v", "error", "-show_streams", "-of", "json", path];
}

export function conversionArgs(
  source: string,
  output: string,
  plan: CompatibilityPlan,
  maxHeight?: number,
) {
  return [
    "-hide_banner",
    "-nostdin",
    "-v",
    "error",
    "-n",
    "-i",
    source,
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-c:v",
    plan.video ? "libx264" : "copy",
    ...(plan.video
      ? [
          "-preset",
          "fast",
          "-crf",
          "18",
          "-pix_fmt",
          "yuv420p",
          "-vf",
          `${maxHeight ? `scale=w=-2:h='min(ih,${maxHeight})',` : ""}pad=ceil(iw/2)*2:ceil(ih/2)*2`,
        ]
      : []),
    "-c:a",
    plan.audio ? "aac" : "copy",
    ...(plan.audio
      ? ["-profile:a", "aac_low", "-b:a", "192k", "-ac", "2"]
      : []),
    "-tag:v",
    "avc1",
    "-movflags",
    "+faststart",
    output,
  ];
}

// ---------------------------------------------------------------------------
// Effect programs: probe -> convert -> verify -> atomic rename
// ---------------------------------------------------------------------------

const failureText = (error: ToolSpawnError | ToolExecutionError) =>
  `MP4 compatibility failed: ${error.message.slice(-2000) || "media tool stopped"}`;

// Missing or forbidden executables never become transient, whatever the
// process layer reports.
const permanentFailure = /ENOENT|EACCES|EPERM|not found|permission/i;

export const requireMediaTools = Effect.gen(function* () {
  const tools = yield* MediaTools;
  if (!tools.ffmpeg || !tools.ffprobe)
    return yield* new MediaToolsMissingError({ message: TOOLS_MISSING });
  return { ffmpeg: tools.ffmpeg, ffprobe: tools.ffprobe };
});

/** Reads stream information and plans what must be re-encoded. Retries only
 * transient ffprobe failures, according to `MediaProbeRetryPolicy`. */
export const probeMedia = Effect.fn("media.probe")(function* (
  path: string,
  maxHeight?: number,
): Effect.fn.Return<
  CompatibilityPlan,
  MediaToolsMissingError | MediaProbeError | MediaNoVideoStreamError,
  MediaTools | ProcessRunner
> {
  const { ffprobe } = yield* requireMediaTools;
  const policy = yield* MediaProbeRetryPolicy;
  const output = yield* Effect.suspend(() => {
    const lines: string[] = [];
    return runProcessEffect(
      ffprobe,
      probeArgs(path),
      (line) => lines.push(line),
      PROBE_TIMEOUT,
    ).pipe(Effect.as(lines));
  }).pipe(
    Effect.mapError(
      (error) =>
        new MediaProbeError({
          path,
          message: failureText(error),
          retryable: error.retryable && !permanentFailure.test(error.message),
        }),
    ),
    Effect.retry({ schedule: policy, while: (error) => error.retryable }),
  );
  const probed = yield* decodeProbeOutput(output.join("\n")).pipe(
    Effect.mapError(
      () =>
        new MediaProbeError({
          path,
          message:
            "MP4 compatibility failed: ffprobe returned unreadable stream information.",
          retryable: false,
        }),
    ),
  );
  const plan = planStreams(probed.streams, maxHeight);
  if (!plan)
    return yield* new MediaNoVideoStreamError({ path, message: NO_VIDEO });
  return plan;
});

/** Writes an H.264/AAC MP4 to `output`. Never retried: it is expensive and the
 * caller owns `output` cleanup. Interruption stops ffmpeg's process group. */
export const convertToMp4 = Effect.fn("media.convert")(function* (
  source: string,
  output: string,
  plan: CompatibilityPlan,
  onLine: (line: string) => void,
  maxHeight?: number,
): Effect.fn.Return<
  void,
  MediaToolsMissingError | MediaConversionError,
  MediaTools | ProcessRunner
> {
  const { ffmpeg } = yield* requireMediaTools;
  yield* runProcessEffect(
    ffmpeg,
    conversionArgs(source, output, plan, maxHeight),
    onLine,
    // Long videos take as long as they take; cancellation is by interruption.
    Duration.infinity,
  ).pipe(
    Effect.mapError(
      (error) =>
        new MediaConversionError({ path: source, message: failureText(error) }),
    ),
  );
});

/** Probes the converted output and rejects anything still incompatible. */
export const verifyConverted = Effect.fn("media.verify")(function* (
  output: string,
  maxHeight?: number,
): Effect.fn.Return<
  void,
  | MediaToolsMissingError
  | MediaProbeError
  | MediaNoVideoStreamError
  | MediaVerificationError,
  MediaTools | ProcessRunner
> {
  const plan = yield* probeMedia(output, maxHeight);
  if (plan.video || plan.audio)
    return yield* new MediaVerificationError({
      path: output,
      message: "The converted MP4 did not pass its codec check.",
    });
});

/** Atomically replaces `destination`. Once started, the rename completes even
 * if the conversion is cancelled, so the destination is never half-written. */
export const commitConversion = (output: string, destination: string) =>
  MediaFiles.use((files) => files.rename(output, destination)).pipe(
    Effect.uninterruptible,
    Effect.withSpan("media.commit"),
  );

/**
 * Keep the source intact until the replacement has been written and probed.
 * The temporary file is scoped: it is removed on success, failure, and
 * interruption, after the ffmpeg process that writes it has stopped.
 */
export const normalizeMp4Effect = Effect.fn("media.normalizeMp4")(function* (
  path: string,
  onLine: (line: string) => void,
  options: NormalizeOptions = {},
): Effect.fn.Return<ConversionResult, MediaError, MediaServices> {
  const {
    destination = path,
    skipCompatibleMp4 = false,
    quality = "best",
  } = options;
  const maxHeight = maxHeightFor(quality);
  yield* requireMediaTools;
  const plan = yield* probeMedia(path, maxHeight);
  if (!needsConversion(plan, path, destination, skipCompatibleMp4))
    return { code: 0, stderr: "", filePath: path };

  yield* Effect.sync(() =>
    onLine("[nixi] Preparing a QuickTime-compatible MP4 (H.264 / AAC)."),
  );
  const files = yield* MediaFiles;
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const temp = yield* Effect.acquireRelease(
        files.temporaryPath(dirname(path)),
        (temp) =>
          files
            .remove(temp)
            .pipe(
              Effect.catch((error) =>
                Effect.logWarning("Could not remove a temporary MP4", error),
              ),
            ),
      );
      yield* convertToMp4(path, temp, plan, onLine, maxHeight);
      yield* verifyConverted(temp, maxHeight);
      yield* commitConversion(temp, destination);
      return { code: 0, stderr: "", filePath: destination };
    }),
  );
});

export const companionPath = (path: string) =>
  join(dirname(path), `${basename(path, extname(path))}.mac.mp4`);

export const prepareOriginalEffect = (
  path: string,
  onLine: (line: string) => void,
  quality: Quality = "best",
) =>
  normalizeMp4Effect(path, onLine, {
    destination: companionPath(path),
    skipCompatibleMp4: true,
    quality,
  });

// ---------------------------------------------------------------------------
// Promise boundary used by Queue
// ---------------------------------------------------------------------------

export type RunningConversion = RunningProcess & {
  done: Promise<ConversionResult>;
};

/**
 * Runs a conversion program as a cancellable handle. `cancel()` interrupts the
 * fiber, which stops the media tool and removes temporary files before `done`
 * rejects with `MediaCancelledError`. Typed failures reject as themselves.
 */
export function runConversion(
  program: Effect.Effect<ConversionResult, MediaError, MediaServices>,
  layer: Layer.Layer<MediaServices> = MediaLive,
): RunningConversion {
  const controller = new AbortController();
  const done = Effect.runPromiseExit(program.pipe(Effect.provide(layer)), {
    signal: controller.signal,
  }).then((exit) => {
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause))
      throw new MediaCancelledError({ message: CANCELLED });
    throw Cause.squash(exit.cause);
  });
  return { done, cancel: () => controller.abort() };
}

function assertToolsConfigured() {
  if (!toolPaths.ffmpeg || !toolPaths.ffprobe)
    throw new MediaToolsMissingError({ message: TOOLS_MISSING });
}

// The queue owns this handle throughout probing and conversion, including shutdown.
export function normalizeMp4(
  path: string,
  onLine: (line: string) => void,
  options: NormalizeOptions = {},
): RunningConversion {
  assertToolsConfigured();
  return runConversion(normalizeMp4Effect(path, onLine, options));
}

export function prepareOriginal(
  path: string,
  onLine: (line: string) => void,
  quality: Quality = "best",
): RunningConversion {
  assertToolsConfigured();
  return runConversion(prepareOriginalEffect(path, onLine, quality));
}
