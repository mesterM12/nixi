import { spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  O_NOFOLLOW_ANY,
  UnsafePathError,
  containedOpenFlags,
  inspectContainedFile,
  isProtectedDirectory,
  openContainedFile,
  resolveCaptureDirectory,
  resolveTrustedDirectory,
} from "../../src/contained-files";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(root, 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

/** <root>/downloads/capture/sub/video.mp4 plus <root>/outside/sub/video.mp4. */
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "nixi-contained-"));
  roots.push(root);
  const capture = join(root, "downloads", "capture");
  const outside = join(root, "outside");
  mkdirSync(join(capture, "sub"), { recursive: true });
  mkdirSync(join(outside, "sub"), { recursive: true });
  const file = join(capture, "sub", "video.mp4");
  writeFileSync(file, "inside");
  writeFileSync(join(outside, "sub", "video.mp4"), "SECRET");
  writeFileSync(join(outside, "video.mp4"), "SECRET");
  return { root, capture, outside, file };
}

const readAndClose = (fd: number) => {
  try {
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
};

test("opens a regular file inside the capture folder and reports its real path", () => {
  const { capture, file } = fixture();
  const opened = openContainedFile(capture, file);
  expect(opened.path).toBe(join(realpathSync(capture), "sub", "video.mp4"));
  expect(opened.size).toBe(6);
  expect(readAndClose(opened.fd)).toBe("inside");
});

test("rejects paths outside the folder but accepts names that start with dots", () => {
  const { capture, outside } = fixture();
  expect(() =>
    inspectContainedFile(capture, join(outside, "video.mp4")),
  ).toThrow(/outside the download folder/);
  expect(() =>
    inspectContainedFile(capture, join(capture, "..", "outside", "video.mp4")),
  ).toThrow(UnsafePathError);
  expect(() => inspectContainedFile(capture, capture)).toThrow(UnsafePathError);
  expect(() => inspectContainedFile("relative", join(capture, "x"))).toThrow(
    UnsafePathError,
  );
  const dotted = join(capture, "..video.mp4");
  writeFileSync(dotted, "dots");
  expect(inspectContainedFile(capture, dotted).path).toBe(
    join(realpathSync(capture), "..video.mp4"),
  );
});

test("rejects symlinks anywhere below the capture folder, and a symlinked capture folder", () => {
  const { capture, outside } = fixture();
  symlinkSync(join(outside, "sub"), join(capture, "linked"));
  expect(() =>
    inspectContainedFile(capture, join(capture, "linked", "video.mp4")),
  ).toThrow(/symlink/);
  symlinkSync(join(outside, "video.mp4"), join(capture, "file-link.mp4"));
  expect(() =>
    inspectContainedFile(capture, join(capture, "file-link.mp4")),
  ).toThrow(/symlink/);
  const linkedCapture = join(capture, "..", "linked-capture");
  symlinkSync(outside, linkedCapture);
  expect(() =>
    inspectContainedFile(linkedCapture, join(linkedCapture, "video.mp4")),
  ).toThrow(/not a real directory/);
});

describe("races between the check and open(2)", () => {
  test("an intermediate folder swapped for a symlink is never followed", () => {
    const { capture, outside, file } = fixture();
    expect(
      () =>
        openContainedFile(capture, file, {
          beforeOpen: () => {
            renameSync(join(capture, "sub"), join(capture, "sub-moved"));
            symlinkSync(join(outside, "sub"), join(capture, "sub"));
          },
        }),
      // macOS: the kernel refuses the open (O_NOFOLLOW_ANY). Elsewhere the
      // descriptor's inode or /proc path gives the swap away.
    ).toThrow(process.platform === "darwin" ? /symlink/ : UnsafePathError);
  });

  test("the capture folder itself swapped for a symlink is never followed", () => {
    const { capture, outside, file } = fixture();
    expect(() =>
      openContainedFile(capture, file, {
        beforeOpen: () => {
          renameSync(capture, `${capture}-moved`);
          symlinkSync(outside, capture);
        },
      }),
    ).toThrow(UnsafePathError);
  });

  test("a folder replaced by a different real folder is detected by inode", () => {
    const { capture, outside, file } = fixture();
    expect(() =>
      openContainedFile(capture, file, {
        beforeOpen: () => {
          renameSync(join(capture, "sub"), join(capture, "sub-moved"));
          renameSync(join(outside, "sub"), join(capture, "sub"));
        },
      }),
    ).toThrow(/changed while it was being opened/);
  });

  test(
    "a FIFO swapped in for the file neither blocks nor is served",
    { timeout: 5000 },
    () => {
      const { capture, file } = fixture();
      expect(() =>
        openContainedFile(capture, file, {
          beforeOpen: (path) => {
            rmSync(path);
            const made = spawnSync("mkfifo", [path]);
            expect(made.status).toBe(0);
          },
        }),
      ).toThrow(/not a regular file/);
    },
  );
});

test("refuses to serve a file with other hard links", () => {
  const { capture, outside } = fixture();
  const linked = join(capture, "linked.mp4");
  linkSync(join(outside, "video.mp4"), linked);
  // The path check alone cannot tell a hard link from a download …
  expect(inspectContainedFile(capture, linked).path).toContain("linked.mp4");
  // … but the opened descriptor reveals the extra link.
  expect(() => openContainedFile(capture, linked)).toThrow(/hard links/);
});

describe("folders above the capture folder", () => {
  test("symlinks in folders only this user can change are followed", () => {
    const { root, capture } = fixture();
    const alias = join(root, "alias");
    symlinkSync(join(root, "downloads"), alias);
    expect(resolveTrustedDirectory(alias)).toBe(
      realpathSync(join(root, "downloads")),
    );
    expect(resolveCaptureDirectory(join(alias, "capture"))).toBe(
      realpathSync(capture),
    );
    const file = join(alias, "capture", "sub", "video.mp4");
    expect(
      readAndClose(openContainedFile(join(alias, "capture"), file).fd),
    ).toBe("inside");
  });

  test("a symlink in a folder other users can write is refused", () => {
    const { root } = fixture();
    const shared = join(root, "shared");
    mkdirSync(shared);
    symlinkSync(join(root, "downloads"), join(shared, "alias"));
    chmodSync(shared, 0o777);
    try {
      expect(() => resolveTrustedDirectory(join(shared, "alias"))).toThrow(
        /symlink that other users could change/,
      );
      // Real folders are still accepted: O_NOFOLLOW_ANY covers them.
      mkdirSync(join(shared, "real"));
      expect(resolveTrustedDirectory(join(shared, "real"))).toBe(
        join(realpathSync(shared), "real"),
      );
      // A sticky folder (like /tmp) protects entries owned by this user.
      chmodSync(shared, 0o1777);
      expect(resolveTrustedDirectory(join(shared, "alias"))).toBe(
        realpathSync(join(root, "downloads")),
      );
    } finally {
      chmodSync(shared, 0o700);
    }
  });

  test("directory protection follows POSIX ownership and write bits", () => {
    const uid = 501;
    expect(isProtectedDirectory({ uid, mode: 0o40755 }, uid)).toBe(true);
    expect(isProtectedDirectory({ uid: 0, mode: 0o40755 }, uid)).toBe(true);
    expect(isProtectedDirectory({ uid: 502, mode: 0o40755 }, uid)).toBe(false);
    expect(isProtectedDirectory({ uid, mode: 0o40775 }, uid)).toBe(false);
    expect(isProtectedDirectory({ uid, mode: 0o40757 }, uid)).toBe(false);
    expect(isProtectedDirectory({ uid: 0, mode: 0o41777 }, uid)).toBe(true);
  });
});

test("open flags never follow links and never block", () => {
  const darwin = containedOpenFlags("darwin");
  expect(darwin & O_NOFOLLOW_ANY).toBe(O_NOFOLLOW_ANY);
  // macOS rejects O_NOFOLLOW together with O_NOFOLLOW_ANY (EINVAL).
  expect(darwin & constants.O_NOFOLLOW).toBe(0);
  expect(darwin & constants.O_NONBLOCK).toBe(constants.O_NONBLOCK);
  const linux = containedOpenFlags("linux");
  expect(linux & constants.O_NOFOLLOW).toBe(constants.O_NOFOLLOW);
  expect(linux & O_NOFOLLOW_ANY).toBe(0);
});
