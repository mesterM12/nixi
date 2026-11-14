import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Fiber, Layer, Logger, References } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { JobExecutor } from "../../src/effect/job-executor";
import {
  ProcessRunner,
  ProcessRunnerLive,
  runProcessEffect,
  stopProcess,
  type RunningProcess,
} from "../../src/effect/services";
import {
  checkCookieAccessEffect,
  inspectVideoEffect,
  runTool,
} from "../../src/engine";
import { MediaFiles, MediaTools } from "../../src/media";
import type { Job } from "../../src/types";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** A process whose `done` fails at once while the child is still exiting. */
function failingButAlive() {
  let release!: () => void;
  const settled = new Promise<void>((resolve) => (release = resolve));
  const done = Promise.reject(new Error("The video response was too large."));
  done.catch(() => {});
  const process: RunningProcess = { done, settled, cancel: vi.fn() };
  return { process, release };
}

const alive = (pid: number) => {
  try {
    globalThis.process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("stopProcess bounds best-effort cleanup when settlement never resolves", async () => {
  const cancel = vi.fn();
  const process: RunningProcess = {
    done: new Promise(() => {}),
    settled: new Promise(() => {}),
    cancel,
  };

  const warnings: { message: unknown; annotations: unknown }[] = [];
  const capture = Logger.make(({ message, logLevel, fiber }) => {
    if (logLevel === "Warn")
      warnings.push({
        message,
        annotations: fiber.getRef(References.CurrentLogAnnotations),
      });
  });
  await Effect.runPromise(
    stopProcess(process, "20 millis").pipe(
      Effect.provide(Logger.layer([capture])),
    ),
  );
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(warnings).toEqual([
    {
      message: ["A process did not exit within its cleanup timeout"],
      annotations: { timeout: "20ms" },
    },
  ]);
});

test("stopProcess does not warn when the process settles in time", async () => {
  const warnings: unknown[] = [];
  const capture = Logger.make(({ message, logLevel }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  await Effect.runPromise(
    stopProcess({
      done: Promise.resolve({ code: 0, stderr: "" }),
      settled: Promise.resolve(),
      cancel: vi.fn(),
    }).pipe(Effect.provide(Logger.layer([capture]))),
  );
  expect(warnings).toEqual([]);
});

test("runProcessEffect does not finish until a failed child has settled", async () => {
  const { process, release } = failingButAlive();
  const fiber = Effect.runFork(
    runProcessEffect("tool", [], () => {}).pipe(
      Effect.provide(ProcessRunnerLive(() => process)),
    ),
  );
  await tick();
  expect(process.cancel).toHaveBeenCalledTimes(1);
  expect(fiber.pollUnsafe()).toBeUndefined();
  release();
  const exit = await Effect.runPromise(Fiber.await(fiber));
  expect(Exit.isFailure(exit)).toBe(true);
});

const downloadJob = {
  url: "https://example.com/v",
  directory: "/tmp/nixi-capture",
  options: {
    format: "mp3",
    quality: "best",
    cookiesBrowser: "none",
    playlist: false,
    subtitles: false,
  },
} as Job;

const executorFor = (process: RunningProcess) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* JobExecutor;
    }).pipe(
      Effect.provide(
        JobExecutor.layer("/fake/yt-dlp").pipe(
          Layer.provide(
            Layer.mergeAll(
              MediaTools.layer,
              MediaFiles.layer,
              ProcessRunnerLive(() => process),
            ),
          ),
        ),
      ),
    ),
  );

test("the job executor keeps a failed download's slot until yt-dlp has settled", async () => {
  const { process, release } = failingButAlive();
  const executor = await executorFor(process);
  const fiber = Effect.runFork(executor.download(downloadJob, () => {}));
  await tick();
  expect(process.cancel).toHaveBeenCalledTimes(1);
  expect(fiber.pollUnsafe()).toBeUndefined();
  release();
  expect(Exit.isFailure(await Effect.runPromise(Fiber.await(fiber)))).toBe(
    true,
  );
});

test("the job executor bounds cleanup when an injected download never settles", async () => {
  vi.useFakeTimers();
  try {
    const done = Promise.reject(new Error("download failed"));
    done.catch(() => {});
    const cancel = vi.fn();
    const process: RunningProcess = {
      // The download has failed, but the injected runner never reports that
      // cancellation reached the child, which is the cleanup-only hang case.
      done,
      settled: new Promise(() => {}),
      cancel,
    };
    const executor = await executorFor(process);
    const fiber = Effect.runFork(executor.download(downloadJob, () => {}));
    // Let the acquire/use phases reach the finalizer without relying on a
    // fake-timer-backed macrotask.
    for (let i = 0; i < 5 && !cancel.mock.calls.length; i++)
      await Promise.resolve();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(fiber.pollUnsafe()).toBeUndefined();

    // stopProcess's five-second bound lets Queue.shutdown release its slot
    // even when a broken injected runner never reports process settlement.
    await vi.advanceTimersByTimeAsync(5000);
    expect(Exit.isFailure(await Effect.runPromise(Fiber.await(fiber)))).toBe(
      true,
    );
  } finally {
    vi.useRealTimers();
  }
});

test("interrupting a real tool stops its whole process group before completing", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nixi-process-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, "tool.sh");
  const pids = join(dir, "pids");
  // The tool starts a grandchild (like yt-dlp starting ffmpeg) and ignores
  // SIGTERM, so only the process-group SIGKILL escalation can stop it.
  writeFileSync(
    script,
    `#!/bin/sh\ntrap '' TERM\nsleep 30 &\necho "$$ $!" > "${pids}"\nwait\n`,
  );
  chmodSync(script, 0o755);
  const fiber = Effect.runFork(
    runProcessEffect(script, [], () => {}, "1 minute").pipe(
      Effect.provide(ProcessRunnerLive(runTool)),
    ),
  );
  await vi.waitFor(() =>
    expect(existsSync(pids) && readFileSync(pids, "utf8").trim()).toMatch(
      /^\d+ \d+$/,
    ),
  );
  const [parent, grandchild] = readFileSync(pids, "utf8")
    .trim()
    .split(" ")
    .map(Number);
  expect(alive(parent) && alive(grandchild)).toBe(true);
  await Effect.runPromise(Fiber.interrupt(fiber));
  expect(alive(parent)).toBe(false);
  expect(alive(grandchild)).toBe(false);
}, 15_000);

