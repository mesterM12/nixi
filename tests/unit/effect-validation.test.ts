import { homedir } from "node:os";
import { Effect, Result, Schema } from "effect";
import { describe, expect, test } from "vitest";
import {
  decodeInfoRequest,
  decodeJobRequest,
  decodeOptions,
  decodeSettings,
  DownloadDir,
  DownloadFile,
  PersistedJob,
  SettingsPatch,
  ValidationError,
} from "../../src/effect/validation";
import { options, settings } from "../../src/validation";
import * as legacy from "../fixtures/legacy-validation";
import type { Settings } from "../../src/types";

const defaults: Settings = {
  format: "video",
  quality: "best",
  cookiesBrowser: "none",
  playlist: false,
  subtitles: false,
  downloadDir: "/tmp",
  concurrency: 2,
};

const outcome = (run: () => unknown) => {
  try {
    return { ok: run() };
  } catch (error) {
    return { error: (error as Error).message };
  }
};

// Inputs covering every branch of the original hand-written validators,
// including several invalid fields at once to pin the first-error order.
const corpus: unknown[] = [
  null,
  undefined,
  [],
  "bad",
  1,
  {},
  { extra: "ignored", format: "mp3" },
  { format: "--exec" },
  { format: 1 },
  { quality: "1080" },
  { quality: "999" },
  { cookiesBrowser: "chrome --exec bad" },
  { cookiesBrowser: "firefox" },
  { playlist: "yes" },
  { playlist: true, subtitles: true },
  { subtitles: 0 },
  { format: undefined, playlist: undefined },
  { playlist: "yes", format: "bad" },
  { concurrency: 9, subtitles: "x" },
  { downloadDir: "relative", concurrency: 9 },
  { downloadDir: "" },
  { downloadDir: "   " },
  { downloadDir: 1 },
  { downloadDir: "/tmp/\nwrong" },
  { downloadDir: "relative" },
  { downloadDir: "~" },
  { downloadDir: "~/Downloads/../Movies/" },
  { downloadDir: "~user/x" },
  { downloadDir: "/a//b/./c" },
  { concurrency: 0 },
  { concurrency: 5 },
  { concurrency: 1.5 },
  { concurrency: "2" },
  { concurrency: null },
  { concurrency: 1 },
  { concurrency: 4 },
  {
    downloadDir: "~/Downloads",
    concurrency: 4,
    subtitles: true,
    playlist: true,
  },
];

describe("Schema validation keeps the legacy contract", () => {
  test.each(
    corpus.map((value) => [JSON.stringify(value) ?? "undefined", value]),
  )(
    "options and settings match the previous validators for %s",
    (_label, value) => {
      expect(outcome(() => options(value, defaults))).toEqual(
        outcome(() => legacy.options(value, defaults)),
      );
      expect(outcome(() => settings(value, defaults))).toEqual(
        outcome(() => legacy.settings(value, defaults)),
      );
    },
  );

  test("sync wrappers throw ValidationError, an Error with the user-facing message", () => {
    let thrown: unknown;
    try {
      options({ format: "--exec" }, defaults);
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ValidationError);
    expect(thrown).toBeInstanceOf(Error);
    expect(thrown).toMatchObject({
      _tag: "ValidationError",
      field: "format",
      message: "Invalid format.",
    });
  });

  test("options never carry settings-only fields", () => {
    expect(Object.keys(options({ concurrency: 3 }, defaults)).sort()).toEqual([
      "cookiesBrowser",
      "format",
      "playlist",
      "quality",
      "subtitles",
    ]);
  });
});

