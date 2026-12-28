import { afterEach, expect, test, vi } from "vitest";
import {
  closeSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  mkdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Effect, Exit } from "effect";
import { Store } from "../../src/store";
import { JobExecutor, Queue } from "../../src/queue";
import type { Options } from "../../src/types";

type Handle = {
  finish: (value: { code: number; stderr: string }) => void;
  cancel: ReturnType<typeof vi.fn>;
};
const processes: Handle[] = [];
const conversions: Handle[] = [];
/** A fake tool run: resolves when the test calls `finish`, and is stopped
 * (like a real process) when its fiber is interrupted. */
function fakeRun(into: Handle[]) {
  return Effect.suspend(() => {
    let finish!: Handle["finish"];
    const done = new Promise<{ code: number; stderr: string }>(
      (resolve) => (finish = resolve),
    );
    const cancel = vi.fn(() => finish({ code: 1, stderr: "stopped" }));
    into.push({ finish, cancel });
    return Effect.acquireUseRelease(
      Effect.void,
      () => Effect.promise(() => done),
      (_, exit) =>
        Exit.isSuccess(exit)
          ? Effect.void
          : Effect.promise(async () => {
              cancel();
              await done;
            }),
    );
  });
}
const executor = JobExecutor.of({
  download: () => fakeRun(processes),
  convert: (_job, path) =>
    fakeRun(conversions).pipe(
      Effect.map((result) => ({ ...result, filePath: path })),
    ),
});
const opts: Options = {
  format: "video",
  quality: "best",
  cookiesBrowser: "none",
  playlist: false,
  subtitles: false,
};
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  processes.length = 0;
  conversions.length = 0;
});
function setup(options: { time?: { now: () => number } } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "nixi-queue-"));
  const store = new Store(":memory:");
  const q = new Queue(store, { executor, ...options });
  q.updateSettings({ ...q.settings, downloadDir: dir, concurrency: 1 });
  cleanups.push(async () => {
    await q.shutdown();
    store.close();
    rmSync(dir, { recursive: true });
  });
  return q;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
