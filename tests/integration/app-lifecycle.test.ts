import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterAll, afterEach, beforeAll, expect, test, vi } from "vitest";
import { createApp } from "../../src/app";
import { Finder, LookupLimiter } from "../../src/http/services";
import { Queue } from "../../src/queue";
import { Store } from "../../src/store";
import type { Job } from "../../src/types";

const cleanups: (() => void)[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => unhandled.push(reason);
beforeAll(() => {
  process.on("unhandledRejection", onUnhandled);
});
afterAll(() => {
  process.off("unhandledRejection", onUnhandled);
});

const flush = async () => {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setTimeout(resolve, 0));
};

/** A store whose only job is a legacy UUID-named capture folder that was
 * replaced by a symlink, which makes the startup migration throw. */
function storeWithBrokenMigration() {
  const root = mkdtempSync(join(tmpdir(), "nixi-app-lifecycle-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const id = "0b9f3c2e-1a2b-4c3d-8e9f-0123456789ab";
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), join(root, id));
  const store = new Store(":memory:");
  const now = new Date().toISOString();
  store.save({
    id,
    url: "https://example.com/v",
    title: "v",
    site: "example.com",
    thumbnail: null,
    status: "completed",
    options: {
      format: "mp3",
      quality: "best",
      playlist: false,
      cookiesBrowser: "none",
      subtitles: false,
    },
    directory: join(root, id),
    progress: 100,
    speed: null,
    eta: null,
    files: [],
    error: null,
    logs: "",
    createdAt: now,
    updatedAt: now,
  } satisfies Job);
  return store;
}

test("a failed startup migration closes the store and shuts the queue down", async () => {
  const shutdown = vi.spyOn(Queue.prototype, "shutdown");
  const store = storeWithBrokenMigration();
  expect(() => createApp(store)).toThrow(/replaced by a symlink/);
  // The queue never started, so the store is released synchronously.
  expect(store.db.isOpen).toBe(false);
  expect(shutdown).toHaveBeenCalledTimes(1);
  await flush();
  expect(unhandled).toEqual([]);
});

test("a failing service layer releases the layers already built", async () => {
  const released = vi.fn();
  const store = new Store(":memory:");
  const finder = Layer.effect(
    Finder,
    Effect.gen(function* () {
      yield* Effect.addFinalizer(() => Effect.sync(released));
      return yield* Effect.die(new Error("Finder layer failed"));
    }),
  );
  expect(() => createApp(store, undefined, { finder })).toThrow(
    /Finder layer failed/,
  );
  expect(store.db.isOpen).toBe(false);
  await vi.waitFor(() => expect(released).toHaveBeenCalledTimes(1));
  expect(unhandled).toEqual([]);
});

test("a queue that cannot be constructed still releases the store", () => {
  const store = new Store(":memory:");
  vi.spyOn(store, "jobs").mockImplementation(() => {
    throw new Error("database disk image is malformed");
  });
  expect(() => createApp(store)).toThrow(/malformed/);
  expect(store.db.isOpen).toBe(false);
});

test("rollback failures are consumed instead of becoming unhandled rejections", async () => {
  vi.spyOn(Queue.prototype, "shutdown").mockRejectedValue(
    new Error("executor stuck"),
  );
  const store = storeWithBrokenMigration();
  vi.spyOn(store, "close").mockImplementation(() => {
    throw new Error("close failed");
  });
  expect(() => createApp(store)).toThrow(/replaced by a symlink/);
  await flush();
  expect(unhandled).toEqual([]);
});

test("shutdown waits for an in-flight request before closing its dependencies", async () => {
  const store = new Store(":memory:");
  let entered!: () => void;
  const requestEntered = new Promise<void>((resolve) => (entered = resolve));
  let release!: () => void;
  const requestReleased = new Promise<void>((resolve) => (release = resolve));
  const finder = Layer.succeed(
    Finder,
    Finder.of({
      open: () =>
        Effect.sync(entered).pipe(
          Effect.andThen(Effect.promise(() => requestReleased)),
        ),
    }),
  );
  const app = createApp(store, undefined, { finder });
  const request = app.fetch(
    new Request("http://127.0.0.1:43174/api/cookies/permissions", {
      method: "POST",
      headers: { host: "127.0.0.1:43174", origin: "http://127.0.0.1:43174" },
    }),
  );
  await requestEntered;

  const close = vi.spyOn(store, "close");
  const shutdown = app.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(close).not.toHaveBeenCalled();

  release();
  await expect(request).resolves.toMatchObject({ status: 200 });
  await shutdown;
  expect(close).toHaveBeenCalledTimes(1);
});

test("shutdown releases every resource even when an early step fails, once", async () => {
  const store = new Store(":memory:");
  const limiter = Layer.succeed(
    LookupLimiter,
    LookupLimiter.of({
      ensureAvailable: () => Effect.void,
      run: (effect) => effect,
      active: Effect.succeed(0),
      shutdown: Effect.die(new Error("limiter shutdown failed")),
    }),
  );
  const app = createApp(store, undefined, { lookupLimiter: limiter });
  const queueShutdown = vi.spyOn(app.queue, "shutdown");
  const first = app.shutdown();
  const second = app.shutdown();
  await expect(first).rejects.toThrow(/limiter shutdown failed/);
  await expect(second).rejects.toThrow(/limiter shutdown failed/);
  expect(queueShutdown).toHaveBeenCalledTimes(1);
  expect(store.db.isOpen).toBe(false);
  const response = await app.fetch(
    new Request("http://127.0.0.1:43174/api/status"),
  );
  expect(response.status).toBe(503);
});
