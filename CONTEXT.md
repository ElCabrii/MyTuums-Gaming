# Repository context

MyTuums-Gaming links gaming accounts to MyTuums and serves `stats.mytuums.com`.
pnpm 12 + Turborepo on Node 24, strict TypeScript, Cloudflare Workers and
PlanetScale Postgres. The design and its reasons are in [TRD.md](TRD.md).

| Workspace                | Package                         | Owns                                                                | State       |
| ------------------------ | ------------------------------- | ------------------------------------------------------------------- | ----------- |
| `apps/gaming-api`        | `@mytuums-gaming/gaming-api`    | private Worker: both RPC services, Steam Cron, proof verification   | placeholder |
| `apps/stats-web`         | `@mytuums-gaming/stats-web`     | the only public Worker: `stats.mytuums.com`                         | placeholder |
| `packages/db`            | `@mytuums-gaming/db`            | Drizzle schema, migrations, grants, deploy CLI                      | placeholder |
| `packages/providers`     | `@mytuums-gaming/providers`     | Steam, Riot and IGDB clients, fixtures, the loopback mock           | placeholder |
| `packages/contract`      | `@mytuums-gaming/contract`      | RPC schemas and types, `publicationDecision()`, the stats URL codec | done        |
| `packages/observability` | `@mytuums-gaming/observability` | what may be logged                                                  | done        |
| `packages/tsconfig`      | `@mytuums-gaming/tsconfig`      | `base`, `node` and `worker` TypeScript presets                      | done        |

`apps/gaming-ingest` arrives with Phase 1B.

## Where a change goes

| Change                                  | Go to                                                                              |
| --------------------------------------- | ---------------------------------------------------------------------------------- |
| An RPC method, its input or its errors  | `packages/contract/src/gaming-internal.ts` or `stats-public.ts`                    |
| A value that crosses the binding        | `packages/contract/src/dto.ts`                                                     |
| Which profiles are public or indexed    | `packages/contract/src/publication.ts`                                             |
| Profile URLs, regions, the `/fr` prefix | `packages/contract/src/url.ts`                                                     |
| A new logged event or field             | `packages/observability/src/events.ts`; a new field needs its own check there      |
| A new readable route in logs            | the word lists in `packages/observability/src/route.ts`; until then it logs as `*` |
| Lint, TypeScript, shared versions       | root configs, `packages/tsconfig`, the catalog in `pnpm-workspace.yaml`            |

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
- **Logged fields are a closed list.** No field exists for a link ID, SteamID,
  PUUID, display name or URL, and every value is checked again at run time.
- **TypeScript 7 and 6 are both intentional.** `@typescript/native` is the `tsc`
  every typecheck runs; `typescript` resolves to the TypeScript 6 API that
  typescript-eslint still loads.

## Generated files

| File                                   | Produced by          |
| -------------------------------------- | -------------------- |
| `packages/contract/contract-hash.json` | `pnpm contract:hash` |

`tools/oxlint/anti-slop` is copied from MyTuums. Update it there first.
