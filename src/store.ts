import { DatabaseSync } from "node:sqlite";
import { chmodSync, existsSync } from "node:fs";
import { database, defaultDownloadDir } from "./config";
import type { Job, Settings } from "./types";
import { PersistedJobJson, PersistedSettingsJson } from "./effect/validation";
import { Result, Schema } from "effect";

/** Synchronous persistence contract implemented by `Store`. The Effect
 * `JobStore` service (src/effect/job-store.ts) wraps any implementation. */
export interface StorePort {
  jobs(): Job[];
  save(job: Job): void;
  remove(id: string): void;
  settings(): Settings;
  saveSettings(value: Settings): void;
  close(): void;
}

const decodeJobJson = Schema.decodeUnknownResult(PersistedJobJson);
const decodeSettingsJson = Schema.decodeUnknownResult(PersistedSettingsJson);

/** Decodes stored job rows, separating valid jobs (newest first) from the
 * ids of rows that are not valid `PersistedJob` JSON. */
export function decodePersistedJobs(
  rows: ReadonlyArray<{ readonly id: string; readonly data: string }>,
): { jobs: Job[]; invalid: string[] } {
  const jobs: Job[] = [];
  const invalid: string[] = [];
  for (const row of rows) {
    const decoded = decodeJobJson(row.data);
    if (Result.isSuccess(decoded) && decoded.success.id === row.id)
      jobs.push(decoded.success as Job);
    else invalid.push(row.id);
  }
  jobs.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return { jobs, invalid };
}

export const defaultSettings = (): Settings => ({
  downloadDir: defaultDownloadDir,
  concurrency: 2,
  format: "video",
  quality: "best",
  playlist: false,
  cookiesBrowser: "none",
  subtitles: false,
});

export class Store implements StorePort {
  db: DatabaseSync;
  private upsert;
  private deleteJob;
  private readSettings;
  private writeSettings;
  constructor(path = database) {
    const db = new DatabaseSync(path);
    try {
      if (path !== ":memory:") chmodSync(path, 0o600);
      db.exec(
        "PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY,data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY CHECK(id=1),data TEXT NOT NULL);",
      );
      // SQLite creates these beside the main file in WAL mode. Keep all
      // persistence artifacts private, not just the database itself.
      if (path !== ":memory:") {
        for (const sidecar of [`${path}-wal`, `${path}-shm`])
          if (existsSync(sidecar)) chmodSync(sidecar, 0o600);
      }
      this.db = db;
      this.upsert = db.prepare(
        "INSERT INTO jobs(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      );
      this.deleteJob = db.prepare("DELETE FROM jobs WHERE id=?");
      this.readSettings = db.prepare("SELECT data FROM settings WHERE id=1");
      this.writeSettings = db.prepare(
        "INSERT INTO settings(id,data) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data",
      );
    } catch (error) {
      db.close();
      throw error;
    }
  }
  /** Stored rows that failed validation the last time they were read. */
  invalidRows: string[] = [];
  /**
   * All valid jobs, newest first. A row that is not valid JSON or does not
   * match `PersistedJob` (hand-edited, truncated, or written by an
   * incompatible version) is skipped and reported instead of preventing
   * nixi from starting. Skipped rows stay in the database untouched.
   */
  jobs(): Job[] {
    const rows = this.db.prepare("SELECT id, data FROM jobs").all() as {
      id: string;
      data: string;
    }[];
    const decoded = decodePersistedJobs(rows);
    this.invalidRows = decoded.invalid;
    if (decoded.invalid.length)
      console.warn(
        `nixi skipped ${decoded.invalid.length} unreadable download record(s): ${decoded.invalid.join(", ")}`,
      );
    return decoded.jobs;
  }
  save(job: Job) {
    this.upsert.run(job.id, JSON.stringify(job));
  }
  remove(id: string) {
    this.deleteJob.run(id);
  }
  /** Saved settings, or the defaults when none were saved or the saved row
   * is unreadable (it is then replaced on the next save). */
  settings(): Settings {
    const row = this.readSettings.get() as { data: string } | undefined;
    if (!row) return defaultSettings();
    const decoded = decodeSettingsJson(row.data);
    if (Result.isSuccess(decoded)) return decoded.success as Settings;
    console.warn(
      "nixi ignored unreadable saved settings and is using the defaults.",
    );
    return defaultSettings();
  }
  saveSettings(value: Settings) {
    this.writeSettings.run(JSON.stringify(value));
  }
  /** Idempotent, so a scoped owner and a legacy caller may both close. */
  close() {
    if (this.db.isOpen) this.db.close();
  }
}
