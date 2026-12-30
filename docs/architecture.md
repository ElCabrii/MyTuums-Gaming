# Architecture

How the parts fit together, and what happens when they run. [TRD.md](../TRD.md) holds the
design and its reasons. [CONTEXT.md](../CONTEXT.md) says where a change goes.

## Workspaces

**Source of truth:** `pnpm-workspace.yaml`, each `package.json`, `eslint.config.ts`

```text
apps/stats-web          → contract, observability
apps/gaming-api         → contract, observability, providers, db, gaming-ingest (its messages only)
apps/gaming-ingest      → observability, providers, db
packages/db, providers  → observability (the seed script of db: providers too)
packages/contract       → no other package
e2e                     → the three built Workers, contract, providers, db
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
  Replay[Cron, every minute] --> Api
  Api --> Pool[PgBouncer] --> PG[(Postgres 18)]
  Minute[Cron, every minute] --> Ingest[gaming-ingest]
  Ingest <--> Queues[Two queues]
  Ingest --> Limits[RateLimitCoordinator]
  Ingest --> Backfill[RiotBackfill Workflow]
  Ingest --> Pool
  Ingest --> Riot
  Ingest --> Steam
  Ingest --> IGDB
  Ingest -- one request at a time --> Chess[Chess.com]
  Api -- a sync is due --> Queues
  Api -- opt-outs --> Journal[(R2)]
  Api -- sign-in --> Riot
  Api -- sign-in --> Steam
  Api -- sign-in --> Chess
```

- **`gaming-api` has no address.** Only a Service Binding reaches it, and the props of that
  binding say who calls and from which environment.
- **`gaming-ingest` has no address and no RPC service.** Its queues, its Cron and its Workflow
  start it. `gaming-api` sends to its interactive queue when someone links or refreshes.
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
know, so neither database alone tells which person owns which gaming account.

| MyTuums keeps                                     | Gaming keeps                                      |
| ------------------------------------------------- | ------------------------------------------------- |
| who the person is, and who may see their games    | the ID and the name of the gaming account         |
| the `linkId`, and what the person chose to share  | the library, and when it is read again            |
| whether the account is banned or is being deleted | only the result: `paused`, for that same `linkId` |

## Linking an account

**Source of truth:** `apps/gaming-api/src/internal-service.ts`

For Steam:

1. `beginLink` returns Steam's sign-in address, and MyTuums sends the person there.
2. Steam sends them back to MyTuums, which passes Steam's signed answer and a new `linkId`
   to `linkAccount`.
