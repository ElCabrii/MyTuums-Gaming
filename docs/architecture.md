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
  Ingest --> FACEIT
  Ingest --> Steam
  Ingest --> IGDB
  Api -- a sync is due --> Queues
  Api -- opt-outs --> Journal[(R2)]
  Api -- sign-in --> Riot
  Api -- sign-in --> FACEIT
  Api -- sign-in --> Steam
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

FACEIT is like Riot, with [a code of its own](security.md#faceit-sign-in), but sends no message: the Cron
finds the new account within a minute. Somebody who links again an account that they already hold gets
its present nickname and a new sync.

An unlink deletes the player's side of each match, and each match that no linked player is
left in. A CS2 map or a Dota 2 match is stored once for each linked player, so theirs go and no one else's changes.

## Opting out

**Source of truth:** `apps/gaming-api/src/opt-out.ts`

Anyone can remove their Riot or FACEIT account from the public site, without an account on MyTuums.

1. `beginOptOut` returns the sign-in address of Riot or FACEIT. Nothing is stored: the `state` is
   [signed](security.md#opting-out), and lasts 30 minutes.
2. `completeOptOut` exchanges the code, and so learns whose account it is.
3. It writes the opt-out to the journal in R2. From here on it will happen.
4. One transaction stores the hash of the account in `suppression`. If the account is linked, it
   also ends the link, deletes the account and its matches, and raises `privacy_epoch`, which
   empties the cache of `stats-web`.
5. The answer is `done`, whether the account was known or not. MyTuums learns which link ended from
   `reconcileLinks`, once a day, and deletes it with the match cards posted from it.

Each minute, the Cron of `gaming-api` compares the journal with `suppression` and carries out what is missing: an
opt-out that was cut off after step 3, or all of those that a restored database has forgotten. An
account that was linked again since is left alone. Each provider has its own part of the journal, and both
are read even while a sign-in is closed.

## A Riot profile

**Source of truth:** `apps/gaming-api/src/public-service.ts`,
`apps/gaming-api/src/riot-profile.ts`

`resolveProfile` finds a profile by its game, region and Riot ID, in any spelling, and names the one
right address. When two accounts have the same name, because one gave it up, the public one that was
linked or read last has it. The other methods ask by account, and check again that it is public.

A refresh, by its owner or by a visitor, makes the account and its games due at once, and then
nobody can ask again for 15 minutes.

## A CS2 profile

**Source of truth:** `apps/gaming-api/src/cs2-public.ts`, `apps/gaming-api/src/cs2.ts`

It works like a Riot profile, with methods of its own. `resolveCs2Profile` finds it by the FACEIT nickname, in its
exact case. A nickname can pass from one player to another, so two accounts may have the same one until both are read
again. Only the one that was linked or read last counts: when it is not public, the address is a 404,
also if the other one is public.

`stats-web` shows it at `/cs2/<nickname>`, once `FACEIT_LINKING_STATUS` is `live`. Another case is a 404 and not
a redirect.

## A page of the public site

**Source of truth:** `apps/stats-web/src/handler.ts`, `apps/stats-web/src/app.tsx`,
`apps/stats-web/src/profiles.tsx`

1. The address must be `STATS_ORIGIN`. Any other gets a 404.
2. Preview verifies [Access](security.md#access-on-preview).
3. Only `GET` and `HEAD` pass, and a `POST` to an address that has a form: a profile and the return addresses of the opt-out.
4. The route answers. The path alone picks the language: `/fr` is French, the rest English.
5. The security headers are added, and one line is logged.

The page of a real player, or of one of their matches, goes on:

1. `resolveProfile`, or `resolveCs2Profile`, says whether it is public now. If not, the answer is the 404 of every other
   address, whatever is cached. Another spelling of a Riot ID is redirected to the right one.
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
[Riot](#reading-riot). Then it [reads FACEIT](#reading-faceit) and [Dota 2](#reading-dota-2), and beside them runs five steps. One that fails does not stop the next.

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
5. **Old matches.** Matches, CS2 maps, Dota 2 matches, and points of the rank and Elo charts go after 13 months.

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

## Reading FACEIT

**Source of truth:** `apps/gaming-ingest/src/faceit.ts`, `apps/gaming-ingest/src/lane.ts`,
`packages/providers/src/faceit-api.ts`

An account has one row in `account_sync`, and is read once a day. There is no queue and no
coordinator: one run of the Cron at a time asks one question after the other, which stays far below
what FACEIT allows.

1. **The claim.** A run takes an advisory lock, and leaves when another one still holds a lease. It leases
   up to 40 due accounts for three minutes. An account that a person has just linked or refreshed comes first.
2. **The account.** FACEIT gives the nickname, level, Elo and region, then the lifetime numbers.
3. **The maps** since the last one we hold, with a day more, or the last 13 months for a first sync. They come
   100 at a time, and three times at most. Each is the player's own line, and nothing of anyone else is read.
4. **The transaction.** It stores the numbers, the Elo of the day and the new maps. It drops them all when
   the account was unlinked, paused or linked again in the meantime.

A run begins no account after 40 seconds, and gives back the leases of the rest. When FACEIT is down, the run ends.
When it answers that we ask too much, or refuses our key, every run waits: for as long as FACEIT says, or five
minutes, and an hour at most. That pause is a lease on one row, which the claim respects.

When FACEIT says that it does not know an account, nothing is deleted yet: it is asked again a day later. When it says
so twice in a row, the numbers and maps are deleted, and the link stays for its owner to end. A refresh does not count as the second
time. A `404` that is not JSON comes from a gateway, and counts as a failure like any other.

No database connection stays open while FACEIT is asked.

## Reading Dota 2

**Source of truth:** `apps/gaming-ingest/src/dota2.ts`, `apps/gaming-ingest/src/lane.ts`,
`packages/providers/src/dota2-api.ts`

Linking Steam reads no match. Somebody turns Dota 2 on for a linked Steam account, a consent of its own, and only then does
the account get a row of scope `dota2` in `account_sync`. It is read once a day, in a lane like FACEIT's, with the same claim,
lease and pause.

1. **The list.** Valve gives the last matches, 100 at a time and five times at most. Ranked and unranked ones stay. Events, bots, practice
   and new players' lobbies are dropped, and so is what is older than 13 months or not newer than the last one that was read.
2. **The matches**, from the oldest to the newest: the newest 50 at most, 20 for each account in a run. Valve's call for one
   match is broken, so it is asked for by its sequence number. That number means "start at": when the match is not there,
   Valve gives the next one, of strangers. So its ID is checked, and the player's line is found by their account number. The other lines are
   dropped at once.
3. **The names of the heroes**, once for a run, before its first match. The name is stored with the match, for good. So without
   the list the run ends: no account is marked or put off, and the next run asks again. A single hero that cannot be read is
   left out, and a match with it says `Hero` and the number.
4. **The transaction.** It stores the matches, and how far the reading got. It drops them all when Dota 2 was turned off, or the
   account paused or unlinked, in the meantime. When matches are left, the account is due again at once, behind those that
   wait.

A match that Valve lists and does not give is asked for again by each run until an hour after its start, and the newer ones
wait behind it. After that it is passed over for good, as is one that lasted 0 seconds or in which the player has no line. A
line of the player that cannot be read fails the account, loudly: Valve has then changed its answer.

A run makes 30 calls at most, one a second, because Steam counts them with those for the libraries. When Valve refuses
or is down, what was read is stored first. A `429`, a `503` or a refused key then pauses the lane, as for FACEIT.

When the player hides their matches in Dota 2, Valve says so, and ours are deleted at that reading. The next ones ask
again.

No database connection stays open while Valve is asked.
