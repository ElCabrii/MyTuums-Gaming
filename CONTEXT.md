# Repository context

MyTuums-Gaming links gaming accounts to MyTuums and serves `stats.mytuums.com`.
pnpm 12 + Turborepo on Node 24, strict TypeScript, Cloudflare Workers and
PlanetScale Postgres. The design and its reasons are in [TRD.md](TRD.md).

| Workspace                | Package                         | Owns                                                                                                        |
| ------------------------ | ------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `apps/gaming-api`        | `@mytuums-gaming/gaming-api`    | private Worker: both RPC services, Steam Cron, proof verification                                           |
| `apps/stats-web`         | `@mytuums-gaming/stats-web`     | the only public Worker: `stats.mytuums.com`                                                                 |
| `packages/db`            | `@mytuums-gaming/db`            | Drizzle schema, migrations, grants, the database guards, the deploy CLI ([context](packages/db/CONTEXT.md)) |
| `packages/providers`     | `@mytuums-gaming/providers`     | Steam and IGDB clients, the loopback mock                                                                   |
| `packages/contract`      | `@mytuums-gaming/contract`      | RPC schemas and types, `publicationDecision()`, the stats URL codec                                         |
| `packages/observability` | `@mytuums-gaming/observability` | what may be logged                                                                                          |
| `packages/tsconfig`      | `@mytuums-gaming/tsconfig`      | `base`, `node` and `worker` TypeScript presets                                                              |

Phase 1A is implemented and not deployed. Phase 1B adds `apps/gaming-ingest` and the
Riot client. Only the owner deploys, with the deploy CLI
([README](README.md#deploy)). CI (`.github/workflows/ci.yml`) runs `pnpm verify:ci` and
the Postgres suites, and deploys nothing.

## Where a change goes

| Change                                    | Go to                                                                              |
| ----------------------------------------- | ---------------------------------------------------------------------------------- |
| An RPC method, its input or its errors    | `packages/contract/src/gaming-internal.ts` or `stats-public.ts`                    |
| A value that crosses the binding          | `packages/contract/src/dto.ts`                                                     |
| Which profiles are public or indexed      | `packages/contract/src/publication.ts`                                             |
| Profile URLs, regions, the `/fr` prefix   | `packages/contract/src/url.ts`                                                     |
| What an RPC method does                   | `apps/gaming-api/src/internal-service.ts` or `public-service.ts`                   |
| Who may call, and what each call logs     | `apps/gaming-api/src/rpc.ts`                                                       |
| Steam sync, IGDB matching, cleanup        | `apps/gaming-api/src/cron.ts`                                                      |
| A table, an index or a constraint         | `packages/db/src/schema/gaming.ts`, then `pnpm db:generate`                        |
| A provider call or its parsing            | `packages/providers/src`, and the same answer in `mock-server.ts`                  |
| A public page                             | `apps/stats-web/src/pages`, with its path in `src/site.ts`                         |
| Text on a public page                     | `apps/stats-web/messages/en.json` and `fr.json`                                    |
| Host, Access check, security headers      | `apps/stats-web/src/handler.ts` and `access.ts`                                    |
| A Worker variable, binding or secret name | all three `wrangler*.jsonc` of that app                                            |
| A new logged event or field               | `packages/observability/src/events.ts`; a new field needs its own check there      |
| A new readable route in logs              | the word lists in `packages/observability/src/route.ts`; until then it logs as `*` |
| What a deploy checks, and its order       | `packages/db/scripts/deploy.ts`                                                    |
| What CI runs                              | `.github/workflows/ci.yml`                                                         |
| Lint, TypeScript, shared versions         | root configs, `packages/tsconfig`, the catalog in `pnpm-workspace.yaml`            |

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
- **The two Workers must name each other exactly.** `stats-web` binds
  `mytuums-gaming-<environment>-api`, entrypoint `StatsPublicService`, with props
  `{ caller: "stats-web", environment }`; `gaming-api` refuses any other caller or
  environment. Tests in both apps pin these names.
- **Never run a raw `wrangler deploy` of `gaming-api`.** It writes the configured
  `MAINTENANCE_MODE=off` and `INGEST_MODE=on` over the live values, which ends a freeze.
  The deploy CLI keeps the live ones and stops while writes are frozen.
- **`MAINTENANCE_MODE=writes-blocked` stops every write, the Cron included.**
  `INGEST_MODE=paused` stops only the providers: expired nonces, ended links and private
  libraries are still deleted on time.
- **While the Cron runs, no private library outlives its eighth day.** Only a public reading or the
  deletion clears `private_since`; pausing, resuming or a failing Steam does not.
- **`STEAM_LINKING_STATUS` tells the public what is true.** It stays `coming-soon` in
  production until MyTuums lets people link Steam.
- **Placement belongs on `stats-web`.** Cloudflare ignores it on an RPC callee.
- **Logged fields are a closed list.** No field exists for a link ID, SteamID,
  PUUID, display name or URL, and every value is checked again at run time.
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

| File                                          | Produced by          |
| --------------------------------------------- | -------------------- |
| `packages/contract/contract-hash.json`        | `pnpm contract:hash` |
| `packages/db/drizzle-pg/`                     | `pnpm db:generate`   |
| `apps/stats-web/src/paraglide/` (git-ignored) | `pnpm build`         |

`tools/oxlint/anti-slop` is copied from MyTuums. Update it there first.
