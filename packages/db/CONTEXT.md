# `packages/db`

The Postgres schema, its migrations and grants, and the only way a Worker opens a
database. The reasons are in [docs/postgres-design.md](../../docs/postgres-design.md).

| File                           | Owns                                                                                                                                                                                          |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/schema/gaming.ts`         | the tables                                                                                                                                                                                    |
| `drizzle-pg/`                  | the committed migrations, written by `pnpm db:generate`                                                                                                                                       |
| `pg-environments.json`         | the host, branch, database and roles of preview and production                                                                                                                                |
| `src/database-url.ts`          | which database URL each environment accepts                                                                                                                                                   |
| `src/environment-identity.ts`  | the check that a connected database and login are the right ones                                                                                                                              |
| `src/request-database.ts`      | `withDb`: one connection for one unit of work, its deadline, retries                                                                                                                          |
| `src/gaming-db.ts`             | `withGamingDb`: `withDb` on the database of this environment only, until the caller's deadline                                                                                                |
| `src/pgpass-stub.cts`          | what both Workers bundle in the place of `pgpass` (`alias` in their `wrangler*.jsonc`)                                                                                                        |
| `src/match-lifetime.ts`        | `detachMatches` for an unlink or an opt-out, and the deletion after 13 months, of FACEIT's and Dota 2's too                                                                                   |
| `src/achievements.ts`          | `eraseAchievements`, for a private answer of Steam and for an owner who turns them off                                                                                                        |
| `src/link-lock.ts`             | the lock that linking and unlinking share                                                                                                                                                     |
| `src/grants.ts`                | what the app login may do                                                                                                                                                                     |
| `src/migrate.ts`               | `migrateDatabase`: migrations, then the identity row, then grants; `pendingMigrations` only lists them                                                                                        |
| `scripts/deploy.ts`            | the deploy CLI ([how it is used](../../docs/operations.md#deploy)); each Worker's secrets are the `secrets.required` of its wrangler file, and those of Riot and FACEIT by rules of their own |
| `scripts/seed-preview-riot.ts` | stores a Riot account in preview, in the place of a sign-in ([how it is used](../../docs/operations.md#try-live-riot-data-on-preview))                                                        |
| `scripts/purge-faceit.ts`      | deletes all that we hold of FACEIT, in either environment ([when](../../docs/operations.md#if-faceit-ends-our-access))                                                                        |
| `src/testing/`                 | a throwaway database with its own two logins                                                                                                                                                  |
| `compose.dev.yml`              | local Postgres: `55444` dev, `55442` test, `55443` PgBouncer over test ([other ports](../../TESTING_STRATEGY.md#verification-levels))                                                         |

## Invariants

- **Never hold a connection across a provider call.** End `withDb`, call the
  provider, then start another.
- **A `db.transaction` callback may run three times**, after a deadlock or a
  serialization failure. It must change nothing outside the database.
- **`lockLink` comes first** in the transaction that links and in the one that
  unlinks. The unlink writes `ended_link`; the link refuses an ID it finds there.
- **Errors leave `withDb` as `DatabaseError`**, with a code and no SQL, value or
  host. Inside the callback, read a code with `safeErrorDetails(error).dbCode`.
- **The app login never owns anything.** `APP_PRIVILEGES` in `src/grants.ts` names
  the rights on each table, so a new table is reachable only once it is there and `migrateDatabase`
  has run.
- **Only a local database whose name ends in `_test` may be dropped by a test.**
- **`withDb` cuts a statement off** after ten seconds, or at the `deadline` it is given,
  which covers all the statements together. A cut-off one leaves as `ETIMEDOUT`, and so
  does a connection still opening at the deadline.
- **A migration waits ten seconds for a table**, then all those of the deploy are undone. Every
  query on that table waits behind it.
- **Each migration is dated after the one before it**, or Drizzle skips it on a live database.
  `migrateDatabase` and `pendingMigrations` refuse that. After a merge that brings a newer one,
  delete yours and generate it again. If another environment already ran it, keep it and repair
  the database that refuses it instead.
- **An index on an expression serves only that same expression.** Sort and compare the
  recent library with `lastPlayedOrNever`, which `game_ownership_recent_idx` holds.
- **A claim from `account_sync` names its scopes**, `STEAM_SYNC_SCOPES`,
  `ACHIEVEMENTS_SCOPE`, `RIOT_SYNC_SCOPES`, `FACEIT_SCOPE` or `DOTA2_SCOPE`. Each
  list has its own index, so one queue never slows another.
- **`match_participant` has rows of linked players only, and never a PUUID or a
  name.** Call `detachMatches` before deleting a Riot account.
- **`cs2_match` has one row for each linked player and map, and no right to change one.** Its rows, and
  those of the other two CS2 tables, go with the account by a cascade. `dota2_match` is the same for Dota 2.
- **In a migration, `platform_account` comes before `account_sync`**, the order in which a request locks them. `drizzle-kit`
  can write them the other way round, which can deadlock with any request that runs at that moment. Move the
  statement by hand, as in `0008`. One window is left: once a minute, `claim` of `lane.ts` in `gaming-ingest` reads
  `account_sync` and, one round trip later, `platform_account`. A migration that loses there is undone as a whole, with
  `40P01`, and the deploy [can be run again](../../docs/operations.md#deploy).
- **`search_key` of Riot is written and looked up with `riotSearchKey`** only, and that of FACEIT is the
  nickname in its exact case. Two accounts can share one
  for a while, after a player takes a name that another gave up.
- Provider text goes through `stripNul`, in `packages/providers`, before it is written.

## Commands

| Command              | What it does                                                             |
| -------------------- | ------------------------------------------------------------------------ |
| `pnpm db:test:setup` | starts the test Postgres and PgBouncer and removes leftover databases    |
| `pnpm dev:db:reset`  | **deletes** the development data, then creates and migrates the database |
| `pnpm dev:db:down`   | stops the development Postgres and keeps its data                        |
| `pnpm db:generate`   | writes a migration from a schema change; add `--name <what-changed>`     |

Only the deploy CLI migrates a hosted database, through `migrateDatabase`, and only two
scripts change rows of one: the seed script, in preview and never in production, and the purge of FACEIT.
The owner prepares
each one once: [the steps](../../docs/operations.md#1-the-roles-and-the-database).
