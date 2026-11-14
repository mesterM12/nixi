import type { Server as HttpServer } from "node:http";
import { serve } from "@hono/node-server";
import { Cause, Duration, Effect, Exit, Runtime, Schema } from "effect";

/** The HTTP port could not be claimed (for example another nixi is running). */
export class ServerListenError extends Schema.TaggedError<ServerListenError>()(
  "ServerListenError",
  {
    hostname: Schema.String,
    port: Schema.Number,
    message: Schema.String,
  },
) {}

/** The application could not be constructed after the port was claimed. */
export class AppStartError extends Schema.TaggedError<AppStartError>()(
  "AppStartError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export type Handler = (request: Request) => Response | Promise<Response>;

/** The minimal surface the lifecycle needs from `createApp()`. */
export type ManagedApp = {
  readonly fetch: Handler;
  readonly start: () => void;
  readonly shutdown: () => Promise<void>;
};

export type HttpListener = {
  readonly server: HttpServer;
  readonly url: string;
  readonly setHandler: (handler: Handler) => void;
  /** Stops accepting connections and drops open ones. Idempotent. */
  readonly stopAccepting: Effect.Effect<void>;
};

const starting: Handler = () => new Response("Starting nixi", { status: 503 });

/**
 * Claims the port as a scoped resource. Requests are answered with 503 until
 * a handler is installed, and the server is closed when the scope closes —
 * including when startup fails or is interrupted part way through.
 */
export const listen = Effect.fn("nixi.http.listen")(function* (options: {
  readonly hostname: string;
  readonly port: number;
}) {
  let handler = starting;
  const server = yield* Effect.acquireRelease(
    Effect.callback<HttpServer, ServerListenError>((resume) => {
      const server = serve({
        hostname: options.hostname,
        port: options.port,
        fetch: (request) => handler(request),
      }) as HttpServer;
      const onError = (error: Error) => {
        server.off("listening", onListening);
        server.close();
        resume(
          Effect.fail(
            new ServerListenError({ ...options, message: error.message }),
          ),
        );
      };
      const onListening = () => {
        server.off("error", onError);
        resume(Effect.succeed(server));
      };
      server.once("error", onError);
      server.once("listening", onListening);
      return Effect.sync(() => {
        server.off("error", onError);
        server.off("listening", onListening);
        server.close();
        server.closeAllConnections();
      });
    }),
    (server) => Effect.promise(() => close(server)),
  );
  const address = server.address();
  const port =
    address !== null && typeof address === "object"
      ? address.port
      : options.port;
  return {
    server,
    url: `http://${options.hostname}:${port}`,
    setHandler: (next: Handler) => {
      handler = next;
    },
    stopAccepting: Effect.sync(() => void close(server)),
  } satisfies HttpListener;
});

const closing = new WeakMap<HttpServer, Promise<void>>();
const close = (server: HttpServer) => {
  let promise = closing.get(server);
  if (!promise) {
    promise = new Promise<void>((resolve) => server.close(() => resolve()));
    server.closeAllConnections();
    closing.set(server, promise);
  }
  return promise;
};

/**
 * Claims the port, builds the app, and starts the queue — in that order, so a
 * second process can never recover jobs still being downloaded by the first.
 *
 * Closing the scope runs shutdown in reverse: stop accepting connections, shut
 * the app down (bounded by `shutdownTimeout`), then wait for the server to
 * finish closing.
 */
export const serveApp = Effect.fn("nixi.server.start")(function* (options: {
  readonly hostname: string;
  readonly port: number;
  readonly makeApp: () => ManagedApp;
  readonly shutdownTimeout?: Duration.Input;
}) {
  const listener = yield* listen(options);
  const app = yield* Effect.acquireRelease(
    Effect.try({
      try: options.makeApp,
      catch: (cause) =>
        new AppStartError({
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    }).pipe(Effect.withSpan("nixi.app.create")),
    (app) =>
      Effect.tryPromise(() => app.shutdown()).pipe(
        Effect.timeoutOrElse({
          duration: options.shutdownTimeout ?? Duration.seconds(10),
          orElse: () => Effect.logWarning("App shutdown timed out"),
        }),
        Effect.catchCause((cause) =>
          Effect.logError("App shutdown failed", cause),
        ),
        Effect.withSpan("nixi.app.shutdown"),
      ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.logInfo("nixi shutting down").pipe(
      Effect.andThen(listener.stopAccepting),
    ),
  );
  listener.setHandler(app.fetch);
  app.start();
  yield* Effect.logInfo(`nixi listening at ${listener.url}`);
  return listener;
});

/**
 * Process entry point: interrupts the main fiber on SIGINT/SIGTERM so scoped
 * finalizers run, then exits. A signal-initiated shutdown exits with 0;
 * failures use Effect's default exit codes (and are logged).
 */
export const runMain = Runtime.makeRunMain(({ fiber, teardown }) => {
  let signalled = false;
  const onSignal = (signal: NodeJS.Signals) => {
    if (signalled) return;
    signalled = true;
    Effect.runFork(Effect.logInfo(`Received ${signal}`));
    fiber.interruptUnsafe();
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);
  fiber.addObserver((exit) => {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    teardown(exit, (code) =>
      process.exit(
        signalled && Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)
          ? 0
          : code,
      ),
    );
  });
});
