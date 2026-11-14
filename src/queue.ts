import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  statSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import {
  Cause,
  Context,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Scope,
  Semaphore,
  type Fiber,
} from "effect";
import { explainError, FILE, META, PROGRESS } from "./engine";
import { createCaptureDirectory } from "./folders";
import type { StorePort } from "./store";
import { JobExecutor, type JobExecutorService } from "./effect/job-executor";
import { JobStore, storePort } from "./effect/job-store";
import { optionsKey } from "./lib/library";
import type { Job, Options, Settings } from "./types";

export { JobExecutor, type JobExecutorService } from "./effect/job-executor";

export const activeStatuses = new Set([
  "extracting",
  "downloading",
  "processing",
]);

const STOPPED =
  "nixi stopped before this download finished. Retry to resume any partial files.";

export type QueueOptions = {
  /** Runs each job's tools. Defaults to `JobExecutor.layerLive`
   * (yt-dlp, ffprobe and ffmpeg), built in the queue's own scope. */
  readonly executor?: JobExecutorService;
};

/** Runs a synchronous step as an Effect, keeping whatever it throws. */
const attempt = <A>(evaluate: () => A) =>
  Effect.try({ try: evaluate, catch: (error) => error });

const messageOf = (error: unknown, fallback: string) =>
  error instanceof Error ? error.message : fallback;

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
  private stopping = false;
  private started = false;
  private pumping = false;
  private repump = false;
  private closing: Promise<void> | undefined;
  private enqueueOrder = Date.now();
  private byId = new Map<string, Job>();
  private activeKeys = new Map<string, string>();
  private pending: string[] = [];
  private listeners = new Set<() => void>();
  private notification: ReturnType<typeof setTimeout> | undefined;
  private readonly scope: Scope.Closeable = Scope.makeUnsafe();
  private readonly slots: Semaphore.Semaphore;
  private readonly fibers: FiberSet.FiberSet<void, never>;
  private readonly executor: JobExecutorService;
  revision = Date.now();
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
    job.updatedAt = new Date().toISOString();
    this.store.save(job);
    this.changed();
  }
  add(urls: string[], options: Options) {
    if (this.queued + this.active + urls.length > 1000)
      throw new Error("The queue is full. Let some downloads finish first.");
    mkdirSync(this.settings.downloadDir, { recursive: true });
    const added: Job[] = [];
    let skipped = 0;
    for (const url of urls) {
      const key = optionsKey(url, options);
      if (this.activeKeys.has(key)) {
        skipped++;
        continue;
      }
      const id = crypto.randomUUID();
      const now = new Date().toISOString();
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
        directory: createCaptureDirectory(this.settings.downloadDir),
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
      this.save(job);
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
    job.status = "cancelled";
    job.speed = null;
    job.eta = null;
    this.save(job);
    this.releaseKey(job);
    this.pending = this.pending.filter((pending) => pending !== id);
    // Interruption stops the job's process; its slot is released once the
    // process has exited, which also starts the next queued job.
    this.running.get(id)?.interruptUnsafe();
    this.pump();
    return job;
  }
  retry(id: string) {
    const job = this.get(id);
    if (!["failed", "cancelled"].includes(job.status) || this.running.has(id))
      throw new Error("Wait for this download to stop before retrying.");
    if (this.activeKeys.has(optionsKey(job.url, job.options)))
      throw new Error(
        "This video is already queued or already downloading with these options.",
      );
    job.status = "queued";
    job.error = null;
    job.progress = 0;
    job.logs = "";
    job.queuedAt = ++this.enqueueOrder;
    this.pending = this.pending.filter((pending) => pending !== id);
    this.pending.push(id);
    this.activeKeys.set(optionsKey(job.url, job.options), id);
    this.save(job);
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
  private validateFilePath(job: Job, path: string) {
    // Do not follow a capture directory or any path component supplied by the
    // persisted job. realpath() alone would turn a symlink into an apparently
    // safe path and would make the check-and-use sequence racy.
    const directory = lstatSync(job.directory);
    if (directory.isSymbolicLink() || !directory.isDirectory())
      throw new Error("This capture folder is not a real directory.");
    const rel = relative(job.directory, path);
    if (!rel || rel.startsWith("..") || isAbsolute(rel))
      throw new Error("This file is outside the download folder.");
    let current = job.directory;
    const parts = rel.split(sep);
    for (const [index, part] of parts.entries()) {
      current = join(current, part);
      const entry = lstatSync(current);
      if (entry.isSymbolicLink())
        throw new Error("This file or its folder is a symlink.");
      if (index < parts.length - 1 && !entry.isDirectory())
        throw new Error("This file is outside the download folder.");
    }
    if (!lstatSync(path).isFile())
      throw new Error("This file is outside the download folder.");
  }
  file(job: Job, index: number) {
    const file = job.files[index];
    if (!file) throw new Error("File not found.");
    this.validateFilePath(job, file.path);
    return { ...file, path: file.path };
  }
  /** Open a validated capture file, protecting the final path component from
   * being swapped for a symlink between validation and open(). */
  openFile(job: Job, index: number) {
    const file = this.file(job, index);
    let fd: number | undefined;
    try {
      fd = openSync(file.path, constants.O_RDONLY | constants.O_NOFOLLOW);
      if (!fstatSync(fd).isFile())
        throw new Error("This is not a regular file.");
      return { ...file, fd };
    } catch (error) {
      if (fd !== undefined) closeSync(fd);
      throw error;
    }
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
        this.save(job);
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
        const directory = lstatSync(job.directory);
        if (directory.isSymbolicLink() || !directory.isDirectory())
          throw new Error("This capture folder is not a real directory.");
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
            )
              job.files.push({
                path: converted.filePath,
                name: basename(converted.filePath),
                size: statSync(converted.filePath).size,
              });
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
    this.save(job);
    if (this.running.get(job.id) === fiber) this.running.delete(job.id);
    this.releaseKey(job);
    this.writes.delete(job.id);
  }
  private line(job: Job, line: string) {
    if (job.status === "cancelled") return;
    try {
      if (line.startsWith(META)) {
        const [title, site, thumbnail] = line
          .slice(META.length)
          .split("\t")
          .map((s) => (s === "NA" ? null : JSON.parse(s)));
        if (typeof title === "string") job.title = title;
        if (typeof site === "string") job.site = site;
        if (typeof thumbnail === "string" && /^https?:\/\//.test(thumbnail))
          job.thumbnail = thumbnail;
        job.status = "downloading";
        job.progress = 0;
        this.save(job);
        return;
      }
      if (line.startsWith(PROGRESS)) {
        const p = JSON.parse(line.slice(PROGRESS.length));
        const total = Number(p.total_bytes || p.total_bytes_estimate);
        const downloaded = Number(p.downloaded_bytes);
        job.progress =
          total > 0 && Number.isFinite(downloaded)
            ? Math.min(100, Math.max(0, (downloaded / total) * 100))
            : 0;
        job.speed = Number.isFinite(p.speed) && p.speed > 0 ? p.speed : null;
        job.eta = Number.isFinite(p.eta) && p.eta >= 0 ? p.eta : null;
        job.status = p.status === "finished" ? "processing" : "downloading";
        if (Date.now() - (this.writes.get(job.id) || 0) > 1000) {
          this.save(job);
          this.writes.set(job.id, Date.now());
        }
        return;
      }
      if (line.startsWith(FILE)) {
        const path = JSON.parse(line.slice(FILE.length));
        if (typeof path !== "string") throw new Error("Invalid file path.");
        this.validateFilePath(job, path);
        const stat = statSync(path);
        if (!job.files.some((f) => f.path === path))
          job.files.push({ path, name: basename(path), size: stat.size });
        this.save(job);
        return;
      }
    } catch (error) {
      // Malformed progress output must not stop draining the child's streams.
      job.logs =
        `${job.logs}\n${error instanceof Error ? error.message : "Unable to read progress"}`.slice(
          -16_000,
        );
    }
    if (line) job.logs = `${job.logs}\n${line}`.slice(-16_000);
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
