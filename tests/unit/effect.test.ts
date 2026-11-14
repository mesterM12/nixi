import { Cause, Effect, Result } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import {
  commonArgs,
  inspectVideoEffect,
  type RunningProcess,
} from "../../src/engine";
import {
  ProcessRunner,
  ProcessRunnerLive,
  runProcessEffect,
  ToolExecutionError,
} from "../../src/effect/services";
import type { Options } from "../../src/types";

const options: Options = {
  format: "video",
  quality: "best",
  playlist: false,
  cookiesBrowser: "none",
  subtitles: false,
};

afterEach(() => vi.restoreAllMocks());

function fakeLayer(factory: (attempt: number, onLine: (line: string) => void) => RunningProcess) {
  let attempt = 0;
  return {
    layer: ProcessRunnerLive((_executable, _args, onLine) =>
      factory(++attempt, onLine),
    ),
    attempts: () => attempt,
  };
}

test("yt-dlp retry flags are disabled because Effect owns retries", () => {
  const args = commonArgs(options);
  expect(args).toContain("--retries");
  expect(args[args.indexOf("--retries") + 1]).toBe("0");
  expect(args[args.indexOf("--extractor-retries") + 1]).toBe("0");
});

test("Effect services inject a process runner and release it after preview", async () => {
  const cancel = vi.fn();
  const { layer } = fakeLayer((_attempt, onLine) => ({
    done: Promise.resolve({
      code: 0,
      stderr: "",
    }).then((result) => {
      onLine('{"title":"Injected preview","formats":[{"height":720}]}');
      return result;
    }),
    cancel,
  }));

  const result = await Effect.runPromise(
    inspectVideoEffect("https://example.com/video", options).pipe(
      Effect.provide(layer),
    ),
  );

  expect(result.title).toBe("Injected preview");
  expect(cancel).toHaveBeenCalledTimes(1);
});

test("Effect retry only repeats classified transient process failures", async () => {
  const retryable = fakeLayer((attempt, onLine) => ({
    done:
      attempt < 3
        ? Promise.resolve({ code: 1, stderr: "ERROR: temporary network failure\n" })
        : Promise.resolve({
            code: 0,
            stderr: "",
          }).then((result) => {
            onLine('{"title":"Recovered","formats":[]}');
            return result;
          }),
    cancel: vi.fn(),
  }));

  const recovered = await Effect.runPromise(
    inspectVideoEffect("https://example.com/video", options).pipe(
      Effect.provide(retryable.layer),
    ),
  );
  expect(recovered.title).toBe("Recovered");
  expect(retryable.attempts()).toBe(3);

  const permanent = fakeLayer((_attempt, _onLine) => ({
    done: Promise.resolve({ code: 1, stderr: "private video" }),
    cancel: vi.fn(),
  }));
  await expect(
    Effect.runPromise(
      inspectVideoEffect("https://example.com/video", options).pipe(
        Effect.provide(permanent.layer),
      ),
    ),
  ).rejects.toMatchObject({ _tag: "ToolExecutionError", retryable: false });
  expect(permanent.attempts()).toBe(1);
});

test("runProcessEffect owns cancellation and reports non-zero exits as typed errors", async () => {
  const cancel = vi.fn();
  const layer = ProcessRunnerLive(() => ({
    done: Promise.resolve({ code: 1, stderr: "temporary failure" }),
    cancel,
  }));

  const exit = await Effect.runPromiseExit(
    runProcessEffect("tool", [], () => {}, 1000).pipe(Effect.provide(layer)),
  );
  expect(exit._tag).toBe("Failure");
  expect(cancel).toHaveBeenCalledTimes(1);
  if (exit._tag === "Failure") {
    const error = Cause.findError(exit.cause);
    expect(Result.isSuccess(error) && error.success).toBeInstanceOf(
      ToolExecutionError,
    );
  }
});