3. Gaming checks that answer ([nine checks](security.md#steam-sign-in)) and asks Steam for
   the account's name.
4. One transaction stores the account and queues its first sync. It verifies the
   caller's deadline right before it commits.
5. The next run of the Cron of `gaming-ingest` reads the library.

Linking and unlinking the same `linkId` wait for each other. An unlink leaves its ID in
`ended_link` for 90 days, so a link that arrives late is refused. An account that
someone else has linked answers `ALREADY_LINKED`: it is never moved.

Riot differs in three ways. Its proof is a code, which Gaming
[exchanges itself](security.md#riot-sign-in). The first sync is a message to `gaming-ingest`, sent
after the commit. And the link ends an earlier [opt-out](#opting-out) of that account. A Riot
profile starts hidden, until its owner asks for a public one.

Chess.com's proof is a code too, which Gaming [exchanges itself](security.md#chesscom-sign-in). Its first
sync waits for the Cron, as Steam's does. Whoever signs in again to an account that they already hold keeps
that link, and Gaming takes over the username of now: Chess.com's public API finds a player by name alone,
so after a new name this is the only way to go on. The account then starts afresh, and its next sync pins
the player anew. `CHESSCOM_LINKING_STATUS` keeps this sign-in closed.

An unlink deletes the player's side of each match, and each match that no linked player is
left in.

## Opting out

**Source of truth:** `apps/gaming-api/src/opt-out.ts`

Anyone can remove their Riot account from the public site, without an account on MyTuums.

1. `beginOptOut` returns Riot's sign-in address. Nothing is stored: the `state` is
   [signed](security.md#opting-out), and lasts 30 minutes.
2. `completeOptOut` exchanges Riot's code, and so learns whose account it is.
3. It writes the opt-out to the journal in R2. From here on it will happen.
4. One transaction stores the hash of the account in `suppression`. If the account is linked, it
   also ends the link, deletes the account and its matches, and raises `privacy_epoch`, which
   empties the cache of `stats-web`.
5. The answer is `done`, whether the account was known or not. MyTuums learns which link ended from
   `reconcileLinks`, once a day, and deletes it with the match cards posted from it.

Each minute, the Cron of `gaming-api` compares the journal with `suppression` and carries out what is missing: an
opt-out that was cut off after step 3, or all of those that a restored database has forgotten. An
account that was linked again since is left alone.

## A Riot profile

**Source of truth:** `apps/gaming-api/src/public-service.ts`,
`apps/gaming-api/src/riot-profile.ts`

`resolveProfile` finds a profile by its game, region and Riot ID, in any spelling, and names the one
right address. When two accounts have the same name, because one gave it up, the public one that was
linked or read last has it. The other methods ask by account, and check again that it is public.

A refresh, by its owner or by a visitor, makes the account and its games due at once, and then
nobody can ask again for 15 minutes.

## A page of the public site

**Source of truth:** `apps/stats-web/src/handler.ts`, `apps/stats-web/src/app.tsx`,
`apps/stats-web/src/profiles.tsx`

1. The address must be `STATS_ORIGIN`. Any other gets a 404.
2. Preview verifies [Access](security.md#access-on-preview).
3. Only `GET` and `HEAD` pass, and a `POST` to the two addresses that have a form.
4. The route answers. The path alone picks the language: `/fr` is French, the rest English.
5. The security headers are added, and one line is logged.

The page of a real player, or of one of their matches, goes on:

1. `resolveProfile` says whether it is public now. If not, the answer is the 404 of every other
   address, whatever is cached. Another spelling is redirected to the right one.
2. The cache is read, with a key that changes at each sync, each opt-out and each deploy.
3. On a miss, `gaming-api` checks again that the profile is public and sends the page's data.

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

**Source of truth:** `apps/gaming-ingest/src/steam-cron.ts`, `apps/gaming-api/src/cron.ts`

Each private Worker has one. That of `gaming-api` only finishes [opt-outs](#opting-out), up to ten a
minute, because the journal and its key are there. That of `gaming-ingest` first queues what is due of
[Riot](#reading-riot), then reads [Chess.com](#reading-chesscom), and then runs five steps for the rest. One
that fails does not stop the next.

1. **Steam.** It leases up to 40 due syncs for five minutes, then asks Steam for five
   libraries at a time and stores what changed. An account is read once a day. The full list
   of games is read once a week, and what was played lately on the other days. A library that
   turns private is read again after 15 minutes, then after twice as long each time, up to a
   day: when Steam is in trouble, it can answer the same for a public one. A manual refresh
   does not count as one of those times. The first library is asked about alone: when Steam is down
   or limits our key, the run asks it nothing more, and the accounts that were left stay due.
2. **Achievements.** For up to ten accounts whose owner turned them on, it asks Steam how many
   achievements up to 100 games have and how many are unlocked, the last played first. A game is
   counted after it is played, and once a month. After a failure, the next question has half as many
   games.
3. **IGDB.** It matches up to 500 Steam apps, 250 in one request. An app that IGDB does not
   know is asked about again after 30 days.
4. **Deletions.** Ended links go after 90 days, used sign-in nonces after one, and
   libraries once they have been private for seven days.
5. **Old matches.** Matches and rank points go after 13 months.

The last two, and the opt-outs, also run while the providers are paused.

Two runs may overlap: a slow one and the next, or those of two versions during a deploy. Rows are
leased or locked before anything is asked, so no account is read twice.

No database connection stays open while Steam or IGDB is asked.

## Reading Riot

**Source of truth:** `apps/gaming-ingest/src/sync.ts`, `apps/gaming-ingest/src/limiter.ts`

An account has one row in `account_sync` for itself, and one for each game it plays.

1. **Something is due.** A message says so on the `interactive` queue when a person waits. Each
   minute, the Cron sends up to 100 due rows to the `background` queue and marks them as queued
   for 15 minutes.
2. **The account, once a day.** Riot gives its name, and where it plays each game. A game that was
   not known gets its row, and its first message on the same queue. When the key of one game fails, the
   name and the other game are stored all the same, and the account is tried again later.
3. **A game, twice a day.** The ranks replace the current ones and become the point of the day.
   Then the matches since the last reading are listed, with a day more, because a match is listed
   only once it has ended. Up to 20 new ones are read, five at a time.
4. **The rest, in a backfill.** When more are left, as after a first sync, the `RiotBackfill`
   Workflow reads them ten to a step, up to 100 in all. Until it has ended, the next sync looks for
   them again.

A match is stored once, with one row for each linked player, and nothing of anyone else. Riot's client
orders the players by PUUID, so a player always has the same number. When a player of a stored match
links later, their own sync reads it again and adds their row.

**Riot's limits are counted in one place.** Before each call, `RateLimitCoordinator` says whether
it fits, for the whole key and for the method, on that host. Each key has its own count on each host,
because Riot counts so: `lol:europe` and `tft:europe`, or `shared:europe` when both games have the same key. After it, the coordinator learns what
the answer said of the limits. A run waits up to a minute for its turn, and then goes back to its
queue. A backfill sleeps instead.

No database connection stays open while Riot is asked.

## Reading Chess.com

**Source of truth:** `apps/gaming-ingest/src/chesscom.ts`, `packages/providers/src/chesscom-pubapi.ts`

Chess.com's public API needs no key, and allows no parallel requests. So there is no queue: one run of the
Cron at a time reads it, one request after the other.

1. **The claim.** A run takes a named lock, and stops when any Chess.com row has a live lease: another run is
   still reading. Else it leases up to 40 due rows for three minutes.
2. **Two requests for each account**, its profile and its statistics, each with the `ETag` of the last answer. A
   `304` keeps what is stored. A run begins no account after 40 seconds.
3. **What is stored** is the latest reading: title, league, ratings, results and two puzzle scores. There is no
   history, so nothing expires. The next sync is a day later.
4. **A failure ends the run.** The account backs off, five minutes and then twice as long each time, up to a
   day. The rows that were not reached stay due. After a `429` or a `403` nobody
   asks Chess.com anything for five minutes. If a `429` or a `503` says for how long in `Retry-After`, it is
   that long, up to an hour.

A player is gone when the name is not found, when the account is closed, or when the name now belongs to
another `player_id` than at the first sync. Then the numbers are deleted, the account says `not_found`, and
the link stays until its owner unlinks it or signs in again. The reason is never kept.
