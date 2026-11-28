# Backup and restore

Backups are `pg_dump` custom-format files encrypted with AES-256-GCM. The per-file key is wrapped with the backup RSA public key. The server only has the public key, so it can write backups but not read them.

## Schedule

Daily, from host cron or a systemd timer:

```sh
docker compose --profile backup run --rm backup
```

It writes `backups/inout-<timestamp>.inoutbak` locally, copies it to the off-host mount, checks the copy's SHA-256, keeps the newest `BACKUP_KEEP` (default 14) local files and logs a row in `backup_runs`.

## Verify (monthly, and after any schema change)

On a machine that has the private key and a scratch PostgreSQL 18 (never the production database):

```sh
BACKUP_PRIVATE_KEY=./backup-private.pem \
DATABASE_URL=<read-only URL of the source, optional> \
bun run ops/backup/cli.ts verify <file>.inoutbak postgres://user:pass@scratch-host:5432/postgres
```

It decrypts, checks the GCM tag and the content hash, restores into a new throwaway database, compares row count and an md5 of every table against the source, prints the differences, then drops the throwaway database. Exit code 0 means identical. With a source URL it also marks the run `verified`.

An artifact counts as a backup only after this passes.

## Restore (disaster)

1. Stop writers: `docker compose stop app worker`.
2. Create an **empty** database (new volume or `createdb inout_restored`).
3. `BACKUP_PRIVATE_KEY=... bun run ops/backup/cli.ts restore <file> postgres://.../inout_restored`
4. Point `DATABASE_URL` at it, run `migrate` (applies anything newer than the backup), start `app` and `worker`.
5. Check `/health/ready`, the current month summary and the newest invoice numbers. Any KSeF submissions sent after the backup time must be reconciled from the KSeF portal before new sends.

## Evidence

`tests/ops/backup.test.ts` runs the full cycle against a throwaway database: encrypt, off-host copy with checksum, isolated restore, table-by-table compare, change detection and retention. It needs `pg_dump`/`pg_restore` 18 on PATH or in `PG_BIN_DIR`.
