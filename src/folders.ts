import {
  mkdirSync,
  readdirSync,
  existsSync,
  lstatSync,
  renameSync,
  rmdirSync,
  writeFileSync,
  readFileSync,
  unlinkSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import type { Job } from "./types";
import { join, basename, dirname, sep } from "node:path";
import { Result, Schema } from "effect";
import { PersistedJob } from "./effect/validation";
import { relativeCapturePath, resolveCaptureDirectory } from "./contained-files";

const decodeMarker = Schema.decodeUnknownResult(
  Schema.fromJsonString(
    Schema.Struct({ from: Schema.String, to: Schema.String, job: PersistedJob }),
  ),
);

export function createCaptureDirectory(
  root: string,
  date = new Date(),
): string {
  mkdirSync(root, { recursive: true });
  const day = [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
  const prefix = `${day}_`;
  let index =
    readdirSync(root).reduce((max, name) => {
      const suffix = name.startsWith(prefix) ? name.slice(prefix.length) : "";
      return /^\d+$/.test(suffix) ? Math.max(max, Number(suffix)) : max;
    }, 0) + 1;
  while (Number.isSafeInteger(index)) {
    const directory = join(root, `${prefix}${String(index).padStart(3, "0")}`);
    try {
      mkdirSync(directory);
      return directory;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      index++;
    }
  }
  throw new Error("The capture folder index is too large.");
}

function validateMigrationSource(job: Job) {
  if (lstatSync(job.directory).isSymbolicLink())
    throw new Error("A capture folder was replaced by a symlink.");
  const directory = resolveCaptureDirectory(job.directory);
  return job.files.map((file) => {
    const path = relativeCapturePath(job.directory, directory, file.path);
    // Validate every component before the rename. Migration must never
    // carry a legacy record containing a symlinked file or parent folder.
    let current = directory;
    const parts = path.split(sep);
    for (const [index, component] of parts.entries()) {
      current = join(current, component);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      // Users can delete individual files in Finder. Preserve their history
      // and indices (including on replay); opening a missing file stays 404.
      if (!stat) break;
      if (stat.isSymbolicLink())
        throw new Error("A capture file or folder is a symlink.");
      if (index === parts.length - 1 && !stat.isFile())
        throw new Error("A capture file is not a regular file.");
    }
    return { file, path };
  });
}

function validateMigrationDestination(
  path: string,
  requireEmpty = false,
) {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || !stat.isDirectory())
    throw new Error("A capture migration destination is not a directory.");
  if (requireEmpty && readdirSync(path).length)
    throw new Error("A capture migration destination is not empty.");
}

type Migration = { id: string; from: string; to: string };

/** Undoes a rename whose history could not be saved. */
function restoreSource(from: string, to: string, marker: string) {
  renameSync(to, from);
  unlinkSync(marker);
}

/** Moves the source over its empty, reserved destination in one step. If that
 * fails the source is untouched, so release the name and drop the marker: the
 * name may be given to another capture, which a later replay must never
 * mistake for this one. */
function moveSource(from: string, to: string, marker: string) {
  try {
    renameSync(from, to);
  } catch (error) {
    rmdirSync(to);
    unlinkSync(marker);
    throw error;
  }
}

/** Finishes a migration interrupted by a crash. `undefined` means there is
 * nothing to replay and the folder should be considered afresh. */
function replayMigration(
  job: Job,
  marker: string,
  save: (job: Job) => void,
): Migration | "done" | undefined {
  let text: string;
  try {
    text = readFileSync(marker, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const decoded = decodeMarker(text);
  if (Result.isFailure(decoded))
    throw new Error("Invalid capture migration marker.");
  const intent = decoded.success;
  if (
    intent.job.id !== job.id ||
    intent.job.directory !== intent.to ||
    intent.from !== join(dirname(job.directory), job.id) ||
    dirname(intent.to) !== dirname(job.directory) ||
    !/^\d{4}-\d{2}-\d{2}_\d+$/.test(basename(intent.to))
  )
    throw new Error("Invalid capture migration marker.");
  const updated: Job = { ...intent.job, files: [...intent.job.files] };
  const change = { id: job.id, from: intent.from, to: intent.to };

  const sourceExists = existsSync(intent.from);
  const destinationExists = existsSync(intent.to);
  if (!sourceExists && !destinationExists) {
    // The capture was deleted. Its history stays; the marker must not, since
    // another capture may be given the destination's name.
    unlinkSync(marker);
    return "done";
  }

  if (intent.from === job.directory) {
    // If the database still points at the source, both paths existing is the
    // durable pre-rename state: the destination was created before the marker
    // was fsynced, but the rename did not happen. Never save the destination
    // path until the source has actually been moved.
    if (sourceExists && destinationExists) {
      const files = validateMigrationSource(job);
      if (
        files.length !== updated.files.length ||
        files.some(
          ({ path }, i) => join(intent.to, path) !== updated.files[i].path,
        )
      )
        throw new Error("Invalid capture migration marker.");
      validateMigrationDestination(intent.to, true);
      moveSource(intent.from, intent.to, marker);
      try {
        save(updated);
      } catch (error) {
        restoreSource(intent.from, intent.to, marker);
        throw error;
      }
      Object.assign(job, updated);
      unlinkSync(marker);
      return change;
    }
    if (destinationExists) {
      // The rename completed, but the process crashed before saving.
      validateMigrationDestination(intent.to);
      validateMigrationSource(updated);
      save(updated);
      Object.assign(job, updated);
      unlinkSync(marker);
      return change;
    }
    // A stale marker whose destination disappeared is recoverable: the
    // source is intact, so migrate again with a fresh target.
    unlinkSync(marker);
    return undefined;
  }
  if (intent.to === job.directory && destinationExists) {
    // Saving succeeded and only marker cleanup was interrupted. The queue
    // already has the destination path; just finish cleanup.
    unlinkSync(marker);
    return "done";
  }
  throw new Error("Capture migration marker does not match its job.");
}

function migrateCaptureFolder(
  job: Job,
  save: (job: Job) => void,
): Migration | undefined {
  const marker = join(dirname(job.directory), `.nixi-migration-${job.id}.json`);
  if (existsSync(marker)) {
    const replayed = replayMigration(job, marker, save);
    if (replayed) return replayed === "done" ? undefined : replayed;
  }
  if (
    basename(job.directory) !== job.id ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.id) ||
    !existsSync(job.directory)
  )
    return undefined;
  const date = new Date(job.createdAt);
  if (!Number.isFinite(date.getTime()))
    throw new Error("A capture has an invalid date.");
  const files = validateMigrationSource(job);
  const from = job.directory;
  const target = createCaptureDirectory(dirname(job.directory), date);
  const updated: Job = {
    ...job,
    directory: target,
    files: files.map(({ file, path }) => ({
      ...file,
      path: join(target, path),
    })),
  };
  writeFileSync(marker, JSON.stringify({ from, to: target, job: updated }), {
    mode: 0o600,
  });
  const markerFd = openSync(marker, "r");
  try {
    fsyncSync(markerFd);
  } finally {
    closeSync(markerFd);
  }
  moveSource(from, target, marker);
  try {
    save(updated);
  } catch (error) {
    restoreSource(from, target, marker);
    throw error;
  }
  // Keep any in-memory queue references in sync with the persisted record,
  // even if removing the marker fails.
  Object.assign(job, updated);
  unlinkSync(marker);
  return { id: job.id, from, to: target };
}

// Only migrate Nixi's former UUID-named capture folders. Run while the queue is stopped.
// A small intent file makes the rename/save window recoverable after a process crash.
//
// The new names are cosmetic: a capture works from its old folder too. One
// that can't be moved safely (a symlink, an unreadable folder, a damaged
// marker) is therefore logged and left where it is instead of keeping nixi
// from starting. Only history that can't be saved is thrown.
export function migrateCaptureFolders(jobs: Job[], save: (job: Job) => void) {
  const changes: Migration[] = [];
  for (const job of [...jobs].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    let saving = false;
    try {
      const change = migrateCaptureFolder(job, (updated) => {
        saving = true;
        save(updated);
        saving = false;
      });
      if (change) changes.push(change);
    } catch (error) {
      if (saving) throw error;
      console.warn(
        `nixi left the capture folder of ${job.id} under its old name: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return changes;
}
