import { spawn } from "node:child_process";
import { once } from "node:events";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { describe, expect, test } from "vitest";
import type { Library } from "../../src/lib/library";
import type { Job, Options } from "../../src/types";
import { testServer } from "../fixtures/server";

const bin = resolve(import.meta.dirname, "../../bin/nixi.mjs");
const options: Options = {
  format: "video",
  quality: "best",
  cookiesBrowser: "firefox",
  playlist: true,
  subtitles: false,
};
const settings = { ...options, downloadDir: "/captures", concurrency: 2 };
const publicJob = {
  id: "abc-123",
  title: "A & B",
  site: "Example",
  status: "downloading",
  progress: 42,
} as const;
const job: Job = {
  ...publicJob,
  url: "https://example.test/watch?token=private-source",
  thumbnail: "https://example.test/private-thumb",
  options,
  directory: "/captures/abc-123",
  speed: 128,
  eta: 3,
  files: [],
  error: null,
  logs: "Cookie: session=private-log",
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:01Z",
};
const { logs, ...summary } = job;
const system = { ready: true, active: 1, queued: 2, progress: 42 };
const tool = { path: "/private-tool", version: "1" };
const library: Library = {
  jobs: [summary],
  total: 3,
  counts: { all: 3, active: 3, completed: 0, failed: 0 },
  settings,
  system: {
    ...system,
    ytDlp: tool,
    ffmpeg: tool,
    ffprobe: tool,
    runtime: tool,
  },
  revision: 7,
};

