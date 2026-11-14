# Nixi local API

The service exposes a loopback-only JSON API. The production address is
`http://127.0.0.1:43174`; development uses `http://127.0.0.1:43175`. Requests
must have a localhost `Host`; mutating requests must include a matching local
`Origin`. JSON mutations use `Content-Type: application/json`.

All JSON errors have the form:

```json
{ "error": "A user-facing explanation" }
```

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

Search and paginate the saved collection. Query parameters are parsed by the
server; supported parameters include the library search, status, format,
page, and page-size filters used by the web panel. The response includes the
filtered jobs, pagination metadata, current `settings`, `system`, and a
`revision`. It also supports `ETag`/`If-None-Match`.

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

### `GET /api/jobs/:id/files/:index`

Downloads a captured file. The path is checked again at request time and is
opened with no-follow protection. A moved, symlinked, or missing file returns
`404`.

### `POST /api/jobs/:id/reveal/:index`

Asks Finder to reveal a captured file. macOS only.

## Preview and browser access

### `POST /api/info`

Body: `{ "url": string, ...options }`. Returns video metadata including
title, uploader, site, thumbnail, duration, available heights, and playlist
entry count. At most three previews/cookie checks run concurrently. The
request timeout is 90 seconds and disconnecting the request cancels yt-dlp.

### `POST /api/cookies/check`

Body: `{ "cookiesBrowser": Browser }` (other options are accepted for
compatibility). Returns `{ browser, ok, count, message, permissionRequired? }`.
Only non-secret cookie-count metadata is returned.

### `POST /api/cookies/permissions`

Opens macOS Full Disk Access settings. Returns `{ "ok": true }`.

### `POST /api/cookies/reveal-tool`

Reveals the configured yt-dlp executable in Finder. Returns `{ "ok": true }`.

## Settings and local actions

### `PUT /api/settings`

Validates and saves the complete settings object, then returns the saved
settings. Changing `concurrency` affects future queue scheduling.

### `POST /api/open-folder`

Creates and opens the configured download directory. Returns `{ "ok": true }`.

### `POST /api/history/clear`

Removes stopped history records while preserving active and queued jobs. Returns
`{ "ok": true }`.

## Status codes

| Status | Meaning |
| --- | --- |
| `200` | Successful read or mutation |
| `201` | Jobs were created |
| `304` | ETag still matches |
| `400` | Invalid JSON, validation failure, or an operation error |
| `403` | Non-loopback or foreign-origin request |
| `404` | Unknown job, file, route, or moved capture |
| `429` | Preview/cookie concurrency limit |
| `503` | Required media tools are unavailable |

The API is intentionally local and is not an authentication boundary for a
hostile process already running on the Mac.
