# TRD — MyTuums-Gaming

> **Status:** Owner-approved baseline for `ElCabrii/MyTuums-Gaming` (2026-12-24).

## Purpose & scope

A standalone gaming identity, library, rank, and match-history service companion to **MyTuums** (`mytuums.com`), plus a public stats site at **`stats.mytuums.com`**.

**Two consumers, one canonical model:**

1. **MyTuums Core (`mytuums.com`)** over a private Cloudflare Service Binding — verified gaming account links, Steam libraries linked to MyTuums's IGDB catalog, live rank badges, match history, shared matches between linked users, and immutable match-card snapshots in posts.
2. **Public stats (`stats.mytuums.com`)** — fast server-rendered, bilingual (`en`/`fr`) profile and legal pages with a "Create a MyTuums account" link.

**Phased scope (decoupled from Riot approval latency):**

- **Phase 1A (ships immediately, no Riot dependency):** Repo foundation, PlanetScale Postgres + EU R2, Steam OpenID 2.0 account linking, Steam library sync + IGDB `external_game_source = 1` catalog bridge, and public `stats.mytuums.com` in `PUBLIC_PROFILE_SCOPE=sample` mode (landing, legal/privacy, opt-out info, labelled sample pages) so the **Riot Production API Key + RSO application** can be submitted immediately against a real domain.
- **Phase 1B (live data in preview on a Personal API Key; linking and production after Riot's Production Key + RSO approval):** Riot Sign-On (RSO) linking, League of Legends & Teamfight Tactics ranks + match history + shared matches + match-card post embeds, strictly in `PUBLIC_PROFILE_SCOPE=opted-in` mode (zero unlinked strangers stored). RSO comes with a Production key only. Until then, preview runs live ranks, matches and rate limits on accounts whose owners agreed, added by a guarded seed script that only the owner runs, and linking and opt-out run in full against the loopback mock. No deployed Worker has a fake sign-in.
- **Phase 2+ (explicit future seams, not built in Phase 1):** Valorant (RSO opt-in), CS2 via FACEIT + isolated `gaming-parser` Container (FACEIT/user-uploaded `.dem` files first, avoiding Steam Game Coordinator), Rocket League via Ballchasing/BakkesMod, optional isolated Tier-3 adapters (strictly excluding Riot titles and backend launcher credential custody), `official-public` SEO expansion (separate legal/DPIA gate + Riot confirmation), and Esports (`competitor` + `source_kind = 'esports'`).

**Non-goals in Phase 1:**

- Storing or indexing non-consenting / unlinked Riot players (`official-public` is a separate gated launch).
- Historic Riot ID redirects (`301` old→new), custom MMR/ELO scores, live champ-select/lobby scouting, win-rate calculators for restricted queues/augments, or public custom-match history (all violate Riot policy).
- Storing raw provider JSON blobs or user OAuth/launcher tokens.
- Serving MyTuums social authentication (Better Auth stays exclusively on `mytuums.com`).

## Stack

Mirrors MyTuums:

- Node 24, pnpm 12, Turborepo, strict TypeScript (TypeScript 7 `@typescript/native` CLI + TypeScript 6 compiler API compatibility package), Oxlint + ESLint + Prettier.
- Cloudflare Workers, PlanetScale Postgres 18 (`C.UTF-8`, direct PgBouncer port 6432 with TLS + `socket-cork`, no Hyperdrive), EU R2, Durable Objects (SQLite, Phase 1B), Cloudflare Queues & Workflows (Phase 1B), Cloudflare Containers (Phase 2).
- Hono 5 + Zod + OpenAPI 3.1 + Drizzle ORM.
- Tailwind v4 (copied branding tokens) + Paraglide JS (`en`/`fr`, explicit locale per call).

**Intentional deviations from MyTuums Core:**

- **`stats-web` uses Hono 5 `hono/jsx` SSR + tiny vanilla TS islands (Vite-built)** instead of React 19 SPA — read-only stats/SEO pages need minimal TTFB, real `404` responses, zero hydration overhead, and server-rendered SVG charts.
- **Core ↔ Gaming uses typed Cloudflare Workers RPC (`WorkerEntrypoint`)** instead of HTTP `fetch` — typed RPC returns structured discriminated unions validated by Zod on both sides, with zero public HTTP surface.
- **No `s-maxage` shared edge cache on personal profile pages** — every stats request passes the authoritative gate first, then reads revisioned `caches.default` keyed by `(release, locale, page, accountId, rev, privacyEpoch)`, so opt-outs and pauses take effect immediately without hitting Cloudflare Free-tier tag-purge limits (5 req/min).

## Architecture

### Repository layout

```text
MyTuums-Gaming/
  apps/gaming-api/        Private Worker: GamingInternalService (for Core), StatsPublicService (for stats-web),
                          Steam Cron (Phase 1A), DB reads/writes, Steam OpenID & RSO verifiers,
                          opt-outs and their R2 journal
  apps/stats-web/         ONLY public Worker (stats.mytuums.com): Hono JSX SSR, islands, Cache API, legal/sample/profile pages
  apps/gaming-ingest/     [Phase 1B] Private Worker: RateLimitCoordinator DO, 2 Queues + DLQs, RiotBackfill Workflow, Riot Cron
  packages/db/            Drizzle schema, SQL migrations, grants, environment_identity, deploy CLI
  packages/providers/     Typed Steam / Riot / IGDB clients, parsers, fixtures, loopback mock server
  packages/contract/      Shared Zod schemas & RPC interfaces (vendored into MyTuums Core with CI hash check), publicationDecision()
  packages/observability/ Content-free structured events (same policy as MyTuums Core)
  packages/tsconfig/      Shared strict TypeScript presets
  e2e/                    Both built Workers in one workerd, over real Postgres 18 and PgBouncer
  docs/                   Architecture, operations, security, Postgres design
  scripts/                Checks of the documentation and of the size of the Workers
```

**Critical architectural invariants:**

1. **`placement.region = "aws:eu-central-1"` lives on the public callers (`stats-web` and Core `mytuums-app`).** Cloudflare ignores `placement` on Workers RPC entrypoints, running the RPC callee co-located with its caller.
2. **Single cross-repo identifier: `linkId`.** Core never stores `platform_account.id`, SteamID64, or Riot PUUID. Gaming never stores `mytuums_user_id`.
3. **Authority split:** Core owns user authentication, social visibility (`everyone | followers | only_me`, blocks, bans, 30-day deletion grace period), and per-link consent. Gaming owns provider proofs, provider IDs, synced game data, `stats.mytuums.com` publication gates, and opt-out suppression.
4. **Core blast-radius isolation:** No existing Core route (`/users/{username}`, feeds, threads, search, session, `/health`) calls Gaming. Profile gaming tabs load via separate client requests after render; post match cards store immutable snapshots in Core Postgres (`post_match_card`), deleted as [Data model](#data-model) says.
5. **No provider call inside a DB transaction, and no DB connection held across a provider call.** Claim work → close `pg.Client` → call provider → reopen `pg.Client` → commit.

## API contract

- **`GamingInternalService` (`WorkerEntrypoint` on `gaming-api`):** Bound by Core `apps/server` (`caller: "core-app"`) and Core `apps/jobs` (`caller: "core-jobs"`), validated against `props.environment`. Phase 1A methods: `beginLink`, `linkAccount`, `unlinkAccount`, `updateLinkPreferences`, `getUserGamingSummary`, `getSteamLibrary`, `requestRefresh`, `reconcileLinks` (`core-jobs` only). Phase 1B adds `listRecentMatches` (each match names its `linkId`), `getMatchCard` (with `matchStartedAt`, which Core's 13 months count from) and `getSharedMatches`, a `games[]` on a Riot account (region, public path and sync of each game), and `endedLinkIds` on `reconcileLinks`, which is how Core learns of an opt-out. Expected errors return `{ ok: false, error: { code, retryAfterSeconds? } }`; thrown errors always indicate infrastructure failures. Already-linked gaming accounts owned by another user are rejected with `ALREADY_LINKED` (never transferred).
- **`StatsPublicService` (`WorkerEntrypoint` on `gaming-api`):** Bound exclusively by `stats-web` (`caller: "stats-web"`). Phase 1A exposes `health`; Phase 1B adds `resolveProfile`, `loadProfilePage`, `loadMatchPage`, `requestPublicRefresh` (`queued`, `cooldown` or `not_found`), `beginOptOut` and `completeOptOut`. Gaming alone makes and checks the opt-out's `state`, which is signed and never stored. `completeOptOut` answers `done` whether the account was known or not.
- **Public `stats.mytuums.com` (`stats-web`):** URL-only locale (`/` en, `/fr` fr). Phase 1A serves `/`, `/sample/*` (`noindex`), `/legal/privacy`, `/legal/terms`, `/opt-out`, `/robots.txt`, `/sitemap.xml` (production only), `/riot.txt` (404 while `RIOT_VERIFY_TOKEN` is empty), `/.well-known/security.txt`, `/favicon.ico`, `/live` (`{ status, version }`, where `version` is the deployed commit) and `/health`. Unknown, un-opted-in, paused, and opted-out profiles always return an identical `404` (never `410`) with `Cache-Control: private, no-store`. Old Riot IDs after a rename return `404` (never `301`). Phase 1B adds profile pages (`/lol/euw/Name-TAG`), match pages (`/lol/euw/Name-TAG/match/{matchId}`), `/opt-out/start` and `/opt-out/callback`, and the site's only two `POST` routes: the public refresh, and the opt-out once the person has confirmed it on the page that `GET /opt-out/callback` shows. Both take same-origin requests only (`Origin` is checked) and set no cookie. Profile and match pages are `noindex, nofollow` and `private, no-store`, and never in the sitemap. When `gaming-api` does not answer, they are a `503`.
- **Contract parity:** `packages/contract` (`1.1.0`) exports versioned Zod schemas & RPC interfaces, vendored into MyTuums Core as `packages/gaming-contract` with a CI hash check. Additive-only evolution; breaking changes become `GamingInternalServiceV2`. Deploy Gaming before Core.

## Data model

Postgres 18 (`C.UTF-8`, `timestamptz(3)`, 16-char 96-bit base64url IDs, `CHECK` constraints instead of PG enums, ascending list indexes, NUL-stripped text).

- **Phase 1A (8 tables):** `environment_identity(service='gaming')`, `game_title`, `game_external_id`, `platform_account`, `ended_link`, `openid_nonce`, `account_sync`, `game_ownership`.
- **Steam syncs write only what changed.** `game_ownership.synced_at` is when a row last changed, and `account_sync.last_success_at` is when the account was last read. `account_sync.next_sync_at` is `NULL` while an account is paused or its sync is off. Resuming sets it to `coalesce(last_success_at + interval '1 day', now())`, or to `now() + interval '1 day'` when the last sync failed, found the account private or did not find it. Neither touches `private_since`.
- **Library sorted by last played:** `game_ownership_recent_idx` holds the expression `coalesce(last_played_at, to_timestamp(0))`, and queries must use exactly that one. Partial indexes serve the IGDB misses and the private libraries. The reasons are in [docs/postgres-design.md](docs/postgres-design.md).
- **Phase 1B additions (6 tables, migration `0004`):** `current_rank`, `rank_snapshot`, `match` & `match_participant` (partition-ready, unpartitioned initially, `platform_account_id = NULL` for unlinked co-players in `opted-in` mode), `suppression` (HMAC-only, deleting `platform_account` on opt-out + 90-day R2 `state` journal, one object for each opt-out, written before the transaction), `privacy_epoch`.
- **One sync queue per provider:** `account_sync.scope` is `profile` or `library` for Steam, and `riot_account`, `lol` or `tft` for Riot. Each list has its own partial index, and each claim names its list, so Riot's queue never slows Steam's.
- **Riot syncs:** the account (name, and the region of each game) once a day, and each game (ranks, then new matches) twice a day, so that a late sync leaves no gap in the rank chart. A sync reads up to 20 new matches itself; a `RiotBackfill` Workflow reads the rest, 100 in all at most. `account_sync` is the truth, and a queue message (`platform_account.id` and a scope, never a PUUID) only makes a due row happen sooner.
- **The app login has only the rights it uses, table by table** ([the list](docs/postgres-design.md#rights-of-the-app-login)): it cannot change a stored `match`, nor add or delete a `privacy_epoch`.
- **Unlinking or opting out of a Riot account (Phase 1B)** sets `platform_account_id = NULL` on its `match_participant` rows, which keep no PUUID and no name, and at once deletes each `match` that has no linked player left. An opt-out also records the link in `ended_link`, so a late `linkAccount` is refused and Core hears of it.
- **Linking again after an opt-out (Phase 1B)** is allowed: a verified RSO sign-in, with a fresh consent for that link (a box that starts unticked), deletes the account's `suppression` row.
- **Posted match cards (Core, Phase 1B):** a `post_match_card` row stores `link_id` and `match_started_at`. It cannot be changed (a `BEFORE UPDATE` trigger refuses), and is deleted when the link ends by an unlink, an opt-out or the purge of the account, and 13 months after the match in any case.
- **Retention:** Steam library deleted immediately on unlink (or after 7 continuous days private, as last read: pausing, resuming or turning sync off and on never restarts the count, and only a public reading or the deletion ends it. An active account's 7th day is confirmed by a reading; if Steam keeps failing, the library is deleted on day 8 anyway; hidden by the first sync that reads it as private, daily or after a manual refresh; never overwrites non-zero playtime with all-zero hidden playtime). Phase 1B Riot matches & rank snapshots kept 13 months uniformly; zero raw provider blobs stored. Core bans and 30-day deletion grace push `paused = true` immediately via `gaming_sync_intent`.

## Auth & security

- **Steam OpenID 2.0:** Core owns single-use hashed state bound to user + session; return page clears query params and POSTs same-origin. Gaming performs strict 9-step OpenID 2.0 validation against hard-coded `https://steamcommunity.com/openid/login` (`redirect: "manual"`, 5 s timeout, 4 KiB cap, 24 h `openid_nonce`). Zero user tokens stored.
- **Riot RSO (Phase 1B, after Prod Key + RSO approval):** `scope=openid` (no `offline_access`), extract `puuid`/`gameName`/`tagLine` via `/riot/account/v1/accounts/me`, immediately discard all tokens. No profile-icon challenge fallback. PKCE, a `state` and a `nonce` on every sign-in.
- **Subdomain isolation:** Strict CSP on `stats.mytuums.com`, zero cookies on `Domain=mytuums.com`, Zaraz & RUM disabled via Cloudflare Configuration Rule.
- **Secrets & DB roles:** `stats-web` holds zero `DATABASE_URL` and zero provider secrets. App DB logins have zero DDL rights and zero inherited PlanetScale roles (`pg_read_all_data` / `pg_write_all_data` forbidden). Separate Twitch/IGDB credentials from Core.

## Infrastructure

Same Cloudflare account (`734f3b84571b1967e6940140a0b7d75f`), zone `mytuums.com` (`e596b15a6c397986f91c737c156b7100`), Access team `https://mytuums.cloudflareaccess.com`.

| Resource               | Local                                                         | Preview                                                                                                                              | Production                                                                                                                  |
| ---------------------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------- |
| Public host            | `localhost:3011`                                              | `preview-stats.mytuums.com` (Access + dedicated service token)                                                                       | `stats.mytuums.com` (public)                                                                                                |
| Workers (1A)           | `mytuums-gaming-build-*`                                      | `mytuums-gaming-preview-{api,stats}`                                                                                                 | `mytuums-gaming-production-{api,stats}`                                                                                     |
| Workers (1B+)          | + `ingest`                                                    | + `mytuums-gaming-preview-ingest`                                                                                                    | + `mytuums-gaming-production-ingest`                                                                                        |
| PlanetScale PG         | Docker PG 18 (`55444` dev / `55442` test / `55443` PgBouncer) | Isolated DB `mytuums_gaming` on Core preview branch `5cvdpl88im3b` (`$0/mo`, `gaming_migrator` + `gaming_app`, `CONNECTION LIMIT 5`) | Dedicated single-node PS-5 cluster `mytuums-gaming` on branch `8turrfs1kds0` (`$5/mo`, upgradeable in-place to HA `$15/mo`) |
| EU R2 buckets          | local                                                         | `mytuums-gaming-preview-public` (+ `-state` in 1B)                                                                                   | `mytuums-gaming-production-public` (+ `-state` in 1B)                                                                       |
| `PUBLIC_PROFILE_SCOPE` | `opted-in`                                                    | `opted-in`                                                                                                                           | `sample` (1A) → `opted-in` (1B)                                                                                             |
| `RIOT_VERIFY_TOKEN`    | empty                                                         | empty                                                                                                                                | the text Riot asks for at `/riot.txt`, only while it verifies the domain                                                    |
| Static files           | without the Worker                                            | through the Worker, which checks Access (`run_worker_first: true`)                                                                   | without the Worker (`run_worker_first: false`), with the headers of `public/_headers`                                       |
| PgBouncer time limits  | none                                                          | `query_timeout` and `idle_transaction_timeout` 30 s, shared with Core                                                                | `query_timeout` and `idle_transaction_timeout` 30 s                                                                         |
| `STEAM_LINKING_STATUS` | `live`                                                        | `live`                                                                                                                               | `live` (opened 2026-12-26 with Core `0.11.1`)                                                                               |

- **Connections (checked 2026-12-25):** each PS-5 allows 25 (`max_connections`; at most 50, and raising it needs a restart). PgBouncer opens up to 20 for each login and database, and takes 400 clients. On preview, Core's pool (20) and `gaming_app` (5) can together use them all.
- **No rate limit in front of `stats.mytuums.com` (checked 2026-12-25):** the zone is on Cloudflare's Free plan, whose single WAF rate-limiting rule guards MyTuums against leaked credentials. A Free rule can match a path but not a host. In Phase 1B, the public refresh has two limits of its own: a Workers rate-limit binding for each IP address, which we never store, and a cooldown for each account in the database.
- `MAINTENANCE_MODE` (`off | writes-blocked`) and `INGEST_MODE` (`on | paused`) are `gaming-api` vars. The deploy CLI (`packages/db/scripts/deploy.ts`) reads and prints the live values from Cloudflare and passes them on, stops while writes are frozen or when it cannot read them, and changes them only through `--maintenance` / `--ingest`, with a warning when a flag ends a live freeze or pause. With both flags, live values it cannot read are a warning, not a stop. A raw `wrangler deploy` resets both, so it is forbidden. Both belong to a Worker version, so a rollback brings back those of the older version.
- `RIOT_LINKING_STATUS` (`coming-soon | live`) is a `gaming-api` var that opens Riot's sign-in, for links and opt-outs. `stats-web` has its own, which opens its opt-out routes and changes the wording of the pages. `live` requires `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY` and `PRIVACY_HMAC_KEY`. `gaming-api` never holds `RIOT_API_KEY`: it sends due syncs to `gaming-ingest`'s `interactive` queue.
- `writes-blocked` stops every write, the Cron included. `paused` stops only the provider calls: retention deletes and the replay of opt-outs keep running.
- Deploy order: checks, build, migrations + grants, live modes again, `gaming-api`, `stats-web`, then proof that this commit is what answers: Cloudflare confirms `gaming-api`, and in production `/live` names the commit and `/health` says `ok` (preview sits behind Access, so Cloudflare confirms `stats-web` too). The CLI requires a clean git tree, the recorded database, the required Worker secrets, the EU bucket and a preview `ACCESS_AUDIENCE`. It also refuses any out-of-order migration, which Drizzle would silently skip. Before each step it checks again that the tree is clean and `HEAD` is still that commit, because wrangler bundles the files on disk, whatever the tag says. Production also requires that the commit is `main` on GitHub with `Verify` and `Postgres suites` green; preview only warns about CI. `--no-x-provision` keeps wrangler from creating a missing bucket.
- Both Workers are deployed minified. Setup, deploys and rollbacks are described in [docs/operations.md](docs/operations.md).
- Deploy/migration guards validate exact host, branch, port, role AND database name (`mytuums_gaming`) plus `environment_identity(service='gaming')`, and refuse an environment that is not fully recorded in `pg-environments.json`.
- Observability: Cloudflare Workers Logs + Issues (100% head sampling, query strings redacted, invocation logs off, Traces OFF).

## Non-functional reqs

- Bilingual `en` / `fr` via Paraglide.
- Core summary RPC timeout 800 ms (degrades to `200 { status: "unavailable" }`), tabs 1,500 ms, `linkAccount` 12,000 ms (1 idempotent retry).
- The caller's `deadline` bounds opening the connection and every database statement of a call. A call that is cut off answers `UNAVAILABLE`. A write verifies the deadline right before its `COMMIT`, so a commit that passes just in time can still land a moment after it.
- Before compression, `gaming-api` is about 378 KiB, `gaming-ingest` about 330 KiB and `stats-web` about 283 KiB. CI refuses more than 400, 400 and 300 KiB.
- IGDB is asked for 250 apps at a time, up to 500 a run, and the Twitch token is kept for each isolate.
- Phase 1A Steam Cron caps at ≤ 40 accounts/min (≤ 57,600/day vs Steam's 100k/day limit).
- Phase 1B `RateLimitCoordinator` SQLite DO counts in memory with ~1 s SQLite checkpoints, a checkpoint also as soon as the grants since the last one reach 10% of the smallest bucket, no alarm and no timer (so an idle object is evicted and stops costing), conservative cold-start gap recovery, 50-slot end-of-slot expiry, and 2 Queues (`interactive`, `background`). Background work never uses the last 20% of a limit. The objects, the Workflow and the queues are in the EU jurisdiction.
- Riot mandatory disclaimer on every Riot surface; Art. 14 privacy notice naming Valve & Riot; per-link consent (no global consent bump); full DPIA + legal review covering minors before ever enabling `official-public`.

## Testing & verification

Mirrors MyTuums `TESTING_STRATEGY.md` (`pnpm verify:fast`, `pnpm verify`, `pnpm verify:ci`, `pnpm db:test:setup`), GitHub-hosted runners initially, loopback mock provider server on `:3019` so local/CI tests never touch live Steam/Riot APIs. `pnpm test:e2e` runs both built Workers in one workerd over real Postgres 18 and PgBouncer. `pnpm docs:check` and `pnpm check:bundles` guard the documentation and the size of the Workers.

## Decisions log

- **2026-12-24 — Separate repository (`MyTuums-Gaming`) in the same Cloudflare account via Service Binding (owner approved)** — decouples provider/stats deploy cadence from Core while keeping zero-hop internal RPC — _rejected:_ monorepo inside `MyTuums`.
- **2026-12-24 — Public stats at `stats.mytuums.com`, `stats-web` as the sole public Worker with Hono JSX SSR placed at `aws:eu-central-1` (owner approved)** — keeps DB URL and provider keys off the public Worker and co-locates RPC calls with PlanetScale Frankfurt — _rejected:_ React SSR/TanStack Start, placing only `gaming-api`.
- **2026-12-24 — Split Phase 1 into 1A (Steam live + static `stats.mytuums.com` + Riot application) and 1B (Riot LoL/TFT after Prod Key + RSO approval) (owner approved)** — decouples Steam delivery from Riot's multi-month review queue — _rejected:_ blocking Steam behind Riot or running Queues/DO/Workflows/partitions before Riot exists.
- **2026-12-24 — $5/month PlanetScale Postgres topology: dedicated single-node PS-5 prod + isolated `mytuums_gaming` DB on Core's preview branch `5cvdpl88im3b` (owner approved)** — full production compute/restore isolation at $5/mo with $0 preview — _rejected:_ $20/mo HA+preview, shared production cluster, Neon Free, Cloudflare D1.
- **2026-12-24 — Reject already-linked gaming accounts with `409 ALREADY_LINKED` instead of transferring (owner approved)** — avoids silently detaching another user's link; relinking own account stays idempotent — _rejected:_ fresh-proof-wins automatic transfer.
- **2026-12-24 — Default new gaming links to `visibility = 'only_me'` and `show_library = false` (owner approved)** — explicit opt-in sharing — _rejected:_ public by default.
- **2026-12-24 — `linkId` is the sole cross-repo identifier (approved)** — zero `mytuums_user_id` in Gaming, zero provider/account IDs in Core, removes `purgeMyTuumsUser`, closes late-link races via `ended_link` + `pg_advisory_xact_lock` — _rejected:_ storing userId/accountId across both DBs.
- **2026-12-24 — Uniform `404` (never `410`) for unknown/un-opted-in/paused/opted-out profiles; HMAC-only `suppression` + 90-day R2 journal; revisioned `caches.default` keyed by `(release, locale, page, accountId, rev, privacyEpoch)` (approved)** — prevents opt-out existence leaks, eliminates raw PUUID retention, and avoids Cloudflare Free-tier tag-purge limits — _rejected:_ `410 Gone`, blanked raw-PUUID rows, `s-maxage` on personal profiles.
- **2026-12-24 — Strictly `opted-in` Phase 1B Riot (null unlinked co-players, zero raw blobs, 13-month retention, partition-ready unpartitioned match tables, no profile-icon challenge, per-link consent, pause on Core ban/deletion grace) (owner approved)** — minimizes GDPR/Riot compliance risk and Phase 1 complexity — _rejected:_ storing strangers before DPIA, raw payload archives, profile-icon fallback, global consent bump.
- **2026-12-24 — Phase 1B `RateLimitCoordinator` DO counts in memory with ~1 s SQLite checkpoints and 2 Queues (approved)** — avoids ~$600/mo DO row-write amplification while staying exact — _rejected:_ per-request SQLite writes, 4-queue sprawl.
- **2026-12-24 — Steam syncs write only the rows that changed, `synced_at` means "last changed", and a paused account leaves the queue (`next_sync_at = NULL`) (owner approved)** — writing every library again each day copies every row to change a few, and the queue should hold only accounts that will be read — _rejected:_ updating every row at each sync, keeping paused accounts in the queue and skipping them.
- **2026-12-24 — Library pages sorted by last played use an index on `coalesce(last_played_at, to_timestamp(0))` (owner approved)** — Postgres reads one page instead of sorting the whole library, and a game never played sorts last — _rejected:_ an index on the bare column, which this sort cannot use.
- **2026-12-24 — The caller's `deadline` bounds every database statement and is verified right before the commit (owner approved)** — a caller that has given up must not hold a connection, and should not find later that its change was made — _rejected:_ a fixed 10 s for each statement alone, `SET statement_timeout`, which PgBouncer would leave on a connection that others use.
- **2026-12-24 — PgBouncer ends a query or an idle transaction after 30 s in both environments (owner approved)** — a Worker that is stopped halfway cannot end its own transaction, and its locks would stay — _rejected:_ PlanetScale's default, which is no limit.
- **2026-12-24 — In production, static files skip `stats-web` and take their headers from `public/_headers`; preview keeps the Worker first, because it checks Access (owner approved)** — files come from the nearest data center instead of Frankfurt and cost no Worker request — _rejected:_ the Worker first everywhere.
- **2026-12-24 — Minified Workers, Zod imported as a namespace, and size limits in CI (400 KiB `gaming-api`, 300 KiB `stats-web`) (owner approved)** — a Worker is loaded at every cold start, and one `import { z }` brings all of Zod back unnoticed — _rejected:_ one clean-up without a guard.
- **2026-12-24 — A production deploy requires `main` on GitHub with green CI, an existing EU bucket, and proof that the deployed commit is what answers (owner approved)** — nothing checked the branch or CI, wrangler creates a missing bucket without asking, and an old version also says `ok` — _rejected:_ trusting the local checkout, a deploy job in GitHub Actions, which would need the Cloudflare and database credentials there.
- **2026-12-24 — A game that Steam gives no name shows its title from `game_title`, but is searched and sorted as `Steam app N` (owner approved)** — a page reads the titles of its own rows alone, instead of one for every game of a large library; the price is that a search for the title on screen does not find such a game — _rejected:_ joining the titles into every search and sort, showing `Steam app N`.
- **2026-12-26 — RSO is tested on the mock until Riot approves a Production key; preview uses a Personal API Key for live ranks, matches and rate limits only (owner approved)** — Riot gives RSO to Production keys only, so preview cannot sign anyone in; a guarded seed script that only the owner runs adds accounts whose owners agreed — _rejected:_ a fake sign-in on a deployed Worker, waiting for Riot before testing live data.
- **2026-12-26 — Posted match cards are deleted on unlink, opt-out and account purge, and after 13 months; until then they cannot change (owner approved)** — a card is still the player's data, so it follows storage limitation, withdrawal of consent and erasure (GDPR Art. 5(1)(e), 7(3) and 17) and the retention that `stats.mytuums.com/legal/privacy` promises — _rejected:_ keeping cards for as long as the post.
- **2026-12-26 — Linking again after an opt-out is allowed, and ends it (owner approved)** — only the owner of the account can pass RSO, and a fresh consent for the link (GDPR Art. 7, box unticked) is a clear change of mind — _rejected:_ an opt-out that nobody can take back.
- **2026-12-26 — An unlink detaches the player's `match_participant` rows and deletes every match with no linked player left (owner approved)** — the other linked players keep their history, and nothing left points to the one who went — _rejected:_ deleting the match for everyone, keeping matches that belong to nobody.
- **2026-12-26 — The public refresh is limited by a Workers rate-limit binding for each IP address and a database cooldown for each account (owner approved)** — anyone can press it; the binding counts for each Cloudflare location, so the cooldown is the exact limit, and neither needs a cookie or stores personal data — _rejected:_ a cookie or a CAPTCHA.
- **2026-12-26 — `stats-web` accepts two same-origin `POST` routes: the public refresh, and the opt-out after a confirmation page (owner approved)** — a link that a browser or a scanner opens by itself must change nothing — _rejected:_ redeeming the opt-out on `GET`, cookies for CSRF.
- **2026-12-26 — `RateLimitCoordinator` has no alarm or timer, and saves its counts after about 1 s and whenever the grants reach 10% of the smallest bucket (owner approved)** — an idle object is evicted and stops costing, and a cold start has at most that many unsaved grants to allow for — _rejected:_ an alarm each second, a checkpoint by time alone.
- **2026-12-26 — Contract `1.1.0` settles the Phase 1B methods, and `reconcileLinks` lists the links that ended (`endedLinkIds`)** — an opt-out happens on Gaming's side, and Core must tell it from a link that a restore lost before it deletes a link and its cards; the field is optional, so `1.0.0` callers ignore it — _rejected:_ a new error code on `updateLinkPreferences`, which `1.0.0` callers cannot read.
- **2026-12-26 — `gaming-ingest` takes its work from `account_sync`, and a queue message is only a hint** — a lost, repeated or late message then does no harm, frozen modes can drop messages, and no message needs a PUUID — _rejected:_ messages that carry the work, which a freeze or a dead letter queue would lose.
- **2026-12-26 — The opt-out journal has one R2 object for each opt-out, and the Cron replays the entries whose hash `suppression` lacks** — two opt-outs never write the same object, one that was cut off is finished within a minute, and a restored database needs no manual step — _rejected:_ one ordered file, which R2 cannot append to; a replay that the owner must remember to run.
- **2026-12-26 — The `state` of an opt-out is signed and not stored, and its PKCE verifier and `nonce` are derived from it** — the visitor has no session and the site sets no cookie; Riot's code works once, so a replay changes nothing — _rejected:_ a table of pending opt-outs, a cookie.

## Open questions

Items to verify empirically before Phase 1A/1B hosted cutover:

1. **Closed on 2026-12-25.** On preview branch `5cvdpl88im3b` and production branch `8turrfs1kds0`, the direct port `5432` and PgBouncer's `6432` both reach the custom database `mytuums_gaming`. It belongs to `gaming_migrator`, uses `C.UTF-8`, and `PUBLIC` cannot `CONNECT` to it. Core's preview login can `CONNECT` to `postgres` (`has_database_privilege`, which also counts a right held through `PUBLIC`). Nothing here revokes `CONNECT ON DATABASE postgres FROM PUBLIC`; before anyone does, read `pg_database.datacl` to see that Core's logins hold it themselves.
2. **Partially closed on 2026-12-26.** Verified live against `api.steampowered.com`: private profiles and private Game Details answer `200`, `x-eresult: 15`, `{"response":{}}` on both `GetOwnedGames` and `GetRecentlyPlayedGames`; public Game Details with private playtime answers `200`, `x-eresult: 1` (all-zero playtimes) to `GetOwnedGames` but `200`, `x-eresult: 15`, `{"response":{}}` to `GetRecentlyPlayedGames` (so a private light reading confirms with `GetOwnedGames` before hiding the library, and any non-`15` `x-eresult` on `{"response":{}}` is treated as `BAD_RESPONSE`); public accounts with zero games in two weeks answer `200`, `x-eresult: 1`, `{"response":{"total_count":0}}`; nonexistent SteamIDs answer `400`. Still to verify empirically: live Steam OpenID `signed` parameter list on first preview link, and Riot's live policy boilerplate on submission day.
3. **Closed on 2026-12-26.** Owner-provisioned Steam Web API key and dedicated Twitch/IGDB app (`IGDB - MyTuums Gaming`) are provisioned in preview & production Workers and verified live against Steam and IGDB (`70 -> 231`, `730 -> 242408`).
