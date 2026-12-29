# `apps/gaming-api`

The private Worker: `GamingInternalService` for MyTuums, `StatsPublicService` for
`stats-web`, and a Cron that syncs Steam every minute. It links Riot accounts and reads what
[`gaming-ingest`](../gaming-ingest/CONTEXT.md) stored of them, and never holds the key of Riot's API. It has no public URL. What happens in
a call, in a link and in a run of the Cron is in
[docs/architecture.md](../../docs/architecture.md).

| File                      | Owns                                                                                     |
| ------------------------- | ---------------------------------------------------------------------------------------- |
| `src/index.ts`            | the two entrypoints and the Cron trigger                                                 |
| `src/rpc.ts`              | `runRpc`: who may call, valid input, maintenance, and what a failure becomes             |
| `src/internal-service.ts` | what each method does for MyTuums                                                        |
| `src/public-service.ts`   | what each method does for `stats-web`                                                    |
| `src/matches.ts`          | matches as cards: recent, one, and shared by two people                                  |
| `src/riot-profile.ts`     | whether a Riot profile is public, its path, and its ranks                                |
| `src/sync-state.ts`       | what `account_sync` says of an account, and asking for a sync sooner                     |
| `src/opt-out.ts`          | the sign-in of an opt-out, its journal, and what it deletes                              |
| `src/cursor.ts`           | the cursors of pages                                                                     |
| `src/achievements.ts`     | which achievements are due, their counts, and turning them on and off                    |
| `src/cron.ts`             | Steam syncs, IGDB matches, opt-outs that were cut off, and the deletions we promise      |
| `src/config.ts`           | the Worker's variables and secrets, checked                                              |
| `tests/`                  | the suites that need Postgres; the built Worker is tested in `e2e/three-workers.test.ts` |

## Invariants

- **Give `withGamingDb`, of `packages/db`, the RPC context.** It then opens no connection after the
  caller's deadline, and cuts off one still opening or a statement still running.
  The caller gets `UNAVAILABLE`. A write goes through `commitInTime`, which checks the deadline once
  more just before the commit.
- **No connection stays open while Steam, Riot or IGDB is asked, or R2 or a queue is written.** Claim, close, ask, then
  open another.
- **Lock `platform_account` before its `account_sync` rows, and take
  `game_external_id` rows in the text order of their IDs** (`byText`). Two writers
  could otherwise deadlock.
- **Steam's claim names `STEAM_SYNC_SCOPES`.** Its index holds only those, so Riot's queue and that of
  achievements cost it nothing.
- **A `429`, a `5xx`, a timeout or no network ends Steam for that run of the Cron.** Only the accounts
  that were asked about back off. The others lose their lease and stay due, with their failures and
  `private_since` as they were. The first library is asked about alone, so that an outage costs one
  library its turn each minute, and not five. Up to 40 profiles share one call for their names, and
  back off together. Of its failures only a `429` ends Steam for the run: that part of Steam can be
  down alone.
- **A sync writes only what changed.** It compares Steam's answer with the stored rows
  while it holds the account's lock, so `synced_at` is when a row last changed.
- **Only a full reading removes a game**, a library is empty only when two of them in a
  row say so, and playtime that is suddenly all zero is hidden, not lost.
- **`next_sync_at` is null while an account is paused or its sync is off.** Resuming
  sets it a day after the last success, or to now without one. After a reading that
  failed, was private or found nobody it is a day from now. Neither touches
  `private_since`.
- **Nothing asks for achievements without `sync_achievements`.** Turning it off erases the counts, also
  of a game that waits to be counted again, and ends the lease, so that an answer on its way is dropped.
  Without `syncAchievements`, `updateLinkPreferences` changes nothing of it.
- **Only a private answer erases stored achievements**: `200`, `x-eresult: 15` and `{}`. After any other
  failure they stay, and the next question has half as many games. A single game that still fails is
  passed over, or it would hold up all the others.
- **A game without achievements has empty counts and an `achievements_checked_at`**, so nobody asks about
  it again before it is played.
- **`getGameData` answers for the links it is given, up to 200 since contract `1.4.0`, and cannot know
  who asks.** MyTuums sends the person's own, or those of others, once it alone has decided that this
  person may see them. Of several Steam apps of one IGDB game, the most played gives both the playtime
  and the achievements. `RIOT_GAMES` ties IGDB's `115` to `lol` and `120176` to `tft`.
  An account that is paused, private or not read yet is left out: no item never means "unranked".
- **`steam_sync_completed` of `achievements` says `private` when Steam answered so**, with a `count` of 0.
  `ok` comes with how many games were checked.
- **`recent` sorts and compares on `lastPlayedOrNever`**, the expression in
  `game_ownership_recent_idx`. With any other, Postgres reads and sorts the whole
  library for each page.
- **`getSteamLibrary` with an `appId` answers that game alone, or no game, since contract `1.5.0`.** The query
  passes the ID as a subquery. As a plain value, Postgres expects many rows for a popular game, and
  walks the whole library instead of reading one row by the primary key.
- **Contract `1.6.0` knows `chesscom`, and nothing here links it yet.** `beginLink` answers
  `PROVIDER_DISABLED` and `linkAccount` answers `PROOF_INVALID`. The database refuses the provider too.

- **One gate decides what the public sees:** `publicProfileOf`. Every method of `StatsPublicService`
  goes through it, and what it hides answers the same as what does not exist.
- **A card is one's own side.** Nobody else's champion, result or number leaves `src/matches.ts`,
  except in `getSharedMatches`, to MyTuums and for two linked players. A link ID never goes to
  `stats-web`.
- **Every read of matches filters on 13 months.** What the Cron has not deleted yet must not be
  shown.
- **An unlink or an opt-out calls `detachMatches` before it deletes the account**, with the
  account's row locked. The app login cannot lock or change a row of `match`.
- **An opt-out writes its journal before the database.** Once the journal has it, the Cron finishes
  what was cut off, also on a restored database. An entry holds an HMAC and never a PUUID.
- **Only `linkRiotAccount` ends an opt-out**, in the transaction of the link and after Riot confirmed
  who signs in. It and an opt-out take the lock of the account's HMAC, so one of them comes first.
- **A message to `INTERACTIVE_QUEUE` leaves after the commit**, and only says what `account_sync`
  says already. The row gets the lease `QUEUED_LEASE`, which shows as queued. If the message is
  lost, gaming-ingest's Cron sends another 15 minutes later.
- **Import from `packages/providers` by name, and never its LoL or TFT clients.** Only
  `gaming-ingest` needs them, and they would not fit in this bundle.

## Commands

| Command                                                     | What it does                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @mytuums-gaming/gaming-api build`            | bundles the Worker into `.wrangler/dist` and prints its size     |
| `pnpm --filter @mytuums-gaming/gaming-api test:unit`        | what needs no database                                           |
| `pnpm --filter @mytuums-gaming/gaming-api test:integration` | needs `pnpm db:test:setup` once, and a build of the current code |

To run it locally, see the [README](../../README.md).
