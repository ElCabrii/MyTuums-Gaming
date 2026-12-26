# Before Phase 1B

What Riot accounts need first. It was found on 2026-12-24, by testing Phase 1A under load and
comparing it with the design in [TRD.md](../TRD.md). Only the contract, the
tables, the Riot clients with their mock and the pages of `stats-web` are built, and nothing
calls the clients or serves the pages. Remove a point once it is done, and this
file with the last one.

## Settle first

- **Can one Riot key serve both League of Legends and TFT?** Riot gives
  [each project a key of its own](https://developer.riotgames.com/docs/portal), and
  [each key holder another ID for the same player](https://www.riotgames.com/en/DevRel/player-universally-unique-identifiers-and-a-new-security-layer).
  Two keys could give one person two IDs, and a link holds one. The tables assume one key. Ask
  Riot before the first account is linked.

- **What does Riot's token endpoint expect in `aud`?** Its guide does not say. We send the issuer,
  `https://auth.riotgames.com`, as OAuth now advises. If Riot refuses it, every sign-in fails with
  `rso_token` and the status 400 or 401. The guide does not show a `nonce` in the ID token either,
  and we refuse a sign-in without it. Try both with the first real client.

## Database

- **A resume queues every sync row of the account**, because an empty `next_sync_at` means
  "paused" and nothing else. The row of a game that the person never plays would be read too.
  The wait is also Steam's day, whatever the provider.
- **`search_key` needs one JavaScript function**, for writing it and for looking it up.
  JavaScript and Postgres do not lower-case every letter alike, `İ` for one.
- **Two accounts can have the same `search_key`**, when a player takes a name that another has
  just given up. The lookup must choose.
- **`unlinkAccount` does not call `detachMatches` yet.** Postgres refuses to delete a Riot account
  that still has matches, so call it there, after locking the account's row
  ([why](postgres-design.md#phase-1b-the-tables-of-riot)).
- **Nothing calls `deleteExpiredHistory` yet.** Like the other deletions we promise, it must run
  while the providers are paused.

## gaming-api

- **The sync status and the refresh look at the `library` scope only.** A Riot link would say
  `never`, and its refresh would answer `NOT_FOUND`.
- **The leases are in `apps/gaming-api/src`.** `apps/gaming-ingest` needs them too, so they move to
  a package, as `withGamingDb` did. Give that one `service: "gaming-ingest"`, or its failed queries
  are logged under `gaming-api`.

## Contract

- **A new error code or sync status goes live in MyTuums first**, the reverse of the usual order:
  MyTuums answers `UNAVAILABLE` to one it does not know. A new optional field is safe.
- **An opt-out must reach MyTuums.** `reconcileLinks` lists it in `endedLinkIds`, from
  `ended_link`. MyTuums only counts a link that Gaming does not have, so it must read that list to
  delete the link and its posted cards. It asks once a day.

## stats-web

- **The refresh button closes at `nextRefreshAt`**, by the `now` that the page was drawn with. A
  cached profile must expire by then, or the button stays closed.
- **The refresh posts to the address of the profile.** Answer with a redirect to the same address,
  so that a reload does not send it again.
- **The home, privacy and terms pages still say that Riot accounts cannot be linked.** Change them
  together with `isRiotLive` of the opt-out page.
- **An opt-out cannot start from a form.** The Worker answers `405` to a `POST`, and in Chrome
  `form-action 'self'` also stops the redirect to Riot. Start from a link
  to `/opt-out/start`.
- **The page that confirms an opt-out has Riot's code in its address.** Give it
  `referrer-policy: same-origin`. Under `no-referrer`, a browser sends `Origin: null` with the
  form, which the check of the origin refuses.

## The third Worker

- **Four files name the Workers, and need this one**: `packages/db/scripts/deploy.ts`,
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
