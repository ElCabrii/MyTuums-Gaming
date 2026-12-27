# `apps/gaming-ingest`

The private Worker that reads Riot: names, regions, ranks and matches of linked accounts. It has
no address and no RPC service. Only its queues, its Cron and its Workflow start it. What happens
in a sync is in [docs/architecture.md](../../docs/architecture.md#reading-riot).

| File                 | Owns                                                                           |
| -------------------- | ------------------------------------------------------------------------------ |
| `src/index.ts`       | the entrypoints: queues, Cron, the `RiotBackfill` Workflow, the Durable Object |
| `src/messages.ts`    | what other Workers import: the queue message, the Workflow's input             |
| `src/ingest.ts`      | one batch of a queue, and one minute of the Cron                               |
| `src/sync.ts`        | the claim and the end of a sync, and what each scope reads                     |
| `src/matches.ts`     | which matches are new, and reading them a few at a time                        |
| `src/store.ts`       | writing ranks and matches while the account is still linked                    |
| `src/backfill.ts`    | the steps of the Workflow                                                      |
| `src/run.ts`         | asking Riot within its limits, opening the database, reporting a failure       |
| `src/limiter.ts`     | the counting behind `RateLimitCoordinator`                                     |
| `src/coordinator.ts` | `RateLimitCoordinator`: one Durable Object for each key and Riot host          |
| `src/config.ts`      | the Worker's variables and secrets, checked                                    |
| `tests/`             | the object in workerd, the sync over Postgres, and the built Worker over both  |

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
- **`INGEST_MODE=paused` and `MAINTENANCE_MODE=writes-blocked` stop everything here.** Messages are
  taken off their queue, and their rows stay due.
- **Steam's rows are never read.** The claim names `RIOT_SYNC_SCOPES`, whose index has no others.
- **Riot counts for each key and host, and so does the object's name**: `lol:europe` and `tft:europe`, or
  `shared:europe` when both games have the same key. `startRun` compares the keys themselves. Two counts of
  one key would grant twice what it may do.
- **A call for a game is sent with the key of that game.** `askRiot` takes the game and gives the client,
  so that a key and its count cannot come apart.
- **Its secrets**: `DATABASE_URL`, and `RIOT_LOL_API_KEY` with `RIOT_TFT_API_KEY`, or `RIOT_API_KEY` for a
  game that has none. No key of Steam, of Riot's sign-in or of the
  opt-out, and no bucket.

## Commands

| Command                                                        | What it does                                                     |
| -------------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @mytuums-gaming/gaming-ingest build`            | bundles the Worker into `.wrangler/dist` and prints its size     |
| `pnpm --filter @mytuums-gaming/gaming-ingest test:unit`        | the counting, and the object in workerd; needs a build           |
| `pnpm --filter @mytuums-gaming/gaming-ingest test:integration` | needs `pnpm db:test:setup` once, and a build of the current code |
