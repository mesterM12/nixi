import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import {
  Effect,
  Result,
  Schema,
  SchemaIssue,
  SchemaTransformation,
} from "effect";
import { parseUrls, videoUrl } from "../lib/links";
import {
  browsers,
  formats,
  qualities,
  type Options,
  type Settings,
} from "../types";

/**
 * Untrusted request data failed validation. `message` is the exact
 * user-facing text the HTTP layer has always returned, so this error can be
 * thrown from the synchronous compatibility wrappers without changing the
 * public API. `field` names the first offending property when there is one.
 */
export class ValidationError extends Schema.TaggedError<ValidationError>()(
  "ValidationError",
  {
    message: Schema.String,
    field: Schema.optionalKey(Schema.String),
  },
) {}

export const Format = Schema.Literals(formats);
export const Quality = Schema.Literals(qualities);
export const Browser = Schema.Literals(browsers);

/** An absolute filesystem path, as nixi writes them (no control
 * characters). Relative paths would silently resolve against the cwd. */
const AbsolutePath = Schema.String.check(
  Schema.makeFilter(
    (value: string) => isAbsolute(value) && !/[\x00-\x1f]/.test(value),
    { expected: "an absolute path" },
  ),
);

/** Whether `value` is an HTTP(S) URL with a host and no embedded
 * credentials. Exported so writers (the queue's META handler) and the
 * persisted-job loader apply exactly the same rule. */
export const isHttpUrl = (value: string): boolean => {
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname.length > 0 &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
};

/** Values crossing the SQLite JSON persistence boundary need more than
 * primitive type checks: malformed URLs and dates are not useful history,
 * and non-finite progress values can poison queue/UI calculations. */
const HttpUrl = Schema.String.check(
  Schema.makeFilter(isHttpUrl, { expected: "an HTTP(S) URL" }),
);

/** A thumbnail is optional display data. A stored value that is not an
 * acceptable HTTP(S) URL (for example one written by an older version) is
 * read as `null` instead of hiding the whole download from history. */
const PersistedThumbnail = Schema.NullOr(Schema.String).pipe(
  Schema.decodeTo(
    Schema.NullOr(HttpUrl),
    SchemaTransformation.transform({
      decode: (value: string | null) =>
        value !== null && isHttpUrl(value) ? value : null,
      encode: (value: string | null) => value,
    }),
  ),
);

const IsoTimestamp = Schema.String.check(
  Schema.makeFilter(
    (value: string) => {
      const match =
        /^(\d{4})-(\d{2})-(\d{2})T(?:[01]\d|2[0-3]):(?:[0-5]\d):(?:[0-5]\d)(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.exec(
          value,
        );
      if (!match || !Number.isFinite(Date.parse(value))) return false;
      const year = Number(match[1]);
      const month = Number(match[2]);
      const day = Number(match[3]);
      const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
      const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
      return day >= 1 && day <= (days[month - 1] ?? 0);
    },
    { expected: "an ISO timestamp" },
  ),
);

const Progress = Schema.Number.check(
  Schema.makeFilter(Number.isFinite, { expected: "a finite progress value" }),
  Schema.isBetween({ minimum: 0, maximum: 100 }),
);

const NonNegativeFinite = Schema.Number.check(
  Schema.makeFilter(Number.isFinite, { expected: "a finite number" }),
  Schema.isGreaterThanOrEqualTo(0),
);

/** A display name is a single filename, not a path. Path containment for the
 * corresponding `path` remains a separate check when a file is opened. */
const SafeFileName = Schema.String.check(
  Schema.makeFilter(
    (value: string) =>
      value.length > 0 &&
      value !== "." &&
      value !== ".." &&
      !/[\x00-\x1f\x7f\\/]/.test(value),
    { expected: "a safe file name" },
  ),
);

/** Schemas for values crossing the SQLite JSON persistence boundary. They
 * enforce the invariants the queue relies on: a stored concurrency of 0
 * would stall every download, and relative folders would resolve against
 * whatever directory nixi happens to be started from. */
export const PersistedOptions = Schema.Struct({
  format: Format,
  quality: Quality,
  playlist: Schema.Boolean,
  cookiesBrowser: Browser,
  subtitles: Schema.Boolean,
});
export const PersistedSettings = Schema.Struct({
  ...PersistedOptions.fields,
  downloadDir: AbsolutePath,
  concurrency: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 4 })),
});
export const DownloadFile = Schema.Struct({
  path: AbsolutePath,
  name: SafeFileName,
  size: NonNegativeFinite,
});
export const JobStatus = Schema.Literals([
  "queued",
  "extracting",
  "downloading",
  "processing",
  "completed",
  "failed",
  "cancelled",
] as const);
export const PersistedJob = Schema.Struct({
  id: Schema.String.check(
    Schema.makeFilter((value: string) => value.length > 0, {
      expected: "a non-empty id",
    }),
  ),
  url: HttpUrl,
  title: Schema.String,
  site: Schema.String,
  thumbnail: PersistedThumbnail,
  status: JobStatus,
  options: PersistedOptions,
  directory: AbsolutePath,
  progress: Progress,
  speed: Schema.NullOr(NonNegativeFinite),
  eta: Schema.NullOr(NonNegativeFinite),
  files: Schema.Array(DownloadFile),
  error: Schema.NullOr(Schema.String),
  logs: Schema.String,
  queuedAt: Schema.optional(Schema.Number),
  createdAt: IsoTimestamp,
  updatedAt: IsoTimestamp,
});

