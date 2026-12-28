import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Exit, Layer, Scope } from "effect";
import { afterEach, describe, expect, test, vi } from "vitest";
import { JobStore, StoreError, storePort } from "../../src/effect/job-store";
import { defaultSettings, Store, type StorePort } from "../../src/store";
import type { Job, Settings } from "../../src/types";

afterEach(() => vi.restoreAllMocks());

const job = (id: string, createdAt: string): Job => ({
  id,
  url: `https://example.com/${id}`,
  title: id,
  site: "example.com",
  thumbnail: null,
  status: "queued",
  options: {
    format: "video",
    quality: "best",
    playlist: false,
    cookiesBrowser: "none",
    subtitles: false,
  },
  directory: `/tmp/${id}`,
  progress: 0,
  speed: null,
  eta: null,
  files: [],
  error: null,
  logs: "",
  createdAt,
  updatedAt: createdAt,
});

const custom: Settings = {
  ...defaultSettings(),
  concurrency: 3,
  format: "mp3",
};

/** A domain program written only against the JobStore service. */
const program = Effect.gen(function* () {
  const store = yield* JobStore;
  const before = yield* store.settings;
  yield* store.save(job("old", "2024-01-01T00:00:00.000Z"));
  yield* store.save(job("new", "2025-01-01T00:00:00.000Z"));
  yield* store.save({
    ...job("old", "2024-01-01T00:00:00.000Z"),
    progress: 50,
  });
  yield* store.saveSettings(custom);
  yield* store.remove("missing");
  return {
    before,
    after: yield* store.settings,
    jobs: (yield* store.jobs).map(({ id, progress }) => ({ id, progress })),
  };
});

const expected = {
  before: defaultSettings(),
  after: custom,
  jobs: [
    { id: "new", progress: 0 },
    { id: "old", progress: 50 },
  ],
};

