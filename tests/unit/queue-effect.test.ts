import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { JobStore, storePort } from "../../src/effect/job-store";
import {
  ProcessRunnerLive,
  ToolSpawnError,
  type ProcessResult,
} from "../../src/effect/services";
import { explainError, FILE, META, PROGRESS } from "../../src/engine";
import { MediaFiles, MediaTools } from "../../src/media";
import {
  DownloadQueue,
  JobExecutor,
  makeQueue,
  Queue,
  type JobExecutorService,
} from "../../src/queue";
import { Store } from "../../src/store";
import type { Job, Options } from "../../src/types";

const STOPPED = /nixi stopped before this download finished/;
const audio: Options = {
  format: "mp3",
  quality: "best",
  cookiesBrowser: "none",
  playlist: false,
  subtitles: false,
};
const video: Options = { ...audio, format: "video" };
const original: Options = { ...audio, format: "original" };

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "nixi-queue-effect-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

type Run = {
  readonly job: Job;
  readonly kind: "download" | "convert";
  readonly path?: string;
  interrupted: boolean;
  /** Completes the tool run with a result. */
  finish(result?: Partial<ProcessResult> & { filePath?: string }): void;
  /** Lets the run finish stopping once interrupted (only with `slowStop`). */
  stopped(): void;
};

/**
 * A scripted executor. Every run waits for the test; interrupting a run marks
 * it and, with `slowStop`, keeps it "stopping" until the test calls
 * `stopped()`, like a process that takes time to exit.
 */
function scripted(options: { slowStop?: boolean } = {}) {
  const runs: Run[] = [];
  const tool = (job: Job, kind: Run["kind"], path?: string) =>
    Effect.callback<ProcessResult & { filePath?: string }>((resume) => {
      let exited = false;
      let release = () => {};
      const run: Run = {
        job,
        kind,
        path,
        interrupted: false,
        finish: (result = {}) =>
          resume(Effect.succeed({ code: 0, stderr: "", ...result })),
        stopped: () => {
          exited = true;
          release();
        },
      };
      runs.push(run);
      return Effect.suspend(() => {
        run.interrupted = true;
        return options.slowStop && !exited
          ? Effect.promise(() => new Promise<void>((r) => (release = r)))
          : Effect.void;
      });
    });
  const executor = JobExecutor.of({
    download: (job) => tool(job, "download"),
    convert: (job, path) =>
      tool(job, "convert", path).pipe(
        Effect.map((result) => ({
          ...result,
          filePath: result.filePath ?? path,
        })),
      ),
  });
  return { runs, executor };
}

function setup(executor: JobExecutorService, concurrency = 1) {
  const store = new Store(":memory:");
  const queue = new Queue(store, { executor });
  queue.updateSettings({
    ...queue.settings,
    downloadDir: tempDir(),
    concurrency,
  });
  cleanups.push(async () => {
    await queue.shutdown();
    store.close();
  });
  return { queue, store };
}

const urls = (...names: string[]) =>
  names.map((name) => `https://example.com/${name}`);
/** Gives a job a downloaded file, as yt-dlp's FILE lines would. */
const withFile = (job: Job, name = "clip.webm") => {
  const path = join(job.directory, name);
  writeFileSync(path, "partial");
  job.files.push({ path, name, size: 0 });
  return path;
};
const started = (runs: Run[]) => runs.map((run) => run.job.url);

test("runs at most `concurrency` jobs in FIFO order and follows resized slots", async () => {
  const { runs, executor } = scripted();
  const { queue } = setup(executor, 2);
  const jobs = queue.add(urls("a", "b", "c", "d", "e", "f"), audio).jobs;
  queue.start();
  expect(started(runs)).toEqual(urls("a", "b"));
  expect(queue.active).toBe(2);

  runs[0].finish();
  await tick();
  expect(jobs[0].status).toBe("failed");
  expect(jobs[0].error).toBe("yt-dlp finished without creating a media file.");
  expect(started(runs)).toEqual(urls("a", "b", "c"));

  queue.updateSettings({ ...queue.settings, concurrency: 3 });
  expect(started(runs)).toEqual(urls("a", "b", "c", "d"));

  // Shrinking never interrupts running work; it delays new work.
  queue.updateSettings({ ...queue.settings, concurrency: 1 });
  withFile(runs[1].job);
  runs[1].finish();
  runs[2].finish({ code: 1, stderr: "ERROR: Unsupported URL" });
  await tick();
  expect(jobs[1].status).toBe("completed");
  expect(jobs[2].status).toBe("failed");
  expect(jobs[2].error).toBe(explainError("ERROR: Unsupported URL", "none"));
  expect(runs.some((run) => run.interrupted)).toBe(false);
  expect(started(runs)).toEqual(urls("a", "b", "c", "d"));

  runs[3].finish();
  await tick();
  expect(started(runs)).toEqual(urls("a", "b", "c", "d", "e"));
  expect(queue.active).toBe(1);
});

