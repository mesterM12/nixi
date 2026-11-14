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
            const stream = new ReadableStream<Uint8Array>({
              start(controller) {
                let closed = false;
                const sendText = (text: string) => {
                  if (!closed)
                    try {
                      controller.enqueue(encoder.encode(text));
                    } catch {
                      dispose();
                    }
                };
                const send = () =>
                  sendText(`event: revision\ndata: ${queue.revision}\n\n`);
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