describe("JobStore service", () => {
  test("the in-memory fake layer satisfies the same contract as SQLite", async () => {
    const memory = await Effect.runPromise(
      program.pipe(Effect.provide(JobStore.layerMemory())),
    );
    const sqlite = await Effect.runPromise(
      program.pipe(Effect.provide(JobStore.layerSqlite(":memory:"))),
    );
    expect(memory).toEqual(expected);
    expect(sqlite).toEqual(expected);
  });

  test("the fake is isolated per layer build and copies values like a database", async () => {
    const seeded = job("seed", "2024-06-01T00:00:00.000Z");
    const layer = JobStore.layerMemory({ jobs: [seeded], settings: custom });
    seeded.title = "mutated after seeding";
    const read = Effect.gen(function* () {
      const store = yield* JobStore;
      const [first] = yield* store.jobs;
      first.title = "mutated after reading";
      return { jobs: yield* store.jobs, settings: yield* store.settings };
    });
    const result = await Effect.runPromise(read.pipe(Effect.provide(layer)));
    expect(result.jobs.map((value) => value.title)).toEqual(["seed"]);
    expect(result.settings).toEqual(custom);
  });

  test("a hand-written fake layer can replace persistence entirely", async () => {
    const saved: string[] = [];
    const fake = Layer.succeed(
      JobStore,
      JobStore.of({
        jobs: Effect.succeed([]),
        save: (value) => Effect.sync(() => void saved.push(value.id)),
        remove: () => Effect.void,
        settings: Effect.succeed(custom),
        saveSettings: () =>
          Effect.fail(
            new StoreError({
              operation: "saveSettings",
              message: "disk full",
              cause: null,
            }),
          ),
      }),
    );
    const error = await Effect.runPromise(
      Effect.gen(function* () {
        const store = yield* JobStore;
        yield* store.save(job("a", "2025-01-01T00:00:00.000Z"));
        return yield* Effect.flip(store.saveSettings(custom));
      }).pipe(Effect.provide(fake)),
    );
    expect(saved).toEqual(["a"]);
    expect(error).toMatchObject({ _tag: "StoreError", message: "disk full" });
  });

  test("malformed persisted rows are skipped instead of breaking startup", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Store(":memory:");
    try {
      const good = job("good", "2025-01-02T00:00:00.000Z");
      store.save(good);
      const insert = store.db.prepare("INSERT INTO jobs(id,data) VALUES(?,?)");
      insert.run(
        "status",
        JSON.stringify({ ...good, id: "status", status: "invalid" }),
      );
      insert.run("truncated", '{"id":"truncated","url":');
      insert.run(
        "relative",
        JSON.stringify({ ...good, id: "relative", directory: "downloads/x" }),
      );
      insert.run(
        "file",
        JSON.stringify({
          ...good,
          id: "file",
          files: [{ path: "x.mp4", name: "x.mp4", size: 1 }],
        }),
      );
      insert.run(
        "negative",
        JSON.stringify({
          ...good,
          id: "negative",
          files: [{ path: "/tmp/x.mp4", name: "x.mp4", size: -1 }],
        }),
      );
      insert.run("mismatch", JSON.stringify({ ...good, id: "other" }));
      insert.run("array", "[]");
      expect(store.jobs().map((value) => value.id)).toEqual(["good"]);
      expect(store.invalidRows.sort()).toEqual([
        "array",
        "file",
        "mismatch",
        "negative",
        "relative",
        "status",
        "truncated",
      ]);
      expect(warn).toHaveBeenCalledWith(
        expect.stringMatching(/skipped 7 unreadable/),
      );
      // Skipped rows are kept for inspection, never deleted.
      expect(
        (
          store.db.prepare("SELECT COUNT(*) AS n FROM jobs").get() as {
            n: number;
          }
        ).n,
      ).toBe(8);
    } finally {
      store.close();
    }
  });

  test("browser access is opt-in and respects a saved opt-out", () => {
    const store = new Store(":memory:");
    try {
      expect(store.settings().cookiesBrowser).toBe("none");
      store.saveSettings({ ...store.settings(), cookiesBrowser: "zen-youtube" });
      expect(store.settings().cookiesBrowser).toBe("zen-youtube");
      store.saveSettings({ ...store.settings(), cookiesBrowser: "none" });
      expect(store.settings().cookiesBrowser).toBe("none");
    } finally {
      store.close();
    }
  });

  test("unreadable saved settings fall back to the defaults", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const store = new Store(":memory:");
    try {
      const write = (value: string) =>
        store.db
          .prepare(
            "INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
          )
          .run(value);
      const valid = { ...defaultSettings(), downloadDir: "/tmp/nixi-saved" };
      for (const value of [
        JSON.stringify({ ...valid, concurrency: 0 }),
        JSON.stringify({ ...valid, concurrency: 99 }),
        JSON.stringify({ ...valid, downloadDir: "relative/folder" }),
        JSON.stringify({ ...valid, downloadDir: "" }),
        "{not json",
      ]) {
        write(value);
        expect(store.settings()).toEqual(defaultSettings());
      }
      expect(warn).toHaveBeenCalledTimes(5);
      write(JSON.stringify(valid));
      expect(store.settings()).toEqual(valid);
    } finally {
      store.close();
    }
  });

  test("a queue opened over malformed rows still starts", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { Queue } = await import("../../src/queue");
    const store = new Store(":memory:");
    store.db
      .prepare("INSERT INTO settings(id,data) VALUES(1,?)")
      .run(JSON.stringify({ ...defaultSettings(), concurrency: 0 }));
    store.db.prepare("INSERT INTO jobs(id,data) VALUES(?,?)").run("bad", "{");
    const queue = new Queue(store, {
      executor: {
        download: () => Effect.never,
        convert: () => Effect.never,
      },
    });
    try {
      expect(queue.jobs).toEqual([]);
      expect(queue.settings.concurrency).toBe(defaultSettings().concurrency);
    } finally {
      await queue.shutdown();
      store.close();
    }
  });

  test("SQLite failures surface as typed StoreError values", async () => {
    const broken: StorePort = {
      jobs: () => {
        throw new Error("database disk image is malformed");
      },
      save() {},
      remove() {},
      settings: defaultSettings,
      saveSettings() {},
      close() {},
    };
    const error = await Effect.runPromise(
      JobStore.use((store) => Effect.flip(store.jobs)).pipe(
        Effect.provide(JobStore.fromStore(broken)),
      ),
    );
    expect(error).toBeInstanceOf(StoreError);
    expect(error).toMatchObject({
      operation: "jobs",
      message: "database disk image is malformed",
    });
    const open = await Effect.runPromise(
      Effect.flip(
        JobStore.use(() => Effect.void).pipe(
          Effect.provide(
            JobStore.layerSqlite("/nonexistent-dir/nested/db.sqlite"),
          ),
        ),
      ),
    );
    expect(open).toMatchObject({ _tag: "StoreError", operation: "open" });
  });

  test("layerSqlite owns the database for exactly the layer scope", async () => {
    const dir = mkdtempSync(join(tmpdir(), "nixi-jobstore-"));
    const path = join(dir, "history.sqlite");
    const close = vi.spyOn(Store.prototype, "close");
    try {
      const scope = await Effect.runPromise(Scope.make());
      const context = await Effect.runPromise(
        Layer.buildWithScope(JobStore.layerSqlite(path), scope),
      );
      await Effect.runPromise(program.pipe(Effect.provideContext(context)));
      expect(close).not.toHaveBeenCalled();
      expect(existsSync(`${path}-wal`)).toBe(true);
      await Effect.runPromise(Scope.close(scope, Exit.void));
      expect(close).toHaveBeenCalledTimes(1);
      // The last connection closing checkpoints and removes the WAL file.
      expect(existsSync(`${path}-wal`)).toBe(false);

      const reopened = new Store(path);
      expect(reopened.settings()).toEqual(custom);
      expect(reopened.jobs().map((value) => value.id)).toEqual(["new", "old"]);
      reopened.close();
      reopened.close(); // idempotent for shared ownership during migration
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("the database is released when the program using it fails", async () => {
    const close = vi.spyOn(Store.prototype, "close");
    const exit = await Effect.runPromiseExit(
      Effect.gen(function* () {
        const store = yield* JobStore;
        yield* store.save(job("a", "2025-01-01T00:00:00.000Z"));
        return yield* Effect.fail("boom" as const);
      }).pipe(Effect.provide(JobStore.layerSqlite(":memory:"))),
    );
    expect(Exit.isFailure(exit)).toBe(true);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test("storePort documents and enforces its synchronous compatibility boundary", async () => {
    const asyncStore = Layer.succeed(
      JobStore,
      JobStore.of({
        jobs: Effect.promise(async () => []),
        save: () => Effect.promise(async () => undefined),
        remove: () => Effect.promise(async () => undefined),
        settings: Effect.promise(async () => defaultSettings()),
        saveSettings: () => Effect.promise(async () => undefined),
      }),
    );
    const port = await Effect.runPromise(
      storePort.pipe(Effect.provide(asyncStore)),
    );
    const failure = (call: () => unknown) => {
      try {
        call();
      } catch (error) {
        return error;
      }
      throw new Error("expected the storePort call to throw");
    };
    const calls: [string, () => unknown][] = [
      ["jobs", () => port.jobs()],
      ["save", () => port.save(job("a", "2025-01-01T00:00:00.000Z"))],
      ["remove", () => port.remove("a")],
      ["settings", () => port.settings()],
      ["saveSettings", () => port.saveSettings(defaultSettings())],
    ];
    for (const [operation, call] of calls) {
      const error = failure(call);
      expect(error).toBeInstanceOf(StoreError);
      expect(error).toMatchObject({
        _tag: "StoreError",
        operation,
        message: `JobStore.${operation} must complete synchronously when used through storePort.`,
      });
      expect((error as StoreError).cause).toMatchObject({
        _tag: "AsyncFiberError",
      });
    }
  });

  test("storePort keeps a store's own StoreError", async () => {
    const failing = Layer.succeed(
      JobStore,
      JobStore.of({
        jobs: Effect.fail(
          new StoreError({
            operation: "jobs",
            message: "disk I/O error",
            cause: null,
          }),
        ),
        save: () => Effect.void,
        remove: () => Effect.void,
        settings: Effect.succeed(defaultSettings()),
        saveSettings: () => Effect.void,
      }),
    );
    const port = await Effect.runPromise(
      storePort.pipe(Effect.provide(failing)),
    );
    expect(() => port.jobs()).toThrow(
      expect.objectContaining({
        _tag: "StoreError",
        message: "disk I/O error",
      }),
    );
  });

  test("storePort exposes a JobStore layer to synchronous callers", async () => {
    const port = await Effect.runPromise(
      storePort.pipe(Effect.provide(JobStore.layerMemory())),
    );
    port.save(job("sync", "2025-01-01T00:00:00.000Z"));
    port.saveSettings(custom);
    expect(port.jobs().map((value) => value.id)).toEqual(["sync"]);
    expect(port.settings()).toEqual(custom);
    port.remove("sync");
    expect(port.jobs()).toEqual([]);
    expect(() => port.close()).not.toThrow();
  });
});
