# InOut

Private, single-owner finance app: ledger and monthly cash flow, Apple Wallet capture through an iOS Shortcut, invoicing with payment settlement, KSeF delivery, and opt-in AI explanations of budget changes.

Stack: Bun, Hono, Svelte 5 (built with Bun, no Vite), PostgreSQL 18.

## Rules the code enforces

1. A Shortcut retry never creates a duplicate. Two separate purchases with the same amount stay two entries (`eventId` per Wallet transaction).
2. An invoice is a receivable, not income. Cash changes only when a payment is recorded; linking an existing payment does not count it twice.
3. The app computes every amount. The AI only explains the numbers it is given, never sees descriptions or counterparties, and cannot change records.

## Layout

```
apps/api        Hono API (auth, ledger, shortcuts, invoicing, KSeF, insights)
apps/worker     KSeF submission worker
apps/web        Svelte UI
packages/       domain rules (money, ledger, invoices) and API contracts
integrations/   KSeF client (FA(3), XAdES, UPO) and AI provider
db/migrations   append-only SQL migrations
ops/            backup CLI
ios/            Shortcut recipe
docs/runbooks/  deploy, backup and restore
tests/          acceptance tests per area, e2e in a real browser
```

## Local development

```sh
bun install --frozen-lockfile
DEV_PG_PASSWORD=... bun run db:dev           # embedded PostgreSQL in .data/pg
cp .env.example .env                         # set DATABASE_URL
bun run db:migrate
bun run owner create <username>
bun run build && bun run start
```

## Checks

```sh
bun run check            # TypeScript
bun run check:web        # Svelte compile without warnings
bun test                 # acceptance tests; each file gets a throwaway database
bun run test:e2e         # 390px phone and desktop in headless Chromium
PG_BIN_DIR=... bun run tests/ops/image-layout.ts   # runs the production image tree without Docker
PG_BIN_DIR=... KSEF_SECRETS_DIR=... bun run tests/ops/stack-smoke.ts   # fresh deploy walk-through with real processes
```

Opt-in: `KSEF_LIVE=1 KSEF_SECRETS_DIR=<dir> bun test tests/ksef/live.test.ts` sends one synthetic invoice to KSeF TEST.

Deployment and backups: [docs/runbooks](docs/runbooks).
