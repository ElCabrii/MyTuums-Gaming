# `apps/gaming-api`

The private Worker: `GamingInternalService` for MyTuums, `StatsPublicService` for
`stats-web`, and a Cron that syncs Steam every minute. It has no public URL. What happens in
a call, in a link and in a run of the Cron is in
[docs/architecture.md](../../docs/architecture.md).

| File                      | Owns                                                                                   |
| ------------------------- | -------------------------------------------------------------------------------------- |
| `src/index.ts`            | the two entrypoints and the Cron trigger                                               |
| `src/rpc.ts`              | `runRpc`: who may call, valid input, maintenance, and what a failure becomes           |
| `src/internal-service.ts` | what each method does for MyTuums                                                      |
| `src/public-service.ts`   | what each method does for `stats-web`                                                  |
| `src/cursor.ts`           | the cursors of a library's pages                                                       |
| `src/cron.ts`             | Steam syncs, IGDB matches and the deletions we promise                                 |
| `src/config.ts`           | the Worker's variables and secrets, checked                                            |
| `tests/`                  | the suites that need Postgres; the built Worker is tested in `e2e/two-workers.test.ts` |

## Invariants

- **Give `withGamingDb`, of `packages/db`, the RPC context.** It then opens no connection after the
  caller's deadline, and cuts off one still opening or a statement still running.
  The caller gets `UNAVAILABLE`. A write goes through `commitInTime`, which checks the deadline once
  more just before the commit.
- **No connection stays open while Steam or IGDB is asked.** Claim, close, ask, then
  open another.
- **Lock `platform_account` before its `account_sync` rows, and take
  `game_external_id` rows in the text order of their IDs** (`byText`). Two writers
  could otherwise deadlock.
- **Steam's claim names `STEAM_SYNC_SCOPES`.** Its index holds only those, so Riot's queue costs it
  nothing.
- **A sync writes only what changed.** It compares Steam's answer with the stored rows
  while it holds the account's lock, so `synced_at` is when a row last changed.
- **Only a full reading removes a game**, a library is empty only when two of them in a
  row say so, and playtime that is suddenly all zero is hidden, not lost.
- **`next_sync_at` is null while an account is paused or its sync is off.** Resuming
  sets it a day after the last success, or to now without one. After a reading that
  failed, was private or found nobody it is a day from now. Neither touches
  `private_since`.
- **`recent` sorts and compares on `lastPlayedOrNever`**, the expression in
  `game_ownership_recent_idx`. With any other, Postgres reads and sorts the whole
  library for each page.

## Commands

| Command                                                     | What it does                                                     |
| ----------------------------------------------------------- | ---------------------------------------------------------------- |
| `pnpm --filter @mytuums-gaming/gaming-api build`            | bundles the Worker into `.wrangler/dist` and prints its size     |
| `pnpm --filter @mytuums-gaming/gaming-api test:unit`        | what needs no database                                           |
| `pnpm --filter @mytuums-gaming/gaming-api test:integration` | needs `pnpm db:test:setup` once, and a build of the current code |

To run it locally, see the [README](../../README.md).
