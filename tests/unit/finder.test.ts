import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Fiber, Layer } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { ProcessRunnerLive } from "../../src/effect/services";
import { runTool } from "../../src/engine";
import { Finder } from "../../src/http/services";

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "nixi-finder-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const script = (body: string) => {
  const path = join(tempDir(), "open.sh");
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
};

const finderWith = (layer: Layer.Layer<Finder>) =>
  Effect.runPromise(
    Finder.useSync((finder) => finder).pipe(Effect.provide(layer)),
  );

const real = (executable: string) =>
  finderWith(
    Finder.layerWith(executable, "darwin").pipe(
      Layer.provide(ProcessRunnerLive(runTool)),
    ),
  );

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("passes the path, and -R to reveal, to the open tool", async () => {
  const calls: string[][] = [];
  const finder = await finderWith(
    Finder.layerWith("/usr/bin/open", "darwin").pipe(
      Layer.provide(
        ProcessRunnerLive((_executable, args) => {
          calls.push(args);
          return {
            done: Promise.resolve({ code: 0, stderr: "" }),
            cancel: () => {},
          };
        }),
      ),
    ),
  );
  await Effect.runPromise(finder.open("/tmp/a"));
  await Effect.runPromise(finder.open("/tmp/b", { reveal: true }));
  expect(calls).toEqual([["/tmp/a"], ["-R", "/tmp/b"]]);
});

test("maps failures to FinderError and refuses non-macOS platforms", async () => {
  const failing = await real(script("exit 3"));
  await expect(Effect.runPromise(failing.open("/tmp/x"))).rejects.toMatchObject(
    {
      _tag: "FinderError",
      message: "Finder could not open this path.",
    },
  );
  const missing = await real("/nonexistent/open");
  await expect(Effect.runPromise(missing.open("/tmp/x"))).rejects.toMatchObject(
    {
      _tag: "FinderError",
    },
  );
  const linux = await finderWith(
    Finder.layerWith("/usr/bin/open", "linux").pipe(
      Layer.provide(
        ProcessRunnerLive(() => {
          throw new Error("must not spawn");
        }),
      ),
    ),
  );
  await expect(Effect.runPromise(linux.open("/tmp/x"))).rejects.toMatchObject({
    message: "Opening Finder is only available on macOS.",
  });
});

test("interrupting an open request stops the tool and waits for it to exit", async () => {
  const pidFile = join(tempDir(), "pid");
  // Ignores SIGTERM, so only the SIGKILL escalation can stop it.
  const finder = await real(
    script(`trap '' TERM\necho $$ > "${pidFile}"\nwhile :; do sleep 1; done`),
  );
  const fiber = Effect.runFork(finder.open("/tmp/x"));
  await vi.waitFor(() =>
    expect(existsSync(pidFile) && readFileSync(pidFile, "utf8")).toMatch(/\d/),
  );
  const pid = Number(readFileSync(pidFile, "utf8"));
  expect(alive(pid)).toBe(true);
  const exit = await Effect.runPromise(
    Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))),
  );
  expect(Exit.hasInterrupts(exit)).toBe(true);
  expect(alive(pid)).toBe(false);
}, 15_000);
