# Persistence

Nixi stores download jobs and settings in SQLite. The database uses WAL mode for
safe concurrent readers, `synchronous=FULL` durability, and a short busy timeout
for transient contention. A successful write is acknowledged after SQLite has
committed it with the filesystem's fsync guarantees.

## Data safety

The database file and WAL/SHM sidecars are created with private (`0600`)
permissions. Persisted JSON is decoded through the Effect schemas before it is
returned to the queue. Invalid or truncated job rows are skipped (and their IDs
are logged); they remain in SQLite for inspection rather than being discarded.
Invalid settings fall back to the built-in defaults and are replaced when
settings are next saved.

## Lifecycle and migration recovery

In production, `createApp` constructs `Queue` directly and closes its store
on shutdown or startup failure. `Store.close()` is idempotent.

Tests also exercise the scoped Effect adapters (`makeQueue`, `DownloadQueue`
and `JobStore`) separately. `JobStore.layerSqlite` owns its store and closes it
when the scope ends; `JobStore.fromStore` leaves ownership with the caller.

Capture-folder migration writes a private intent marker before renaming and
removes it only after the database row is saved. If the process crashes after
the rename, the marker is replayed idempotently on restart. Replay validates
the marker and its embedded job before renaming or saving. Missing media
doesn't block migration: the original file indices are preserved and requests
for deleted files return 404.

The new folder names are cosmetic, so a capture that can't be moved safely
(for example, one containing a symlink, or with a damaged marker) keeps its old
folder. Its ID and the reason are logged and startup continues; symlinked files
are still never served. Startup stops only if migrated history can't be saved.

Constructor failures close the partially opened SQLite connection before the
error is returned.
