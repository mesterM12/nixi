import { Context, Duration, Effect, Layer, Option, Schema } from "effect";

export type ProcessResult = {
  readonly code: number;
  readonly stderr: string;
};

export type RunningProcess = {
  readonly done: Promise<ProcessResult>;
  /** Resolves only when the child has actually settled (including after an
   * operation-level failure such as an output limit). Optional for test and
   * legacy implementations. */
  readonly settled?: Promise<void>;
  readonly cancel: () => void;
};

/** A process could not be started. `retryable` is deliberately explicit so
 * callers never retry missing tools, invalid arguments, or permission errors. */
export class ToolSpawnError extends Schema.TaggedError<ToolSpawnError>()(
  "ToolSpawnError",
  {
    executable: Schema.String,
    message: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

/** A process started, but did not produce a successful result. */
export class ToolExecutionError extends Schema.TaggedError<ToolExecutionError>()(
  "ToolExecutionError",
  {
    message: Schema.String,
    retryable: Schema.Boolean,
  },
) {}

export const isRetryableToolError = (
  error: unknown,
): error is ToolSpawnError | ToolExecutionError =>
  (error instanceof ToolSpawnError || error instanceof ToolExecutionError) &&
  error.retryable;

export type ProcessFactory = (
  executable: string,
  args: string[],
  onLine: (line: string) => void,
  timeout?: number,
) => RunningProcess;

/**
 * Effect boundary for child processes. The rest of the application depends on
 * this service instead of importing `child_process`, which makes process
 * lifecycle, cancellation, and retry policy replaceable in tests.
 */
export class ProcessRunner extends Context.Service<
  ProcessRunner,
  {
    readonly run: (
      executable: string,
      args: string[],
      onLine: (line: string) => void,
      timeout?: number,
    ) => Effect.Effect<RunningProcess, ToolSpawnError>;
  }
>()("nixi/effect/ProcessRunner") {}

export const ProcessRunnerLive = (factory: ProcessFactory) =>
  Layer.succeed(
    ProcessRunner,
    ProcessRunner.of({
      run: (executable, args, onLine, timeout) =>
        Effect.try({
          try: () => factory(executable, args, onLine, timeout),
          catch: (cause) =>
            new ToolSpawnError({
              executable,
              message: cause instanceof Error ? cause.message : String(cause),
              retryable:
                cause instanceof Error &&
                /EAGAIN|temporar|timeout|network/i.test(cause.message),
            }),
        }),
    }),
  );

/** Resolves once the child has exited (or never started). */
export const settlementOf = (process: RunningProcess): Promise<void> =>
  process.settled ??
  process.done.then(
    () => undefined,
    () => undefined,
  );

/**
 * Cancels a process and waits, at most `timeout`, for it to settle.
 *
 * Cleanup is deliberately best effort: a broken ProcessRunner must not be
 * able to hang an Effect finalizer forever, and a cleanup timeout must not
 * replace the failure (or interruption) that caused the finalizer to run.
 * Implementations should still provide a settlement promise that resolves
 * after the child exits; the live runner escalates to SIGKILL after three
 * seconds, within this function's five-second default bound.
 */
export const stopProcess = (
  process: RunningProcess,
  timeout: Duration.Input = "5 seconds",
) =>
  Effect.timeoutOption(
    Effect.promise(() => {
      process.cancel();
      return settlementOf(process);
    }),
    timeout,
  ).pipe(
    Effect.flatMap((settled) =>
      Option.isNone(settled)
        ? // Not a failure (see above), but a child that may still be running
          // must not disappear silently.
          Effect.logWarning(
            "A process did not exit within its cleanup timeout",
          ).pipe(
            Effect.annotateLogs({
              timeout: Duration.format(Duration.fromInputUnsafe(timeout)),
            }),
          )
        : Effect.void,
    ),
    Effect.ignore,
  );

/**
 * Starts a process and owns it for the duration of `use`. Starting happens in
 * the acquire phase, which is uninterruptible, so an interruption can never
 * land between "spawned" and "owned" and leave the child running. Whatever
 * `use` does, the process is then stopped and awaited.
 */
export const withProcess = <A, E, R, E2, R2>(
  start: Effect.Effect<RunningProcess, E2, R2>,
  use: (process: RunningProcess) => Effect.Effect<A, E, R>,
): Effect.Effect<A, E | E2, R | R2> =>
  Effect.acquireUseRelease(start, use, (process) => stopProcess(process));

/**
 * Runs and owns one child process. This is the shared composition point for
 * probes, media conversion and Finder: acquire, await, timeout, classify, and
 * release are one interruptible Effect program.
 */
export const runProcessEffect = Effect.fn("runProcess")(function* (
  executable: string,
  args: string[],
  onLine: (line: string) => void,
  timeout: Duration.Input = "90 seconds",
): Effect.fn.Return<
  ProcessResult,
  ToolSpawnError | ToolExecutionError,
  ProcessRunner
> {
  return yield* withProcess(
    ProcessRunner.use((runner) =>
      runner.run(
        executable,
        args,
        onLine,
        Duration.isFinite(Duration.fromInputUnsafe(timeout))
          ? Duration.toMillis(timeout)
          : undefined,
      ),
    ),
    (process) =>
      Effect.tryPromise({
        try: () => process.done,
        catch: (cause) =>
          cause instanceof ToolExecutionError
            ? cause
            : new ToolExecutionError({
                message: cause instanceof Error ? cause.message : String(cause),
                retryable:
                  cause instanceof Error &&
                  /EAGAIN|temporar|timeout|network/i.test(cause.message),
              }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: timeout,
          orElse: () =>
            Effect.fail(
              new ToolExecutionError({
                message: "The process timed out.",
                retryable: true,
              }),
            ),
        }),
        Effect.flatMap((result) =>
          result.code === 0
            ? Effect.succeed(result)
            : Effect.fail(
                new ToolExecutionError({
                  message:
                    result.stderr || `Process exited with code ${result.code}.`,
                  retryable:
                    /timed out|timeout|temporar|503|network/i.test(
                      result.stderr,
                    ) && !/429|too many requests/i.test(result.stderr),
                }),
              ),
        ),
      ),
  );
});
