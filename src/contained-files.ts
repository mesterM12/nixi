import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readlinkSync,
  type Stats,
} from "node:fs";
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from "node:path";

/**
 * Opening files that must stay inside a capture folder.
 *
 * Node has no `openat`/`O_BENEATH`, so a path cannot be resolved relative to
 * an already-open directory. Checking every component with `lstat` and then
 * calling `open(path)` is therefore racy: an intermediate directory can be
 * swapped for a symlink between the check and the open. The defences here:
 *
 * 1. Folders above the capture folder are resolved component by component.
 *    Real directories are always accepted; a symlink is followed only when no
 *    other user can replace it, i.e. when it and every directory before it
 *    are owned by this user or root and are not writable by anyone else
 *    (sticky directories such as `/tmp` count as protected because their
 *    entries are owned by us). The result contains no symlinks.
 * 2. Inside the capture folder no symlink is accepted at all.
 * 3. The file is opened with `O_NOFOLLOW_ANY` on macOS, so the kernel refuses
 *    the open if *any* component of the symlink-free path became a symlink
 *    after it was checked. Elsewhere `O_NOFOLLOW` protects the last component
 *    and, on Linux, `/proc/self/fd` confirms where the descriptor really is.
 * 4. `O_NONBLOCK` keeps a FIFO swapped in for the file from blocking the
 *    event loop; the descriptor must then be a regular file whose device and
 *    inode match the checked file.
 * 5. Files with more than one hard link are refused, so a link to a private
 *    file placed in a folder other users can write to is not served.
 *
 * What remains: renaming real directories (which only exposes whatever the
 * renamer could already read and write), changes made by this user or root
 * (who can read the files directly anyway), and macOS ACLs that grant other
 * users write access despite the POSIX mode bits (not inspected).
 */

/** `<sys/fcntl.h>`: fail the open if any path component is a symlink
 * (macOS 11+). Must not be combined with `O_NOFOLLOW` (EINVAL). */
export const O_NOFOLLOW_ANY = 0x20000000;

const S_ISVTX = 0o1000;
const MAX_SYMLINKS = 32;

export class UnsafePathError extends Error {
  override readonly name = "UnsafePathError";
}

const unsafe = (message: string) => new UnsafePathError(message);
const OUTSIDE = "This file is outside the download folder.";
const NOT_DIRECTORY = "This capture folder is not a real directory.";
const SYMLINK = "This file or its folder is a symlink.";
const CHANGED = "This file changed while it was being opened.";

/** `open(2)` flags for reading a checked file without following links. */
export const containedOpenFlags = (
  platform: NodeJS.Platform = process.platform,
) =>
  constants.O_RDONLY |
  constants.O_NONBLOCK |
  (platform === "darwin" ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW);

type Owner = Pick<Stats, "uid" | "mode">;

const ownedBySelfOrRoot = (stats: Owner, uid: number | undefined) =>
  uid === undefined || stats.uid === uid || stats.uid === 0;

/**
 * Whether only `uid` (or root) can add, remove, or rename entries owned by
 * `uid` in this directory. POSIX mode bits only: ACLs are not inspected.
 */
export const isProtectedDirectory = (
  stats: Owner,
  uid: number | undefined = process.getuid?.(),
) =>
  ownedBySelfOrRoot(stats, uid) &&
  ((stats.mode & 0o022) === 0 || (stats.mode & S_ISVTX) !== 0);

const isOutside = (rel: string) =>
  !rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);

/**
 * Resolves an absolute directory path to an equivalent path without symlinks,
 * refusing any symlink that a user other than this one (or root) could swap.
 */