test("cancelling a running job interrupts its executor and keeps the slot until it stops", async () => {
  const { runs, executor } = scripted({ slowStop: true });
  const { queue, store } = setup(executor);
  const [first, second] = queue.add(urls("a", "b"), audio).jobs;
  queue.start();

  queue.cancel(first.id);
  expect(runs[0].interrupted).toBe(true);
  expect(first.status).toBe("cancelled");
  expect(store.jobs().find((job) => job.id === first.id)?.status).toBe(
    "cancelled",
  );
  await tick();
  expect(queue.active).toBe(1);
  expect(second.status).toBe("queued");
  expect(() => queue.retry(first.id)).toThrow(/Wait for this download/);

  runs[0].stopped();
  await tick();
  expect(queue.active).toBe(1);
  expect(second.status).toBe("extracting");
  expect(first.status).toBe("cancelled");
  expect(started(runs)).toEqual(urls("a", "b"));
  runs[1].stopped();
});

test("a cancelled queued job never reaches the executor", async () => {
  const { runs, executor } = scripted();
  const { queue } = setup(executor);
  const [first, second, third] = queue.add(urls("a", "b", "c"), audio).jobs;
  queue.cancel(second.id);
  queue.start();
  runs[0].finish();
  await tick();
  expect(started(runs)).toEqual([first.url, third.url]);
  expect(second.status).toBe("cancelled");
});

test("shutdown interrupts every job, waits for cleanup, and keeps partial files retryable", async () => {
  const { runs, executor } = scripted({ slowStop: true });
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const queue = new Queue(store, { executor });
  queue.updateSettings({
    ...queue.settings,
    downloadDir: tempDir(),
    concurrency: 2,
  });
  const [first, second, waiting] = queue.add(urls("a", "b", "c"), audio).jobs;
  queue.start();
  const partial = withFile(first);
  const listener = vi.fn();
  queue.subscribe(listener);

  const shutdown = queue.shutdown();
  expect(queue.shutdown()).toBe(shutdown);
  let done = false;
  void shutdown.then(() => (done = true));
  expect(runs.map((run) => run.interrupted)).toEqual([true, true]);
  await tick();
  expect(done).toBe(false);
  expect(queue.active).toBe(2);

  for (const run of runs) run.stopped();
  await shutdown;
  expect(queue.active).toBe(0);
  expect(queue.subscriberCount).toBe(0);
  expect(listener).not.toHaveBeenCalled();
  for (const job of [first, second]) {
    expect(job.status).toBe("failed");
    expect(job.error).toMatch(STOPPED);
  }
  expect(waiting.status).toBe("queued");

  // No work starts after shutdown.
  queue.start();
  const late = queue.add(urls("d"), audio).jobs[0];
  expect(runs).toHaveLength(2);
  queue.cancel(late.id);

  // Reopening keeps the capture folder and its partial file, so a retry
  // resumes in place, and FIFO order still puts the waiting job first.
  const persisted = store.jobs().find((job) => job.id === first.id)!;
  expect(persisted.files.map((file) => file.path)).toEqual([partial]);
  const restored = new Queue(store, { executor });
  cleanups.push(() => restored.shutdown());
  restored.updateSettings({ ...restored.settings, concurrency: 1 });
  restored.retry(first.id);
  restored.start();
  expect(runs[2].job.id).toBe(waiting.id);
  runs[2].finish();
  await tick();
  expect(runs[3].job.id).toBe(first.id);
  expect(runs[3].job.directory).toBe(first.directory);
  expect(runs[3].job.files.map((file) => file.path)).toEqual([partial]);
  for (const run of runs.slice(2)) run.stopped();
});