/** Persisted JSON text decoded and validated in one step. */
export const PersistedJobJson = Schema.fromJsonString(PersistedJob);
export const PersistedSettingsJson = Schema.fromJsonString(PersistedSettings);

const notAbsolute = "The download folder must start with / or ~/.";

/** A user-supplied download folder: non-blank, free of control characters,
 * `~` expanded to the home directory, required to be absolute, then
 * normalised with `path.resolve`. */
export const DownloadDir = Schema.String.check(
  Schema.makeFilter((value: string) => value.trim().length > 0, {
    expected: "a non-blank folder",
  }),
  Schema.makeFilter((value: string) => !/[\x00-\x1f]/.test(value), {
    expected: "a folder without control characters",
  }),
).pipe(
  Schema.decodeTo(
    Schema.String.check(
      Schema.makeFilter((value: string) => isAbsolute(value), {
        message: notAbsolute,
      }),
    ),
    SchemaTransformation.transform({
      decode: (value: string) => value.replace(/^~(?=\/|$)/, homedir()),
      encode: (value: string) => value,
    }),
  ),
  Schema.decodeTo(
    Schema.String,
    SchemaTransformation.transform({
      decode: (value: string) => resolve(value),
      encode: (value: string) => value,
    }),
  ),
);

export const Concurrency = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 4 }),
);

// Declaration order is the validation order: with the default
// `errors: "first"`, the first failing field (in this order) is reported,
// matching the historical hand-written checks.
const optionFields = {
  format: Schema.optional(Format),
  quality: Schema.optional(Quality),
  cookiesBrowser: Schema.optional(Browser),
  playlist: Schema.optional(Schema.Boolean),
  subtitles: Schema.optional(Schema.Boolean),
} as const;

/** Partial per-job download options. Unknown keys are stripped. */
export const OptionsPatch = Schema.Struct(optionFields);
export type OptionsPatch = typeof OptionsPatch.Type;

/** Partial settings update: every option plus folder and concurrency. */
export const SettingsPatch = Schema.Struct({
  ...optionFields,
  downloadDir: Schema.optional(DownloadDir),
  concurrency: Schema.optional(Concurrency),
});
export type SettingsPatch = typeof SettingsPatch.Type;

/** Envelope of `POST /api/jobs` and `POST /api/info`; link contents are
 * validated by the shared `lib/links` parsers. */
const LinkEnvelope = Schema.Struct({
  urls: Schema.optional(Schema.Unknown),
  url: Schema.optional(Schema.Unknown),
});

const fieldMessages: Record<string, string> = {
  format: "Invalid format.",
  quality: "Invalid quality.",
  cookiesBrowser: "Invalid cookiesBrowser.",
  playlist: "Invalid playlist.",
  subtitles: "Invalid subtitles.",
  downloadDir: "Choose an absolute download folder.",
  concurrency: "Run between 1 and 4 downloads at once.",
};

const formatIssue = SchemaIssue.makeFormatterStandardSchemaV1();

