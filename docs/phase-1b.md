# Before Phase 1B

What Riot accounts need first. It was found on 2026-12-24, by testing Phase 1A under load and
comparing it with the design in [TRD.md](../TRD.md). None of it is built. Remove a point once it
is done, and this file with the last one.

## Settle first

1. **Can one Riot key serve both League of Legends and TFT?** Riot gives
   [each project a key of its own](https://developer.riotgames.com/docs/portal), and
   [each key holder another ID for the same player](https://www.riotgames.com/en/DevRel/player-universally-unique-identifiers-and-a-new-security-layer).
   Two keys could give one person two IDs, and a link holds one. Ask Riot before the first
   migration.
2. **Does signing in with Riot end an earlier opt-out?** If not, `linkAccount` needs an error
   code for it.

## Database

- **The Steam claim gets slow behind Riot's queue.** With 20,000 Riot rows due, it took 43 ms
  instead of 0.4 ms. With its scopes named in `claimDueSyncs`, and an index on
  `(priority_tier, next_sync_at)` for those two scopes alone, it took 0.2 ms.
- **A resume queues every sync row of the account**, because an empty `next_sync_at` means
  "paused" and nothing else. The row of a game that the person never plays would be read too.
  The wait is also Steam's day, whatever the provider.
- **`search_key` needs one JavaScript function**, for writing it and for looking it up.
  JavaScript and Postgres do not lower-case every letter alike, `İ` for one.
- **Two accounts can have the same `search_key`**, when a player takes a name that another has
  just given up. The lookup must choose.
- **An unlink removes only what a foreign key cascades to.** Decide what happens to the rows of
  `match_participant`.

## gaming-api

- **The sync status and the refresh look at the `library` scope only.** A Riot link would say
  `never`, and its refresh would answer `NOT_FOUND`.
- **`withGamingDb` and the leases are in `apps/gaming-api/src`.** `apps/gaming-ingest` needs them
  too, so they move to a package.
- **`fetchCappedJson` drops the headers of a good answer.** The rate limiter needs Riot's.

## Contract

- **A new error code or sync status goes live in MyTuums first**, the reverse of the usual order:
  MyTuums answers `UNAVAILABLE` to one it does not know. A new optional field is safe.
- **A match card has no `linkId`**, and `getMatchCard` asks for one.
- **An account has one `publicPath` and one `sync`**, for two games.
- **`StatsPublicService` has no method yet** for a match page, a refresh or an opt-out.

## stats-web

- **An opt-out cannot start from a form.** The Worker answers `405` to a `POST`, and in Chrome
  `form-action 'self'` also stops the redirect to Riot. Start from a link, or allow Riot's origin.

## The third Worker

- **Six files name the Workers, and need this one**: `packages/db/scripts/deploy.ts`,
  `packages/db/src/request-database.ts`, `packages/observability/src/events.ts`,
  `scripts/check-bundles.ts`, `scripts/check-docs.ts` and `eslint.config.ts`.
- **It deploys before `gaming-api`** if that one binds its Durable Object: Cloudflare refuses a
  binding to a Worker that does not exist yet.
- **No rollback crosses a change of its Durable Object classes**, so
  [the steps](operations.md#roll-back) need a line. A Worker declares those classes with
  [`exports` or `migrations`, never both](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/).

## TFT's own data

- **Riot changed the files on 1 December 2026**, with
  [Set 19.1](https://developer.riotgames.com/docs/tft): their names, schemas and image sizes, and
  when they come out. Build for the new ones only.