test("persists each state transition, converting files inside the job's fiber", async () => {
  const { runs, executor } = scripted();
  const { queue, store } = setup(executor);
  const statuses: string[] = [];
  const save = store.save.bind(store);
  vi.spyOn(store, "save").mockImplementation((job) => {
    if (statuses.at(-1) !== job.status) statuses.push(job.status);
    save(job);
  });
  const job = queue.add(urls("a"), original).jobs[0];
  queue.start();
  const source = withFile(job, "clip.webm");
  const companion = join(job.directory, "clip.mac.mp4");
  runs[0].finish();
  await tick();
  expect(job.status).toBe("processing");
  expect(runs[1]).toMatchObject({ kind: "convert", path: source });
  writeFileSync(companion, "converted");
  runs[1].finish({ filePath: companion });
  await tick();
  expect(statuses).toEqual(["queued", "extracting", "processing", "completed"]);
  const persisted = store.jobs()[0];
  expect(persisted.progress).toBe(100);
  expect(persisted.files.map((file) => [file.name, file.size])).toEqual([
    ["clip.webm", 7],
    ["clip.mac.mp4", 9],
  ]);
});

test("executor failures are recorded and the queue keeps draining without recursion", async () => {
  let calls = 0;
  const executor = JobExecutor.of({
    download: () => {
      calls++;
      return calls % 2
        ? Effect.fail(
            new ToolSpawnError({
              executable: "yt-dlp",
              message: "spawn failed",
              retryable: false,
            }),
          )
        : Effect.die(new Error("tool crashed"));
    },
    convert: () => Effect.die("unused"),
  });
  const { queue } = setup(executor);
  const count = 400;
  const jobs = queue.add(
    Array.from({ length: count }, (_, i) => `https://example.com/${i}`),
    audio,
  ).jobs;
  queue.start();
  expect(calls).toBe(count);
  expect(queue.active).toBe(0);
  expect(jobs.map((job) => job.error)).toEqual(
    jobs.map((_, i) => (i % 2 ? "tool crashed" : "spawn failed")),
  );
  // Failed jobs released their keys and can be retried.
  expect(queue.retry(jobs[0].id).status).toBe("failed");
  expect(jobs[0].error).toBe("spawn failed");
});

test("makeQueue ties the queue to a scope and runs over the JobStore service", async () => {
  const { runs, executor } = scripted();
  const downloadDir = tempDir();
  const program = Effect.gen(function* () {
    const store = yield* JobStore;
    const job = yield* Effect.scoped(
      Effect.gen(function* () {
        const queue = yield* makeQueue(yield* storePort);
        queue.updateSettings({ ...queue.settings, downloadDir });
        queue.start();
        return queue.add(urls("a"), audio).jobs[0];
      }),
    );
    return (yield* store.jobs).find((stored) => stored.id === job.id);
  });
  const stored = await Effect.runPromise(
    program.pipe(
      Effect.provide(
        Layer.mergeAll(
          JobStore.layerMemory(),
          Layer.succeed(JobExecutor, executor),
        ),
      ),
    ),
  );
  expect(runs[0].interrupted).toBe(true);
  expect(stored?.status).toBe("failed");
  expect(stored?.error).toMatch(STOPPED);
});

test("DownloadQueue.layer provides a queue that shuts down with its layer", async () => {
  const { runs, executor } = scripted();
  const downloadDir = tempDir();
  const job = await Effect.runPromise(
    Effect.gen(function* () {
      const queue = yield* DownloadQueue;
      queue.updateSettings({ ...queue.settings, downloadDir });
      queue.start();
      return queue.add(urls("a"), audio).jobs[0];
    }).pipe(
      Effect.provide(
        DownloadQueue.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              JobStore.layerMemory(),
              Layer.succeed(JobExecutor, executor),
            ),
          ),
        ),
      ),
    ),
  );
  expect(runs[0].interrupted).toBe(true);
  expect(job.status).toBe("failed");
});

// ---------------------------------------------------------------------------
// The default executor, with injected process and media services
// ---------------------------------------------------------------------------

type Spawned = {
  executable: string;
  args: string[];
  onLine: (line: string) => void;
  finish: (result: ProcessResult) => void;
  cancel: ReturnType<typeof vi.fn>;
};

function liveExecutor(ytDlp: string | null) {
  const spawned: Spawned[] = [];
  const runner = ProcessRunnerLive((executable, args, onLine) => {
    let finish!: Spawned["finish"];
    const done = new Promise<ProcessResult>((resolve) => (finish = resolve));
    const cancel = vi.fn(() => finish({ code: 1, stderr: "stopped" }));
    spawned.push({ executable, args, onLine, finish, cancel });
    return { done, cancel };
  });
  const layer = JobExecutor.layer(ytDlp).pipe(
    Layer.provide(
      Layer.mergeAll(
        runner,
        MediaFiles.layer,
        Layer.succeed(
          MediaTools,
          MediaTools.of({ ffmpeg: null, ffprobe: null }),
        ),
      ),
    ),
  );
  const executor = Effect.runSync(
    Effect.gen(function* () {
      return yield* JobExecutor;
    }).pipe(Effect.provide(layer)),
  );
  return { spawned, executor };
}

