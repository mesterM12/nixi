import { Context, Effect, Exit, Layer } from "effect";
import { toolPaths } from "../config";
import { downloadArgs } from "../engine";
import {
  MediaLive,
  normalizeMp4Effect,
  prepareOriginalEffect,
  type ConversionResult,
  type MediaError,
  type MediaServices,
} from "../media";
import type { Job } from "../types";
import {
  ProcessRunner,
  stopProcess,
  ToolExecutionError,
  ToolSpawnError,
  type ProcessResult,
  type RunningProcess,
} from "./services";

export type DownloadError = ToolSpawnError | ToolExecutionError;

const YT_DLP_MISSING =
  "yt-dlp is missing. Run pnpm run setup in the nixi folder, then restart nixi.";

/**
 * The work a queued job performs. `Queue` owns ordering, slots, persistence,
 * and lifetimes; the executor only runs tools. Both operations must be
 * interruptible: interrupting the effect has to stop the underlying process
 * (and remove any temporary output) before the effect completes, because the
 * queue keeps the job's slot until then.
 */
export class JobExecutor extends Context.Service<
  JobExecutor,
  {
    /** Runs yt-dlp for `job`. A non-zero exit is a *result*, not a failure,
     * so the queue can explain yt-dlp's stderr to the user. */
    readonly download: (
      job: Job,
      onLine: (line: string) => void,
    ) => Effect.Effect<ProcessResult, DownloadError>;
    /** Makes one downloaded file QuickTime-compatible, according to the
     * job's format ("video" replaces in place, "original" adds a companion). */
    readonly convert: (
      job: Job,
      path: string,
      onLine: (line: string) => void,
    ) => Effect.Effect<ConversionResult, MediaError>;
  }
>()("nixi/effect/JobExecutor") {
  /** yt-dlp through `ProcessRunner`, conversions through the media programs.
   * `ytDlp` defaults to the configured tool path. */
  static readonly layer = (
    ytDlp: string | null = toolPaths.ytDlp,
  ): Layer.Layer<JobExecutor, never, MediaServices> =>
    Layer.effect(JobExecutor, makeJobExecutor(ytDlp));

  /** The production executor with the real process and media services. */
  static readonly layerLive: Layer.Layer<JobExecutor> = Layer.suspend(() =>
    JobExecutor.layer().pipe(Layer.provide(MediaLive)),
  );
}

export type JobExecutorService = JobExecutor["Service"];

/** Best-effort download cleanup. The shared policy bounds finalizer time so a
 * broken injected runner cannot hold a queue slot (or Queue.shutdown) forever.
 * A timeout is logged by `stopProcess`; the interrupted operation remains the
 * original result, while the child may continue running as a diagnosed leak. */
const stopDownload = (process: RunningProcess) => stopProcess(process);

const makeJobExecutor = Effect.fnUntraced(function* (ytDlp: string | null) {
  const context = yield* Effect.context<MediaServices>();
  const runner = Context.get(context, ProcessRunner);
  return JobExecutor.of({
    download: (job, onLine) =>
      Effect.acquireUseRelease(
        ytDlp
          ? Effect.suspend(() =>
              runner.run(
                ytDlp,
                downloadArgs(job.url, job.options, job.directory),
                onLine,
              ),
            )
          : Effect.fail(
              new ToolSpawnError({
                executable: "yt-dlp",
                message: YT_DLP_MISSING,
                retryable: false,
              }),
            ),
        (process) =>
          Effect.tryPromise({
            try: () => process.done,
            catch: (cause) =>
              new ToolExecutionError({
                message: cause instanceof Error ? cause.message : String(cause),
                retryable: false,
              }),
          }),
        // A finished process needs no cleanup; anything else (interruption,
        // a rejected stream) must not leave yt-dlp running.
        (process, exit) =>
          Exit.isSuccess(exit) ? Effect.void : stopDownload(process),
      ),
    convert: (job, path, onLine) =>
      (job.options.format === "original"
        ? prepareOriginalEffect(path, onLine, job.options.quality)
        : normalizeMp4Effect(path, onLine, { quality: job.options.quality })
      ).pipe(Effect.provideContext(context)),
  });
});
