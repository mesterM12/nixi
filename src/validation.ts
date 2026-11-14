import { Result } from "effect";
import { optionsResult, settingsResult } from "./effect/validation";
import type { Options, Settings } from "./types";

export { videoUrl, parseUrls } from "./lib/links";
export { ValidationError } from "./effect/validation";

/**
 * Synchronous compatibility wrappers over the Effect Schema decoders in
 * `./effect/validation`. They throw a `ValidationError` (an `Error` subclass)
 * carrying the same user-facing messages as before.
 */
export function options(value: unknown, defaults: Options): Options {
  return Result.getOrThrow(optionsResult(value, defaults));
}
export function settings(value: unknown, defaults: Settings): Settings {
  return Result.getOrThrow(settingsResult(value, defaults));
}