test("the default executor runs yt-dlp through ProcessRunner and stops it on cancel", async () => {
  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  const { queue } = setup(executor);
  const [first, second] = queue.add(urls("a", "b"), audio).jobs;
  queue.start();
  expect(spawned[0].executable).toBe("/fake/yt-dlp");
  expect(spawned[0].args).toContain(first.directory);
  expect(spawned[0].args.at(-1)).toBe(first.url);

  queue.cancel(first.id);
  expect(spawned[0].cancel).toHaveBeenCalled();
  await tick();
  expect(first.status).toBe("cancelled");

  spawned[1].finish({ code: 1, stderr: "ERROR: HTTP Error 404" });
  await tick();
  expect(second.status).toBe("failed");
  expect(second.error).toBe(explainError("ERROR: HTTP Error 404", "none"));
  expect(spawned[1].cancel).not.toHaveBeenCalled();
});

test("queue child-process protocol decodes metadata and progress safely", async () => {
  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  const { queue, store } = setup(executor);
  const job = queue.add(urls("protocol"), audio).jobs[0];
  queue.start();
  await tick();
  spawned[0].onLine(
    `${META}${JSON.stringify("A title")}\t${JSON.stringify("YouTube")}\t${JSON.stringify("https://example.com/thumb.jpg")}`,
  );
  spawned[0].onLine(
    `${PROGRESS}${JSON.stringify({
      status: "downloading",
      total_bytes: 200,
      downloaded_bytes: 50,
      speed: 100,
      eta: 2,
    })}`,
  );
  expect(job.title).toBe("A title");
  expect(job.site).toBe("YouTube");
  expect(job.thumbnail).toBe("https://example.com/thumb.jpg");
  expect(job.status).toBe("downloading");
  expect(job.progress).toBe(25);
  expect(job.speed).toBe(100);
  expect(job.eta).toBe(2);

  spawned[0].onLine(`${META}{"title":42}`);
  spawned[0].onLine(`${PROGRESS}{"downloaded_bytes":"not-a-number"}`);
  spawned[0].onLine(`${FILE}{"path":"/tmp/not-a-path"}`);
  const persisted = store.jobs()[0];
  expect(persisted.logs).toContain("Invalid META message");
  expect(persisted.logs).toContain("Invalid PROGRESS message");
  expect(persisted.logs).toContain("Invalid FILE message");
  expect(job.status).toBe("downloading");
});

test("store failures while reading child output are recorded, not thrown", async () => {
  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  const store = new Store(":memory:");
  let broken = false;
  const flaky = Object.assign(Object.create(store), {
    save(job: Job) {
      if (broken) throw new Error("SQLITE_FULL: database or disk is full");
      store.save(job);
    },
  }) as Store;
  const queue = new Queue(flaky, { executor });
  queue.updateSettings({ ...queue.settings, downloadDir: tempDir() });
  cleanups.push(async () => {
    broken = false;
    await queue.shutdown();
    store.close();
  });
  const job = queue.add(urls("full-disk"), audio).jobs[0];
  queue.start();
  await tick();
  broken = true;
  const path = join(job.directory, "clip.webm");
  writeFileSync(path, "media");
  const lines = [
    `${META}${JSON.stringify("Title")}\t${JSON.stringify("Site")}\tNA`,
    `${PROGRESS}${JSON.stringify({ status: "downloading", downloaded_bytes: 1, total_bytes: 4 })}`,
    `${FILE}${JSON.stringify(path)}`,
    `${META}not json`,
  ];
  for (const line of lines) expect(() => spawned[0].onLine(line)).not.toThrow();
  // Valid messages still update the job in memory.
  expect(job.title).toBe("Title");
  expect(job.progress).toBe(25);
  expect(job.files.map((file) => file.path)).toEqual([path]);
  expect(job.logs).toContain(
    "Unable to save download state: SQLITE_FULL: database or disk is full",
  );
  // A store failure is not reported as a protocol error.
  expect(job.logs.match(/Invalid META message/g)).toHaveLength(1);
  expect(job.logs).not.toMatch(/Invalid (PROGRESS|FILE) message/);

  // Once the store recovers, the next save persists the current state.
  broken = false;
  spawned[0].finish({ code: 0, stderr: "" });
  await tick();
  const persisted = store.jobs()[0];
  expect(persisted.status).toBe("completed");
  expect(persisted.title).toBe("Title");
  expect(persisted.logs).toContain("Unable to save download state");
});

