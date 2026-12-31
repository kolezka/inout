# Deploy

Production deploy needs explicit owner approval. Nothing here runs automatically.

## Host prerequisites

- Docker Engine with Compose v2, a TLS reverse proxy (Caddy, Traefik or nginx) forwarding to `127.0.0.1:3000`.
- `PUBLIC_ORIGIN=https://<host>` (or `http://<host>`: allowed, but the app logs a warning because login and session are then unencrypted).
- An off-host backup target mounted on the host (NAS share, rclone mount, second disk on another machine). One copy on one machine is not a backup.

## Files on the host (never in git)

```
.env                         # from .env.example; NODE_ENV=production, PUBLIC_ORIGIN, POSTGRES_PASSWORD, TRUST_PROXY=true
ops/secrets/ksef/environment # credential origin, independent of KSEF_ENV
ops/secrets/ksef/nip         # seller NIP
# Choose either this file:
ops/secrets/ksef/token       # KSeF token for this environment and seller NIP
# Or these three:
ops/secrets/ksef/seal-cert.pem
ops/secrets/ksef/seal-key.pem # encrypted PKCS#8
ops/secrets/ksef/seal-key.passphrase # separate secret
ops/secrets/backup-public.pem
```

The backup **private** key does not live on the server. Generate the pair on a laptop:

```sh
bun run ops/backup/cli.ts keygen ./backup-keys
# copy backup-public.pem to the server, store backup-private.pem in the password manager
```

## First start

```sh
docker compose build
docker compose up -d db
docker compose run --rm migrate          # one-shot; a second run prints applied: []
docker compose run --rm app bun run scripts/owner.ts create <username>
docker compose up -d app worker
curl -fsS https://<host>/health/ready    # 200 only after DB is reachable and every migration is applied
```

## Upgrades

```sh
git pull && docker compose build
docker compose run --rm migrate
docker compose up -d app worker
```

Migrations are append-only. Editing an applied migration makes `migrate` fail on purpose.

## KSeF environment

`KSEF_ENV=test` by default. Switching to production requires all of:

1. `KSEF_ENV=prod` and `KSEF_ALLOW_PRODUCTION=true` in `.env` (worker exits otherwise).
2. A worker-only [token or type 1 bundle](../ksef/README.md#worker-secrets) for PROD in `ops/secrets/ksef/`. Stop old workers first; versions before migration 028 cannot isolate jobs by environment.
3. Seller data saved and confirmed in the app. Migration 028 clears legacy stamps; every edit clears confirmation. Check pending deliveries before confirming: matching jobs may resume automatically.

## Recovery

For [np I upgrades](../ksef/README.md#np-i-decisions-and-upgrades), stop old writers and workers before
migration. Never release an undecided XML without checking the actual document, the buyer's obligation
and whether KSeF already received it.

- Lost password: `docker compose run --rm app bun run scripts/owner.ts reset-password` (revokes all sessions).
- Lost phone: **Ustawienia → Skróty iOS → Odwołaj**, or `owner.ts revoke-devices`.
- KSeF submission in `needs_reconciliation`: check the invoice in the KSeF portal, then use the operator action (`retry_reconcile` if it is there, `mark_rejected_resend` if it is not). The app never resends on its own after an ambiguous failure.

## Monitoring

With `TRUST_PROXY=true` the app takes the client address from the last `X-Forwarded-For` entry, so the reverse proxy
must append the peer address (Caddy and nginx `$proxy_add_x_forwarded_for` do). `/health/signals` is public and shows
only counts and ages; block it at the proxy if that is too much.

Point an uptime monitor at `https://<host>/health/signals`. It returns 503 with a `problems` list when:

- `backup_stale`: no backup in the last 36 hours (or none ever),
- `ksef_buyer_tax_blocked`: review pending `np I` documents using the [frozen XML procedure](../ksef/README.md#np-i-decisions-and-upgrades),
- `ksef_seller_blocked`: check the frozen seller and the current confirmed profile in Settings. Do not change valid data to force a match,
- `jobs_delayed`: a KSeF job has waited more than 15 minutes. Check the worker, credential environment and context NIP against the invoice,
- `jobs_stuck`: a worker holds a job lock for more than 5 minutes (worker down or hung),
- `jobs_held` / `jobs_failed`: a job stopped for operator action,
- `ksef_needs_reconciliation`: a submission needs a manual decision (see Recovery).

The response has counts and ages only, no amounts or identifiers. `/health/ready` stays the container readiness check.
