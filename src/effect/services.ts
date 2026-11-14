import { Context, Duration, Effect, Layer, Schema } from "effect";

export type ProcessResult = {
  readonly code: number;
  readonly stderr: string;
};

export type RunningProcess = {
  readonly done: Promise<ProcessResult>;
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
export class ProcessRunner extends Context.Service<ProcessRunner, {
  readonly run: (
    executable: string,
    args: string[],
    onLine: (line: string) => void,
    timeout?: number,
  ) => Effect.Effect<RunningProcess, ToolSpawnError>;
}>()("nixi/effect/ProcessRunner") {}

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
                !(cause instanceof Error &&
                  /missing|not installed|permission|access|argument/i.test(
                    cause.message,
                  )),
            }),
        }),
    }),
  );

/**
 * Runs and owns one child process. This is the shared composition point for
 * previews, cookie checks, downloads, and media conversion: acquire, await,
 * timeout, classify, and release are one interruptible Effect program.
 */
export const runProcessEffect = Effect.fn("runProcess")(
  function* (
    executable: string,
    args: string[],
    onLine: (line: string) => void,
    timeout: Duration.Input = "90 seconds",
  ): Effect.fn.Return<ProcessResult, ToolSpawnError | ToolExecutionError, ProcessRunner> {
    const running = yield* ProcessRunner.use((runner) =>
      runner.run(executable, args, onLine, typeof timeout === "number" ? timeout : undefined),
    );
    return yield* Effect.acquireUseRelease(
      Effect.succeed(running),
      (process) =>
        Effect.tryPromise({
          try: () => process.done,
          catch: (cause) =>
            new ToolExecutionError({
              message: cause instanceof Error ? cause.message : String(cause),
              retryable: true,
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
                    message: result.stderr || `Process exited with code ${result.code}.`,
                    retryable: /timed out|timeout|temporar|429|503|network/i.test(
                      result.stderr,
                    ),
                  }),
                ),
          ),
        ),
      (process) =>
        Effect.promise(async () => {
          process.cancel();
          await process.done.catch(() => {});
        }),
    );
  },
);
