import { mkdirSync, statSync } from "node:fs";
import { basename } from "node:path";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Scope,
  Schema,
  Semaphore,
  type Fiber,
} from "effect";
import {
  inspectContainedFile,
  openContainedFile,
  resolveCaptureDirectory,
  type OpenHooks,
} from "./contained-files";
import { explainError, FILE, META, PROGRESS } from "./engine";
import { createCaptureDirectory } from "./folders";
import type { StorePort } from "./store";
import { JobExecutor, type JobExecutorService } from "./effect/job-executor";
import { JobStore, storePort } from "./effect/job-store";
import { DownloadFile, isHttpUrl } from "./effect/validation";
import { optionsKey } from "./lib/library";
import { canRetryWithZen, optionsForUrl } from "./lib/youtube";
import type { Job, Options, Settings } from "./types";

export { JobExecutor, type JobExecutorService } from "./effect/job-executor";

export const activeStatuses = new Set([
  "extracting",
  "downloading",
  "processing",
]);

const STOPPED =
  "nixi stopped before this download finished. Retry to resume any partial files.";

export type QueueTime = {
  /** Returns epoch milliseconds. This is intentionally synchronous because
   * Queue's public API is synchronous (HTTP handlers call it directly). */
  readonly now: () => number;
};

const systemTime: QueueTime = { now: () => Date.now() };

export type QueueOptions = {
  /** Runs each job's tools. Defaults to `JobExecutor.layerLive`
   * (yt-dlp, ffprobe and ffmpeg), built in the queue's own scope. */
  readonly executor?: JobExecutorService;
  /** Clock for persisted timestamps, ordering and throttling. Inject this in
   * tests; production uses the system clock. */
  readonly time?: QueueTime;
};

/** Runs a synchronous step as an Effect, keeping whatever it throws. */
const attempt = <A>(evaluate: () => A) =>
  Effect.try({ try: evaluate, catch: (error) => error });

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

/** The JSON payloads emitted by yt-dlp on the queue's child-process protocol.
 * Keep these schemas at the process boundary: output is external input even
 * though it comes from a tool nixi started. */
export const MetaMessage = Schema.Tuple([
  Schema.NullOr(Schema.String),
  Schema.NullOr(Schema.String),
  Schema.NullOr(Schema.String),
]);
const ProgressNumber = Schema.NullOr(
  Schema.Finite.check(Schema.isGreaterThanOrEqualTo(0)),
);
export const ProgressMessage = Schema.Struct({
  // yt-dlp reports "downloading", "finished" and "error"; only "finished"
  // changes the job's state, so any status string is accepted.
  status: Schema.optional(Schema.NullOr(Schema.String)),
  total_bytes: Schema.optional(ProgressNumber),
  total_bytes_estimate: Schema.optional(ProgressNumber),
  downloaded_bytes: Schema.optional(ProgressNumber),
  speed: Schema.optional(ProgressNumber),
  eta: Schema.optional(ProgressNumber),
});
export const FileMessage = Schema.String;

type MetaValue = typeof MetaMessage.Type;
type ProtocolType = "META" | "PROGRESS" | "FILE";

/** Minimum interval between persisted diagnostics for one job and message
 * type, so a tool printing malformed lines in a loop cannot flood SQLite. */
const DIAGNOSTIC_SAVE_INTERVAL = 1000;
const LOG_LIMIT = 16_000;
type ProgressValue = typeof ProgressMessage.Type;

const decodeJson = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  payload: string,
): Effect.Effect<S["Type"], unknown> =>
  Effect.try({
    try: () => JSON.parse(payload) as unknown,
    catch: () => new Error("Invalid JSON in child-process message."),
  }).pipe(
    Effect.flatMap((value) =>
      Effect.fromResult(Schema.decodeUnknownResult(schema)(value)),
    ),
  );

const decodeMeta = (payload: string): Effect.Effect<MetaValue, unknown> =>
  Effect.gen(function* () {
    const fields = payload.split("\t");
    if (fields.length !== 3)
      return yield* Effect.fail(
        new Error("META message must contain title, site, and thumbnail."),
      );
    const values: unknown[] = [];
    for (const field of fields)
      values.push(
        yield* decodeJson(
          Schema.NullOr(Schema.String),
          field === "NA" ? "null" : field,
        ),
      );
    return yield* Effect.fromResult(
      Schema.decodeUnknownResult(MetaMessage)(values),
    );
  });

