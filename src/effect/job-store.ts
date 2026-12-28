import { Context, Effect, Layer, Ref, Schema } from "effect";
import { database } from "../config";
import { defaultSettings, Store, type StorePort } from "../store";
import type { Job, Settings } from "../types";

/** A persistence operation failed (SQLite I/O, a locked or corrupt database,
 * or an unreadable stored row). */
export class StoreError extends Schema.TaggedError<StoreError>()("StoreError", {
  operation: Schema.String,
  message: Schema.String,
  cause: Schema.Defect(),
}) {}

const storeError = (operation: string) => (cause: unknown) =>
  new StoreError({
    operation,
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });

/**
 * Effect boundary for job and settings persistence. Domain code depends on
 * this service rather than on `node:sqlite`, so the database can be swapped
 * for an in-memory fake in tests, and its lifetime is owned by a Layer scope.
 */
export class JobStore extends Context.Service<
  JobStore,
  {
    /** All jobs, newest `createdAt` first. */
    readonly jobs: Effect.Effect<Job[], StoreError>;
    readonly save: (job: Job) => Effect.Effect<void, StoreError>;
    readonly remove: (id: string) => Effect.Effect<void, StoreError>;
    /** Persisted settings, or the defaults when none were saved yet. */
    readonly settings: Effect.Effect<Settings, StoreError>;
    readonly saveSettings: (value: Settings) => Effect.Effect<void, StoreError>;
  }
>()("nixi/effect/JobStore") {
  /**
   * Adapts an existing synchronous store. The caller keeps ownership: the
   * layer never closes it. Use this while `Queue`/`createApp` still own a
   * `Store` instance directly.
   */
  static readonly fromStore = (store: StorePort): Layer.Layer<JobStore> =>
    Layer.succeed(JobStore, fromPort(store));

  /**
   * Opens SQLite at `path` when the layer is built and closes it when the
   * layer's scope closes (including on interruption or build failure of a
   * downstream layer).
   */
  static readonly layerSqlite = (
    path: string = database,
  ): Layer.Layer<JobStore, StoreError> =>
    Layer.effect(JobStore, Effect.map(acquireSqliteStore(path), fromPort));

  /** In-memory fake with the same ordering and serialisation semantics.
   * Each layer build starts from the seed with fresh state. */
  static readonly layerMemory = (
    seed: {
      readonly jobs?: ReadonlyArray<Job>;
      readonly settings?: Settings;
    } = {},
  ): Layer.Layer<JobStore> => {
    // Snapshot eagerly: later mutation of the seed must not leak into builds.
    const snapshot = roundTrip(seed);
    return Layer.effect(JobStore, makeMemory(snapshot));
  };
}

export type JobStoreService = JobStore["Service"];

/** Scoped acquisition of the SQLite-backed `Store`. */
export const acquireSqliteStore = (path: string = database) =>
  Effect.acquireRelease(
    Effect.try({ try: () => new Store(path), catch: storeError("open") }),
    (store) => Effect.sync(() => store.close()),
  );

const fromPort = (store: StorePort): JobStoreService =>
  JobStore.of({
    jobs: Effect.try({ try: () => store.jobs(), catch: storeError("jobs") }),
    save: (job) =>
      Effect.try({ try: () => store.save(job), catch: storeError("save") }),
    remove: (id) =>
      Effect.try({ try: () => store.remove(id), catch: storeError("remove") }),
    settings: Effect.try({
      try: () => store.settings(),
      catch: storeError("settings"),
    }),
    saveSettings: (value) =>
      Effect.try({
        try: () => store.saveSettings(value),
        catch: storeError("saveSettings"),
      }),
  });

// Values cross a JSON boundary in SQLite; mirror that so the fake neither
// shares mutable references with callers nor keeps `undefined` fields.
const roundTrip = <A>(value: A): A => JSON.parse(JSON.stringify(value));

const makeMemory = Effect.fnUntraced(function* (seed: {
  readonly jobs?: ReadonlyArray<Job>;
  readonly settings?: Settings;
}) {
  const jobs = yield* Ref.make(
    new Map((seed.jobs ?? []).map((job) => [job.id, roundTrip(job)])),
  );
  const settings = yield* Ref.make(
    seed.settings ? roundTrip(seed.settings) : undefined,
  );
  return JobStore.of({
    jobs: Ref.get(jobs).pipe(
      Effect.map((all) =>
        [...all.values()]
          .map(roundTrip)
          .sort((a, b) => b.createdAt.localeCompare(a.createdAt)),
      ),
    ),
    save: (job) =>
      Ref.update(jobs, (all) => new Map(all).set(job.id, roundTrip(job))),
    remove: (id) =>
      Ref.update(jobs, (all) => {
        const next = new Map(all);
        next.delete(id);
        return next;
      }),
    settings: Ref.get(settings).pipe(
      Effect.map((value) => (value ? roundTrip(value) : defaultSettings())),
    ),
    saveSettings: (value) => Ref.set(settings, roundTrip(value)),
  });
});

/** Runs one store operation synchronously for `storePort`. Store failures
 * keep their `StoreError`; anything else (notably the `AsyncFiberError` that
 * `Effect.runSync` throws for an asynchronous implementation) is reported as
 * a `StoreError` for the operation, so callers see one error type. */
const runPortSync = <A>(
  operation: string,
  effect: Effect.Effect<A, StoreError>,
): A => {
  try {
    return Effect.runSync(effect);
  } catch (cause) {
    if (cause instanceof StoreError) throw cause;
    throw new StoreError({
      operation,
      message: `JobStore.${operation} must complete synchronously when used through storePort.`,
      cause,
    });
  }
};

/**
 * Synchronous view of the `JobStore` in context, for imperative callers such
 * as `Queue` (once it accepts a `StorePort`). This is an intentional
 * compatibility boundary: the operations must be synchronous Effects. A
 * service implementation that performs asynchronous work is not supported by
 * this adapter: the returned method throws a `StoreError` when called.
 * `close()` is a no-op: the layer scope owns lifetime.
 */
export const storePort: Effect.Effect<StorePort, never, JobStore> =
  JobStore.useSync((service) => ({
    jobs: () => runPortSync("jobs", service.jobs),
    save: (job) => runPortSync("save", service.save(job)),
    remove: (id) => runPortSync("remove", service.remove(id)),
    settings: () => runPortSync("settings", service.settings),
    saveSettings: (value) =>
      runPortSync("saveSettings", service.saveSettings(value)),
    close: () => {},
  }));
