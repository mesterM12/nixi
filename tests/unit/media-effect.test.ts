import { Effect, Exit, Layer, Schedule } from "effect";
import { expect, test } from "vitest";
import {
  MediaCancelledError,
  MediaConversionError,
  MediaFileError,
  MediaFiles,
  MediaNoVideoStreamError,
  MediaProbeError,
  MediaProbeRetryPolicy,
  MediaTools,
  MediaToolsMissingError,
  MediaVerificationError,
  conversionArgs,
  normalizeMp4Effect,
  prepareOriginalEffect,
  runConversion,
  type MediaServices,
  type MediaStream,
} from "../../src/media";
import {
  ProcessRunnerLive,
  type ProcessResult,
} from "../../src/effect/services";

const FFMPEG = "/fake/ffmpeg";
const FFPROBE = "/fake/ffprobe";

const h264 = (height = 1080): MediaStream[] => [
  { codec_type: "video", codec_name: "h264", pix_fmt: "yuv420p", height },
  { codec_type: "audio", codec_name: "aac", profile: "LC" },
];
const vp9: MediaStream[] = [
  { codec_type: "video", codec_name: "vp9", pix_fmt: "yuv420p", height: 2160 },
  { codec_type: "audio", codec_name: "opus" },
];

type Reply =
  | ProcessResult
  | {
      readonly lines: string[];
      readonly code?: number;
      readonly stderr?: string;
    }
  | "hang";

/**
 * A deterministic media world: ffprobe answers from `files`, ffmpeg "writes"
 * its output path with `converted` streams, and the file system is in memory.
 */
function world(
  initial: Record<string, MediaStream[]>,
  options: {
    converted?: MediaStream[];
    probe?: (path: string, attempt: number) => Reply | undefined;
    ffmpeg?: (args: string[]) => Reply | undefined;
    tools?: { ffmpeg: string | null; ffprobe: string | null };
    renameFails?: boolean;
  } = {},
) {
  const files = new Map(Object.entries(initial));
  const calls: { executable: string; args: string[] }[] = [];
  const cancels: string[] = [];
  const renames: [string, string][] = [];
  const removed: string[] = [];
  const probes = new Map<string, number>();
  let temps = 0;

  const reply = (
    executable: string,
    args: string[],
    onLine: (line: string) => void,
  ): Reply => {
    if (executable === FFPROBE) {
      const path = args.at(-1)!;
      const attempt = (probes.get(path) ?? 0) + 1;
      probes.set(path, attempt);
      const custom = options.probe?.(path, attempt);
      if (custom) return custom;
      const streams = files.get(path);
      return streams
        ? { lines: [JSON.stringify({ streams, format: { size: "1" } })] }
        : {
            code: 1,
            stderr: `${path}: Invalid data found when processing input`,
          };
    }
    const custom = options.ffmpeg?.(args);
    if (custom) return custom;
    onLine("frame=1");
    files.set(args.at(-1)!, options.converted ?? h264());
    return { code: 0, stderr: "" };
  };

  const processes = ProcessRunnerLive((executable, args, onLine) => {
    calls.push({ executable, args });
    const result = reply(executable, args, onLine);
    let settle!: (value: ProcessResult) => void;
    const done = new Promise<ProcessResult>((resolve) => (settle = resolve));
    if (result === "hang") {
      // Behaves like a long ffmpeg run that stops when its group is killed.
    } else if ("lines" in result) {
      for (const line of result.lines) onLine(line);
      settle({ code: result.code ?? 0, stderr: result.stderr ?? "" });
    } else settle(result);
    return {
      done,
      cancel: () => {
        cancels.push(executable);
        settle({ code: 143, stderr: "killed" });
      },
    };
  });

  const layer: Layer.Layer<MediaServices> = Layer.mergeAll(
    processes,
    Layer.succeed(
      MediaTools,
      MediaTools.of(options.tools ?? { ffmpeg: FFMPEG, ffprobe: FFPROBE }),
    ),
    Layer.succeed(
      MediaFiles,
      MediaFiles.of({
        temporaryPath: (directory) =>
          Effect.sync(() => `${directory}/.nixi-temp-${++temps}.mp4`),
        rename: (from, to) =>
          Effect.suspend(() => {
            if (options.renameFails)
              return Effect.fail(
                new MediaFileError({
                  operation: "rename",
                  path: to,
                  message: "EXDEV",
                }),
              );
            renames.push([from, to]);
            files.set(to, files.get(from)!);
            files.delete(from);
            return Effect.void;
          }),
        remove: (path) =>
          Effect.sync(() => {
            removed.push(path);
            files.delete(path);
          }),
      }),
    ),
  );

  const run = <A, E>(effect: Effect.Effect<A, E, MediaServices>) =>
    Effect.runPromiseExit(
      effect.pipe(
        Effect.provide(layer),
        // Deterministic: no backoff delays in unit tests.
        Effect.provideService(MediaProbeRetryPolicy, Schedule.recurs(2)),
      ),
    );

  return {
    files,
    calls,
    cancels,
    renames,
    removed,
    layer,
    run,
    executables: () => calls.map((c) => c.executable),
    leftoverTemps: () => [...files.keys()].filter((p) => p.includes(".nixi-")),
  };
}