export function resolveTrustedDirectory(
  path: string,
  uid: number | undefined = process.getuid?.(),
): string {
  if (!isAbsolute(path)) throw unsafe(NOT_DIRECTORY);
  const rootTrusted = isProtectedDirectory(lstatSync("/"), uid);
  const pending = path.split(sep).filter(Boolean);
  let current = "/";
  // Every directory from `/` to `current` can only be changed by us or root.
  let trusted = rootTrusted;
  let links = 0;
  while (pending.length) {
    const part = pending.shift()!;
    if (part === ".") continue;
    if (part === "..") {
      // `current` has no symlinks, so its lexical parent is its real parent.
      // Keep the (possibly stricter) trust of the deeper path.
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const stats = lstatSync(next);
    if (stats.isSymbolicLink()) {
      if (!trusted || !ownedBySelfOrRoot(stats, uid))
        throw unsafe(
          "A folder above this capture folder is a symlink that other users could change.",
        );
      if (++links > MAX_SYMLINKS)
        throw unsafe("Too many symlinks in this folder path.");
      const target = readlinkSync(next);
      pending.unshift(...target.split(sep).filter(Boolean));
      if (isAbsolute(target)) {
        current = "/";
        trusted = rootTrusted;
      }
      continue;
    }
    if (!stats.isDirectory()) throw unsafe(NOT_DIRECTORY);
    trusted = trusted && isProtectedDirectory(stats, uid);
    current = next;
  }
  return current;
}

/** Resolves a capture folder: its parents may be trusted symlinks, the
 * folder itself must be a real directory. Returns the symlink-free path. */
export function resolveCaptureDirectory(directory: string): string {
  if (!isAbsolute(directory)) throw unsafe(NOT_DIRECTORY);
  const normalized = resolve(directory);
  const name = basename(normalized);
  if (!name) throw unsafe(NOT_DIRECTORY);
  const path = join(resolveTrustedDirectory(dirname(normalized)), name);
  const stats = lstatSync(path);
  if (stats.isSymbolicLink() || !stats.isDirectory())
    throw unsafe(NOT_DIRECTORY);
  return path;
}

/** Older jobs stored canonical file paths but kept the configured spelling
 * of the capture folder. Accept either prefix, never resolve links in the
 * file path itself. The caller checks each component below the real folder. */
export function relativeCapturePath(
  directory: string,
  realDirectory: string,
  path: string,
): string {
  if (!isAbsolute(path)) throw unsafe(OUTSIDE);
  const normalized = resolve(path);
  const rel = relative(directory, normalized);
  if (!isOutside(rel)) return rel;
  const canonical = relative(realDirectory, normalized);
  if (isOutside(canonical)) throw unsafe(OUTSIDE);
  return canonical;
}

export type ContainedFile = {
  /** Symlink-free path of the file. */
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
};

/**
 * Checks that `path` is a regular file inside `directory` reached without any
 * symlink below the capture folder. Throws `UnsafePathError` (or the `lstat`
 * error, e.g. `ENOENT`) otherwise.
 */
export function inspectContainedFile(
  directory: string,
  path: string,
): ContainedFile {
  let current = resolveCaptureDirectory(directory);
  const rel = relativeCapturePath(directory, current, path);
  const parts = rel.split(sep);
  let stats: Stats | undefined;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    stats = lstatSync(current);
    if (stats.isSymbolicLink()) throw unsafe(SYMLINK);
    if (index < parts.length - 1 && !stats.isDirectory()) throw unsafe(OUTSIDE);
  }
  if (!stats?.isFile()) throw unsafe(OUTSIDE);
  return { path: current, dev: stats.dev, ino: stats.ino };
}

export type OpenedFile = ContainedFile & {
  readonly fd: number;
  readonly size: number;
};

/** Test seam: runs between the path check and `open(2)`. */
export type OpenHooks = { readonly beforeOpen?: (path: string) => void };

/**
 * Opens a file checked by `inspectContainedFile` and verifies that the
 * descriptor is that same regular file. The caller owns the returned `fd`.
 */
export function openContainedFile(
  directory: string,
  path: string,
  hooks: OpenHooks = {},
): OpenedFile {
  const file = inspectContainedFile(directory, path);
  hooks.beforeOpen?.(file.path);
  let fd: number;
  try {
    fd = openSync(file.path, containedOpenFlags());
  } catch (error) {
    // ELOOP: a component became a symlink after it was checked.
    if ((error as NodeJS.ErrnoException).code === "ELOOP")
      throw unsafe(SYMLINK);
    throw error;
  }
  try {
    const stats = fstatSync(fd);
    if (!stats.isFile()) throw unsafe("This is not a regular file.");
    if (stats.dev !== file.dev || stats.ino !== file.ino) throw unsafe(CHANGED);
    if (stats.nlink !== 1)
      throw unsafe(
        "This file has other hard links, so nixi will not serve it.",
      );
    if (
      process.platform === "linux" &&
      readlinkSync(`/proc/self/fd/${fd}`) !== file.path
    )
      throw unsafe(CHANGED);
    return { ...file, fd, size: stats.size };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
