# Repository context

MyTuums-Gaming links gaming accounts to MyTuums and serves `stats.mytuums.com`.
pnpm 12 + Turborepo on Node 24, strict TypeScript, Cloudflare Workers and
PlanetScale Postgres. The design and its reasons are in [TRD.md](TRD.md), and how the parts
work together is in [docs/architecture.md](docs/architecture.md). Read the context of the
workspace you change: it has the invariants.

| Workspace                                                               | Package                         | Owns                                                                                                     |
| ----------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `apps/gaming-api` ([context](apps/gaming-api/CONTEXT.md))               | `@mytuums-gaming/gaming-api`    | private Worker: both RPC services, sign-in proofs, opt-outs                                              |
| `apps/gaming-ingest` ([context](apps/gaming-ingest/CONTEXT.md))         | `@mytuums-gaming/gaming-ingest` | private Worker: Steam, Riot, FACEIT and Dota 2 syncs, IGDB, the Cron, Riot's queues, backfill and limits |
| `apps/stats-web` ([context](apps/stats-web/CONTEXT.md))                 | `@mytuums-gaming/stats-web`     | the only public Worker: `stats.mytuums.com`                                                              |
| `packages/db` ([context](packages/db/CONTEXT.md))                       | `@mytuums-gaming/db`            | Drizzle schema, migrations, grants, the database guards, the deploy CLI, FACEIT's purge                  |
| `packages/providers` ([context](packages/providers/CONTEXT.md))         | `@mytuums-gaming/providers`     | Steam, Riot, FACEIT and IGDB clients, the loopback mock                                                  |
| `packages/contract` ([context](packages/contract/CONTEXT.md))           | `@mytuums-gaming/contract`      | RPC schemas and types, `publicationDecision()`, the stats URL codec                                      |
| `packages/observability` ([context](packages/observability/CONTEXT.md)) | `@mytuums-gaming/observability` | what may be logged                                                                                       |
| `packages/tsconfig`                                                     | `@mytuums-gaming/tsconfig`      | `base`, `node` and `worker` TypeScript presets                                                           |
| `e2e`                                                                   | `@mytuums-gaming/e2e`           | the test of the three built Workers together                                                             |

