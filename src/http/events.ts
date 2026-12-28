import { Context, Effect, Layer } from "effect";
import { securityHeaders } from "./errors";
import { AppState } from "./services";

/** Interval between SSE heartbeat comments. */
export const heartbeatMs = 15_000;

/**
 * Server-sent revision events. Each stream lives beyond the request fiber
 * that created it, so streams are tracked here and closed when the request
 * aborts, the consumer cancels, or nixi shuts down.
 */
export class EventStreams extends Context.Service<
  EventStreams,
  {
    readonly open: (request: Request) => Effect.Effect<Response>;
    readonly size: Effect.Effect<number>;
    /** Closes every open stream. Idempotent. */
    readonly closeAll: Effect.Effect<void>;
  }
>()("nixi/http/EventStreams") {
  static readonly layer: Layer.Layer<EventStreams, never, AppState> =
    Layer.effect(
      EventStreams,
      Effect.gen(function* () {
        const { queue } = yield* AppState;
        const streams = new Set<() => void>();
        const closeAll = Effect.sync(() => {
          for (const close of streams) close();
        });
        yield* Effect.addFinalizer(() => closeAll);
        const encoder = new TextEncoder();
        const open = (request: Request) =>
          Effect.sync(() => {
            let dispose = () => {};
            // Set when a revision could not be sent because the client is not
            // reading; `pull` sends the latest revision once it catches up.
            let behind = false;
            let sendLatest = () => {};
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                let closed = false;
                // A client that stops reading must not make the queue grow:
                // skip writes while the stream is full. Revisions only signal
                // "something changed", so the latest one is all that matters.
                const sendText = (text: string) => {
                  if (closed) return false;
                  if ((controller.desiredSize ?? 1) <= 0) return false;
                  try {
                    controller.enqueue(encoder.encode(text));
                    return true;
                  } catch {
                    dispose();
                    return false;
                  }
                };
                const send = () => {
                  behind = !sendText(
                    `event: revision\ndata: ${queue.revision}\n\n`,
                  );
                };
                sendLatest = send;
                const unsubscribe = queue.subscribe(send);
                const heartbeat = setInterval(
                  () => sendText(": heartbeat\n\n"),
                  heartbeatMs,
                );
                heartbeat.unref();
                dispose = () => {
                  if (closed) return;
                  closed = true;
                  clearInterval(heartbeat);
                  unsubscribe();
                  request.signal.removeEventListener("abort", dispose);
                  streams.delete(dispose);
                  try {
                    controller.close();
                  } catch {
                    /* The consumer already cancelled. */
                  }
                };
                streams.add(dispose);
                request.signal.addEventListener("abort", dispose, {
                  once: true,
                });
                if (request.signal.aborted) dispose();
                else send();
              },
              pull() {
                if (behind) sendLatest();
              },
              cancel() {
                dispose();
              },
            });
            return new Response(stream, {
              headers: {
                ...securityHeaders,
                "Content-Type": "text/event-stream",
                Connection: "keep-alive",
                "X-Accel-Buffering": "no",
              },
            });
          });
        return EventStreams.of({
          open,
          size: Effect.sync(() => streams.size),
          closeAll,
        });
      }),
    );
}
