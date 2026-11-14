import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Layer } from "effect";
import { afterEach, expect, test, vi } from "vitest";
import { createApp, type AppServices } from "../../src/app";
import { FinderError } from "../../src/http/errors";
import { Finder, MediaLookup } from "../../src/http/services";
import { Store } from "../../src/store";
import type { Browser, CookieAccess, VideoInfo } from "../../src/types";

const host = "127.0.0.1:43174",
  base = `http://${host}`;

function request(
  path: string,
  init: {
    method?: string;
    body?: unknown;
    headers?: Record<string, string>;
    signal?: AbortSignal;
  } = {},
) {
  const { method = "GET", body, headers = {}, signal } = init;
  return new Request(base + path, {
    method,
    signal,
    headers: {
      host,
      Origin: base,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const info: VideoInfo = {
  title: "Fixture",
  uploader: null,
  site: "example",
  thumbnail: null,
  duration: 1,
  heights: [],
  entries: 1,
} as unknown as VideoInfo;

/** A media lookup whose calls block until `release()`; it records starts
 * and interruptions so cancellation can be observed. */
function blockingMedia() {
  let open!: () => void;
  let gate = new Promise<void>((resolve) => (open = resolve));
  const calls = { started: 0, interrupted: 0, completed: 0 };
  const wait = <A>(value: A) =>
    Effect.sync(() => void calls.started++).pipe(
      Effect.andThen(Effect.promise(() => gate)),
      Effect.as(value),
      Effect.tap(() => Effect.sync(() => void calls.completed++)),
      Effect.onInterrupt(() => Effect.sync(() => void calls.interrupted++)),
    );
  const layer = Layer.succeed(
    MediaLookup,
    MediaLookup.of({
      inspect: () => wait(info),
      checkCookies: (browser: Browser) =>
        wait<CookieAccess>({ browser, ok: true, count: 1, message: "ok" }),
    }),
  );
  return {
    layer,
    calls,
    release() {
      open();
      gate = new Promise<void>((resolve) => (open = resolve));
    },
  };
}

function recordingFinder(fail?: string) {
  const opened: Array<{ path: string; reveal: boolean }> = [];
  const layer = Layer.succeed(
    Finder,
    Finder.of({
      open: (path, options) =>
        fail
          ? Effect.fail(new FinderError({ message: fail }))
          : Effect.sync(() => {
              opened.push({ path, reveal: Boolean(options?.reveal) });
            }),
    }),
  );
  return { layer, opened };
}

const apps: Array<ReturnType<typeof createApp>> = [];
function app(services: AppServices = {}) {
  const value = createApp(new Store(":memory:"), undefined, services);
  apps.push(value);
  return value;
}
afterEach(async () => {
  await Promise.all(apps.splice(0).map((value) => value.shutdown()));
});

test("security checks reject foreign hosts, cross-site fetches and origin-less mutations with 403", async () => {
  const nixi = app();
  const cases = [
    new Request(base + "/api/status", { headers: { host: "evil.test" } }),
    new Request(base + "/api/status", {
      headers: { host, "Sec-Fetch-Site": "cross-site" },
    }),
    new Request(base + "/api/history/clear", {
      method: "POST",
      headers: { host },
    }),
    new Request(base + "/api/history/clear", {
      method: "POST",
      headers: { host, Origin: "http://evil.test" },
    }),
  ];
  for (const value of cases) {
    const response = await nixi.fetch(value);
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({
      error: "This request must come from nixi on this Mac.",
    });
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  }
  expect(
    (await nixi.fetch(new Request(base + "/api/status", { headers: { host } })))
      .status,
  ).toBe(200);
});

test("errors map to statuses centrally and always use the JSON error shape", async () => {
  const nixi = app();
  const expectError = async (response: Response, status: number) => {
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(Object.keys(body)).toEqual(["error"]);
    return body.error as string;
  };
  expect(await expectError(await nixi.fetch(request("/nope")), 404)).toBe(
    "Not found.",
  );
  expect(
    await expectError(
      await nixi.fetch(request("/api/jobs/abc123", { method: "PATCH" })),
      404,
    ),
  ).toBe("Download not found.");
  expect(
    await expectError(
      await nixi.fetch(
        request("/api/settings", { method: "PUT", body: { concurrency: 9 } }),
      ),
      400,
    ),
  ).toBe("Run between 1 and 4 downloads at once.");
  expect(
    await expectError(
      await nixi.fetch(
        request("/api/info", { method: "POST", body: { url: "ftp://x" } }),
      ),
      400,
    ),
  ).toContain("http or https");
  expect(
    await expectError(await nixi.fetch(request("/api/library?filter=x")), 400),
  ).toBe("Invalid collection filter.");
  expect(await expectError(await nixi.fetch(request("/%E0%A4%A")), 400)).toBe(
    "URI malformed",
  );
  // API paths are not served for unsupported methods.
  expect(
    (await nixi.fetch(request("/api/status", { method: "HEAD" }))).status,
  ).toBe(404);
});

test("known jobs fall through to 404 for unsupported actions; files and actions resolve per job", async () => {
  const finder = recordingFinder();
  const nixi = app({ finder: finder.layer });
  const job = nixi.queue.add(["https://example.test/a"], nixi.queue.settings)
    .jobs[0];
  expect((await nixi.fetch(request(`/api/jobs/${job.id}/cancel`))).status).toBe(
    404,
  );
  expect((await nixi.fetch(request(`/api/jobs/${job.id}/files`))).status).toBe(
    404,
  );
  const missing = await nixi.fetch(request(`/api/jobs/${job.id}/files/0`));
  expect(missing.status).toBe(404);
  expect((await missing.json()).error).toBe(
    "This file was moved or is no longer available.",
  );
  const reveal = await nixi.fetch(
    request(`/api/jobs/${job.id}/reveal/0`, { method: "POST" }),
  );
  expect(reveal.status).toBe(400);
  expect(finder.opened).toEqual([]);
  // Trailing index on cancel is accepted and ignored, as before.
  const cancelled = await nixi.fetch(
    request(`/api/jobs/${job.id}/cancel/7`, { method: "POST" }),
  );
  expect(cancelled.status).toBe(200);
  expect((await cancelled.json()).status).toBe("cancelled");
});

test("status ETag tracks the queue revision and query, and compact omits logs", async () => {
  const nixi = app();
  const first = await nixi.fetch(request("/api/status?compact=1"));
  const etag = first.headers.get("etag")!;
  expect(etag).toMatch(/^".+-\d+-\?compact=1"$/);
  const notModified = await nixi.fetch(
    request("/api/status?compact=1", { headers: { "If-None-Match": etag } }),
  );
  expect(notModified.status).toBe(304);
  expect(notModified.headers.get("etag")).toBe(etag);
  expect(await notModified.text()).toBe("");
  // Different query, different representation.
  expect(
    (
      await nixi.fetch(
        request("/api/status", { headers: { "If-None-Match": etag } }),
      )
    ).status,
  ).toBe(200);
  nixi.queue.add(["https://example.test/b"], nixi.queue.settings);
  const changed = await nixi.fetch(
    request("/api/status?compact=1", { headers: { "If-None-Match": etag } }),
  );
  expect(changed.status).toBe(200);
  const body = await changed.json();
  expect(body.jobs).toHaveLength(1);
  expect(body.jobs[0]).not.toHaveProperty("logs");
});

test("Finder routes go through the injected Finder service and map its failures to 400", async () => {
  const dir = mkdtempSync(join(tmpdir(), "nixi-contract-"));
  try {
    const finder = recordingFinder();
    const nixi = app({ finder: finder.layer });
    const downloadDir = join(dir, "Downloads");
    expect(
      (
        await nixi.fetch(
          request("/api/settings", { method: "PUT", body: { downloadDir } }),
        )
      ).status,
    ).toBe(200);
    const opened = await nixi.fetch(
      request("/api/open-folder", { method: "POST" }),
    );
    expect(opened.status).toBe(200);
    expect(await opened.json()).toEqual({ ok: true });
    expect(existsSync(downloadDir)).toBe(true);
    expect(
      (
        await nixi.fetch(
          request("/api/cookies/permissions", { method: "POST" }),
        )
      ).status,
    ).toBe(200);
    expect(finder.opened).toEqual([
      { path: downloadDir, reveal: false },
      {
        path: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
        reveal: false,
      },
    ]);

    const failing = app({ finder: recordingFinder("Finder is busy.").layer });
    const failed = await failing.fetch(
      request("/api/cookies/permissions", { method: "POST" }),
    );
    expect(failed.status).toBe(400);
    expect(await failed.json()).toEqual({ error: "Finder is busy." });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("lookup limiter allows three previews/cookie checks and rejects the rest with 429", async () => {
  const media = blockingMedia();
  const nixi = app({ media: media.layer });
  const preview = () =>
    nixi.fetch(
      request("/api/info", {
        method: "POST",
        body: { url: "https://example.test/v" },
      }),
    );
  const running = [preview(), preview(), preview()];
  await vi.waitFor(() => expect(media.calls.started).toBe(3));
  const busy = await preview();
  expect(busy.status).toBe(429);
  expect((await busy.json()).error).toBe(
    "Other previews are still loading. Try again in a moment.",
  );
  const busyCookies = await nixi.fetch(
    request("/api/cookies/check", {
      method: "POST",
      body: { cookiesBrowser: "chrome" },
    }),
  );
  expect(busyCookies.status).toBe(429);
  expect((await busyCookies.json()).error).toBe(
    "Other cookie checks or previews are still running. Try again in a moment.",
  );
  media.release();
  for (const response of await Promise.all(running)) {
    expect(response.status).toBe(200);
    expect((await response.json()).title).toBe("Fixture");
  }
  // Slots are released once lookups finish.
  const next = preview();
  await vi.waitFor(() => expect(media.calls.started).toBe(4));
  media.release();
  expect((await next).status).toBe(200);
});

test("aborting the request interrupts the lookup and frees its slot", async () => {
  const media = blockingMedia();
  const nixi = app({ media: media.layer });
  const controllers = [0, 1, 2].map(() => new AbortController());
  const pending = controllers.map((controller) =>
    nixi.fetch(
      request("/api/info", {
        method: "POST",
        body: { url: "https://example.test/v" },
        signal: controller.signal,
      }),
    ),
  );
  await vi.waitFor(() => expect(media.calls.started).toBe(3));
  for (const controller of controllers) controller.abort();
  for (const response of await Promise.all(pending))
    expect(response.status).toBe(400);
  expect(media.calls.interrupted).toBe(3);
  expect(media.calls.completed).toBe(0);
  const next = nixi.fetch(
    request("/api/info", {
      method: "POST",
      body: { url: "https://example.test/v" },
    }),
  );
  await vi.waitFor(() => expect(media.calls.started).toBe(4));
  media.release();
  expect((await next).status).toBe(200);
});

test("shutdown cancels in-flight lookups, closes the runtime and refuses new requests", async () => {
  const media = blockingMedia();
  const nixi = createApp(new Store(":memory:"), undefined, {
    media: media.layer,
  });
  const preview = nixi.fetch(
    request("/api/info", {
      method: "POST",
      body: { url: "https://example.test/v" },
    }),
  );
  const cookies = nixi.fetch(
    request("/api/cookies/check", {
      method: "POST",
      body: { cookiesBrowser: "firefox" },
    }),
  );
  await vi.waitFor(() => expect(media.calls.started).toBe(2));
  await nixi.shutdown();
  const cancelledPreview = await preview;
  expect(cancelledPreview.status).toBe(400);
  expect((await cancelledPreview.json()).error).toBe(
    "nixi is stopping. Try again in a moment.",
  );
  const cancelledCookies = await cookies;
  expect(cancelledCookies.status).toBe(200);
  expect(await cancelledCookies.json()).toEqual({
    browser: "firefox",
    ok: false,
    count: 0,
    message: "Cookie access check was cancelled.",
  });
  expect(media.calls.interrupted).toBe(2);
  const late = await nixi.fetch(request("/api/status"));
  expect(late.status).toBe(503);
  await nixi.shutdown();
});

test("SSE streams send the current revision and end when the request aborts", async () => {
  const nixi = app();
  const controller = new AbortController();
  const response = await nixi.fetch(
    request("/api/events", { signal: controller.signal }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const reader = response.body!.getReader();
  const first = new TextDecoder().decode((await reader.read()).value);
  expect(first).toBe(`event: revision\ndata: ${nixi.queue.revision}\n\n`);
  expect(nixi.queue.subscriberCount).toBe(1);
  controller.abort();
  expect(await reader.read()).toMatchObject({ done: true });
  expect(nixi.queue.subscriberCount).toBe(0);
});

test("files are streamed from the capture folder; links and swapped folders are 404", async () => {
  const nixi = app();
  const root = mkdtempSync(join(tmpdir(), "nixi-http-files-"));
  try {
    nixi.queue.updateSettings({ ...nixi.queue.settings, downloadDir: root });
    const job = nixi.queue.add(
      ["https://example.test/files"],
      nixi.queue.settings,
    ).jobs[0];
    nixi.queue.cancel(job.id);
    const outside = mkdtempSync(join(root, "outside-"));
    writeFileSync(join(outside, "clip.mp4"), "SECRET");
    mkdirSync(join(job.directory, "sub"));
    writeFileSync(join(job.directory, "sub", "clip.mp4"), "inside");
    linkSync(join(outside, "clip.mp4"), join(job.directory, "linked.mp4"));
    job.files = [
      {
        path: join(job.directory, "sub", "clip.mp4"),
        name: "clip.mp4",
        size: 6,
      },
      { path: join(job.directory, "linked.mp4"), name: "linked.mp4", size: 6 },
    ];
    const served = await nixi.fetch(request(`/api/jobs/${job.id}/files/0`));
    expect(served.status).toBe(200);
    expect(served.headers.get("content-disposition")).toContain("clip.mp4");
    expect(await served.text()).toBe("inside");

    const hardLinked = await nixi.fetch(request(`/api/jobs/${job.id}/files/1`));
    expect(hardLinked.status).toBe(404);

    renameSync(join(job.directory, "sub"), join(job.directory, "sub-moved"));
    symlinkSync(outside, join(job.directory, "sub"));
    const swapped = await nixi.fetch(request(`/api/jobs/${job.id}/files/0`));
    expect(swapped.status).toBe(404);
    expect(await swapped.text()).not.toContain("SECRET");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
