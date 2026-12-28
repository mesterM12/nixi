# Nixi local API

The service exposes a loopback-only JSON API. The production address is
`http://127.0.0.1:43174`; development uses `http://127.0.0.1:43175`. Requests
must have a localhost `Host`; mutating requests must include a matching local
`Origin`. JSON mutations use `Content-Type: application/json`.

All JSON errors have the form:

```json
{ "error": "A user-facing explanation" }
```

Every request runs as its own Effect fiber. Disconnecting (aborting the
request) interrupts that fiber, which stops reading the body and terminates any
yt-dlp process the request started. Errors are mapped to statuses in one table
(see [Status codes](#status-codes)).

The service never exposes browser cookie values. Media files are served only
from the capture directory recorded for the owning job.

## Status and library

### `GET /api/status`

Returns the complete queue snapshot:

```json
{
  "jobs": [],
  "settings": {
    "downloadDir": "/Users/me/Downloads/Nixi",
    "concurrency": 2,
    "format": "video",
    "quality": "best",
    "playlist": false,
    "cookiesBrowser": "none",
    "subtitles": false
  },
  "system": {
    "ready": true,
    "ytDlp": { "path": "/path/to/yt-dlp", "version": "..." },
    "ffmpeg": { "path": "/path/to/ffmpeg", "version": "..." },
    "ffprobe": { "path": "/path/to/ffprobe", "version": "..." },
    "runtime": { "path": "/path/to/node", "version": "..." },
    "active": 0,
    "queued": 0,
    "progress": 0
  }
}
```

Use `?compact=1` to omit `logs` from jobs. Responses include an `ETag`; send
`If-None-Match` to receive `304 Not Modified` when the queue revision has not
changed.

### `GET /api/library`

Search and paginate the saved collection. All query parameters are optional:

- `filter`: `all` (default), `active`, `completed`, or `failed` (includes
  cancelled jobs).
- `search`: text to match in the title, site or URL.
- `limit`: page size from 1 to 100 (default 50).
- `offset`: number of matching jobs to skip (default 0).

The response includes the page of `jobs`, the `total` number of matches,
`counts` per filter, current `settings`, `system`, and a `revision`. It also
supports `ETag`/`If-None-Match`.

### `GET /api/events`

Returns an SSE stream. Each revision is sent as:

```text
event: revision
data: 123

```

The stream sends a heartbeat comment every 15 seconds and closes when the
request is aborted or the application shuts down.

## Jobs

### `POST /api/jobs`

Queues one or more URLs. The body accepts `url` or `urls`, plus any options;
missing options use the saved settings.

```json
{
  "urls": ["https://example.com/video"],
  "format": "video",
  "quality": "1080",
  "playlist": false,
  "cookiesBrowser": "none",
  "subtitles": false
}
```

Formats are `video`, `original`, `mp3`, `m4a`, `opus`, `flac`, and `wav`.
Quality is `best`, `2160`, `1440`, `1080`, `720`, or `480`. A successful
request returns `201` with `{ "jobs": [...], "skipped": 0 }`. Duplicate active
URLs with the same options are reported in `skipped`. The queue has a maximum
of 1000 queued/active items.

`cookiesBrowser: "zen-youtube"` uses Zen for YouTube links and no browser for other sites. Previews follow the same rule. Jobs store the resolved choice (`zen` or `none`) per URL.

### `GET /api/jobs/:id`

Returns one job. Job statuses are `queued`, `extracting`, `downloading`,
`processing`, `completed`, `failed`, and `cancelled`.

### `DELETE /api/jobs/:id`

Removes a stopped job. Active or queued jobs must be cancelled first.

### `POST /api/jobs/:id/cancel`

Cancels a queued or active job and terminates its process group. Partial files
remain available for retry/recovery according to the job state.

### `POST /api/jobs/:id/retry`

Queues a failed or cancelled job at the end of the FIFO queue. A duplicate
active job with the same URL and options prevents retry.

### `POST /api/jobs/:id/retry-zen`

Retry a failed YouTube job that used no browser cookies, switching only its browser to Zen. Rejects other jobs.

### `GET /api/jobs/:id/files/:index`

Downloads a captured file. The path is checked again at request time and the
response streams the opened descriptor, never a re-resolved path. A moved,
missing, symlinked, or hard-linked file returns `404`, as does a file whose
folder changed while it was being opened.

How the file is opened (`src/contained-files.ts`):

- No symlink is accepted inside the capture folder. Folders above it may be
  symlinks (for example `/tmp` or a download folder linked from your home)
  only where no other user can replace them: every folder up to the link must
  be owned by you or root and not writable by others, unless it is sticky.
- On macOS the file is opened with `O_NOFOLLOW_ANY` on its symlink-free path,
  so the kernel refuses the open if any folder became a symlink after the
  check. On other systems `O_NOFOLLOW` protects the last component, and on
  Linux `/proc/self/fd` confirms the descriptor's real location.
- The descriptor must be a regular file with the checked device and inode
  (`O_NONBLOCK` keeps a substituted FIFO from blocking the server), and it
  must have a single hard link.

Not covered: changes made by your own account or root, which can read the
files directly anyway, and macOS ACLs that give other users write access
despite the folder's mode bits.

### `POST /api/jobs/:id/reveal/:index`

Asks Finder to reveal a captured file. macOS only.

## Preview and browser access

### `POST /api/info`

Body: `{ "url": string, ...options }`. Returns video metadata including
title, uploader, site, thumbnail, duration, available heights, and playlist
entry count. At most three previews/cookie checks run concurrently; the limit
is checked before the body is read and again when the lookup starts, and extra
requests receive `429` rather than waiting. The request timeout is 90 seconds
total, including up to two Effect retries. nixi owns preview retries: yt-dlp is
invoked with `--retries 0 --extractor-retries 0`, each attempt is limited to 30
seconds, and only transient failures are retried; rate limits (429) and
permanent failures are not. Downloads have no outer retry, so they keep
yt-dlp's own `--retries 3 --extractor-retries 2`. A missing yt-dlp returns
`503`. Disconnecting the request cancels yt-dlp. If nixi shuts down while a
preview is running, the preview is cancelled with `400`.

### `POST /api/cookies/check`

Body: `{ "cookiesBrowser": Browser }` (other options are accepted for
compatibility). Returns `{ browser, ok, count, message, permissionRequired? }`.
Only non-secret cookie-count metadata is returned. Tool failures are reported
inside the `200` result (`ok: false`). If nixi shuts down during the check the
result is `{ ok: false, message: "Cookie access check was cancelled." }`.

### `POST /api/cookies/permissions`

Opens macOS Full Disk Access settings. Returns `{ "ok": true }`.

### `POST /api/cookies/reveal-tool`

Reveals the configured yt-dlp executable in Finder. Returns `{ "ok": true }`.

## Settings and local actions

### `PUT /api/settings`

Accepts any subset of the settings fields; missing fields keep their current
values. Validates and saves the merged settings, then returns them. Changing
`concurrency` affects future queue scheduling.

Browser access is off (`none`) on a fresh installation. Save
`{ "cookiesBrowser": "zen-youtube" }` here to make Zen the YouTube-only
default for both audio and video in the dashboard and Raycast. An explicit
`none` in a capture request overrides the saved preference for that request.

### `POST /api/open-folder`

Creates and opens the configured download directory. Returns `{ "ok": true }`.

### `POST /api/history/clear`

Removes stopped history records while preserving active and queued jobs. Returns
`{ "ok": true }`.

## Status codes

| Status | Meaning                                                                                                    |
| ------ | ---------------------------------------------------------------------------------------------------------- |
| `200`  | Successful read or mutation                                                                                |
| `201`  | Jobs were created                                                                                          |
| `304`  | ETag still matches                                                                                         |
| `400`  | Invalid JSON, validation failure, malformed path, Finder failure, cancelled request, or an operation error |
| `403`  | Non-loopback or foreign-origin request                                                                     |
| `404`  | Unknown job (any method), file, route, or moved capture                                                    |
| `429`  | Preview/cookie concurrency limit                                                                           |
| `500`  | Unexpected exception or unrecognized failure; internal details are withheld                                |
| `503`  | Required media tools are unavailable, nixi is still starting, or nixi is shutting down                     |

The mapping lives in `src/http/errors.ts` (`statusOf`): typed `Forbidden`,
`NotFound`, `TooManyRequests` and `ServiceUnavailable` errors map to their
statuses. Other recognized application errors return `400` with their message.
Unexpected failures return `500` with `{ "error": "Something went wrong." }`.

On shutdown nixi first stops accepting new connections. Open connections are
kept while the app shuts down: event streams end, running previews and cookie
checks are cancelled (and answered), downloads are drained, and later
requests on open connections receive `503`. Connections still open after a
short drain period (2 seconds) are then dropped.

The API is intentionally local and is not an authentication boundary for a
hostile process already running on the Mac.