const failure = <A, E>(exit: Exit.Exit<A, E>) => {
  if (Exit.isSuccess(exit)) throw new Error("Expected a failure");
  const error = exit.cause.reasons.find((r) => r._tag === "Fail");
  if (!error || error._tag !== "Fail")
    throw new Error("Expected a typed failure");
  return error.error;
};

test("compatible files are only probed: no conversion, temporary file or rename", async () => {
  const media = world({ "/v/clip.mp4": h264() });
  const lines: string[] = [];
  const exit = await media.run(
    normalizeMp4Effect("/v/clip.mp4", (line) => lines.push(line)),
  );
  expect(exit).toEqual(
    Exit.succeed({ code: 0, stderr: "", filePath: "/v/clip.mp4" }),
  );
  expect(media.executables()).toEqual([FFPROBE]);
  expect(media.renames).toEqual([]);
  expect(media.removed).toEqual([]);
  expect(lines).toEqual([]);
});

test("incompatible media runs probe -> convert -> verify -> atomic rename and cleans its temp", async () => {
  const media = world({ "/v/clip.webm": vp9 }, { converted: h264(720) });
  const lines: string[] = [];
  const exit = await media.run(
    normalizeMp4Effect("/v/clip.webm", (line) => lines.push(line), {
      quality: "720",
    }),
  );
  expect(exit).toEqual(
    Exit.succeed({ code: 0, stderr: "", filePath: "/v/clip.webm" }),
  );
  const temp = "/v/.nixi-temp-1.mp4";
  expect(media.calls.map((c) => [c.executable, c.args.at(-1)])).toEqual([
    [FFPROBE, "/v/clip.webm"],
    [FFMPEG, temp],
    [FFPROBE, temp],
  ]);
  expect(media.calls[1].args).toEqual(
    conversionArgs("/v/clip.webm", temp, { video: true, audio: true }, 720),
  );
  expect(media.calls[1].args).toContain(
    "scale=w=-2:h='min(ih,720)',pad=ceil(iw/2)*2:ceil(ih/2)*2",
  );
  expect(media.renames).toEqual([[temp, "/v/clip.webm"]]);
  expect(media.removed).toEqual([temp]);
  expect(media.leftoverTemps()).toEqual([]);
  expect(lines).toEqual([
    "[nixi] Preparing a QuickTime-compatible MP4 (H.264 / AAC).",
    "frame=1",
  ]);
});

test("audio-only fixes copy the encoded video stream", () => {
  const args = conversionArgs("in.mp4", "out.mp4", {
    video: false,
    audio: true,
  });
  expect(args.slice(args.indexOf("-c:v"), args.indexOf("-c:v") + 2)).toEqual([
    "-c:v",
    "copy",
  ]);
  expect(args).not.toContain("-vf");
  expect(args).toContain("aac_low");
});