describe("persisted semantic schemas", () => {
  const persisted = {
    id: "job-1",
    url: "https://example.com/video?id=1",
    title: "A video",
    site: "example.com",
    thumbnail: "https://cdn.example.com/thumb.jpg",
    status: "completed" as const,
    options: {
      format: "video" as const,
      quality: "best" as const,
      playlist: false,
      cookiesBrowser: "none" as const,
      subtitles: false,
    },
    directory: "/tmp/job-1",
    progress: 100,
    speed: 0,
    eta: null,
    files: [{ path: "/somewhere/clip.mp4", name: "clip.mp4", size: 12 }],
    error: null,
    logs: "",
    createdAt: "2026-01-02T03:04:05.000Z",
    updatedAt: "2026-01-02T03:04:05+00:00",
  };

  test("accepts valid HTTP(S) metadata and finite ranges", () => {
    expect(Schema.decodeUnknownSync(PersistedJob)(persisted)).toEqual(
      persisted,
    );
    expect(
      Schema.decodeUnknownSync(DownloadFile)({
        path: "/outside/clip.mp4",
        name: "clip (1).mp4",
        size: 0,
      }),
    ).toEqual({ path: "/outside/clip.mp4", name: "clip (1).mp4", size: 0 });
  });

  test.each([
    ["url", "ftp://example.com/video"],
    ["url", "https://user:password@example.com/video"],
    ["thumbnail", 42],
    ["createdAt", "2026-02-30T03:04:05.000Z"],
    ["updatedAt", "2026-01-02"],
    ["progress", -1],
    ["progress", 101],
    ["progress", Number.NaN],
    ["progress", Number.POSITIVE_INFINITY],
    ["speed", -1],
    ["speed", Number.POSITIVE_INFINITY],
    ["eta", -1],
  ])("rejects invalid persisted %s values", (field, value) => {
    expect(() =>
      Schema.decodeUnknownSync(PersistedJob)({ ...persisted, [field]: value }),
    ).toThrow();
  });

  test.each([
    "javascript:alert(1)",
    "not a URL",
    "https://user:token@cdn.example.com/t.jpg",
  ])("reads an unusable persisted thumbnail %j as null", (thumbnail) => {
    expect(
      Schema.decodeUnknownSync(PersistedJob)({ ...persisted, thumbnail }),
    ).toEqual({ ...persisted, thumbnail: null });
  });

  test.each([
    "",
    ".",
    "..",
    "../clip.mp4",
    "sub/clip.mp4",
    "sub\\clip.mp4",
    "clip\u0000.mp4",
  ])("rejects unsafe DownloadFile name %j", (name) => {
    expect(() =>
      Schema.decodeUnknownSync(DownloadFile)({
        path: "/tmp/clip.mp4",
        name,
        size: 1,
      }),
    ).toThrow();
  });
});

describe("Effect decoders", () => {
  test("decodeSettings fails in the typed error channel", async () => {
    const result = await Effect.runPromise(
      Effect.result(decodeSettings({ downloadDir: "relative" }, defaults)),
    );
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: "ValidationError",
        field: "downloadDir",
        message: "The download folder must start with / or ~/.",
      });
    const caught = await Effect.runPromise(
      decodeOptions(null, defaults).pipe(
        Effect.catchTag("ValidationError", (error) =>
          Effect.succeed(error.message),
        ),
      ),
    );
    expect(caught).toBe("Invalid download options.");
  });

  test("DownloadDir expands ~ and normalises the absolute path", () => {
    const decode = Schema.decodeUnknownSync(DownloadDir);
    expect(decode("~/Media/../Clips/")).toBe(`${homedir()}/Clips`);
    expect(decode("/a//b/./c")).toBe("/a/b/c");
    expect(() => decode("Clips")).toThrow();
    expect(
      Schema.decodeUnknownSync(SettingsPatch)({
        concurrency: 3,
        unknown: true,
      }),
    ).toEqual({ concurrency: 3 });
  });

  test("decodeJobRequest validates options before links and dedupes links", async () => {
    await expect(
      Effect.runPromise(
        decodeJobRequest(
          {
            url: "https://example.com/a\nhttps://example.com/a",
            format: "mp3",
          },
          defaults,
        ),
      ),
    ).resolves.toEqual({
      urls: ["https://example.com/a"],
      options: { ...legacy.options({ format: "mp3" }, defaults) },
    });
    const failure = (value: unknown) =>
      Effect.runPromise(
        Effect.flip(decodeJobRequest(value, defaults)).pipe(
          Effect.map((error) => error.message),
        ),
      );
    expect(await failure({ urls: "file:///etc/passwd", format: "bad" })).toBe(
      "Invalid format.",
    );
    expect(await failure({ urls: [] })).toBe(
      "Add between 1 and 100 links at a time.",
    );
  });

  test("decodeInfoRequest validates the link before options", async () => {
    await expect(
      Effect.runPromise(
        decodeInfoRequest(
          { url: " https://example.com/v?q=1 ", quality: "720" },
          defaults,
        ),
      ),
    ).resolves.toMatchObject({
      url: "https://example.com/v?q=1",
      options: { quality: "720" },
    });
    const error = await Effect.runPromise(
      Effect.flip(
        decodeInfoRequest(
          { url: "ftp://example.com", format: "bad" },
          defaults,
        ),
      ),
    );
    expect(error).toMatchObject({
      field: "url",
      message: "Use an http or https link without embedded credentials.",
    });
  });
});
