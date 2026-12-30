# `apps/gaming-ingest`

The private Worker that reads the providers for linked accounts: names, regions, ranks and matches
from Riot, libraries and achievements from Steam, the games they are from IGDB, and ratings from Chess.com. It has
no address and no RPC service. Only its queues, its Cron and its Workflow start it. What happens
in a sync is in docs/architecture.md, for [Steam](../../docs/architecture.md#the-cron), for
[Riot](../../docs/architecture.md#reading-riot) and for
[Chess.com](../../docs/architecture.md#reading-chesscom).

| File                  | Owns                                                                           |
| --------------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`        | the entrypoints: queues, Cron, the `RiotBackfill` Workflow, the Durable Object |
| `src/messages.ts`     | what other Workers import: the queue message, the Workflow's input             |
| `src/ingest.ts`       | one batch of a queue, and one minute of Riot's Cron and of Chess.com's         |
| `src/chesscom.ts`     | one minute of Chess.com: the claim, the requests, and what is stored           |
| `src/steam-cron.ts`   | one minute of Steam's: syncs, IGDB matches, and the deletions we promise       |
| `src/achievements.ts` | which achievements of Steam are due, and their counts                          |
| `src/testing.ts`      | what the tests of `gaming-api` import                                          |
| `src/sync.ts`         | the claim and the end of a sync, and what each scope reads                     |
| `src/matches.ts`      | which matches are new, and reading them a few at a time                        |
| `src/store.ts`        | writing ranks and matches while the account is still linked                    |
| `src/backfill.ts`     | the steps of the Workflow                                                      |
| `src/run.ts`          | asking Riot within its limits, opening the database, reporting a failure       |
| `src/limiter.ts`      | the counting behind `RateLimitCoordinator`                                     |
| `src/coordinator.ts`  | `RateLimitCoordinator`: one Durable Object for each key and Riot host          |
| `src/config.ts`       | the Worker's variables and secrets, checked                                    |
| `tests/`              | the object in workerd, the sync over Postgres, and the built Worker over both  |

## Invariants

- **No PUUID and no name of anyone in a queue message, a Workflow's state or a log line.** Both
  carry `platform_account.id`, and each run reads the PUUID again. Those of the other players are
  compared in `storeMatch` and nowhere else.
- **`account_sync` is the truth, and a message only makes it happen sooner.** A message for a row
  that is not due is dropped. A due row without a message is queued by the Cron. So a lost, a
  repeated and a late message do no harm.
- **`lease_id` is `queued` while a row waits in a queue.** Any consumer may take such a row over.
  With any other lease, a sync is running.
- **Each write locks `platform_account` first**, and checks that the account is there and not
  paused. An unlink locks the same row before it calls `detachMatches`, so neither can leave a row
  of the other behind. Lock the accounts of a match in the order of their IDs.
- **The app login may not lock or change `match`.** Lock its `match_participant` rows. When there
  are none left, an unlink has just deleted the match.
- **Every call to Riot goes through `askRiot`**, and every answer is reported, errors too.
- **`RateLimitCoordinator` sets no alarm and no timer**, and awaits nothing, so an idle object is
  evicted. A checkpoint is also written when a method is called for the first time, when a limit
  changes and after a 429. A restart counts the calls that may not have been saved.
- **Background work never uses the last fifth of a limit.** It is for people who wait.
- **A Workflow's step checks the account and both modes again.** Match IDs and counts are all that
  a step returns.
- **`INGEST_MODE=paused` and `MAINTENANCE_MODE=writes-blocked` stop all reading of Riot and Chess.com.** Messages are
  taken off their queue, and their rows stay due. `writes-blocked` stops Steam's run too. `paused`
  leaves it the deletions.
- **All the Crons share one trigger: Riot's, Chess.com's, then Steam's.** The first only queues what is due,
  the second takes about a minute at most, and the third can take several. None throws, so none stops
  another, and the next minute is a run of its own.
- **Chess.com is asked one thing at a time, by one run at a time.** `claimChess` gives nothing while any row
  of the scope `chess` has a live lease. Never put it on a queue, and never call its client from elsewhere.
- **Any failure of Chess.com ends its run**, except an answer that cannot be read. Only the account that
  was asked about backs off, and the others lose their lease and stay due. A `429`, a `403`
  and the `Retry-After` of a `503` pause the whole lane (`lanePauseSeconds`): the failed row keeps a lease,
  `QUEUED_LEASE`, until it is over, even when its account was paused meanwhile.
- **A Chess.com name can pass to somebody else.** So the first sync pins `player_id`, and a name that then
  has another one counts as not found. That, a `404`, a `410` and a closed account all delete the
  ratings and the rest of the numbers. Why an account was closed is never stored and never logged: it can
  be an accusation of cheating.
- **Two runs may overlap**, also those of two versions during a deploy. Every step claims its rows with
  a lease or `skip locked`, or deletes what is expired.
- **Each claim names its scopes**: `RIOT_SYNC_SCOPES`, `STEAM_SYNC_SCOPES`, `ACHIEVEMENTS_SCOPE` or `CHESS_SCOPE`. Each
  list has an index of its own, so no queue costs another anything.
- **No connection stays open while Steam, IGDB or Chess.com is asked.** Claim, close, ask, then open another.
- **Take `game_external_id` rows in the text order of their IDs** (`byText`). Two writers could
  otherwise deadlock.
- **A `429`, a `5xx`, a timeout or no network ends Steam for that run of the Cron.** Only the accounts
  that were asked about back off. The others lose their lease and stay due, with their failures and
  `private_since` as they were. The first library is asked about alone, so that an outage costs one
  library its turn each minute, and not five. Up to 40 profiles share one call for their names, and
  back off together. Of its failures only a `429` ends Steam for the run: that part of Steam can be
  down alone.
- **A sync of Steam writes only what changed.** It compares Steam's answer with the stored rows
  while it holds the account's lock, so `synced_at` is when a row last changed.
- **Only a full reading removes a game**, a library is empty only when two of them in a
  row say so, and playtime that is suddenly all zero is hidden, not lost.
- **Nothing asks for achievements without `sync_achievements`.** `gaming-api` ends the lease when it is
  turned off, so that an answer on its way is dropped.
- **Only a private answer erases stored achievements**: `200`, `x-eresult: 15` and `{}`. After any other
  failure they stay, and the next question has half as many games. A single game that still fails is
  passed over, or it would hold up all the others.
- **A game without achievements has empty counts and an `achievements_checked_at`**, so nobody asks about
  it again before it is played.
- **`steam_sync_completed` of `achievements` says `private` when Steam answered so**, with a `count` of 0.
  `ok` comes with how many games were checked.
- **Riot counts for each key and host, and so does the object's name**: `lol:europe` and `tft:europe`, or
  `shared:europe` when both games have the same key. `startRun` compares the keys themselves. Two counts of
  one key would grant twice what it may do.
- **A call for a game is sent with the key of that game.** `askRiot` takes the game and gives the client,
  so that a key and its count cannot come apart.
- **Its secrets**: `DATABASE_URL`, `STEAM_WEB_API_KEY`, `IGDB_CLIENT_ID`, `IGDB_CLIENT_SECRET`, and `RIOT_LOL_API_KEY` with `RIOT_TFT_API_KEY`, or `RIOT_API_KEY` for a
  game that has none. No key of a sign-in or of the
  opt-out, and no bucket. Chess.com's public API needs no key.

## Commands

| Command                                                        | What it does                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @mytuums-gaming/gaming-ingest build`            | bundles the Worker into `.wrangler/dist` and prints its size     |
| `pnpm --filter @mytuums-gaming/gaming-ingest test:unit`        | the counting, and the object in workerd; needs a build           |
| `pnpm --filter @mytuums-gaming/gaming-ingest test:integration` | needs `pnpm db:test:setup` once, and a build of the current code |