test("prepareOriginal keeps compatible MP4 originals and writes a companion for other containers", async () => {
  const media = world({ "/v/a.mp4": h264(), "/v/b.mkv": h264() });
  const kept = await media.run(prepareOriginalEffect("/v/a.mp4", () => {}));
  expect(kept).toEqual(
    Exit.succeed({ code: 0, stderr: "", filePath: "/v/a.mp4" }),
  );
  expect(media.executables()).toEqual([FFPROBE]);

  const companion = await media.run(
    prepareOriginalEffect("/v/b.mkv", () => {}),
  );
  expect(companion).toEqual(
    Exit.succeed({ code: 0, stderr: "", filePath: "/v/b.mac.mp4" }),
  );
  const ffmpeg = media.calls.find((c) => c.executable === FFMPEG)!;
  expect(ffmpeg.args).toEqual(
    conversionArgs("/v/b.mkv", "/v/.nixi-temp-1.mp4", {
      video: false,
      audio: false,
    }),
  );
  expect(media.files.has("/v/b.mkv")).toBe(true);
  expect(media.files.has("/v/b.mac.mp4")).toBe(true);
});

test("a converted file that fails verification is discarded and the source is kept", async () => {
  const media = world({ "/v/clip.webm": vp9 }, { converted: vp9 });
  const error = failure(
    await media.run(normalizeMp4Effect("/v/clip.webm", () => {})),
  );
  expect(error).toBeInstanceOf(MediaVerificationError);
  expect((error as MediaVerificationError).message).toBe(
    "The converted MP4 did not pass its codec check.",
  );
  expect(media.renames).toEqual([]);
  expect(media.leftoverTemps()).toEqual([]);
  expect(media.files.get("/v/clip.webm")).toBe(vp9);
});

test("ffmpeg failures are typed, never retried, and remove the temporary file", async () => {
  const media = world(
    { "/v/clip.webm": vp9 },
    { ffmpeg: () => ({ code: 1, stderr: "Encoder libx264 not available" }) },
  );
  const error = failure(
    await media.run(normalizeMp4Effect("/v/clip.webm", () => {})),
  );
  expect(error).toBeInstanceOf(MediaConversionError);
  expect((error as Error).message).toBe(
    "MP4 compatibility failed: Encoder libx264 not available",
  );
  expect(media.executables().filter((e) => e === FFMPEG)).toHaveLength(1);
  expect(media.removed).toEqual(["/v/.nixi-temp-1.mp4"]);
  expect(media.renames).toEqual([]);
});

test("rename failures are typed and still clean the temporary file", async () => {
  const media = world({ "/v/clip.webm": vp9 }, { renameFails: true });
  const error = failure(
    await media.run(normalizeMp4Effect("/v/clip.webm", () => {})),
  );
  expect(error).toBeInstanceOf(MediaFileError);
  expect(media.leftoverTemps()).toEqual([]);
});

test("probing retries transient failures only, within the explicit policy", async () => {
  const transient = world(
    { "/v/clip.mp4": h264() },
    {
      probe: (_path, attempt) =>
        attempt < 3 ? { code: 1, stderr: "Connection timed out" } : undefined,
    },
  );
  const recovered = await transient.run(
    normalizeMp4Effect("/v/clip.mp4", () => {}),
  );
  expect(Exit.isSuccess(recovered)).toBe(true);
  expect(transient.executables()).toEqual([FFPROBE, FFPROBE, FFPROBE]);

  const exhausted = world(
    { "/v/clip.mp4": h264() },
    { probe: () => ({ code: 1, stderr: "Connection timed out" }) },
  );
  const error = failure(
    await exhausted.run(normalizeMp4Effect("/v/clip.mp4", () => {})),
  );
  expect(error).toMatchObject({ _tag: "MediaProbeError", retryable: true });
  // Initial attempt plus Schedule.recurs(2).
  expect(exhausted.executables()).toHaveLength(3);

  const invalid = world({});
  const permanent = failure(
    await invalid.run(normalizeMp4Effect("/v/bad.mp4", () => {})),
  );
  expect(permanent).toBeInstanceOf(MediaProbeError);
  expect((permanent as MediaProbeError).retryable).toBe(false);
  expect((permanent as Error).message).toMatch(
    /^MP4 compatibility failed: .*Invalid data/,
  );
  expect(invalid.executables()).toEqual([FFPROBE]);
});

