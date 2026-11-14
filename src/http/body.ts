import { Effect, Exit, Predicate } from "effect";
import { BadRequest, messageOf } from "./errors";

/** Largest accepted JSON body, in bytes. */
export const bodyLimit = 100_000;

const tooLarge = () => new BadRequest({ message: "The request is too large." });

/**
 * Reads a JSON object body. The stream is consumed incrementally and
 * cancelled as soon as `bodyLimit` is exceeded or the request fiber is
 * interrupted (client disconnect / shutdown), so oversized uploads are never
 * buffered in full.
 */
export const readJsonObject = Effect.fnUntraced(function* (
  request: Request,
): Effect.fn.Return<Record<string, unknown>, BadRequest> {
  if (!request.headers.get("content-type")?.startsWith("application/json"))
    return yield* new BadRequest({
      message: "Send JSON with Content-Type application/json.",
    });
  if (Number(request.headers.get("content-length")) > bodyLimit) {
    yield* Effect.promise(async () => {
      await request.body?.cancel().catch(() => {});
    });
    return yield* tooLarge();
  }
  const text = request.body ? yield* readText(request.body) : "";
  const value = yield* Effect.try({
    try: (): unknown => JSON.parse(text),
    catch: (cause) => new BadRequest({ message: messageOf(cause) }),
  });
  if (!Predicate.isObject(value) || Array.isArray(value))
    return yield* new BadRequest({ message: "Send a JSON object." });
  return value as Record<string, unknown>;
});

const readText = (body: ReadableStream<Uint8Array>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => body.getReader()),
    (reader) =>
      Effect.gen(function* () {
        const decoder = new TextDecoder();
        let text = "",
          size = 0;
        while (true) {
          const { done, value } = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: (cause) => new BadRequest({ message: messageOf(cause) }),
          });
          if (done) break;
          size += value.byteLength;
          if (size > bodyLimit) return yield* tooLarge();
          text += decoder.decode(value, { stream: true });
        }
        return text + decoder.decode();
      }),
    (reader, exit) =>
      Effect.promise(async () => {
        // Stop the upload on any early exit; a completed read only unlocks.
        if (!Exit.isSuccess(exit)) await reader.cancel().catch(() => {});
        reader.releaseLock();
      }),
  );