/**
 * Download queue.
 *
 * The public API is synchronous (HTTP handlers and tests call it directly),
 * and every state transition still happens synchronously on `this.jobs`.
 * Work is structured with Effect:
 *
 * - each launched job is one fiber in a `FiberSet` owned by the queue's
 *   `Scope`; the fiber runs the injected `JobExecutor` and persists its final
 *   state in an uninterruptible `onExit` finalizer;
 * - a `Semaphore` owns the concurrency slots, and a slot is only released
 *   once the job's fiber, and therefore its process, has fully stopped;
 * - `pending` keeps FIFO order, because cancellation and retry reorder work;
 * - cancelling interrupts a job's fiber, and closing the scope (`shutdown`)
 *   interrupts every fiber and waits for their finalizers.
 */
export class Queue {
  jobs: Job[];
  settings: Settings;
  private running = new Map<string, Fiber.Fiber<unknown, unknown>>();
  private writes = new Map<string, number>();
  private diagnostics = new Map<string, number>();
  private stopping = false;
  private started = false;
  private pumping = false;
  private repump = false;
  private closing: Promise<void> | undefined;
  private enqueueOrder = 0;
  private byId = new Map<string, Job>();
  private readonly time: QueueTime;
  private activeKeys = new Map<string, string>();
  private pending: string[] = [];
  private listeners = new Set<() => void>();
  private notification: ReturnType<typeof setTimeout> | undefined;
  private readonly scope: Scope.Closeable = Scope.makeUnsafe();
  private readonly slots: Semaphore.Semaphore;
  private readonly fibers: FiberSet.FiberSet<void, never>;
  private readonly executor: JobExecutorService;
  revision = 0;
  get subscriberCount() {
    return this.listeners.size;
  }
  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
  private changed() {
    this.revision++;
    if (!this.notification)
      this.notification = setTimeout(() => {
        this.notification = undefined;
        for (const listener of this.listeners) listener();
      }, 100);
  }
  constructor(
    readonly store: StorePort,
    options: QueueOptions = {},
  ) {
    this.time = options.time ?? systemTime;
    this.revision = this.time.now();
    this.enqueueOrder = this.time.now();
    try {
      this.settings = store.settings();
      this.jobs = store.jobs();
      this.byId = new Map(this.jobs.map((job) => [job.id, job]));
      this.enqueueOrder = this.jobs.reduce(
        (order, job) => Math.max(order, job.queuedAt || 0),
        this.enqueueOrder,
      );
      for (const job of this.jobs) {
        if (activeStatuses.has(job.status)) {
          job.status = "failed";
          job.error = STOPPED;
          this.save(job);
        }
      }
      this.indexPending();
      this.slots = Semaphore.makeUnsafe(this.settings.concurrency);
      // Scope finalizers run in reverse: job fibers stop before the executor's
      // resources are released.
      this.executor =
        options.executor ??
        Effect.runSync(
          Layer.build(JobExecutor.layerLive).pipe(
            Effect.map((context) => Context.get(context, JobExecutor)),
            Scope.provide(this.scope),
          ),
        );
      this.fibers = Effect.runSync(
        FiberSet.make<void, never>().pipe(Scope.provide(this.scope)),
      );
    } catch (error) {
      // A constructor cannot be returned to createApp for rollback. Close the
      // scope here so a failure after executor acquisition cannot leak it.
      // Closing is best effort: the construction error is what callers need.
      try {
        Effect.runSync(Scope.close(this.scope, Exit.fail(error)));
      } catch {
        // Ignored so it cannot mask `error`.
      }
      throw error;
    }
  }
  private indexPending() {
    this.pending = this.jobs
      .filter((job) => job.status === "queued")
      .reverse()
      .sort(
        (a, b) =>
          (a.queuedAt || Date.parse(a.createdAt)) -
          (b.queuedAt || Date.parse(b.createdAt)),
      )
      .map((job) => job.id);
    this.activeKeys = new Map(
      this.jobs
        .filter(
          (job) => job.status === "queued" || activeStatuses.has(job.status),
        )
        .map((job) => [optionsKey(job.url, job.options), job.id]),
    );
  }
  private releaseKey(job: Job) {
    const key = optionsKey(job.url, job.options);
    if (this.activeKeys.get(key) === job.id) this.activeKeys.delete(key);
  }
  start() {
    this.started = true;
    this.pump();
  }
  get active() {
    return this.running.size;
  }
  get progress() {
    const jobs = [...this.running.keys()]
      .map((id) => this.byId.get(id)!)
      .filter((job) => activeStatuses.has(job.status));
    return jobs.length
      ? jobs.reduce((total, job) => total + job.progress, 0) / jobs.length
      : 0;
  }
  get queued() {
    return this.jobs.filter((j) => j.status === "queued").length;
  }
  get(id: string) {
    const job = this.byId.get(id);
    if (!job) throw new Error("Download not found.");
    return job;
  }
  private save(job: Job) {
    job.updatedAt = new Date(this.time.now()).toISOString();
    this.store.save(job);
    this.changed();
  }
  add(urls: string[], defaults: Options) {
    if (this.queued + this.active + urls.length > 1000)
      throw new Error("The queue is full. Let some downloads finish first.");
    mkdirSync(this.settings.downloadDir, { recursive: true });
    const added: Job[] = [];
    let skipped = 0;
    for (const url of urls) {
      const options = optionsForUrl(url, defaults);
      const key = optionsKey(url, options);
      if (this.activeKeys.has(key)) {
        skipped++;
        continue;
      }
      const id = crypto.randomUUID();
      const timestamp = new Date(this.time.now());
      const now = timestamp.toISOString();
      const job: Job = {
        id,
        url,
        title:
          new URL(url).pathname.split("/").filter(Boolean).at(-1) ||
          "New download",
        site: new URL(url).hostname.replace(/^www\./, ""),
        thumbnail: null,
        status: "queued",
        options: { ...options },
        directory: createCaptureDirectory(this.settings.downloadDir, timestamp),
        progress: 0,
        speed: null,
        eta: null,
        files: [],
        error: null,
        logs: "",
        queuedAt: ++this.enqueueOrder,
        createdAt: now,
        updatedAt: now,
      };
      this.jobs.unshift(job);
      this.byId.set(id, job);
      this.pending.push(id);
      this.activeKeys.set(key, id);
      try {
        this.save(job);
      } catch (error) {
        // A failed first write must not leave an invisible, deduplicating job
        // stranded in the queue.
        this.jobs = this.jobs.filter((item) => item.id !== id);
        this.byId.delete(id);
        this.pending = this.pending.filter((item) => item !== id);
        this.releaseKey(job);
        throw error;
      }
      added.push(job);
    }
    this.pump();
    return { jobs: added, skipped };
  }
  updateSettings(value: Settings) {
    mkdirSync(value.downloadDir, { recursive: true });
    this.store.saveSettings(value);
    this.settings = value;
    // Shrinking never interrupts running jobs; it only delays new ones.
    Effect.runSync(this.slots.resize(value.concurrency));
    this.changed();
    this.pump();
  }
  cancel(id: string) {
    const job = this.get(id);
    if (job.status !== "queued" && !activeStatuses.has(job.status))
      throw new Error("This download has already stopped.");
    const previousStatus = job.status;
    job.status = "cancelled";
    job.speed = null;
    job.eta = null;
    try {
      this.save(job);
    } catch (error) {
      job.status = previousStatus;
      throw error;
    }
    this.releaseKey(job);
    this.pending = this.pending.filter((pending) => pending !== id);
    // Interruption stops the job's process; its slot is released once the
    // process has exited, which also starts the next queued job.
    this.running.get(id)?.interruptUnsafe();
    this.pump();
    return job;
  }
  retry(id: string, browser?: "zen") {
    const job = this.get(id);
    if (!["failed", "cancelled"].includes(job.status) || this.running.has(id))
      throw new Error("Wait for this download to stop before retrying.");
    if (browser && !canRetryWithZen(job))
      throw new Error(
        "Retry with Zen requires a failed signed-out YouTube download.",
      );
    const options: Options = browser
      ? { ...job.options, cookiesBrowser: browser }
      : job.options;
    const key = optionsKey(job.url, options);
    if (this.activeKeys.has(key))
      throw new Error(
        "This video is already queued or already downloading with these options.",
      );
    const previous = { ...job };
    job.options = options;
    job.status = "queued";
    job.error = null;
    job.progress = 0;
    job.logs = "";
    job.queuedAt = ++this.enqueueOrder;
    this.pending = this.pending.filter((pending) => pending !== id);
    this.pending.push(id);
    this.activeKeys.set(key, id);
    try {
      this.save(job);
    } catch (error) {
      Object.assign(job, previous);
      this.pending = this.pending.filter((pending) => pending !== id);
      this.activeKeys.delete(key);
      throw error;
    }
    this.pump();
    return job;
  }
  remove(id: string) {
    const job = this.get(id);
    if (
      job.status === "queued" ||
      activeStatuses.has(job.status) ||
      this.running.has(id)
    )
      throw new Error("Cancel the download before removing it.");
    this.store.remove(id);
    this.jobs = this.jobs.filter((j) => j.id !== id);
    this.writes.delete(id);
    this.forgetDiagnostics(id);
    this.byId.delete(id);
    this.changed();
  }
  clearHistory() {
    for (const job of [...this.jobs])
      if (
        !["queued", "extracting", "downloading", "processing"].includes(
          job.status,
        ) &&
        !this.running.has(job.id)
      )
        this.remove(job.id);
  }
  /** Checks that `path` is a regular file inside the job's capture folder,
   * reached without symlinks (see `contained-files.ts` for the threat model). */
  private validateFilePath(job: Job, path: string) {
    return inspectContainedFile(job.directory, path);
  }
  file(job: Job, index: number) {
    const file = job.files[index];
    if (!file) throw new Error("File not found.");
    this.validateFilePath(job, file.path);
    return { ...file, path: file.path };
  }
  /**
   * Opens a capture file for reading. The descriptor is verified to be the
   * checked regular file, and on macOS the kernel refuses the open if any
   * folder on its symlink-free path was swapped for a symlink in between.
   * The caller owns (and must close) `fd`.
   */
  openFile(job: Job, index: number, hooks?: OpenHooks) {
    const file = job.files[index];
    if (!file) throw new Error("File not found.");
    const opened = openContainedFile(job.directory, file.path, hooks);
    return { ...file, path: opened.path, fd: opened.fd, size: opened.size };
  }
  private pump() {
    if (this.stopping || !this.started) return;
    // A job can finish synchronously inside `dispatch` (for example when its
    // tool cannot start) and pump again from its finalizer; fold that into
    // the outer loop instead of recursing once per failed job.
    if (this.pumping) {
      this.repump = true;
      return;
    }
    this.pumping = true;
    try {
      do {
        this.repump = false;
        Effect.runSync(this.dispatch);
      } while (this.repump && !this.stopping);
    } finally {
      this.pumping = false;
    }
  }
  /** Starts queued jobs, oldest first, while slots are free. Synchronous:
   * each job's fiber runs immediately until its first asynchronous step. */
  private readonly dispatch: Effect.Effect<void> = Effect.gen(
    { self: this },
    function* () {
      while (!this.stopping && this.pending.length) {
        if (!(yield* this.slots.takeIfAvailable(1))) return;
        const job = this.byId.get(this.pending.shift()!);
        if (!job || job.status !== "queued") {
          yield* this.slots.release(1);
          continue;
        }
        job.status = "extracting";
        job.error = null;
        try {
          this.save(job);
        } catch (error) {
          job.status = "failed";
          job.error = messageOf(error, "Unable to save queued job.");
          this.releaseKey(job);
          this.saveFromOutput(job);
          yield* this.slots.release(1);
          continue;
        }
        yield* FiberSet.run(this.fibers, this.lifecycle(job));
      }
    },
  );
  /** One job, from directory preparation to its persisted final state. Owns
   * one slot, which is returned only after every finalizer has run. */
  private lifecycle(job: Job): Effect.Effect<void> {
    return Effect.withFiber((fiber) => {
      this.running.set(job.id, fiber);
      return this.execute(job).pipe(
        Effect.provideService(JobExecutor, this.executor),
        Effect.onExit((exit) =>
          Effect.sync(() => this.settle(job, fiber, exit)).pipe(
            Effect.andThen(this.slots.release(1)),
            Effect.andThen(Effect.sync(() => this.pump())),
          ),
        ),
        // The outcome is recorded on the job; the fiber itself never fails.
        Effect.ignoreCause,
      );
    });
  }
  private execute(job: Job): Effect.Effect<void, unknown, JobExecutor> {
    return Effect.gen({ self: this }, function* () {
      const executor = yield* JobExecutor;
      const onLine = (line: string) => this.line(job, line);
      yield* attempt(() => {
        mkdirSync(job.directory, { recursive: true });
        resolveCaptureDirectory(job.directory);
      });
      const result = yield* executor.download(job, onLine);
      if (job.status === "cancelled") return;
      if (result.code !== 0 || !job.files.length) {
        job.status = "failed";
        job.error =
          result.code === 0
            ? "yt-dlp finished without creating a media file."
            : explainError(result.stderr, job.options.cookiesBrowser);
        return;
      }
      if (this.stopping)
        return yield* Effect.fail(new Error("nixi is stopping."));
      if (job.options.format === "video" || job.options.format === "original") {
        job.status = "processing";
        job.speed = null;
        job.eta = null;
        this.save(job);
        // Conversions may append companion files; only convert the sources.
        const sourceFiles = job.files.length;
        for (let index = 0; index < sourceFiles; index++) {
          if (this.halted(job)) return;
          const file = yield* attempt(() => this.file(job, index));
          const converted = yield* executor.convert(job, file.path, onLine);
          yield* attempt(() => {
            if (
              converted.filePath &&
              converted.filePath !== file.path &&
              !job.files.some((f) => f.path === converted.filePath)
            ) {
              // Conversion tools are external processes: never trust their
              // reported output path, even when the source was contained.
              this.validateFilePath(job, converted.filePath);
              job.files.push({
                path: converted.filePath,
                name: basename(converted.filePath),
                size: statSync(converted.filePath).size,
              });
            }
            job.files[index].size = statSync(file.path).size;
          });
        }
        if (this.halted(job)) return;
      }
      job.status = "completed";
      job.progress = 100;
    });
  }
  private halted(job: Job) {
    return job.status === "cancelled" || this.stopping;
  }
  /** Records how a job's fiber ended. Runs uninterruptibly, exactly once. */
  private settle(
    job: Job,
    fiber: Fiber.Fiber<unknown, unknown>,
    exit: Exit.Exit<void, unknown>,
  ) {
    if (Exit.isFailure(exit) && job.status !== "cancelled") {
      job.status = "failed";
      job.error = Cause.hasInterruptsOnly(exit.cause)
        ? STOPPED
        : messageOf(Cause.squash(exit.cause), "Download failed.");
    }
    // Whatever the job was doing when nixi stopped, keep the partial files
    // and make it retryable.
    if (
      this.stopping &&
      job.status !== "completed" &&
      job.status !== "cancelled"
    ) {
      job.status = "failed";
      job.error = STOPPED;
    }
    job.speed = null;
    job.eta = null;
    // Settlement must never prevent slot release or bookkeeping cleanup.
    // Output failures are retained in memory and retried by later saves.
    this.saveFromOutput(job);
    if (this.running.get(job.id) === fiber) this.running.delete(job.id);
    this.releaseKey(job);
    this.writes.delete(job.id);
    this.forgetDiagnostics(job.id);
  }
  private appendLog(job: Job, text: string) {
    job.logs = `${job.logs}\n${text}`.slice(-LOG_LIMIT);
  }
  private forgetDiagnostics(id: string) {
    for (const type of ["META", "PROGRESS", "FILE"] as const)
      this.diagnostics.delete(`${id}\t${type}`);
  }
  /**
   * Saves from inside a child's output listener. That listener runs on the
   * process's stream, so a store failure (SQLITE_FULL, a busy database, an
   * I/O error) must be recorded on the job rather than thrown: an exception
   * there would escape the stream and stop nixi. The job's in-memory state
   * stays current, and the next successful save persists it.
   */
  private saveFromOutput(job: Job) {
    try {
      this.save(job);
    } catch (error) {
      this.appendLog(
        job,
        `Unable to save download state: ${messageOf(error, String(error))}`,
      );
      this.changed();
    }
  }
  /** Decodes one protocol line and applies it to `job`. Throws, before
   * changing anything, when the message is malformed. Returns whether the
   * change must be saved now or may be throttled. */
  private apply(job: Job, type: ProtocolType, line: string) {
    if (type === "META") {
      const [title, site, thumbnail] = Effect.runSync(
        decodeMeta(line.slice(META.length)),
      );
      if (typeof title === "string") job.title = title;
      if (typeof site === "string") job.site = site;
      // The same rule the persisted-job loader applies, so a saved thumbnail
      // is always one that can be read back.
      if (typeof thumbnail === "string" && isHttpUrl(thumbnail))
        job.thumbnail = thumbnail;
      job.status = "downloading";
      job.progress = 0;
      return "now" as const;
    }
    if (type === "PROGRESS") {
      const p: ProgressValue = Effect.runSync(
        decodeJson(ProgressMessage, line.slice(PROGRESS.length)),
      );
      const total = Number(p.total_bytes || p.total_bytes_estimate);
      const downloaded = Number(p.downloaded_bytes);
      job.progress =
        total > 0 && Number.isFinite(downloaded)
          ? Math.min(100, Math.max(0, (downloaded / total) * 100))
          : 0;
      job.speed = typeof p.speed === "number" && p.speed > 0 ? p.speed : null;
      job.eta = typeof p.eta === "number" && p.eta >= 0 ? p.eta : null;
      job.status = p.status === "finished" ? "processing" : "downloading";
      return "throttled" as const;
    }
    const path: string = Effect.runSync(
      decodeJson(FileMessage, line.slice(FILE.length)),
    );
    this.validateFilePath(job, path);
    // Validate with the persisted schema so a saved file entry can always be
    // read back (Store.jobs() skips rows that fail it).
    const file = Effect.runSync(
      Effect.fromResult(
        Schema.decodeUnknownResult(DownloadFile)({
          path,
          name: basename(path),
          size: statSync(path).size,
        }),
      ),
    );
    if (!job.files.some((f) => f.path === path)) job.files.push({ ...file });
    return "now" as const;
  }
  private line(job: Job, line: string) {
    if (job.status === "cancelled") return;
    const type: ProtocolType | undefined = line.startsWith(META)
      ? "META"
      : line.startsWith(PROGRESS)
        ? "PROGRESS"
        : line.startsWith(FILE)
          ? "FILE"
          : undefined;
    if (!type) {
      if (line) this.appendLog(job, line);
      return;
    }
    let persist: "now" | "throttled";
    try {
      persist = this.apply(job, type, line);
    } catch (error) {
      // Malformed child output must not stop draining its streams. Persist the
      // diagnostic promptly so a crash or hung process cannot hide it, but at
      // most once per interval for each message type.
      this.appendLog(
        job,
        `Invalid ${type} message: ${messageOf(error, "Unable to decode message.")}`,
      );
      const key = `${job.id}\t${type}`;
      const now = this.time.now();
      const last = this.diagnostics.get(key);
      if (last === undefined || now - last >= DIAGNOSTIC_SAVE_INTERVAL) {
        this.diagnostics.set(key, now);
        this.saveFromOutput(job);
      }
      return;
    }
    if (persist === "now") return this.saveFromOutput(job);
    const now = this.time.now();
    if (now - (this.writes.get(job.id) || 0) > 1000) {
      this.writes.set(job.id, now);
      this.saveFromOutput(job);
    }
  }
  /**
   * Stops the queue: no further jobs start, every job fiber is interrupted
   * (which stops its process and waits for it to exit), interrupted jobs are
   * persisted as failed-but-retryable, then the executor is released.
   * Idempotent; concurrent callers share one shutdown.
   */
  shutdown(): Promise<void> {
    return (this.closing ??= Effect.runPromise(
      Effect.suspend(() => {
        this.stopping = true;
        return Scope.close(this.scope, Exit.void);
      }).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            clearTimeout(this.notification);
            this.notification = undefined;
            this.listeners.clear();
          }),
        ),
      ),
    ));
  }
  /** `shutdown` as an Effect, for use as a scope finalizer. */
  readonly close: Effect.Effect<void> = Effect.promise(() => this.shutdown());
}

/**
 * Creates a queue whose lifetime is the current `Scope`: closing the scope
 * shuts the queue down. Jobs run with the `JobExecutor` in context.
 */
export const makeQueue = Effect.fnUntraced(function* (store: StorePort) {
  const executor = yield* JobExecutor;
  return yield* Effect.acquireRelease(
    Effect.sync(() => new Queue(store, { executor })),
    (queue) => queue.close,
  );
});

/** The download queue as a scoped service over `JobStore` and `JobExecutor`. */
export class DownloadQueue extends Context.Service<DownloadQueue, Queue>()(
  "nixi/queue/DownloadQueue",
) {
  static readonly layer: Layer.Layer<
    DownloadQueue,
    never,
    JobStore | JobExecutor
  > = Layer.effect(DownloadQueue, Effect.flatMap(storePort, makeQueue));
}
