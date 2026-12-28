import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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

function legacyFixture() {
  const root = mkdtempSync(join(tmpdir(), "nixi-app-lifecycle-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const id = "0b9f3c2e-1a2b-4c3d-8e9f-0123456789ab";
  const store = new Store(":memory:");
  const now = new Date().toISOString();
  const job: Job = {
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
  };
  return { root, store, job };
}

function storeWithBrokenMigration() {
  const { root, store, job } = legacyFixture();
  mkdirSync(join(root, "elsewhere"));
  symlinkSync(join(root, "elsewhere"), job.directory);
  store.save(job);
  return store;
}

function fileRequest(id: string, index: number) {
  return new Request(`http://127.0.0.1:43174/api/jobs/${id}/files/${index}`, {
    headers: { host: "127.0.0.1:43174" },
  });
}

test("missing legacy media does not block startup or hide surviving files", async () => {
  const { store, job } = legacyFixture();
  mkdirSync(job.directory);
  job.files = ["deleted.mp3", "kept.mp3"].map((name) => ({
    name,
    path: join(job.directory, name),
    size: 4,
  }));
  writeFileSync(job.files[1].path, "kept");
  store.save(job);
  const app = createApp(store);
  try {
    expect((await app.fetch(fileRequest(job.id, 0))).status).toBe(404);
    expect(await (await app.fetch(fileRequest(job.id, 1))).text()).toBe("kept");
  } finally {
    await app.shutdown();
  }
});

test("a missing file cannot mask a symlink elsewhere in the same capture", () => {
  const { root, store, job } = legacyFixture();
  mkdirSync(job.directory);
  const inside = join(job.directory, "linked");
  symlinkSync(root, inside);
  job.files = [
    { name: "missing", path: join(job.directory, "missing"), size: 1 },
    { name: "clip", path: join(inside, "clip"), size: 1 },
  ];
  store.save(job);
  expect(() => createApp(store)).toThrow(/symlink/);
  expect(store.db.isOpen).toBe(false);
});

test.each(["legacy", "dated"])("%s captures with canonical files under a linked download root still stream", async (kind) => {
  const { root, store, job } = legacyFixture();
  mkdirSync(join(root, "downloads"));
  symlinkSync(join(root, "downloads"), join(root, "alias"));
  job.directory = join(root, "alias", kind === "legacy" ? job.id : "2026-11-10_001");
  mkdirSync(job.directory);
  const path = join(job.directory, "clip.mp3");
  writeFileSync(path, "clip");
  job.files = [{ name: "clip.mp3", path: realpathSync(path), size: 4 }];
  store.save(job);
  const app = createApp(store);
  try {
    if (kind === "legacy") expect(store.jobs()[0].directory).not.toBe(job.directory);
    const response = await app.fetch(fileRequest(job.id, 0));
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("clip");
  } finally {
    await app.shutdown();
  }
});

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
