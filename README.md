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
RSO_CLIENT_ID=mock
PRIVACY_HMAC_KEY=only-for-this-machine-0123456789abcdef
FACEIT_CLIENT_ID=mock
FACEIT_CLIENT_SECRET=mock
FACEIT_OPT_OUT_CLIENT_ID=mock
FACEIT_OPT_OUT_CLIENT_SECRET=mock
```

Riot's sign-in also needs a key of its own there, which the mock does not check:

```bash
printf 'RSO_PRIVATE_KEY="%s"\n' "$(openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 | awk '{printf "%s\\n", $0}')" >> apps/gaming-api/.dev.vars
```

To sync accounts too, create `apps/gaming-ingest/.dev.vars`:

```bash
DATABASE_URL=postgres://gaming_app:gaming_local_only@127.0.0.1:55444/mytuums_gaming_development
STEAM_WEB_API_KEY=mock
IGDB_CLIENT_ID=mock
IGDB_CLIENT_SECRET=mock
RIOT_API_KEY=mock
FACEIT_API_KEY=mock
```

Then, with one terminal for each of the last three:

```bash
pnpm dev:db:reset                                   # deletes the development data
pnpm --filter @mytuums-gaming/providers mock        # Steam, Riot, FACEIT and IGDB, on 3019
pnpm --filter @mytuums-gaming/gaming-api exec wrangler dev
pnpm --filter @mytuums-gaming/stats-web dev         # http://localhost:3011
```

A Cron does not run by itself there. Start `gaming-ingest` with
`pnpm --filter @mytuums-gaming/gaming-ingest exec wrangler dev --test-scheduled`, and each request to
`/__scheduled` on the address that it prints is one minute of it.

`http://localhost:3011/health` answers `ok` once `stats-web` reaches `gaming-api` and
`gaming-api` reaches Postgres. To start the database again and keep its data, run
`docker compose -f packages/db/compose.dev.yml up -d --wait dev`. The other ports are in
[CONTEXT.md](CONTEXT.md#local-ports).

## Commands

| Command                                               | What it does                                                                             |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `pnpm build`                                          | typechecks source-only packages and dry-runs the Worker bundles                          |
| `pnpm lint` · `pnpm typecheck`                        | Oxlint, ESLint and TypeScript                                                            |
| `pnpm format`                                         | Prettier; checked separately from `pnpm lint`                                            |
| `pnpm docs:check`                                     | the documentation: links, paths, commands and Worker variables                           |
| `pnpm test:unit`                                      | unit tests                                                                               |
| `pnpm verify:fast` · `verify:ci` · `verify`           | narrowest to widest gate ([levels](TESTING_STRATEGY.md#verification-levels))             |
| `pnpm db:test:setup`                                  | starts the test Postgres (`55442`) and PgBouncer (`55443`)                               |
| `pnpm test:integration`                               | the Postgres suites of `packages/db`, `apps/gaming-api` and `apps/gaming-ingest`         |
| `pnpm test:e2e`                                       | the three built Workers together, over the test Postgres and PgBouncer                   |
| `pnpm check:bundles`                                  | the size of each Worker, as preview and production get them                              |
| `pnpm --filter @mytuums-gaming/stats-web check:pages` | every page in a real browser; [start the site first](apps/stats-web/CONTEXT.md#commands) |
| `pnpm db:generate`                                    | writes a migration after a schema change                                                 |
| `pnpm dev:db:reset`                                   | **deletes** the development data, then creates and migrates the database                 |
| `pnpm dev:db:down`                                    | stops the development Postgres and keeps its data                                        |
| `pnpm contract:hash`                                  | records the hash of `packages/contract/src` after a change                               |

## Deploy

Deploying needs the owner's approval. Sign in to `gh` and wrangler, set
`MIGRATION_DATABASE_URL` to the direct (`5432`) migration login of the target, then:

```bash
pnpm --filter @mytuums-gaming/db run deploy -- --target=preview --dry-run
pnpm --filter @mytuums-gaming/db run deploy -- --target=preview
```

A dry run makes every check and changes nothing. Production also needs a commit that is
`main` on GitHub, with green CI. A deploy ends only once the new version answers: in
production, `/live` must name the commit, so an old version that still says `ok` does not
count.

[docs/operations.md](docs/operations.md#deploy) has every check and flag, and says how to
[freeze writes](docs/operations.md#freeze-writes-or-pause-the-providers) and how to
[roll back](docs/operations.md#roll-back).

> [!WARNING]
> **Never run a raw `wrangler deploy` of `gaming-api` or `gaming-ingest`.** It resets `MAINTENANCE_MODE` and
> `INGEST_MODE` to the `off` and `on` of the `wrangler.*.jsonc` file, which ends a freeze.

## Before the first deploy

These need the owner. [docs/operations.md](docs/operations.md#set-up-an-environment) has the
steps.

1. Create the Steam Web API key.
2. Set the four secrets of each `gaming-api`.
3. After the first production deploy, set `RIOT_VERIFY_TOKEN` to
   [prove the domain to Riot](docs/operations.md#prove-the-domain-to-riot).

Already done, checked on 2026-12-25: the production cluster, the roles and the database of each
environment, the time limits of PgBouncer, the Access application of preview and the Twitch
application for IGDB. Checked on 2026-12-29: the EU bucket of each environment,
`mytuums-gaming-preview-state` and `mytuums-gaming-production-state`.

## Documentation

| Document                                           | Answers                                     |
| -------------------------------------------------- | ------------------------------------------- |
| [TRD.md](TRD.md)                                   | what are we building, and what was decided? |
| [CONTEXT.md](CONTEXT.md)                           | where does this change go?                  |
| [docs/architecture.md](docs/architecture.md)       | how do the parts work together?             |
| [docs/operations.md](docs/operations.md)           | how is it set up, deployed and rolled back? |
| [docs/security.md](docs/security.md)               | what protects it, and where is each check?  |
| [docs/postgres-design.md](docs/postgres-design.md) | why is the database built like this?        |
| [docs/phase-1b.md](docs/phase-1b.md)               | what do Riot accounts still need?           |
| [AGENTS.md](AGENTS.md)                             | how should an agent work here?              |
| [TESTING_STRATEGY.md](TESTING_STRATEGY.md)         | does this need a test, and at which layer?  |
| [SECURITY.md](SECURITY.md)                         | how do I report a problem?                  |
