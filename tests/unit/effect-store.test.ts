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

  test("malformed persisted JSON is rejected at the Store boundary", () => {
    const store = new Store(":memory:");
    try {
      store.db
        .prepare("INSERT INTO jobs(id,data) VALUES(?,?)")
        .run("bad", JSON.stringify({ id: "bad", status: "invalid" }));
      expect(() => store.jobs()).toThrow();
      store.db
        .prepare("INSERT INTO settings(id,data) VALUES(1,?)")
        .run(JSON.stringify({ concurrency: 99 }));
      expect(() => store.settings()).toThrow();
    } finally {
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
