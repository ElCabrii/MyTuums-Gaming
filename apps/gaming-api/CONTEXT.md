# `apps/gaming-api`

The private Worker: `GamingInternalService` for MyTuums, `StatsPublicService` for
`stats-web`, and a Cron that finishes opt-outs. It links Steam, Riot and FACEIT accounts and reads what
[`gaming-ingest`](../gaming-ingest/CONTEXT.md) stored of them, and never holds the key of Riot's or FACEIT's API. It has no public URL. What happens in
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
| `src/cs2.ts`              | CS2 on FACEIT: the gate of its pages, its numbers, cards, lists and shared matches       |
| `src/cs2-public.ts`       | the four CS2 methods of `stats-web`                                                      |
| `src/sync-state.ts`       | what `account_sync` says of an account, and asking for a sync sooner                     |
| `src/opt-out.ts`          | the state of an opt-out, its journal, and what it deletes, for Riot and FACEIT           |
| `src/cursor.ts`           | the cursors of pages                                                                     |
| `src/dota2.ts`            | Dota 2 on Steam: its numbers, cards, lists and shared matches                            |
| `src/consents.ts`         | turning achievements and Dota 2 on and off                                               |
| `src/cron.ts`             | one minute of the Cron: the opt-outs that were cut off                                   |
| `src/config.ts`           | the Worker's variables and secrets, checked                                              |
| `tests/`                  | the suites that need Postgres; the built Worker is tested in `e2e/three-workers.test.ts` |

## Invariants

- **Give `withGamingDb`, of `packages/db`, the RPC context.** It then opens no connection after the
  caller's deadline, and cuts off one still opening or a statement still running.
  The caller gets `UNAVAILABLE`. A write goes through `commitInTime`, which checks the deadline once
  more just before the commit.
- **No connection stays open while Steam, Riot or FACEIT is asked, or R2 or a queue is written.** Claim, close, ask, then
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
- **Turning Dota 2 off** (`sync_dota2`) deletes its matches in the same way, also while it is closed. Without `syncDota2`,
  the choice stays as it is. Resuming an account or refreshing it never turns Dota 2 on: both leave out a `dota2` row
  that is not on.
- **`isDota2Live` closes all that is shown of Dota 2.** The `dota2` of an account is then absent, and not null, which means
  that its owner has it off: MyTuums offers the switch only when the field is there.
- **`getGameData` answers for the links it is given, up to 200 since contract `1.4.0`, and cannot know
  who asks.** MyTuums sends the person's own, or those of others, once it alone has decided that this
  person may see them. Of several Steam apps of one IGDB game, the most played gives both the playtime
  and the achievements. `RIOT_GAMES` ties IGDB's `115` to `lol` and `120176` to `tft`, and `242408` is CS2, on Steam and on FACEIT.
  An account that is paused, private or not read yet is left out: no item never means "unranked".
- **`recent` sorts and compares on `lastPlayedOrNever`**, the expression in
  `game_ownership_recent_idx`. With any other, Postgres reads and sorts the whole
  library for each page.
- **`getSteamLibrary` with an `appId` answers that game alone, or no game, since contract `1.5.0`.** The query
  passes the ID as a subquery. As a plain value, Postgres expects many rows for a popular game, and
  walks the whole library instead of reading one row by the primary key.
- **Contract `1.7.0` knows `chesscom`, and nothing here links it yet.** `beginLink` answers
  `PROVIDER_DISABLED`, and `linkAccount` answers `PROOF_INVALID`. The database refuses it too.
- **`isFaceitLive` closes all of FACEIT**, also what is stored already: a sign-in is refused as for
  Chess.com, `faceit` is null, a list is empty, a card is `NOT_FOUND`, and a public page is not found. An unlink
  still works, and the Cron still finishes FACEIT's opt-outs.
- **Two gates decide what the public sees:** `publicProfileOf` for Riot, and `hasCs2Page` for FACEIT. Every
  method of `StatsPublicService` goes through one, and what it hides answers the same as what does not exist.
- **A FACEIT nickname is compared in its exact case.** Two accounts can have the same one for a while, after
  a rename. Only the one that was linked or read last can have the page: when it is private, nobody has it.
- **A CS2 card is one row of `cs2_match`, and a Dota 2 card one of `dota2_match`.** The cursor of a list also holds the account, because two of the
  asked accounts can have the same map or match.
- **FACEIT has a client for each return address**, so `faceitSignInOf` gives one to link and another to opt
  out. The `state` of an opt-out is signed for its provider, and refused by the other. The hashes and the
  journal of Riot must stay byte for byte as they were.
- **A card is one's own side.** Nobody else's champion, result or number leaves `src/matches.ts`, `src/cs2.ts` or `src/dota2.ts`,
  except in `getSharedMatches`, `getSharedCs2Matches` and `getSharedDota2Matches`, to MyTuums and for two linked players. A link ID never goes to
  `stats-web`.
- **Every read of matches filters on 13 months.** What the Cron has not deleted yet must not be
  shown.
- **An unlink or an opt-out of Riot calls `detachMatches` before it deletes the account**, with the
  account's row locked. The app login cannot lock or change a row of `match`.
- **An opt-out writes its journal before the database.** Once the journal has it, the Cron finishes
  what was cut off, also on a restored database. An entry holds an HMAC and never the ID of an account.
- **Only `linkRiotAccount` and `linkFaceitAccount` end an opt-out**, in the transaction of the link and after
  the provider confirmed who signs in. They and an opt-out take the lock of the account's HMAC, so one of them comes first.
- **A message to `INTERACTIVE_QUEUE` leaves after the commit**, and only says what `account_sync`
  says already. The row gets the lease `QUEUED_LEASE`, which shows as queued. If the message is
  lost, gaming-ingest's Cron sends another 15 minutes later. FACEIT has no message: its Cron finds the row
  within a minute.
- **Import from `packages/providers` by name, and never its LoL, TFT, FACEIT Data API or Dota 2 clients.** Only
  `gaming-ingest` needs them, and they would not fit in this bundle.

## Commands

| Command                                                     | What it does                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @mytuums-gaming/gaming-api build`            | bundles the Worker into `.wrangler/dist` and prints its size     |
| `pnpm --filter @mytuums-gaming/gaming-api test:unit`        | what needs no database                                           |
| `pnpm --filter @mytuums-gaming/gaming-api test:integration` | needs `pnpm db:test:setup` once, and a build of the current code |

To run it locally, see the [README](../../README.md).
