import { Effect, Exit, Scope } from "effect";
import { expect, test } from "vitest";
import {
  AppStartError,
  type ManagedApp,
  serveApp,
  ServerListenError,
} from "../../src/effect/lifecycle";

const fakeApp = (events: string[], shutdown?: () => Promise<void>) => () => {
  events.push("create");
  return {
    fetch: () => new Response("ok"),
    start: () => void events.push("start"),
    shutdown:
      shutdown ??
      (async () => {
        events.push("shutdown");
      }),
  } satisfies ManagedApp;
};

const open = (makeApp: () => ManagedApp, port = 0) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const listener = yield* serveApp({
        hostname: "127.0.0.1",
        port,
        makeApp,
        shutdownTimeout: "200 millis",
      }).pipe(Scope.provide(scope));
      return { listener, close: Scope.close(scope, Exit.void) };
    }),
  );

test("serves the app and shuts down in reverse order", async () => {
  const events: string[] = [];
  const { listener, close } = await open(fakeApp(events));
  listener.server.on("close", () => events.push("server closed"));
  expect(events).toEqual(["create", "start"]);
  expect(await (await fetch(listener.url)).text()).toBe("ok");

  await Effect.runPromise(close);
  expect(events).toEqual(["create", "start", "shutdown", "server closed"]);
  expect(listener.server.listening).toBe(false);
});

test("fails with ServerListenError and never builds the app when the port is taken", async () => {
  const events: string[] = [];
  const first = await open(fakeApp(events));
  const port = Number(new URL(first.listener.url).port);
  const second = await Effect.runPromise(
    serveApp({
      hostname: "127.0.0.1",
      port,
      makeApp: fakeApp(events),
    }).pipe(Effect.scoped, Effect.flip),
  );
  expect(second).toBeInstanceOf(ServerListenError);
  expect(events).toEqual(["create", "start"]);
  await Effect.runPromise(first.close);
});

test("releases the port when app construction fails", async () => {
  const probe = await open(fakeApp([]));
  const port = Number(new URL(probe.listener.url).port);
  await Effect.runPromise(probe.close);
  const error = await Effect.runPromise(
    serveApp({
      hostname: "127.0.0.1",
      port,
      makeApp: () => {
        throw new Error("database is locked");
      },
    }).pipe(Effect.scoped, Effect.flip),
  );
  expect(error).toBeInstanceOf(AppStartError);
  expect((error as AppStartError).message).toBe("database is locked");
  const reopened = await open(fakeApp([]), port);
  await Effect.runPromise(reopened.close);
});

test("bounds a hung app shutdown and still closes the server", async () => {
  const events: string[] = [];
  const { listener, close } = await open(
    fakeApp(events, () => new Promise(() => {})),
  );
  await Effect.runPromise(close);
  expect(listener.server.listening).toBe(false);
});
