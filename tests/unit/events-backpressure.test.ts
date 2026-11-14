import { Effect, Layer, ManagedRuntime } from "effect";
import { expect, test } from "vitest";
import { EventStreams } from "../../src/http/events";
import { AppState } from "../../src/http/services";
import type { Queue } from "../../src/queue";

/** The slice of the queue the event streams use. */
function fakeQueue() {
  const listeners = new Set<() => void>();
  const queue = {
    revision: 1,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    get subscriberCount() {
      return listeners.size;
    },
  };
  const change = () => {
    queue.revision++;
    for (const listener of listeners) listener();
  };
  return { queue, change };
}

test("a client that stops reading does not grow the stream; it then gets the latest revision", async () => {
  const { queue, change } = fakeQueue();
  const layer = EventStreams.layer.pipe(
    Layer.provide(
      Layer.succeed(
        AppState,
        AppState.of({
          queue: queue as unknown as Queue,
          snapshot: () => {
            throw new Error("unused");
          },
          epoch: "test",
        }),
      ),
    ),
  );
  const controller = new AbortController();
  // Keep the layer (which closes every stream on release) alive.
  const runtime = ManagedRuntime.make(layer);
  const response = await runtime.runPromise(
    EventStreams.use((streams) =>
      streams.open(
        new Request("http://127.0.0.1/api/events", {
          signal: controller.signal,
        }),
      ),
    ),
  );
  // Nobody reads while 1000 revisions happen.
  for (let i = 0; i < 1000; i++) change();
  const reader = response.body!.getReader();
  const decoder = new TextDecoder();
  const first = decoder.decode((await reader.read()).value);
  expect(first).toBe("event: revision\ndata: 1\n\n");
  // Only the latest revision is delivered once the client catches up.
  const latest = decoder.decode((await reader.read()).value);
  expect(latest).toBe(`event: revision\ndata: ${queue.revision}\n\n`);
  // A reading client still receives every change.
  const next = reader.read();
  change();
  expect(decoder.decode((await next).value)).toBe(
    `event: revision\ndata: ${queue.revision}\n\n`,
  );
  controller.abort();
  expect(queue.subscriberCount).toBe(0);
  await runtime.dispose();
});
