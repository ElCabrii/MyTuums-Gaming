# MyTuums-Gaming

The gaming companion to [MyTuums](https://mytuums.com): linked gaming accounts and
their libraries, plus the public stats site at `stats.mytuums.com`.

Phase 1A is implemented: Steam linking and library sync, matching with IGDB, and the
bilingual stats site with sample pages. Nothing is deployed yet. Riot accounts, ranks
and match history are Phase 1B. [TRD.md](TRD.md) describes what is being built and
why. Agents start at [AGENTS.md](AGENTS.md).

## Setup

You need Node 24 (`.nvmrc`), pnpm 12 and Docker.

```bash
pnpm install
pnpm verify
```

## Run it locally

Create `apps/gaming-api/.dev.vars`, which git ignores. The mock accepts any key:

```bash
DATABASE_URL=postgres://gaming_app:gaming_local_only@127.0.0.1:55444/mytuums_gaming_development
STEAM_WEB_API_KEY=mock
IGDB_CLIENT_ID=mock
IGDB_CLIENT_SECRET=mock
```

Then, with one terminal for each of the last three:

```bash
pnpm dev:db:reset                                   # deletes the development data
pnpm --filter @mytuums-gaming/providers mock        # Steam and IGDB, on 3019
pnpm --filter @mytuums-gaming/gaming-api exec wrangler dev
pnpm --filter @mytuums-gaming/stats-web dev         # http://localhost:3011
```

`http://localhost:3011/health` answers `ok` once `stats-web` reaches `gaming-api` and
`gaming-api` reaches Postgres. To start the database again and keep its data, run
`docker compose -f packages/db/compose.dev.yml up -d --wait dev`. The other ports are in
[CONTEXT.md](CONTEXT.md#local-ports).

## Commands

| Command                                     | What it does                                                                 |
| ------------------------------------------- | ---------------------------------------------------------------------------- |
| `pnpm build`                                | typechecks source-only packages and dry-runs the Worker bundles              |
| `pnpm lint` · `pnpm typecheck`              | Oxlint, ESLint and TypeScript                                                |
| `pnpm format`                               | Prettier; checked separately from `pnpm lint`                                |
| `pnpm test:unit`                            | unit tests                                                                   |
| `pnpm verify:fast` · `verify:ci` · `verify` | narrowest to widest gate ([levels](TESTING_STRATEGY.md#verification-levels)) |
| `pnpm db:test:setup`                        | starts the test Postgres (`55442`) and PgBouncer (`55443`)                   |
| `pnpm test:integration`                     | the Postgres suites of `packages/db` and `apps/gaming-api`                   |
| `pnpm db:generate`                          | writes a migration after a schema change                                     |
| `pnpm dev:db:reset`                         | **deletes** the development data, then creates and migrates the database     |
| `pnpm dev:db:down`                          | stops the development Postgres and keeps its data                            |
| `pnpm contract:hash`                        | records the hash of `packages/contract/src` after a change                   |

## Deploy

Deploying needs the owner's approval. Sign in to wrangler, set `MIGRATION_DATABASE_URL` to
the direct (`5432`) migration login of the target, then:

```bash
pnpm --filter @mytuums-gaming/db run deploy -- --target=preview --dry-run
pnpm --filter @mytuums-gaming/db run deploy -- --target=preview
```

Keep the word `run`: without it, pnpm starts its own `deploy` command. A dry run makes
every check, reading Cloudflare but changing nothing, and fails if one would stop the
deploy. In order, a deploy:

1. stops if the git tree is dirty, writes are frozen, the live modes cannot be read, the
   database URL is not exactly the recorded one, a secret is missing, or preview has no
   `ACCESS_AUDIENCE`;
2. builds, applies the migrations and the grants, and reads the live modes again;
3. deploys `gaming-api` with those modes, then `stats-web`, which binds to it;
4. waits for `/live` and `/health` to answer `ok` in production. Access protects preview,
   so check `https://preview-stats.mytuums.com/health` yourself.

With both flags, unreadable live modes are only a warning. A flag that ends a live freeze or
pause prints a warning too.

It does not check which branch you are on or whether CI passed.

| Flag                                  | What it does                                                                   |
| ------------------------------------- | ------------------------------------------------------------------------------ |
| none                                  | keeps the live `INGEST_MODE`, and stops while writes are frozen                |
| `--maintenance=off \| writes-blocked` | ends, starts or keeps a freeze of every write                                  |
| `--ingest=on \| paused`               | resumes or pauses the Steam and IGDB calls; expired data is deleted either way |

Once MyTuums lets people link Steam, set `STEAM_LINKING_STATUS` to `live` in
`apps/stats-web/wrangler.production.jsonc`, update `LEGAL_UPDATED` in
`apps/stats-web/src/site.ts`, and deploy. Until then the site says it is coming soon.

## Before the first deploy

These need the owner:

| What                                                                                                                                                                                                                                            | Where                                                                              |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Prepare the roles and database in both environments; the production cluster exists (branch `8turrfs1kds0`)                                                                                                                                      | [packages/db/CONTEXT.md](packages/db/CONTEXT.md#before-the-first-hosted-migration) |
| Replace the production `<record: ...>` placeholders. Until then every production database URL is refused                                                                                                                                        | `packages/db/pg-environments.json`                                                 |
| Create the Access application and service token for `preview-stats.mytuums.com`, then set `ACCESS_AUDIENCE`. While it is empty, preview answers `500` to every request                                                                          | `apps/stats-web/wrangler.preview.jsonc`                                            |
| Create the EU R2 buckets `mytuums-gaming-preview-public` and `mytuums-gaming-production-public`                                                                                                                                                 | Cloudflare                                                                         |
| Set the secrets `DATABASE_URL`, `STEAM_WEB_API_KEY`, `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` with `wrangler secret put`, which creates the Worker if needed. The IGDB pair comes from a Twitch application separate from the one MyTuums uses | the `gaming-api` Worker of each environment                                        |

`stats-web` takes no secret.

> [!WARNING]
> **Never run a raw `wrangler deploy` of `gaming-api`.** It resets `MAINTENANCE_MODE` and
> `INGEST_MODE` to the `off` and `on` of the `wrangler.*.jsonc` file, which ends a freeze.

## Documentation

| Document                                         | Answers                                     |
| ------------------------------------------------ | ------------------------------------------- |
| [TRD.md](TRD.md)                                 | what are we building, and what was decided? |
| [CONTEXT.md](CONTEXT.md)                         | where does this change go?                  |
| [packages/db/CONTEXT.md](packages/db/CONTEXT.md) | how do the database and its guards work?    |
| [AGENTS.md](AGENTS.md)                           | how should an agent work here?              |
| [TESTING_STRATEGY.md](TESTING_STRATEGY.md)       | does this need a test, and at which layer?  |
