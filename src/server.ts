import { Effect } from "effect";
import { createApp } from "./app";
import { port } from "./config";
import { runMain, serveApp } from "./effect/lifecycle";
// The port is claimed before the store is opened (see `serveApp`). A second
// process must never recover jobs that are still being downloaded by the
// current service.
const main = serveApp({
  hostname: "127.0.0.1",
  port,
  makeApp: () => {
    const app = createApp();
    return {
      fetch: app.fetch,
      start: () => app.queue.start(),
      shutdown: () => app.shutdown(),
    };
  },
}).pipe(
  Effect.andThen(Effect.never),
  Effect.scoped,
  Effect.annotateLogs({ service: "nixi" }),
);
runMain(main);
