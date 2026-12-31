# Deploy on Coolify

The stack is `docker-compose.coolify.yaml`: PostgreSQL, a one-shot `migrate` job, `app` (API + web) and the KSeF `worker`. `compose.yaml` is for self-managed hosts.

## Create the resource

1. Project → environment → **+ New** → the GitHub repository `kolezka/inout`, branch `main` (or a PR branch for a trial).
2. Build pack **Docker Compose**, Base Directory `/`, Docker Compose Location `/docker-compose.coolify.yaml`.
3. **Domains**: on the `app` service set the address you open in the browser, `http://<host>:3000` or `https://<domain>:3000`. http works; the app logs a warning at startup because the password and session cookie are then unencrypted. Keep http to a private network (LAN, Tailscale).
   - If the browser address differs from the Coolify domain (for example TLS ends at Cloudflare), set `INOUT_PUBLIC_ORIGIN` to the browser address. Login checks the `Origin` header against it.

## Environment variables

Coolify generates `SERVICE_PASSWORD_POSTGRES` and `SERVICE_URL_APP` itself. Set the rest in **Environment Variables**:

| Variable | When | Value |
| --- | --- | --- |
| `INOUT_OWNER_USERNAME`, `INOUT_OWNER_PASSWORD` | first deploy | Creates the single owner once (password at least 12 characters). Later deploys leave the owner alone; clear both after the first login. |
| `INOUT_PUBLIC_ORIGIN` | browser address differs from the Coolify domain | The exact address the browser uses (http or https). Empty uses the Coolify domain. |
| `KSEF_ENV` | always | `test` (default). `prod` also needs `KSEF_ALLOW_PRODUCTION=true` and separate approval. |
| `KSEF_CREDENTIALS_ENV`, `KSEF_NIP` | worker, either method | Credential origin and seller NIP. The origin must match `KSEF_ENV`. |
| `KSEF_TOKEN` | worker, token only | One literal KSeF portal token, not an access token. Leave all certificate fields empty. |
| `KSEF_SEAL_CERT_PEM`, `KSEF_SEAL_KEY_PASSPHRASE`, `KSEF_SEAL_KEY_PEM`, optional `KSEF_SUBJECT_IDENTIFIER_TYPE` | worker, certificate only | [Type 1 bundle](../ksef/README.md#worker-secrets). Leave `KSEF_TOKEN` empty. |
| `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | optional | Empty keeps AI explanations off. |

For **KSeF TEST with a token**, set `KSEF_ENV=test`, `KSEF_ALLOW_PRODUCTION=false`, `KSEF_CREDENTIALS_ENV=test`, `KSEF_NIP` and `KSEF_TOKEN`. Use runtime-only secrets (disable build-time availability) and never mix with file secrets. Leave all worker credential fields empty to disable delivery. Check queued jobs before redeploying. A healthy worker is not proof of a successful login.

## Verify

- Deployment log: `migrate` exits 0 and prints `applied` or `skipped`, then the owner line.
- `https://<domain>/health/ready` returns 200, `/health/signals` lists no problems except `backup_stale` until backups run.
- Log in, add an expense, refresh, see it in the month.

## Backups

Coolify's scheduled database backups do not cover this database because it is part of the compose stack. Until the encrypted backup job is wired as a Coolify scheduled task (`bun run ops/backup/cli.ts create` in the `app` container with `BACKUP_PUBLIC_KEY` and an off-host target), `/health/signals` keeps reporting `backup_stale`. See `backup-restore.md`.
