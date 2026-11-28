# Deploy on Coolify

The stack is `docker-compose.coolify.yaml`: PostgreSQL, a one-shot `migrate` job, `app` (API + web) and the KSeF `worker`. `compose.yaml` is for self-managed hosts.

## Create the resource

1. Project → environment → **+ New** → the GitHub repository `kolezka/inout`, branch `main` (or a PR branch for a trial).
2. Build pack **Docker Compose**, Base Directory `/`, Docker Compose Location `/docker-compose.coolify.yaml`.
3. **Domains**: on the `app` service set `https://<your-domain>:3000`. The domain must be https: the app refuses to start in production with an http origin (`config error: PUBLIC_ORIGIN must use https in production`).
   - If the domain field is empty, Coolify generates an http `sslip.io` URL and the app fails with that error. Set an https domain.
   - To run on plain http (for example `http://<ip-or-host>:3000` on a private network), set the http domain and `ALLOW_INSECURE_HTTP=true`. The session cookie is then sent without the `Secure` flag and anyone on the network path can read the password and session.
   - If TLS ends in front of Coolify (Cloudflare tunnel, or Cloudflare proxy with the Coolify domain on `http://`), keep the Coolify domain as it is and set `INOUT_PUBLIC_ORIGIN=https://<your-domain>`. It overrides `PUBLIC_ORIGIN` and must be the exact address the browser uses, because login checks the `Origin` header against it.

## Environment variables

Coolify generates `SERVICE_PASSWORD_POSTGRES` and `SERVICE_URL_APP` itself. Set the rest in **Environment Variables**:

| Variable | When | Value |
| --- | --- | --- |
| `INOUT_OWNER_USERNAME`, `INOUT_OWNER_PASSWORD` | first deploy | Creates the single owner once (password at least 12 characters). Later deploys leave the owner alone; clear both after the first login. |
| `ALLOW_INSECURE_HTTP` | plain http only | `true` lets production run on an http domain. The password and session cookie then cross the network unencrypted; use it only on a private network (LAN, Tailscale). Default `false`. |
| `INOUT_PUBLIC_ORIGIN` | TLS ends before Coolify | `https://<domain>`, the address the browser uses. Empty uses the Coolify domain. |
| `KSEF_ENV` | always | `test` (default). `prod` also needs `KSEF_ALLOW_PRODUCTION=true` and separate approval. |
| `KSEF_NIP`, `KSEF_SEAL_CERT_PEM`, `KSEF_SEAL_KEY_PEM` | to send invoices | Seller NIP and the KSeF seal certificate and key as multiline values. Leave all empty to keep KSeF delivery off; the worker then idles and logs `KSeF delivery disabled`. |
| `AI_PROVIDER`, `AI_BASE_URL`, `AI_API_KEY`, `AI_MODEL` | optional | Empty keeps AI explanations off. |

## Verify

- Deployment log: `migrate` exits 0 and prints `applied` or `skipped`, then the owner line.
- `https://<domain>/health/ready` returns 200, `/health/signals` lists no problems except `backup_stale` until backups run.
- Log in, add an expense, refresh, see it in the month.

## Backups

Coolify's scheduled database backups do not cover this database because it is part of the compose stack. Until the encrypted backup job is wired as a Coolify scheduled task (`bun run ops/backup/cli.ts create` in the `app` container with `BACKUP_PUBLIC_KEY` and an off-host target), `/health/signals` keeps reporting `backup_stale`. See `backup-restore.md`.