Phase 1A is live. Phase 1B is built: `apps/gaming-ingest` reads Riot, `apps/gaming-api` links,
serves and opts out Riot accounts, and `stats-web` shows them. But `RIOT_LINKING_STATUS`
keeps that closed in production ([what is left](docs/phase-1b.md)).
CS2 on FACEIT is built the same way, public pages included. `FACEIT_LINKING_STATUS` is `live` in the files of
preview and production, and a deploy opens it ([how](docs/operations.md#open-faceit-linking)).
Dota 2 on Steam is built too, for MyTuums only: `DOTA2_STATUS` is `live` in the files of preview,
and closed in those of production ([how to open it](docs/operations.md#open-dota-2)). Only the owner deploys
([how](docs/operations.md#deploy)). CI runs the same checks as `pnpm verify` and deploys
nothing ([context](.github/CONTEXT.md)).

## Where a change goes

| Change                                             | Go to                                                                                                                                         |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| An RPC method, its input or its errors             | `packages/contract/src/gaming-internal.ts` or `stats-public.ts`                                                                               |
| A value that crosses the binding                   | `packages/contract/src/dto.ts`                                                                                                                |
| Which profiles are public or indexed               | `packages/contract/src/publication.ts`                                                                                                        |
| Profile URLs, regions, the `/fr` prefix            | `packages/contract/src/url.ts`                                                                                                                |
| What an RPC method does                            | `apps/gaming-api/src/internal-service.ts` or `public-service.ts`                                                                              |
| Who may call, and what each call logs              | `apps/gaming-api/src/rpc.ts`                                                                                                                  |
| How a library is sorted                            | `librarySorts` in `apps/gaming-api/src/internal-service.ts`, with an index for it                                                             |
| When achievements are read                         | `apps/gaming-ingest/src/achievements.ts`                                                                                                      |
| What turning achievements or Dota 2 on or off does | `apps/gaming-api/src/consents.ts`                                                                                                             |
| Steam sync, IGDB matching, cleanup                 | `apps/gaming-ingest/src/steam-cron.ts`                                                                                                        |
| Opting out of Riot or FACEIT, and the journal      | `apps/gaming-api/src/opt-out.ts`                                                                                                              |
| What a match card or a profile shows               | `apps/gaming-api/src/matches.ts` and `riot-profile.ts`                                                                                        |
| What a CS2 card, list or profile holds             | `apps/gaming-api/src/cs2.ts`, and `cs2-public.ts` for `stats-web`                                                                             |
| What a Dota 2 card or list holds                   | `apps/gaming-api/src/dota2.ts`                                                                                                                |
| FACEIT's syncs                                     | `apps/gaming-ingest/src/faceit.ts`                                                                                                            |
| Dota 2's syncs                                     | `apps/gaming-ingest/src/dota2.ts`                                                                                                             |
| The claim, backoff and pause of both               | `apps/gaming-ingest/src/lane.ts`                                                                                                              |
| Riot syncs, their queues and the backfill          | `apps/gaming-ingest/src`, by [its context](apps/gaming-ingest/CONTEXT.md)                                                                     |
| A message that asks for a Riot sync                | `apps/gaming-ingest/src/messages.ts`                                                                                                          |
| A table, an index or a constraint                  | `packages/db/src/schema/gaming.ts`, then `pnpm db:generate`                                                                                   |
| A provider call or its parsing                     | `packages/providers/src`, and the same answer in `mock-server.ts`                                                                             |
| A public page                                      | `apps/stats-web/src/pages`, its path in `apps/stats-web/src/site.ts` (`INDEXED_PATHS` too, if search engines may list it), then `check:pages` |
| A public file, or a header of one                  | `apps/stats-web/public`, its rule in `_headers` there, and its route in `apps/stats-web/src/app.tsx`                                          |
| Text on a public page                              | `apps/stats-web/messages/en.json` and `fr.json`                                                                                               |
| How a real player's page is found or kept          | `apps/stats-web/src/profiles.tsx`                                                                                                             |
| Host, Access check, security headers               | `apps/stats-web/src/handler.ts` and `access.ts`; the headers also in `apps/stats-web/public/_headers`                                         |
| A Worker variable, binding or secret name          | all three `wrangler*.jsonc` of that app, and the list in `docs/operations.md`                                                                 |
| The name of a champion or a TFT trait              | `sync-ddragon` of `apps/stats-web` ([when to run it](docs/operations.md#update-riots-names))                                                  |
| A new logged event or field                        | `packages/observability/src/events.ts`; a new field needs its own check there                                                                 |
| A new readable route in logs                       | the word lists in `packages/observability/src/route.ts`; until then it logs as `*`                                                            |
| What a deploy checks, and its order                | `packages/db/scripts/deploy.ts`                                                                                                               |
| The script that stores Riot accounts in preview    | `packages/db/scripts/seed-preview-riot.ts`                                                                                                    |
| The script that deletes all of FACEIT's data       | `packages/db/scripts/purge-faceit.ts`                                                                                                         |
| What CI runs                                       | `.github/workflows/ci.yml`                                                                                                                    |
| Lint, TypeScript, shared versions                  | root configs, `packages/tsconfig`, the catalog in `pnpm-workspace.yaml`                                                                       |
| How large a Worker may be                          | `scripts/check-bundles.ts`                                                                                                                    |
| What the documentation must hold                   | `scripts/check-docs.ts`                                                                                                                       |

## Cross-cutting invariants

- **`packages/contract/src` is copied byte for byte into MyTuums**, as
  `packages/gaming-contract`. It imports only `zod`, and `contract-hash.json`
  records its hash. Keep Zod on the version MyTuums uses.
- **Both sides parse.** Gaming parses each method's `input`; the caller parses its
  `result`. Expected failures are returned; a throw means infrastructure failed.
- **An account another user holds answers `ALREADY_LINKED`.** It is never transferred.
- **The publication reason stays inside Gaming.** Unknown, private, paused and
  opted-out profiles must look identical from outside: the same `404`.
- **`stats-web` holds no database URL and no provider key.** ESLint refuses its
  import of `db`, `providers` or `gaming-api`.
- **Import Zod as `import * as z from "zod"`.** `import { z }` puts all of Zod in the Worker.
  ESLint refuses it, and it refuses test helpers in a Worker's source.
- **`gaming-api` and `stats-web` must name each other exactly.** `stats-web` binds
  `mytuums-gaming-<environment>-api`, entrypoint `StatsPublicService`, with props
  `{ caller: "stats-web", environment }`; `gaming-api` refuses any other caller or
  environment. Tests in both apps pin these names.
- **Never run a raw `wrangler deploy` of `gaming-api` or `gaming-ingest`.** It writes the configured
  `MAINTENANCE_MODE=off` and `INGEST_MODE=on` over the live values, which ends a freeze.
  The deploy CLI keeps the live ones and stops while writes are frozen. `wrangler rollback`
  brings back those of the older version ([how to roll back](docs/operations.md#roll-back)).
- **A migration leaves the version before it working.** It runs before the Workers are
  replaced, and a rollback does not undo it.
- **`MAINTENANCE_MODE=writes-blocked` stops every write, both Crons included.**
  `INGEST_MODE=paused` stops only the providers: expired nonces, ended links, private
  libraries and matches older than 13 months are still deleted on time, and opt-outs still finish.
- **While the Cron runs, no private library outlives its eighth day.** Only a public reading or the
  deletion clears `private_since`; pausing, resuming or a failing Steam does not.
- **`RIOT_LINKING_STATUS` of `gaming-api` opens Riot's sign-in**, for links and opt-outs. While it is
  `coming-soon`, `beginLink` and `beginOptOut` answer `PROVIDER_DISABLED`. The one of `stats-web` opens
  the opt-out there and changes what the pages say. Change both together.
- **`FACEIT_LINKING_STATUS` is the same in all three Workers**, which a deploy checks. While it is
  `coming-soon`, nobody can sign in at FACEIT, nothing reads it, and nothing of it is shown, also of
  accounts that are linked. They can still be unlinked, and opt-outs still finish.
- **`DOTA2_STATUS` is the same in `gaming-api` and `gaming-ingest`**, which a deploy checks. While it is `coming-soon`, no match is
  read or shown, and Dota 2 can still be turned off. `stats-web` does not have it: no public page shows Dota 2.
- **`STEAM_LINKING_STATUS` tells the public what is true.** It stays `coming-soon` in
  production until MyTuums lets people link Steam.
- **Placement belongs on `stats-web`.** Cloudflare ignores it on an RPC callee.
- **Logged fields are a closed list.** No field exists for a link ID, SteamID,
  PUUID, FACEIT ID, display name or URL, and every value is checked again at run time.
- **TypeScript 7 and 6 are both intentional.** `@typescript/native` is the `tsc`
  every typecheck runs; `typescript` resolves to the TypeScript 6 API that
  typescript-eslint still loads.

## Local ports

| Port    | What listens                     |
| ------- | -------------------------------- |
| `55444` | development Postgres             |
| `55442` | test Postgres, in memory         |
| `55443` | PgBouncer over the test Postgres |
| `3011`  | `stats-web`                      |
| `3019`  | the provider mock                |

## Generated files

| File                                          | Produced by                        |
| --------------------------------------------- | ---------------------------------- |
| `packages/contract/contract-hash.json`        | `pnpm contract:hash`               |
| `packages/db/drizzle-pg/`                     | `pnpm db:generate`                 |
| `apps/stats-web/src/paraglide/` (git-ignored) | `pnpm build`                       |
| `apps/stats-web/src/riot-names.json`          | `sync-ddragon` of `apps/stats-web` |

`tools/oxlint/anti-slop` is copied from MyTuums. Update it there first. `.agents/skills` holds
guides to Postgres, Vitest and Hono, copied from public repositories
([which ones, and where this repository differs](.agents/skills/SOURCES.md)).