test("unreadable probe output and files without video fail with typed errors", async () => {
  const garbled = world(
    { "/v/clip.mp4": h264() },
    { probe: () => ({ lines: ["{not json"] }) },
  );
  const unreadable = failure(
    await garbled.run(normalizeMp4Effect("/v/clip.mp4", () => {})),
  );
  expect(unreadable).toMatchObject({
    _tag: "MediaProbeError",
    retryable: false,
  });
  expect(garbled.executables()).toEqual([FFPROBE]);

  const audioOnly = world({
    "/v/song.m4a": [{ codec_type: "audio", codec_name: "aac", profile: "LC" }],
  });
  const noVideo = failure(
    await audioOnly.run(normalizeMp4Effect("/v/song.m4a", () => {})),
  );
  expect(noVideo).toBeInstanceOf(MediaNoVideoStreamError);
  expect((noVideo as Error).message).toBe(
    "The downloaded file has no video stream.",
  );
});

test("missing media tools fail before any process starts", async () => {
  const media = world(
    { "/v/clip.mp4": h264() },
    { tools: { ffmpeg: null, ffprobe: FFPROBE } },
  );
  const error = failure(
    await media.run(normalizeMp4Effect("/v/clip.mp4", () => {})),
  );
  expect(error).toBeInstanceOf(MediaToolsMissingError);
  expect(media.calls).toEqual([]);
});

test("cancelling a conversion stops ffmpeg, removes the temp and rejects as cancelled", async () => {
  let started!: () => void;
  const running = new Promise<void>((resolve) => (started = resolve));
  const media = world(
    { "/v/clip.webm": vp9 },
    {
      ffmpeg: (args) => {
        media.files.set(args.at(-1)!, []);
        started();
        return "hang";
      },
    },
  );
  const conversion = runConversion(
    normalizeMp4Effect("/v/clip.webm", () => {}).pipe(
      Effect.provideService(MediaProbeRetryPolicy, Schedule.recurs(0)),
    ),
    media.layer,
  );
  await running;
  expect(media.leftoverTemps()).toEqual(["/v/.nixi-temp-1.mp4"]);
  conversion.cancel();
  const error = await conversion.done.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(MediaCancelledError);
  expect((error as Error).message).toBe("MP4 conversion cancelled.");
  expect(media.cancels).toContain(FFMPEG);
  expect(media.leftoverTemps()).toEqual([]);
  expect(media.renames).toEqual([]);
  expect(media.files.get("/v/clip.webm")).toBe(vp9);
});

test("cancelling before work starts rejects as cancelled without running tools", async () => {
  const media = world({ "/v/clip.webm": vp9 });
  const conversion = runConversion(
    normalizeMp4Effect("/v/clip.webm", () => {}),
    media.layer,
  );
  conversion.cancel();
  await expect(conversion.done).rejects.toThrow("cancelled");
  expect(media.renames).toEqual([]);
  expect(media.leftoverTemps()).toEqual([]);
});

test("the Promise boundary resolves results and rejects with typed media errors", async () => {
  const ok = world({ "/v/clip.mp4": h264() });
  await expect(
    runConversion(
      normalizeMp4Effect("/v/clip.mp4", () => {}),
      ok.layer,
    ).done,
  ).resolves.toEqual({ code: 0, stderr: "", filePath: "/v/clip.mp4" });

  const broken = world({});
  const rejected = await runConversion(
    normalizeMp4Effect("/v/missing.mp4", () => {}),
    broken.layer,
  ).done.catch((e: unknown) => e);
  expect(rejected).toBeInstanceOf(MediaProbeError);
  expect(rejected).toBeInstanceOf(Error);
  expect((rejected as Error).message).toMatch(/^MP4 compatibility failed/);

  // Cancelling a finished conversion is a harmless no-op.
  const finished = runConversion(
    normalizeMp4Effect("/v/clip.mp4", () => {}),
    ok.layer,
  );
  await finished.done;
  expect(() => finished.cancel()).not.toThrow();
  await expect(finished.done).resolves.toMatchObject({
    filePath: "/v/clip.mp4",
  });
});
