# Postgres design

How the database is built, and why. The tables are in
`packages/db/src/schema/gaming.ts`, what they are for is in
[TRD.md](../TRD.md#data-model), and the commands are in
[packages/db/CONTEXT.md](../packages/db/CONTEXT.md).

## Rules for every table

| Rule                                             | Why                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------ |
| The database sorts with `C.UTF-8`                | The same order on every machine. It can never be changed later     |
| IDs are 96 random bits, as 16 characters of text | Both services can make one without asking the database             |
| Times are `timestamptz(3)`                       | JavaScript keeps milliseconds, so no row is lost between two pages |
| `CHECK` rules, not enums                         | Easier to change                                                   |
| List indexes are ascending                       | Postgres reads them backwards for "newest first"                   |
| Every foreign key has an index on its own side   | Deleting the other row would otherwise read the whole table        |
| Text from a provider goes through `stripNul`     | Postgres refuses a NUL                                             |

## Connections

A Worker opens one connection for one piece of work (`withDb`), through PlanetScale's
PgBouncer on port `6432`. It runs in transaction mode: after each transaction, the server
connection goes to another client. So nothing may outlive a transaction: no `SET`, no
`LISTEN` and no session lock. A named lock is `pg_advisory_xact_lock`. Migrations need a
session, so they use the direct port `5432`.

| Limit                            | Where                                 | Value                                            |
| -------------------------------- | ------------------------------------- | ------------------------------------------------ |
| opening a connection             | `withDb`                              | 5 s, or less if the caller's deadline is nearer  |
| one statement                    | `withDb`                              | 10 s, or less if the caller's deadline is nearer |
| a commit                         | `commitInTime`                        | the caller's deadline, verified right before it  |
| a migration waiting for a table  | `migrateDatabase`                     | 10 s                                             |
| a migration whose client is gone | `migrateDatabase`                     | 30 s                                             |
| one query on the server          | PgBouncer, `query_timeout`            | 30 s                                             |
| an open, idle transaction        | PgBouncer, `idle_transaction_timeout` | 30 s                                             |

The last two are the safety net. When a Worker is stopped halfway, nobody else ends its
transaction, and its locks would stay ([set them once](operations.md#2-the-time-limits-of-pgbouncer)).

## Indexes

| Index                                                 | What it serves                                  |
| ----------------------------------------------------- | ----------------------------------------------- |
| `game_ownership_playtime_idx`, only games still owned | a library sorted by playtime                    |
| `game_ownership_recent_idx`, only games still owned   | a library sorted by the last time played        |
| `game_ownership_external_id_idx`                      | the foreign key to the game                     |
| `game_external_id_pending_idx`, only `pending`        | games that wait for their IGDB match            |
| `game_external_id_miss_idx`, only `miss`              | games that IGDB did not know, longest ago first |
| `account_sync_steam_due_idx`, only due Steam scopes   | the queue of Steam's Cron                       |
| `account_sync_achievements_due_idx`, only that scope  | the queue of Steam achievements                 |
| `account_sync_riot_due_idx`, only due Riot scopes     | the queue of Riot's Cron                        |
| `account_sync_private_since_idx`, only private ones   | libraries whose seven days may be over          |
| `account_sync_faceit_due_idx`, only that scope        | the queue of FACEIT's lane                      |
| `account_sync_dota2_due_idx`, only that scope         | the queue of Dota 2's lane                      |
| `match_started_at_idx`                                | the deletion of matches after 13 months         |
| `match_participant_account_idx`                       | the matches of an account, newest first         |
| `rank_snapshot_captured_on_idx`                       | the deletion of rank points after 13 months     |
| `cs2_match_account_idx`                               | the CS2 maps of an account, newest first        |
| `cs2_match_finished_at_idx`                           | the deletion of CS2 maps after 13 months        |
| `cs2_elo_snapshot_captured_on_idx`                    | the deletion of Elo points after 13 months      |
| `dota2_match_account_idx`                             | the Dota 2 matches of an account, newest first  |
| `dota2_match_started_at_idx`                          | the deletion of Dota 2 matches after 13 months  |

- **`recent` is an index on an expression**, `coalesce(last_played_at, to_timestamp(0))`. A
  game never played counts as 1970, so it sorts last, and one plain comparison finds the next
  page. Postgres uses the index only for exactly this expression, so every query takes it from
  `lastPlayedOrNever`.
- **A partial index stays small.** Almost every library is public and almost every game is
  matched. An index with only the exceptions costs next to nothing to keep and to read.
- **One partial index, one query.** A single query for "pending or missed" could use neither
  of the two, so the Cron asks twice.
- **A page reads only its own titles**, in subselects on `game_title`. A join would read one for
  every game of a large library. So a search and a sort by name see Steam's name, not the title's.

`apps/gaming-api/tests/service.int.test.ts` asks Postgres for its plan, and fails when a
library page, the search for private libraries or Steam's queue stops using its index, when a page
reads the titles of other games, or when Steam's queue reads a row of Riot's or of achievements.

## Syncs write only what changed

Postgres never changes a row in place: an update writes a new copy, and the old one waits for
a cleanup. Writing every library again each day would copy every row to change a few.

So a sync locks the account, reads the rows it has, compares them with Steam's answer, and
writes only the differences. `game_ownership.synced_at` is therefore when a row last
**changed**. When an account was last read is `account_sync.last_success_at`.

- Only the full list proves that a game is gone. It then gets a `removed_at` and keeps its row.
- An empty library counts only when two full readings, 15 minutes apart, both say so.
- Playtime that is suddenly zero for every game is hidden, not lost: the old values stay.
- A game whose playtime rises loses its `achievements_checked_at`, and keeps its counts until the next
  ones. So erasing them looks for either: a game can have counts and no date.

## The queue

`account_sync.next_sync_at` is when an account is read next. The Cron takes due rows with
`for update skip locked` and a lease, so two runs never take the same one.

- **The providers share the table, not the queue.** `scope` is `profile` or `library` for Steam
  (`STEAM_SYNC_SCOPES`), `riot_account`, `lol` or `tft` for Riot (`RIOT_SYNC_SCOPES`), and `faceit` for
  FACEIT (`FACEIT_SCOPE`). Each
  list has its own index, and a claim names its list, even when it filters on the provider too.
  Without that, 20,000 due Riot rows are all read before the first one of Steam.
- **Achievements have a scope and an index of their own**, `ACHIEVEMENTS_SCOPE`, which is not in
  `STEAM_SYNC_SCOPES`. Their row is due when a library sync ends, and null again once every game is
  counted. It exists only after a first consent. Turning achievements off resets it, because the app
  login may not delete it.
- **A Riot row that waits in a queue has the lease `queued`**, for 15 minutes. The consumer that
  takes it puts a lease of its own there.
- **FACEIT has one reader.** Its claim takes `pg_try_advisory_xact_lock`, and nothing while any of its rows has a
  live lease. A pause that FACEIT asks for is such a lease too.
- **Dota 2 has one reader of its own**, by the same code and with the scope `DOTA2_SCOPE`. Like that of achievements, its row exists
  only after a first consent, and turning Dota 2 off resets it. `cursor` holds the newest match that is done with.
- **It is null while an account is paused or its sync is off**, which keeps the row out of the
  index and out of the queue.
- **Resuming sets it to a day after the last success**, or to now if there was none. When the
  last sync failed, found the account private or did not find it, it is a day from now. Nobody
  gets an earlier sync by pausing and resuming.
- **Neither touches `private_since`**, so neither moves the seven days after which a private
  library is deleted.

## Locks

Two writers that take the same rows in a different order can block each other for good. So
there is one order:

1. the lock of the `linkId` (`lockLink`), when linking or unlinking;
2. the lock of the Riot or FACEIT account, by its HMAC, when linking or opting out;
3. `platform_account`, by ID when there are several, then its `account_sync` rows;
4. `game_external_id` rows in the text order of their IDs, and `game_title` rows by IGDB ID.

An opt-out learns the `linkId` only from the account, so it takes 2 before 1. The link that it then
waits for is stored already, so nobody who holds its lock still waits for 2.

If Postgres still has to stop one of them, `withDb` runs the transaction again, up to three
times in all. The callback of a transaction must therefore change nothing outside the
database.

`match` cannot be locked with `for update`: the app login has no right to change it. Lock its
`match_participant` rows, by match, start and number, as `detachMatches` does.

The Cron claims games for IGDB with `for no key update skip locked`. A plain `for update` would
hold up each sync that adds one of them to a library: its foreign key locks the game's row.

## Migrations

A deploy migrates the database before it replaces the Workers, and a
[rollback](operations.md#roll-back) undoes no migration. The version before always runs on
the new tables for a while. So **add first, use it, and remove only in a later deploy**.

All the migrations of a deploy run in one transaction, and adding an index blocks writes to
its table until the end. That is short at this size. For a large table, freeze writes first.
While a migration waits for a table, every query that comes later waits behind it. So it gives
up after ten seconds, and none of them has run.

Drizzle runs only the migrations dated after the newest one that a database has. After a merge,
yours can be older than one that is already live, and would never run. A test refuses a journal
that is out of order, and `migrateDatabase` refuses a database that would skip one, before it
runs any. Delete yours and generate it again. If another environment already ran it, keep it and
repair this database instead.

## Rights of the app login

`packages/db/src/grants.ts` gives `gaming_app` these rights and takes back all others at every
deploy. A new table does not compile until it has its line there. A cascade needs no right.

| Tables                                                                                                                        | Read | Add | Change | Delete |
| ----------------------------------------------------------------------------------------------------------------------------- | ---- | --- | ------ | ------ |
| `environment_identity`                                                                                                        | yes  |     |        |        |
| `privacy_epoch`                                                                                                               | yes  |     | yes    |        |
| `game_title`                                                                                                                  | yes  | yes |        |        |
| `game_external_id`, `account_sync`                                                                                            | yes  | yes | yes    |        |
| `ended_link`, `openid_nonce`, `match`, `cs2_match`, `dota2_match`, `suppression`                                              | yes  | yes |        | yes    |
| `platform_account`, `game_ownership`, `match_participant`, `current_rank`, `rank_snapshot`, `cs2_profile`, `cs2_elo_snapshot` | yes  | yes | yes    | yes    |

A rollback keeps the newest rights. So take one away only when the version before does not use it
either.

## Phase 1B: the tables of Riot

`apps/gaming-ingest` writes the first four, and an opt-out in `apps/gaming-api` the last two.

- **`match` and `match_participant`** hold each match once, and one row per linked player.
  `platform_account_id` is never null, so nobody else can have a row. No column can hold a PUUID or
  a name.
- **`current_rank` and `rank_snapshot`** hold the rank now, and one point per day (UTC) for the
  chart.
- **`suppression`** holds the accounts that opted out, of Riot and of FACEIT, as an HMAC only. `key_version` says which key
  made it, and `id_namespace` whose IDs it covers, as in `platform_account`.
- **`privacy_epoch`** has one row, which its migration adds. The epoch is part of the key of every
  cached page, so raising it empties the cache.

An account that still has matches cannot be deleted: the foreign key has no cascade, because a
cascade would leave matches that belong to nobody. `detachMatches` goes first. It deletes each match
with no other linked player, and the account's row in the rest. `deleteExpiredHistory`
deletes what is older than 13 months, a batch at a time. The Cron of `gaming-ingest` calls it.

## The tables of FACEIT

`apps/gaming-ingest` writes all three. Each row belongs to one account, and goes with it by a cascade.

- **`cs2_profile`** has one row per account: level, Elo, region and the lifetime numbers. All of them are empty for
  somebody who has never played CS2 there.
- **`cs2_elo_snapshot`** has one point per day (UTC) for the chart. A second sync of the day replaces it.
- **`cs2_match`** has one row for each linked player and map. Its key is the account, FACEIT's room and the number of the
  map in it. When two linked players were in one map, each has a row, and a shared match is a join of the two.
  A map never changes, so a sync that meets it again adds nothing, and the app login has no right to
  change one.

There is no row for the match itself, because all that FACEIT gives is the player's own line. So nothing is
left to clean up after an unlink, which `detachMatches` does for Riot. `deleteExpiredHistory` deletes what is
older than 13 months here too.

A list that spans several accounts reads one page of each from `cs2_match_account_idx`, then sorts those. Its cursor ends
with the account, or a page that ends between two players of the same map would lose the second.

## The table of Dota 2

**`dota2_match`** has one row for each linked player and match, with the player's own line only, as `cs2_match` has. Its key is the
account and Valve's number of the match. It has no right to change a row either, goes with the account by a cascade, and with
the consent, `platform_account.sync_dota2`, when that is withdrawn. A shared match is a join of two rows on the number, which needs
no index of its own, because it starts from the few accounts that were asked about.

The name of the hero is stored with the match. Valve's English and French names are the same, so there is no list to keep.

## Phase 1B: ready for partitions

Matches are kept for 13 months. One day it will be cheaper to drop
a month than to delete its rows, and that needs a table with one partition per month.

Postgres cannot turn a table into a partitioned one. It can attach an existing table as the
first partition, if every primary key and unique rule already contains the date that the
partitions split on. So, since the first migration of `match` and `match_participant`:

- both tables hold the start of the match, and it is part of every primary key, unique rule
  and foreign key between them. The start of a match never changes, so the pair is as unique
  as the match's own ID;
- every query for a list of matches also filters on that start, so that Postgres can skip the
  other months later.

Both begin as plain tables. Partition them only when the monthly deletion becomes slow. What
else Phase 1B needs is in [phase-1b.md](phase-1b.md).
