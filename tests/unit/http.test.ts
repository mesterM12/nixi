import { Cause, Effect, Option } from "effect";
import { expect, test } from "vitest";
import {
  BadRequest,
  FinderError,
  Forbidden,
  LookupCancelled,
  NotFound,
  ServiceUnavailable,
  TooManyRequests,
  causeResponse,
  errorResponse,
  statusOf,
} from "../../src/http/errors";
import { ValidationError } from "../../src/effect/validation";
import { ToolExecutionError } from "../../src/effect/services";
import { toolPaths } from "../../src/config";
import { MediaLookup } from "../../src/http/services";
import {
  concat,
  mount,
  orElse,
  route,
  when,
  type RouteInput,
} from "../../src/http/router";

const input = (method: string, path: string): RouteInput => {
  const url = new URL(`http://127.0.0.1${path}`);
  return {
    request: new Request(url, { method }),
    url,
    method,
    path: url.pathname,
  };
};

test("statusOf is the single error-to-status table", () => {
  expect(statusOf(new Forbidden({ message: "x" }))).toBe(403);
  expect(statusOf(new NotFound({ message: "x" }))).toBe(404);
  expect(statusOf(new TooManyRequests({ message: "x" }))).toBe(429);
  expect(statusOf(new ServiceUnavailable({ message: "x" }))).toBe(503);
  for (const error of [
    new BadRequest({ message: "x" }),
    new FinderError({ message: "x" }),
    new LookupCancelled({ message: "x" }),
    new ValidationError({ message: "x" }),
    new ToolExecutionError({ message: "x", retryable: false }),
  ])
    expect(statusOf(error)).toBe(400);
  expect(statusOf(new Error("x"))).toBe(500);
  expect(statusOf("not an error")).toBe(500);
  expect(statusOf({ _tag: "constructor" })).toBe(500);
});

test("error responses expose only the user-facing message", async () => {
  const response = errorResponse(new NotFound({ message: "Gone." }));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ error: "Gone." });
  expect(await errorResponse("boom").json()).toEqual({
    error: "Something went wrong.",
  });
  const defect = causeResponse(Cause.die(new Error("Disk full.")));
  expect(defect.status).toBe(500);
  expect(await defect.json()).toEqual({ error: "Something went wrong." });
  const interrupted = causeResponse(Cause.interrupt());
  expect(interrupted.status).toBe(400);
});

test("routers compose in order, mount resolves before method checks and fall through", async () => {
  const seen: string[] = [];
  const app = orElse(
    concat(
      route("GET", "/a", () => Effect.succeed(new Response("a"))),
      mount(
        /^\/items\/(\d+)$/,
        (match) =>
          Effect.sync(() => {
            seen.push(match[1]);
            return { id: match[1] };
          }).pipe(
            Effect.flatMap((params) =>
              params.id === "0"
                ? Effect.fail(new NotFound({ message: "No item." }))
                : Effect.succeed(params),
            ),
          ),
        when(
          "GET",
          (value: RouteInput & { id: string }) => value.id !== "9",
          ({ id }) => Effect.succeed(new Response(`item ${id}`)),
        ),
      ),
      route(["GET", "HEAD"], "/items/9", () =>
        Effect.succeed(new Response("fallthrough")),
      ),
    ),
    () => Effect.fail(new NotFound({ message: "Not found." })),
  );
  const run = (method: string, path: string) =>
    Effect.runPromise(
      app(input(method, path)).pipe(
        Effect.flatMap((response) => Effect.promise(() => response.text())),
        Effect.catch((error) =>
          Effect.succeed(`${error._tag}:${error.message}`),
        ),
      ),
    );
  expect(await run("GET", "/a")).toBe("a");
  expect(await run("POST", "/a")).toBe("NotFound:Not found.");
  expect(await run("GET", "/items/3")).toBe("item 3");
  expect(await run("DELETE", "/items/0")).toBe("NotFound:No item.");
  expect(await run("GET", "/items/9")).toBe("fallthrough");
  expect(seen).toEqual(["3", "0", "9"]);
  expect(Option.isNone(Effect.runSync(concat()(input("GET", "/"))))).toBe(true);
});

test("a preview without yt-dlp is ServiceUnavailable (503), not a 400", async () => {
  const saved = toolPaths.ytDlp;
  toolPaths.ytDlp = null;
  try {
    const error = await Effect.runPromise(
      MediaLookup.use((media) =>
        Effect.flip(
          media.inspect("https://example.com/v", {
            format: "video",
            quality: "best",
            playlist: false,
            cookiesBrowser: "none",
            subtitles: false,
          }),
        ),
      ).pipe(Effect.provide(MediaLookup.layer)),
    );
    expect(error).toMatchObject({
      _tag: "ServiceUnavailable",
      message: expect.stringMatching(/yt-dlp is missing/),
    });
    expect(statusOf(error)).toBe(503);
  } finally {
    toolPaths.ytDlp = saved;
  }
});
