# Persistence

Nixi stores download jobs and settings in SQLite. The database uses WAL mode for
safe concurrent readers and a short busy timeout for transient contention.

## Data safety

The database file and WAL/SHM sidecars are created with private (`0600`)
permissions. Persisted JSON is decoded through the Effect schemas before it is
returned to the queue. Invalid or truncated job rows are skipped (and their
IDs are logged); they remain in SQLite for inspection rather than being
discarded. Invalid settings fall back to the built-in defaults and are replaced
when settings are next saved.

## Lifecycle

`Store.close()` is idempotent. `JobStore.layerSqlite` owns a store through the
Effect scope that built it and closes it on normal completion, failure, or
interruption. `JobStore.fromStore` deliberately does not close its input,
which preserves compatibility for callers that own a legacy `Store` instance.

Constructor failures close the partially opened SQLite connection before the
error is returned. Applications should still treat an `open` failure as a
startup error and avoid using the service.
