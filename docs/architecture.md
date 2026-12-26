# Architecture

How the parts fit together, and what happens when they run. [TRD.md](../TRD.md) holds the
design and its reasons. [CONTEXT.md](../CONTEXT.md) says where a change goes.

## Workspaces

**Source of truth:** `pnpm-workspace.yaml`, each `package.json`, `eslint.config.ts`

```text
apps/stats-web          → contract, observability
apps/gaming-api         → contract, observability, providers, db
apps/gaming-ingest      → observability, providers, db
packages/db, providers  → observability
packages/contract       → no other package
e2e                     → both built Workers, contract, providers, db
```

Packages export TypeScript source, and wrangler bundles it into each Worker. ESLint keeps
`db` and `providers` out of `stats-web`, and the test helpers out of every Worker.

## Topology

**Source of truth:** `apps/stats-web/wrangler.production.jsonc`,
`apps/gaming-api/wrangler.production.jsonc`, and the preview file next to each

```mermaid
flowchart LR
  Visitor --> Files[Static files at the edge]
  Visitor --> Stats[stats-web]
  Stats -- StatsPublicService --> Api[gaming-api]
  Core[MyTuums app and jobs] -- GamingInternalService --> Api
  Cron[Cron, every minute] --> Api
  Api --> Pool[PgBouncer] --> PG[(Postgres 18)]
  Minute[Cron, every minute] --> Ingest[gaming-ingest]
  Ingest <--> Queues[Two queues]
  Ingest --> Limits[RateLimitCoordinator]
  Ingest --> Backfill[RiotBackfill Workflow]
  Ingest --> Pool
  Ingest --> Riot
  Api --> Steam
  Api --> IGDB
```

- **`gaming-api` has no address.** Only a Service Binding reaches it, and the props of that
  binding say who calls and from which environment.
- **`gaming-ingest` has no address and no RPC service.** Its queues, its Cron and its Workflow
  start it. Nothing sends to its interactive queue from outside yet.
- **Placement sits on the caller.** Cloudflare runs a called Worker next to its caller and
  ignores `placement` on it. So `stats-web` carries `aws:eu-central-1`, next to the database
  in Frankfurt, and so does the MyTuums app.
- **In production, files skip the Worker.** `run_worker_first: false` serves them from the
  nearest data center, with the headers of `apps/stats-web/public/_headers`. Preview sets it
  to `true`, because there the Worker checks Access.

## The one shared ID

**Source of truth:** `packages/contract/src/gaming-internal.ts`,
`packages/db/src/schema/gaming.ts`

MyTuums makes a random `linkId` for each linked account. It is the only ID that both sides
know, so neither database alone tells which person owns which Steam account.

| MyTuums keeps                                     | Gaming keeps                                      |
| ------------------------------------------------- | ------------------------------------------------- |
| who the person is, and who may see their games    | the ID and the name of the Steam account          |
| the `linkId`, and what the person chose to share  | the library, and when it is read again            |
| whether the account is banned or is being deleted | only the result: `paused`, for that same `linkId` |

## Linking an account

**Source of truth:** `apps/gaming-api/src/internal-service.ts`

1. `beginLink` returns Steam's sign-in address, and MyTuums sends the person there.
2. Steam sends them back to MyTuums, which passes Steam's signed answer and a new `linkId`
   to `linkAccount`.
3. Gaming checks that answer ([nine checks](security.md#steam-sign-in)) and asks Steam for
   the account's name.
4. One transaction stores the account and queues its first sync. It verifies the
   caller's deadline right before it commits.
5. The next run of the Cron reads the library.

Linking and unlinking the same `linkId` wait for each other. An unlink leaves its ID in
`ended_link` for seven days, so a link that arrives late is refused. A Steam account that
someone else has linked answers `ALREADY_LINKED`: it is never moved.

## A page of the public site

**Source of truth:** `apps/stats-web/src/handler.ts`, `apps/stats-web/src/app.tsx`

1. The address must be `STATS_ORIGIN`. Any other gets a 404.
2. Preview verifies [Access](security.md#access-on-preview).
3. Only `GET` and `HEAD` pass.
4. The route answers. The path alone picks the language: `/fr` is French, the rest English.
5. The security headers are added, and one line is logged.

`/live` answers from the Worker alone and names its version. `/health` goes through
`gaming-api` to Postgres. A success is remembered for five seconds, a failure never.

## A call to gaming-api

**Source of truth:** `apps/gaming-api/src/rpc.ts`, `packages/db/src/gaming-db.ts`

1. The binding must name this environment, or the answer is `UNAVAILABLE`.
2. The caller must be allowed to use the method, and the input must parse, or the answer is
   `INVALID_ARGUMENT`.
3. A write is refused with `MAINTENANCE` while writes are blocked. So is `beginLink`, or people
   would sign in at Steam for a link that is then refused.
4. The method runs until the caller's `deadline`. After it no connection opens, a running
   statement is cut off, and the answer is `UNAVAILABLE`.

An expected failure is a returned code. A throw means that the infrastructure failed: the
cause is in Gaming's logs, and never in the error that the caller sees.

## The Cron

**Source of truth:** `apps/gaming-api/src/cron.ts`

Each minute runs three steps. One that fails does not stop the next.

1. **Steam.** It leases up to 40 due syncs for five minutes, then asks Steam for five
   libraries at a time and stores what changed. An account is read once a day. The full list
   of games is read once a week, and what was played lately on the other days. A library that
   turns private is read again after 15 minutes, then after twice as long each time, up to a
   day: when Steam is in trouble, it can answer the same for a public one. A manual refresh
   does not count as one of those times.
2. **IGDB.** It matches up to 500 Steam apps, 250 in one request. An app that IGDB does not
   know is asked about again after 30 days.
3. **Deletions.** Ended links go after seven days, used sign-in nonces after one, and
   libraries once they have been private for seven days.

No database connection stays open while Steam or IGDB is asked.

## Reading Riot

**Source of truth:** `apps/gaming-ingest/src/sync.ts`, `apps/gaming-ingest/src/limiter.ts`

An account has one row in `account_sync` for itself, and one for each game it plays.

1. **Something is due.** A message says so on the `interactive` queue when a person waits. Each
   minute, the Cron sends up to 100 due rows to the `background` queue and marks them as queued
   for 15 minutes.
2. **The account, once a day.** Riot gives its name, and where it plays each game. A game that was
   not known gets its row, and its first message on the same queue.
3. **A game, twice a day.** The ranks replace the current ones and become the point of the day.
   Then the matches since the last reading are listed, with a day more, because a match is listed
   only once it has ended. Up to 20 new ones are read, five at a time.
4. **The rest, in a backfill.** When more are left, as after a first sync, the `RiotBackfill`
   Workflow reads them ten to a step, up to 100 in all. Until it has ended, the next sync looks for
   them again.

A match is stored once, with one row for each player. Riot's client orders the players by PUUID,
so a player always has the same number. Whoever is linked gets their account on their row, and
everyone else stays a number. When one of them links later, their own sync reads the match again
and finds the row that waited.

**Riot's limits are counted in one place.** Before each call, `RateLimitCoordinator` says whether
it fits, for the whole key and for the method, on that host. After it, the coordinator learns what
the answer said of the limits. A run waits up to a minute for its turn, and then goes back to its
queue. A backfill sleeps instead.

No database connection stays open while Riot is asked.