test("a tool that cannot start settles immediately and reports the spawn error", async () => {
  const running = runTool("/nonexistent/nixi-tool", [], () => {});
  await expect(running.done).rejects.toThrow(/ENOENT/);
  await expect(running.settled).resolves.toBeUndefined();
});

describe("lookups own the process from the moment it is spawned", () => {
  /** A runner that spawns at once but needs a moment before handing the
   * process over, so an interruption lands between "spawned" and "owned". */
  const slowHandOver = () => {
    const cancel = vi.fn();
    let spawned = 0;
    const process: RunningProcess = {
      done: new Promise(() => {}),
      settled: Promise.resolve(),
      cancel,
    };
    const layer = Layer.succeed(
      ProcessRunner,
      ProcessRunner.of({
        run: () =>
          Effect.sync(() => {
            spawned++;
            return process;
          }).pipe(Effect.tap(() => Effect.sleep("500 millis"))),
      }),
    );
    return { layer, cancel, spawned: () => spawned };
  };

  test.each([
    [
      "preview",
      (layer: Layer.Layer<ProcessRunner>) =>
        inspectVideoEffect("https://example.com/v", {
          format: "video",
          quality: "best",
          playlist: false,
          cookiesBrowser: "none",
          subtitles: false,
        }).pipe(Effect.provide(layer)),
    ],
    [
      "cookie check",
      (layer: Layer.Layer<ProcessRunner>) =>
        checkCookieAccessEffect("chrome").pipe(Effect.provide(layer)),
    ],
  ] as const)("%s", async (_name, program) => {
    const runner = slowHandOver();
    const fiber = Effect.runFork(
      program(runner.layer) as Effect.Effect<unknown, unknown>,
    );
    await vi.waitFor(() => expect(runner.spawned()).toBe(1), { interval: 5 });
    await Effect.runPromise(Fiber.interrupt(fiber));
    expect(runner.cancel).toHaveBeenCalledTimes(1);
  });
});