async function cli(
  args: string[],
  respond = (_call: number) => Response.json({}),
  exit = 0,
) {
  const requests: {
    route: string;
    query?: Record<string, string>;
    body?: unknown;
  }[] = [];
  const server = await testServer(async (request) => {
    const url = new URL(request.url);
    const body = await request.text();
    requests.push({
      route: `${request.method} ${url.pathname}`,
      ...(url.search && { query: Object.fromEntries(url.searchParams) }),
      ...(body && { body: JSON.parse(body) }),
    });
    if (
      request.method !== "GET" &&
      request.headers.get("origin") !== url.origin
    )
      return new Response(null, { status: 403 });
    if (
      body &&
      !request.headers.get("content-type")?.startsWith("application/json")
    )
      return new Response(null, { status: 400 });
    return respond(requests.length);
  });
  try {
    const child = spawn(process.execPath, [bin, ...args], {
      cwd: import.meta.dirname,
      env: {
        NODE_ENV: "test",
        NIXI_PORT: new URL(server.url).port,
        NIXI_DATA_DIR: process.env.NIXI_DATA_DIR,
        NIXI_DOWNLOAD_DIR: process.env.NIXI_DOWNLOAD_DIR,
        NO_COLOR: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
    const [[code], stdout, stderr] = await Promise.all([
      once(child, "close"),
      text(child.stdout),
      text(child.stderr),
    ]);
    expect(code, stderr).toBe(exit);
    expect(stdout + stderr).not.toMatch(/private-|example\.test/);
    if (exit) expect(stderr.trim()).not.toBe("");
    function json() {
      const value = JSON.parse(stdout);
      expect(stdout.trim()).toBe(JSON.stringify(value));
      return value;
    }
    return { requests, stdout, stderr, json };
  } finally {
    server.stop();
  }
}

describe.concurrent("nixi CLI", () => {
  test.each([
    ["status", system],
    ["defaults", settings],
  ] as const)("%s reads only one library row", async (command, expected) => {
    const { requests, json } = await cli([command], () =>
      Response.json(library),
    );
    expect(requests).toEqual([
      { route: "GET /api/library", query: { limit: "1" } },
    ]);
    expect(json()).toEqual(expected);
  });

  test("list defaults to 20 and suppresses links used as titles", async () => {
    const jobs = [{ ...summary, title: job.url }];
    const { requests, json } = await cli(["list"], () =>
      Response.json({ ...library, jobs }),
    );
    expect(requests).toMatchObject([
      { route: "GET /api/library", query: { limit: "20" } },
    ]);
    expect(json().jobs).toHaveLength(1);
  });

  test("list passes search and pagination and keeps the unpaged total", async () => {
    const { requests, json } = await cli(
      [
        "list",
        "--filter",
        "active",
        "--search",
        job.title,
        "--offset",
        "2",
        "--limit",
        "1",
      ],
      () => Response.json(library),
    );
    expect(requests).toEqual([
      {
        route: "GET /api/library",
        query: { filter: "active", search: job.title, offset: "2", limit: "1" },
      },
    ]);
    expect(json()).toEqual({ jobs: [publicJob], total: 3 });
  });

  test("defaults set sends only the requested changes", async () => {
    const patch = {
      downloadDir: "/new folder",
      concurrency: 4,
      playlist: false,
    };
    const updated = { ...settings, ...patch };
    const { requests, json } = await cli(
      [
        "defaults",
        "set",
        "--download-dir",
        patch.downloadDir,
        "--concurrency",
        "4",
        "--no-playlist",
      ],
      () => Response.json(updated),
    );
    expect(requests).toEqual([{ route: "PUT /api/settings", body: patch }]);
    expect(json()).toEqual(updated);
  });

  test("preview inherits unset defaults and omits thumbnails", async () => {
    const info = {
      title: job.title,
      site: job.site,
      uploader: null,
      duration: 30,
      heights: [720],
      entries: null,
    };
    const { requests, json } = await cli(
      ["preview", job.url, "--quality", "1080", "--subtitles"],
      () => Response.json({ ...info, thumbnail: job.thumbnail }),
    );
    expect(requests).toEqual([
      {
        route: "POST /api/info",
        body: { url: job.url, quality: "1080", subtitles: true },
      },
    ]);
    expect(json()).toEqual(info);
  });

  test("capture submits a batch once and returns IDs and skipped count without polling", async () => {
    const urls = [job.url, "https://example.test/second"];
    const { requests, json } = await cli(
      [
        "capture",
        ...urls,
        "--format",
        "mp3",
        "--cookies-browser",
        "none",
        "--no-subtitles",
      ],
      () => Response.json({ jobs: [job], skipped: 1 }, { status: 201 }),
    );
    expect(requests).toEqual([
      {
        route: "POST /api/jobs",
        body: { urls, format: "mp3", cookiesBrowser: "none", subtitles: false },
      },
    ]);
    expect(json()).toEqual({ jobs: [publicJob], skipped: 1 });
  });

  test.each([
    ["job", "GET /api/jobs/abc-123", "downloading"],
    ["retry", "POST /api/jobs/abc-123/retry", "queued"],
    ["cancel", "POST /api/jobs/abc-123/cancel", "cancelled"],
  ])("%s returns the requested job", async (command, route, status) => {
    const { requests, json } = await cli([command, job.id], () =>
      Response.json({ ...job, status }),
    );
    expect(requests).toMatchObject([{ route }]);
    expect(json()).toEqual({ ...publicJob, status, paths: [] });
  });

  test("wait polls until completed and prints only the final job with paths", async () => {
    const file = { path: `${job.directory}/a.mp4`, name: "a.mp4", size: 100 };
    const done = { ...job, status: "completed", progress: 100, files: [file] };
    const { requests, json } = await cli(["wait", job.id], (n) =>
      Response.json(n === 1 ? job : done),
    );
    expect(requests).toEqual(
      Array(2).fill({ route: `GET /api/jobs/${job.id}` }),
    );
    expect(json()).toEqual({
      ...publicJob,
      status: "completed",
      progress: 100,
      paths: [file.path],
    });
  });

  test.each([
    ["job", "Sign in to confirm you're not a bot", "access"],
    ["wait", "Video unavailable", "unavailable"],
  ])("%s gives a safe hint for %s", async (command, message, errorCategory) => {
    const { json } = await cli(
      [command, job.id],
      () =>
        Response.json({
          ...job,
          status: "failed",
          error: `${message}: ${job.url} ${job.logs}`,
        }),
      command === "wait" ? 1 : 0,
    );
    expect(json()).toEqual({
      ...publicJob,
      status: "failed",
      paths: [],
      errorCategory,
    });
  });

  test.each(["failed", "cancelled"])(
    "wait reports %s as JSON with exit 1",
    async (status) => {
      const { requests, json } = await cli(
        ["wait", job.id],
        () => Response.json({ ...job, status, error: "private-error" }),
        1,
      );
      expect(requests).toEqual([{ route: `GET /api/jobs/${job.id}` }]);
      expect(json()).toEqual({
        ...publicJob,
        status,
        paths: [],
        ...(status === "failed" && { errorCategory: "unknown" }),
      });
    },
  );

  test("wait times out without cancelling or resubmitting", async () => {
    const { requests, stdout, stderr } = await cli(
      ["wait", job.id, "--timeout", "1"],
      () => Response.json(job),
      1,
    );
    expect(requests.length).toBeGreaterThan(0);
    expect(requests).toEqual(
      Array(requests.length).fill({ route: `GET /api/jobs/${job.id}` }),
    );
    expect(stdout).toBe("");
    expect(stderr).toMatch(/timed? ?out/i);
  });

  test("service errors do not echo sensitive response data", async () => {
    const { stdout } = await cli(
      ["preview", job.url],
      () => Response.json({ error: `${job.url} ${logs}` }, { status: 400 }),
      1,
    );
    expect(stdout).toBe("");
  });

  test("a mismatched response cannot complete a different job", async () => {
    const { stdout, stderr } = await cli(
      ["wait", job.id],
      () => Response.json({ ...job, status: "completed", id: "bad" }),
      1,
    );
    expect(stdout).toBe("");
    expect(stderr).toContain("Invalid response");
  });

  test("a redirect never resubmits a capture", async () => {
    const { requests, stdout } = await cli(
      ["capture", job.url],
      () =>
        new Response(null, { status: 307, headers: { location: "/other" } }),
      1,
    );
    expect(requests).toHaveLength(1);
    expect(stdout).toBe("");
  });

  test.each([
    ["defaults", "set"],
    ["capture", "https://user:private-password@example.test/watch"],
    ["list", "--limit", "101"],
    ["job", "abc/retry"],
    ["wait", job.id, "--timeout", "0"],
    ["defaults", "set", "--concurrency", "5"],
    ["capture", job.url, "--wait"],
  ])(
    "rejects invalid %s usage before contacting the service",
    async (...args) => {
      const { requests, stdout } = await cli(args, undefined, 2);
      expect(requests).toEqual([]);
      expect(stdout).toBe("");
    },
  );

  test("help works offline", async () => {
    const { requests, stdout } = await cli(["--help"]);
    expect(requests).toEqual([]);
    for (const command of ["capture", "wait", "defaults"])
      expect(stdout).toContain(command);
  });
});