test("metadata the queue saves is readable after a reload", async () => {
  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  const { queue, store } = setup(executor);
  const job = queue.add(urls("round-trip"), audio).jobs[0];
  queue.start();
  await tick();
  spawned[0].onLine(
    `${META}${JSON.stringify("Clip")}\t${JSON.stringify("Site")}\t${JSON.stringify("https://user:token@cdn.example.com/t.jpg")}`,
  );
  // Credentials are rejected by the same rule the loader applies.
  expect(job.thumbnail).toBeNull();
  spawned[0].onLine(
    `${META}${JSON.stringify("Clip")}\t${JSON.stringify("Site")}\t${JSON.stringify("https://cdn.example.com/t.jpg")}`,
  );
  const path = join(job.directory, "clip (1).webm");
  writeFileSync(path, "media");
  spawned[0].onLine(`${FILE}${JSON.stringify(path)}`);
  spawned[0].onLine(
    `${PROGRESS}${JSON.stringify({ status: "finished", downloaded_bytes: 5, total_bytes: 5 })}`,
  );
  spawned[0].finish({ code: 0, stderr: "" });
  await tick();
  expect(job.status).toBe("completed");
  expect(store.jobs()).toEqual([JSON.parse(JSON.stringify(job))]);
  expect(store.invalidRows).toEqual([]);
});

test("legacy rows with an unreadable thumbnail stay in history", () => {
  const store = new Store(":memory:");
  cleanups.push(() => store.close());
  const now = "2026-01-01T00:00:00.000Z";
  store.save({
    id: "legacy",
    url: "https://example.com/legacy",
    title: "legacy",
    site: "example.com",
    thumbnail: "https://user:token@cdn.example.com/t.jpg",
    status: "completed",
    options: audio,
    directory: tempDir(),
    progress: 100,
    speed: null,
    eta: null,
    files: [],
    error: null,
    logs: "",
    createdAt: now,
    updatedAt: now,
  });
  expect(store.jobs().map((job) => [job.id, job.thumbnail])).toEqual([
    ["legacy", null],
  ]);
  expect(store.invalidRows).toEqual([]);
});

test("progress errors decode, and malformed-line diagnostics are throttled", async () => {
  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  let now = Date.parse("2026-01-01T00:00:00.000Z");
  const store = new Store(":memory:");
  const save = vi.spyOn(store, "save");
  const queue = new Queue(store, { executor, time: { now: () => now } });
  queue.updateSettings({ ...queue.settings, downloadDir: tempDir() });
  cleanups.push(async () => {
    await queue.shutdown();
    store.close();
  });
  const job = queue.add(urls("noisy"), audio).jobs[0];
  queue.start();
  await tick();

  spawned[0].onLine(`${PROGRESS}${JSON.stringify({ status: "error" })}`);
  expect(job.logs).not.toContain("Invalid PROGRESS message");
  expect(job.status).toBe("downloading");

  save.mockClear();
  for (let i = 0; i < 50; i++) spawned[0].onLine(`${PROGRESS}{bad`);
  // Every diagnostic is kept in memory, but only the first is saved.
  expect(job.logs.match(/Invalid PROGRESS message/g)).toHaveLength(50);
  expect(save).toHaveBeenCalledTimes(1);
  spawned[0].onLine(`${META}{bad`);
  expect(save).toHaveBeenCalledTimes(2);
  now += 1000;
  spawned[0].onLine(`${PROGRESS}{bad`);
  expect(save).toHaveBeenCalledTimes(3);
  expect(store.jobs()[0].logs.match(/Invalid PROGRESS message/g)).toHaveLength(
    51,
  );
});

test("the default executor reports missing tools as job failures", async () => {
  const missing = liveExecutor(null);
  const first = setup(missing.executor).queue;
  const job = first.add(urls("a"), audio).jobs[0];
  first.start();
  expect(job.status).toBe("failed");
  expect(job.error).toMatch(/yt-dlp is missing/);

  const { spawned, executor } = liveExecutor("/fake/yt-dlp");
  const { queue } = setup(executor);
  const converted = queue.add(urls("b"), video).jobs[0];
  queue.start();
  const path = join(converted.directory, "clip.webm");
  writeFileSync(path, "media");
  spawned[0].onLine(`${FILE}${JSON.stringify(path)}`);
  spawned[0].finish({ code: 0, stderr: "" });
  await tick();
  expect(converted.files.map((file) => file.path)).toEqual([path]);
  expect(converted.status).toBe("failed");
  expect(converted.error).toMatch(/requires ffmpeg and ffprobe/);
});