const toValidationError = (error: Schema.SchemaError): ValidationError => {
  const [first] = formatIssue(error.issue).issues;
  const segment = first?.path?.[0];
  const key = typeof segment === "object" ? segment.key : segment;
  const field = typeof key === "string" ? key : undefined;
  if (!field || !(field in fieldMessages))
    return new ValidationError({ message: "Invalid download options." });
  const message =
    field === "downloadDir" && first?.message === notAbsolute
      ? notAbsolute
      : fieldMessages[field];
  return new ValidationError({ message, field });
};

const decodeOptionsPatch = Schema.decodeUnknownResult(OptionsPatch);
const decodeSettingsPatch = Schema.decodeUnknownResult(SettingsPatch);
const decodeLinkEnvelope = Schema.decodeUnknownResult(LinkEnvelope);

const defined = <A extends object>(value: A): Partial<A> =>
  Object.fromEntries(
    Object.entries(value).filter(([, entry]) => entry !== undefined),
  ) as Partial<A>;

/** Builds exactly the five `Options` keys, so settings-only fields present on
 * `defaults` never leak into saved per-job options. */
const mergeOptions = (defaults: Options, patch: OptionsPatch): Options => {
  const value = defined(patch);
  return {
    format: value.format ?? defaults.format,
    quality: value.quality ?? defaults.quality,
    cookiesBrowser: value.cookiesBrowser ?? defaults.cookiesBrowser,
    playlist: value.playlist ?? defaults.playlist,
    subtitles: value.subtitles ?? defaults.subtitles,
  };
};

/** Pure, synchronous decoder used by both the Effect and legacy APIs. */
export const optionsResult = (
  value: unknown,
  defaults: Options,
): Result.Result<Options, ValidationError> =>
  decodeOptionsPatch(value).pipe(
    Result.mapError(toValidationError),
    Result.map((patch) => mergeOptions(defaults, patch)),
  );

export const settingsResult = (
  value: unknown,
  defaults: Settings,
): Result.Result<Settings, ValidationError> =>
  decodeSettingsPatch(value).pipe(
    Result.mapError(toValidationError),
    Result.map((patch) => {
      const { downloadDir, concurrency } = defined(patch);
      return {
        ...defaults,
        ...mergeOptions(defaults, patch),
        ...(downloadDir !== undefined && { downloadDir }),
        ...(concurrency !== undefined && { concurrency }),
      };
    }),
  );

const linkError = (cause: unknown) =>
  new ValidationError({
    message: cause instanceof Error ? cause.message : String(cause),
    field: "url",
  });

export const decodeOptions = Effect.fnUntraced(function* (
  value: unknown,
  defaults: Options,
): Effect.fn.Return<Options, ValidationError> {
  return yield* Effect.fromResult(optionsResult(value, defaults));
});

export const decodeSettings = Effect.fnUntraced(function* (
  value: unknown,
  defaults: Settings,
): Effect.fn.Return<Settings, ValidationError> {
  return yield* Effect.fromResult(settingsResult(value, defaults));
});

/** `POST /api/jobs`: options are validated before links, as before. */
export const decodeJobRequest = Effect.fn("decodeJobRequest")(function* (
  value: unknown,
  defaults: Options,
): Effect.fn.Return<
  { readonly urls: string[]; readonly options: Options },
  ValidationError
> {
  const options = yield* decodeOptions(value, defaults);
  const envelope = yield* Effect.fromResult(
    decodeLinkEnvelope(value).pipe(Result.mapError(toValidationError)),
  );
  const urls = yield* Effect.try({
    try: () => parseUrls(envelope.urls ?? envelope.url),
    catch: linkError,
  });
  return { urls, options };
});

/** `POST /api/info`: the link is validated before options, as before. */
export const decodeInfoRequest = Effect.fn("decodeInfoRequest")(function* (
  value: unknown,
  defaults: Options,
): Effect.fn.Return<
  { readonly url: string; readonly options: Options },
  ValidationError
> {
  const envelope = yield* Effect.fromResult(
    decodeLinkEnvelope(value).pipe(Result.mapError(toValidationError)),
  );
  const url = yield* Effect.try({
    try: () => videoUrl(envelope.url),
    catch: linkError,
  });
  const options = yield* decodeOptions(value, defaults);
  return { url, options };
});
