# `apps/gaming-api`

The private Worker: `GamingInternalService` for MyTuums, `StatsPublicService` for
`stats-web`, and a Cron that finishes opt-outs. It links Steam, Riot and Chess.com accounts and reads what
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
| `src/chess-profile.ts`    | the numbers of a Chess.com account                                                       |
| `src/sync-state.ts`       | what `account_sync` says of an account, and asking for a sync sooner                     |
| `src/opt-out.ts`          | the sign-in of an opt-out, its journal, and what it deletes                              |
| `src/cursor.ts`           | the cursors of pages                                                                     |
| `src/achievements.ts`     | turning achievements on and off                                                          |
| `src/cron.ts`             | one minute of the Cron: the opt-outs that were cut off                                   |
| `src/config.ts`           | the Worker's variables and secrets, checked                                              |
| `tests/`                  | the suites that need Postgres; the built Worker is tested in `e2e/three-workers.test.ts` |

## Invariants

- **Give `withGamingDb`, of `packages/db`, the RPC context.** It then opens no connection after the
  caller's deadline, and cuts off one still opening or a statement still running.
  The caller gets `UNAVAILABLE`. A write goes through `commitInTime`, which checks the deadline once
  more just before the commit.
- **No connection stays open while Steam, Riot, Chess.com or IGDB is asked, or R2 or a queue is written.** Claim, close, ask, then
  open another.
- **Lock `platform_account` before its `account_sync` rows**, as `gaming-ingest` does. Two writers
  could otherwise deadlock.
- **Steam is only asked while someone links**: the check of the sign-in, and the account's name.
  `gaming-ingest` reads the libraries and asks IGDB. Its tests over Postgres are here, in
  `tests/service.int.test.ts`, because they link, refresh and read over RPC. They import
  `gaming-ingest/testing`, which ESLint keeps out of `src`.
- **`findDecided` comes before the proof, and answers for one provider.** A retry of a link gets the
  answer of the first try. A link ID that an account of another provider holds is `PROOF_INVALID`.
- **`next_sync_at` is null while an account is paused or its sync is off.** Resuming
  sets it a day after the last success, or to now without one. After a reading that
  failed, was private or found nobody it is a day from now. Neither touches
  `private_since`.
- **Turning achievements off** (`sync_achievements`) erases the counts, also
  of a game that waits to be counted again, and ends the lease, so that an answer on its way is dropped.
  Without `syncAchievements`, `updateLinkPreferences` changes nothing of it.
- **`getGameData` answers for the links it is given, up to 200 since contract `1.4.0`, and cannot know
  who asks.** MyTuums sends the person's own, or those of others, once it alone has decided that this
  person may see them. Of several Steam apps of one IGDB game, the most played gives both the playtime
  and the achievements. `RIOT_GAMES` ties IGDB's `115` to `lol` and `120176` to `tft`.
  An account that is paused, private or not read yet is left out: no item never means "unranked".
- **`recent` sorts and compares on `lastPlayedOrNever`**, the expression in
  `game_ownership_recent_idx`. With any other, Postgres reads and sorts the whole
  library for each page.
- **`getSteamLibrary` with an `appId` answers that game alone, or no game, since contract `1.5.0`.** The query
  passes the ID as a subquery. As a plain value, Postgres expects many rows for a popular game, and
  walks the whole library instead of reading one row by the primary key.
- **Chess.com's sign-in is closed unless `CHESSCOM_LINKING_STATUS` is `live`.** Until then `beginLink`
  answers `PROVIDER_DISABLED`, and `linkAccount` answers `PROOF_INVALID` without asking anyone.
  `beginLink` also refuses any provider that it does not know, or it would send people to Steam.
- **Only a new sign-in follows a new Chess.com username** (`onRelink` in `storeLink`), because the public API
  finds players by name alone. It starts the account afresh, without the pinned
  `player_id`, but keeps the lease of a sync that runs, or a second one could ask Chess.com next to it. The
  raised `rev` makes that sync drop its answer.
- **A Chess.com account has no public page.** `publicProfile` is stored for it, and nothing reads it:
  `public-service.ts` finds accounts of Riot only.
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
