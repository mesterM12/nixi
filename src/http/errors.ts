import { Cause, Predicate, Schema } from "effect";

/** Headers sent with every API response. Static assets override the CSP and
 * caching headers per file. */
export const securityHeaders = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Content-Security-Policy":
    "default-src 'self'; img-src 'self' https: http: data:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
} as const;

export const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: securityHeaders });

/** The request did not come from nixi on this Mac (loopback/origin check). */
export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {
  message: Schema.String,
}) {}

/** Unknown route, job, or file. */
export class NotFound extends Schema.TaggedError<NotFound>()("NotFound", {
  message: Schema.String,
}) {}

/** Too many previews/cookie checks are already running. */
export class TooManyRequests extends Schema.TaggedError<TooManyRequests>()(
  "TooManyRequests",
  { message: Schema.String },
) {}

/** A required local capability (yt-dlp, ffmpeg, ffprobe) is missing. */
export class ServiceUnavailable extends Schema.TaggedError<ServiceUnavailable>()(
  "ServiceUnavailable",
  { message: Schema.String },
) {}

/** Malformed request data or a rejected operation. `message` is user-facing. */
export class BadRequest extends Schema.TaggedError<BadRequest>()("BadRequest", {
  message: Schema.String,
}) {}

/** Finder (`/usr/bin/open`) could not open or reveal a path. */
export class FinderError extends Schema.TaggedError<FinderError>()(
  "FinderError",
  { message: Schema.String },
) {}

/** An in-flight preview or cookie check was cancelled because nixi is
 * shutting down. */
export class LookupCancelled extends Schema.TaggedError<LookupCancelled>()(
  "LookupCancelled",
  { message: Schema.String },
) {}

export const messageOf = (
  cause: unknown,
  fallback = "Something went wrong.",
) => (cause instanceof Error ? cause.message : fallback);

/** Wraps a thrown value from legacy synchronous code (queue, parsers, fs). */
export const badRequest = (cause: unknown) =>
  new BadRequest({ message: messageOf(cause) });

/**
 * The single error-to-status table for the HTTP API. Known API tags retain
 * their public status; unknown tagged failures and defects map to 500 so
 * internal operation details are not presented as client errors.
 */
const statusByTag: Readonly<Record<string, number>> = {
  Forbidden: 403,
  NotFound: 404,
  TooManyRequests: 429,
  ServiceUnavailable: 503,
  // Typed application failures are safe to describe to the caller and retain
  // the API's historical 400 status. Defects and unrecognized tags remain 500.
  BadRequest: 400,
  FinderError: 400,
  LookupCancelled: 400,
  ValidationError: 400,
  ToolSpawnError: 400,
  ToolExecutionError: 400,
  MediaToolsMissingError: 400,
  MediaProbeError: 400,
  MediaNoVideoStreamError: 400,
  MediaConversionError: 400,
  MediaVerificationError: 400,
  MediaFileError: 400,
  MediaCancelledError: 400,
};

export const statusOf = (error: unknown): number =>
  Predicate.hasProperty(error, "_tag") &&
  Predicate.isString(error._tag)
    ? error._tag in statusByTag
      ? statusByTag[error._tag]
      : error._tag === "BadRequest" ||
          error._tag === "FinderError" ||
          error._tag === "LookupCancelled"
        ? 400
        : 500
    : 500;

/** Convert only API errors into client-visible messages. Defects and arbitrary
 * thrown Errors may contain paths, command lines, or other internal details. */
export const errorResponse = (error: unknown): Response => {
  const tag =
    Predicate.hasProperty(error, "_tag") && Predicate.isString(error._tag)
      ? error._tag
      : undefined;
  const publicError = tag !== undefined &&
    (tag in statusByTag ||
      tag === "BadRequest" ||
      tag === "FinderError" ||
      tag === "LookupCancelled");
  return json(
    { error: publicError ? messageOf(error) : "Something went wrong." },
    statusOf(error),
  );
};

/** Maps any terminal cause (typed failure or defect) to a JSON response. */
export const causeResponse = (cause: Cause.Cause<unknown>): Response =>
  Cause.hasInterruptsOnly(cause)
    ? json({ error: "The request was cancelled." }, 400)
    : errorResponse(Cause.squash(cause));
