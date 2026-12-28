import { test, expect, vi } from "vitest";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import {
  createCaptureDirectory,
  migrateCaptureFolders,
} from "../../src/folders";

test("capture folders use the local calendar date and a collision-safe daily index", () => {
  const root = mkdtempSync(join(tmpdir(), "nixi-folders-"));
  const day = new Date(2026, 10, 10, 23, 50);
  try {
    mkdirSync(join(root, "2026-11-10_002"));
    mkdirSync(join(root, "unrelated"));
    expect(basename(createCaptureDirectory(root, day))).toBe("2026-11-10_003");
    expect(basename(createCaptureDirectory(root, day))).toBe("2026-11-10_004");
    expect(basename(createCaptureDirectory(root, new Date(2026, 10, 11)))).toBe(
      "2026-11-11_001",
    );
    mkdirSync(join(root, "2026-11-11_999"));
    expect(basename(createCaptureDirectory(root, new Date(2026, 10, 11)))).toBe(
      "2026-11-11_1000",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

import { Store } from "../../src/store";
import { Queue } from "../../src/queue";

test("migration skips an invalid marker job before renaming or saving", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), "nixi-migrate-invalid-"));
  const store = new Store(":memory:");
  try {
    const q = new Queue(store);
    q.updateSettings({ ...q.settings, downloadDir: root });
    const [job] = q.add(["https://example.com/replay"], q.settings).jobs;
    const to = job.directory;
    const from = join(root, job.id);
    mkdirSync(from);
    job.directory = from;
    store.save(job);
    const before = store.jobs();
    const marker = join(root, `.nixi-migration-${job.id}.json`);
    writeFileSync(
      marker,
      JSON.stringify({
        from,
        to,
        job: { ...job, directory: to, status: "invalid" },
      }),
    );
    expect(
      migrateCaptureFolders([job], (updated) => store.save(updated)),
    ).toEqual([]);
    expect(warn.mock.calls).toEqual([
      [expect.stringMatching(/invalid.*marker/i)],
    ]);
    expect(existsSync(marker)).toBe(true);
    expect(existsSync(from)).toBe(true);
    expect(job.status).toBe("queued");
    expect(store.jobs()).toEqual(before);
  } finally {
    warn.mockRestore();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a deleted capture's marker cannot claim another capture's folder", () => {
  const root = mkdtempSync(join(tmpdir(), "nixi-migrate-deleted-"));
  const store = new Store(":memory:");
  try {
    const q = new Queue(store);
    q.updateSettings({ ...q.settings, downloadDir: root });
    const [job] = q.add(["https://example.com/deleted"], q.settings).jobs;
    const to = job.directory;
    rmSync(to, { recursive: true });
    job.directory = join(root, job.id);
    store.save(job);
    const marker = join(root, `.nixi-migration-${job.id}.json`);
    writeFileSync(
      marker,
      JSON.stringify({
        from: job.directory,
        to,
        job: { ...job, directory: to },
      }),
    );
    const migrate = () =>
      migrateCaptureFolders([job], (updated) => store.save(updated));
    expect(migrate()).toEqual([]);
    expect(existsSync(marker)).toBe(false);
    // The freed name now belongs to a different capture.
    mkdirSync(to);
    expect(migrate()).toEqual([]);
    expect(store.jobs()[0].directory).toBe(join(root, job.id));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read-only download folder is left alone and migrates once writable", () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const root = mkdtempSync(join(tmpdir(), "nixi-migrate-readonly-"));
  const store = new Store(":memory:");
  try {
    const q = new Queue(store);
    q.updateSettings({ ...q.settings, downloadDir: root });
    const [job] = q.add(["https://example.com/readonly"], q.settings).jobs;
    rmSync(job.directory, { recursive: true });
    job.directory = join(root, job.id);
    mkdirSync(job.directory);
    store.save(job);
    const migrate = () =>
      migrateCaptureFolders([job], (updated) => store.save(updated));
    chmodSync(root, 0o500);
    expect(migrate()).toEqual([]);
    expect(job.directory).toBe(join(root, job.id));
    expect(warn).toHaveBeenCalledTimes(1);
    chmodSync(root, 0o700);
    expect(migrate()).toHaveLength(1);
    expect(store.jobs()[0].directory).toBe(job.directory);
  } finally {
    chmodSync(root, 0o700);
    warn.mockRestore();
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("migration replays a durable pre-rename marker without losing media", () => {
  const root = mkdtempSync(join(tmpdir(), "nixi-migrate-replay-"));
  const store = new Store(":memory:");
  try {
    const q = new Queue(store);
    q.updateSettings({ ...q.settings, downloadDir: root });
    const [job] = q.add(["https://example.com/replay"], q.settings).jobs;
    rmSync(job.directory, { recursive: true });
    const from = join(root, job.id);
    const target = join(root, "2026-11-10_001");
    mkdirSync(from);
    const path = join(from, "clip.mp4");
    writeFileSync(path, "preserved-media");
    job.directory = from;
    job.files = [{ path, name: "clip.mp4", size: 15 }];
    job.createdAt = new Date(2026, 10, 10, 23).toISOString();
    store.save(job);
    // This is the state after the marker and destination directory were
    // durably written, but before the source rename.
    mkdirSync(target);
    writeFileSync(
      join(root, `.nixi-migration-${job.id}.json`),
      JSON.stringify({
        from,
        to: target,
        job: {
          ...job,
          directory: target,
          files: [{ ...job.files[0], path: join(target, "clip.mp4") }],
        },
      }),
    );

    const changes = migrateCaptureFolders([job], (updated) => store.save(updated));
    expect(changes).toEqual([{ id: job.id, from, to: target }]);
    expect(existsSync(from)).toBe(false);
    expect(readFileSync(join(target, "clip.mp4"), "utf8")).toBe(
      "preserved-media",
    );
    expect(job.directory).toBe(target);
    expect(existsSync(join(root, `.nixi-migration-${job.id}.json`))).toBe(false);
    expect(migrateCaptureFolders(store.jobs(), (updated) => store.save(updated))).toEqual([]);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("migration preserves media, rewrites saved file paths and rolls back if history cannot be saved", () => {
  const root = mkdtempSync(join(tmpdir(), "nixi-migrate-"));
  const store = new Store(":memory:");
  try {
    const q = new Queue(store);
    q.updateSettings({ ...q.settings, downloadDir: root });
    const jobs = q.add(
      ["https://example.com/one", "https://example.com/two"],
      q.settings,
    ).jobs;
    for (const job of jobs) {
      rmSync(job.directory, { recursive: true });
      job.directory = join(root, job.id);
      mkdirSync(job.directory);
      const path = join(job.directory, "clip.mp4");
      writeFileSync(path, "preserved-media");
      job.files = [{ path, name: "clip.mp4", size: 15 }];
      job.createdAt = new Date(2026, 10, 10, 23).toISOString();
      store.save(job);
    }
    expect(() =>
      migrateCaptureFolders([jobs[0]], () => {
        throw new Error("database failure");
      }),
    ).toThrow("database failure");
    expect(existsSync(jobs[0].directory)).toBe(true);
    const changes = migrateCaptureFolders(store.jobs(), (job) =>
      store.save(job),
    );
    expect(changes.map((c) => basename(c.to))).toEqual([
      "2026-11-10_001",
      "2026-11-10_002",
    ]);
    const reopened = new Queue(store);
    for (const job of reopened.jobs) {
      expect(readFileSync(reopened.file(job, 0).path, "utf8")).toBe(
        "preserved-media",
      );
      expect(basename(job.directory)).toMatch(/^2026-11-10_00[12]$/);
    }
    expect(
      migrateCaptureFolders(store.jobs(), (job) => store.save(job)),
    ).toEqual([]);
    for (const job of jobs) expect(existsSync(job.directory)).toBe(false);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
