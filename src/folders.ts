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
import { join, basename, dirname, relative, sep, resolve } from "node:path";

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
  const directory = resolve(job.directory);
  return job.files.map((file) => {
    const path = relative(directory, resolve(file.path));
    if (!path || path === ".." || path.startsWith(`..${sep}`))
      throw new Error("A capture file is outside its folder.");
    // Validate every component before the rename. Migration must never
    // carry a legacy record containing a symlinked file or parent folder.
    let current = directory;
    for (const component of path.split(sep)) {
      current = join(current, component);
      const componentStat = lstatSync(current);
      if (componentStat.isSymbolicLink())
        throw new Error("A capture file or folder is a symlink.");
    }
    const stat = lstatSync(resolve(file.path));
    if (stat.isSymbolicLink() || !stat.isFile())
      throw new Error("A capture file is not a regular file.");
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

// Only migrate Nixi's former UUID-named capture folders. Run while the queue is stopped.
// A small intent file makes the rename/save window recoverable after a process crash.
export function migrateCaptureFolders(jobs: Job[], save: (job: Job) => void) {
  const changes: { id: string; from: string; to: string }[] = [];
  for (const job of [...jobs].sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  )) {
    const marker = join(dirname(job.directory), `.nixi-migration-${job.id}.json`);
    if (existsSync(marker)) {
      try {
        const intent = JSON.parse(readFileSync(marker, "utf8")) as {
          from: string;
          to: string;
          job: Job;
        };
        if (
          typeof intent.from !== "string" ||
          typeof intent.to !== "string" ||
          intent.job?.id !== job.id ||
          intent.job.directory !== intent.to
        )
          throw new Error("Invalid capture migration marker.");

        const sourceExists = existsSync(intent.from);
        const destinationExists = existsSync(intent.to);
        if (!sourceExists && !destinationExists)
          throw new Error(
            "Capture migration is missing both source and destination.",
          );

        // If the database still points at the source, both paths existing is
        // the durable pre-rename state: the destination was created before
        // the marker was fsynced, but the rename did not happen. Never save
        // the destination path until the source has actually been moved.
        if (intent.from === job.directory) {
          if (sourceExists && destinationExists) {
            validateMigrationSource(job);
            validateMigrationDestination(intent.to, true);
            rmdirSync(intent.to);
            renameSync(intent.from, intent.to);
            try {
              save(intent.job);
            } catch (error) {
              renameSync(intent.to, intent.from);
              unlinkSync(marker);
              throw error;
            }
            unlinkSync(marker);
            Object.assign(job, intent.job);
            changes.push({ id: job.id, from: intent.from, to: intent.to });
            continue;
          }
          if (!sourceExists && destinationExists) {
            // The rename completed, but the process crashed before saving.
            validateMigrationDestination(intent.to);
            validateMigrationSource(intent.job);
            save(intent.job);
            Object.assign(job, intent.job);
            unlinkSync(marker);
            changes.push({ id: job.id, from: intent.from, to: intent.to });
            continue;
          }
          // A stale marker whose destination disappeared is recoverable: the
          // source is intact, so retry migration below with a fresh target.
          unlinkSync(marker);
        } else if (intent.to === job.directory && destinationExists) {
          // Saving succeeded and only marker cleanup was interrupted. The
          // queue already has the destination path; just finish cleanup.
          unlinkSync(marker);
          continue;
        } else {
          throw new Error("Capture migration marker does not match its job.");
        }
      } catch (error) {
        // A marker can disappear between existsSync and readFileSync. Do not
        // mistake an ENOENT from a missing source/media path for that benign
        // race while replaying an otherwise present marker.
        if (
          (error as NodeJS.ErrnoException).code !== "ENOENT" ||
          existsSync(marker)
        )
          throw error;
      }
    }
    if (
      basename(job.directory) !== job.id ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(job.id) ||
      !existsSync(job.directory)
    )
      continue;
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
    const intent = { from, to: target, job: updated };
    writeFileSync(marker, JSON.stringify(intent), { mode: 0o600 });
    const markerFd = openSync(marker, "r");
    try {
      fsyncSync(markerFd);
    } finally {
      closeSync(markerFd);
    }
    try {
      renameSync(from, target);
    } catch (error) {
      rmdirSync(target);
      throw error;
    }
    try {
      save(updated);
    } catch (error) {
      renameSync(target, from);
      unlinkSync(marker);
      throw error;
    }
    unlinkSync(marker);
    // Keep any in-memory queue references in sync with the persisted record.
    Object.assign(job, updated);
    changes.push({ id: job.id, from, to: target });
  }
  return changes;
}