test("uses the injected clock for timestamps and folder names", () => {
  // Capture folders are named from the local date, so build the instant from
  // local fields: the expectation then holds in every time zone.
  const now = new Date(2026, 10, 10, 12).getTime();
  const q = setup({ time: { now: () => now } });
  const job = q.add(["https://example.com/clock"], opts).jobs[0];
  expect(job.createdAt).toBe(new Date(now).toISOString());
  expect(basename(job.directory)).toBe("2026-11-10_001");
  expect(q.revision).toBe(now + 2);
});
test("a failed construction rethrows the original error", () => {
  const store = new Store(":memory:");
  cleanups.push(async () => store.close());
  const stale = {
    id: "stale",
    url: "https://example.com/stale",
    title: "stale",
    site: "example.com",
    thumbnail: null,
    status: "downloading" as const,
    options: opts,
    directory: join(tmpdir(), "nixi-stale"),
    progress: 0,
    speed: null,
    eta: null,
    files: [],
    error: null,
    logs: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  store.save(stale);
  const failure = new Error("SQLITE_FULL: database or disk is full");
  const failing = Object.assign(Object.create(store), {
    save: () => {
      throw failure;
    },
  }) as Store;
  // Recovering the interrupted job saves it, which fails here.
  expect(() => new Queue(failing, { executor })).toThrow(failure);
});
test("file rejects symlinked capture directories and files", () => {
  const q = setup();
  const job = q.add(["https://example.com/safe"], opts).jobs[0];
  const target = mkdtempSync(join(tmpdir(), "nixi-target-"));
  const path = join(target, "secret.mp4");
  writeFileSync(path, "secret");
  rmSync(job.directory, { recursive: true });
  symlinkSync(target, job.directory, "dir");
  job.files = [
    { path: join(job.directory, "secret.mp4"), name: "secret.mp4", size: 6 },
  ];
  expect(() => q.file(job, 0)).toThrow(/capture folder/);
  rmSync(job.directory);
  mkdirSync(job.directory);
  symlinkSync(path, join(job.directory, "secret.mp4"));
  expect(() => q.file(job, 0)).toThrow(/symlink/);
  rmSync(target, { recursive: true, force: true });
});

test("openFile refuses a capture folder swapped for a symlink after the check", () => {
  const q = setup();
  const job = q.add(["https://example.com/race"], opts).jobs[0];
  const target = mkdtempSync(join(tmpdir(), "nixi-target-"));
  writeFileSync(join(target, "clip.mp4"), "secret");
  writeFileSync(join(job.directory, "clip.mp4"), "inside");
  job.files = [
    { path: join(job.directory, "clip.mp4"), name: "clip.mp4", size: 6 },
  ];
  const opened = q.openFile(job, 0);
  expect(readFileSync(opened.fd, "utf8")).toBe("inside");
  closeSync(opened.fd);
  expect(() =>
    q.openFile(job, 0, {
      beforeOpen: () => {
        renameSync(job.directory, `${job.directory}-moved`);
        symlinkSync(target, job.directory, "dir");
      },
    }),
  ).toThrow();
  rmSync(job.directory);
  renameSync(`${job.directory}-moved`, job.directory);
  rmSync(target, { recursive: true, force: true });
});

test("queue signal progress averages running jobs and ignores waiting or cancelled work", async () => {
  const q = setup();
  q.updateSettings({ ...q.settings, concurrency: 2 });
  const [first, second, waiting] = q.add(
    ["https://example.com/a", "https://example.com/b", "https://example.com/c"],
    opts,
  ).jobs;
  expect(q.progress).toBe(0);
  q.start();
  first.progress = 20;
  second.progress = 60;
  waiting.progress = 100;
  expect(q.progress).toBe(40);
  q.cancel(first.id);
  expect(q.progress).toBe(60);
  await q.shutdown();
  expect(q.progress).toBe(0);
});
test("a cancelled process cannot remove a replacement's deduplication key", async () => {
  const q = setup();
  q.start();
  const first = q.add(["https://example.com/a"], opts).jobs[0];
  q.cancel(first.id);
  q.add([first.url], opts);
  await settle();
  expect(q.add([first.url], opts).skipped).toBe(1);
});
test.each(["video", "wav"] as const)(
  "Zen YouTube defaults are per-link for %s",
  (format) => {
    const q = setup();
    const youtube = "https://www.youtube.com/watch?v=example";
    const other = "https://youtube.com.example.org/watch?v=example";
    const options = { ...opts, format, cookiesBrowser: "zen-youtube" as const };
    const { jobs } = q.add(
      [other, youtube, "https://youtu.be/example"],
      options,
    );
    expect(jobs.map((job) => job.options.cookiesBrowser)).toEqual([
      "none",
      "zen",
      "zen",
    ]);
    expect(q.add([other], { ...opts, format }).skipped).toBe(1);
    expect(
      q.add([youtube], { ...opts, format, cookiesBrowser: "zen" }).skipped,
    ).toBe(1);
    expect(
      q.add([youtube], { ...opts, format }).jobs[0].options.cookiesBrowser,
    ).toBe("none");
  },
);
test("a failed signed-out YouTube capture can retry with Zen in its original folder", async () => {
  const q = setup();
  q.start();
  const [job] = q.add(["https://music.youtube.com/watch?v=example"], {
    ...opts,
    format: "wav",
  }).jobs;
  const directory = job.directory;
  processes[0].finish({
    code: 1,
    stderr: "ERROR: Sign in to confirm you're not a bot",
  });
  await settle();
  expect(job.status).toBe("failed");
  q.retry(job.id, "zen");
  expect(job.options).toEqual({
    ...opts,
    format: "wav",
    cookiesBrowser: "zen",
  });
  expect(job.directory).toBe(directory);
  expect(q.add([job.url], job.options).skipped).toBe(1);
});
test("Zen retry rejects unrelated sites and active duplicates without changing the job", async () => {
  const q = setup();
  q.start();
  const [other, youtube] = q.add(
    ["https://example.com", "https://youtu.be/clip"],
    opts,
  ).jobs;
  for (const job of [other, youtube]) {
    processes.at(-1)!.finish({ code: 1, stderr: "ERROR: Sign in" });
    await settle();
    expect(job.status).toBe("failed");
  }
  expect(() => q.retry(other.id, "zen")).toThrow(/YouTube/);
  q.add([youtube.url], { ...opts, cookiesBrowser: "zen" });
  expect(() => q.retry(youtube.id, "zen")).toThrow(/already queued/);
  expect(youtube.options.cookiesBrowser).toBe("none");
  expect(youtube.status).toBe("failed");
});
test("retry joins the end of FIFO after a queued cancellation", async () => {
  const q = setup();
  const [first, second] = q.add(
    ["https://example.com/a", "https://example.com/b"],
    opts,
  ).jobs;
  q.cancel(first.id);
  q.retry(first.id);
  q.start();
  expect(second.status).toBe("extracting");
  expect(first.status).toBe("queued");
});
test("retry does not duplicate an active replacement", () => {
  const q = setup();
  const first = q.add(["https://example.com/a"], opts).jobs[0];
  q.cancel(first.id);
  q.add([first.url], opts);
  expect(() => q.retry(first.id)).toThrow(/already queued|already downloading/);
});
test("failure remains retryable and shutdown stops processes", async () => {
  const q = setup();
  q.start();
  const job = q.add(["https://example.com/a"], opts).jobs[0];
  processes[0].finish({ code: 1, stderr: "ERROR: test failure" });
  await settle();
  expect(job.status).toBe("failed");
  expect(job.error).toContain("test failure");
  q.retry(job.id);
  expect(job.status).toBe("extracting");
  await q.shutdown();
  expect(processes[1].cancel).toHaveBeenCalled();
  expect(job.status).toBe("failed");
  expect(job.error).toContain("nixi stopped");
});

test("FIFO retry ordering survives reopening the persisted queue", () => {
  const q = setup();
  const [first, second] = q.add(
    ["https://example.com/a", "https://example.com/b"],
    opts,
  ).jobs;
  first.createdAt = "2026-01-01T00:00:00.000Z";
  second.createdAt = "2026-01-02T00:00:00.000Z";
  q.store.save(second);
  q.cancel(first.id);
  q.retry(first.id);
  const restored = new Queue(q.store, { executor });
  restored.start();
  expect(restored.get(second.id).status).toBe("extracting");
  expect(restored.get(first.id).status).toBe("queued");
  cleanups.push(() => restored.shutdown());
});

for (const action of ["cancel", "shutdown", "complete"] as const) {
  test(`MP4 conversion owns the queue slot and supports ${action}`, async () => {
    const q = setup();
    q.start();
    const [job, waiting] = q.add(
      ["https://example.com/a", "https://example.com/b"],
      opts,
    ).jobs;
    mkdirSync(job.directory, { recursive: true });
    const path = join(job.directory, "clip.mp4");
    writeFileSync(path, "media");
    job.files = [{ path, name: "clip.mp4", size: 0 }];
    processes[0].finish({ code: 0, stderr: "" });
    await settle();
    expect(job.status).toBe("processing");
    expect(q.active).toBe(1);
    expect(waiting.status).toBe("queued");
    if (action === "cancel") {
      q.cancel(job.id);
      await settle();
      expect(conversions[0].cancel).toHaveBeenCalled();
      expect(job.status).toBe("cancelled");
      expect(waiting.status).toBe("extracting");
    } else if (action === "shutdown") {
      await q.shutdown();
      expect(conversions[0].cancel).toHaveBeenCalled();
      expect(job.status).toBe("failed");
      expect(waiting.status).toBe("queued");
    } else {
      conversions[0].finish({ code: 0, stderr: "" });
      await settle();
      expect(job.status).toBe("completed");
      expect(job.files[0].size).toBe(5);
      expect(waiting.status).toBe("extracting");
    }
  });
}
