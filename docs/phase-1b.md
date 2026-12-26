# Before Phase 1B

What Riot accounts need first. It was found on 2026-12-24, by testing Phase 1A under load and
comparing it with the design in [TRD.md](../TRD.md). The contract, the tables, the Riot clients
with their mock, `apps/gaming-ingest`, both services of `apps/gaming-api` and the pages of
`stats-web` are built. The pages do not ask `gaming-api` yet, and no hosted environment lets anyone
sign in at Riot. Remove a point once it is done, and this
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
  "paused" and nothing else. The wait is also Steam's day, whatever the provider.

## gaming-api

- **Three secrets are still to be made**: `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY` and `PRIVACY_HMAC_KEY`.
  [The steps](operations.md#open-riot-linking) say when. `RIOT_LINKING_STATUS` stays `coming-soon`
  until then.
- **`PRIVACY_HMAC_KEY` cannot simply be changed.** The opt-outs of 90 days are known by it alone
  ([why](security.md#opting-out)).

## Contract

- **A new error code or sync status goes live in MyTuums first**, the reverse of the usual order:
  MyTuums answers `UNAVAILABLE` to one it does not know. A new optional field is safe.
- **An opt-out must reach MyTuums.** `reconcileLinks` lists it in `endedLinkIds`, from
  `ended_link`. MyTuums only counts a link that Gaming does not have, so it must read that list to
  delete the link and its posted cards. It asks once a day.

## stats-web

- **Call `resolveProfile` before the cache, on every request.** Its `accountId`, `rev` and
  `privacyEpoch` are the key of the page. A failed sync does not raise `rev`, so a page whose sync
  is queued or running must expire within a minute or so.
- **`gaming-api` does not know `PUBLIC_PROFILE_SCOPE`.** While it is `sample`, do not ask.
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

- **`packages/db/scripts/deploy.ts` does not deploy it yet.** It has two secrets of its own, and
  needs both live modes, like `gaming-api`.
- **Create its four queues before the first deploy**, each with `--jurisdiction eu`, which can never
  be changed: `interactive`, `background` and the `-dlq` of each. A dead letter queue must be in the
  same jurisdiction as its queue, and nobody reads it: it is there to be looked at for four days.
- **It deploys before `gaming-api`**, which sends to its interactive queue. `gaming-api` also needs
  [the bucket of the journal](operations.md#3-the-buckets), which the deploy does not check yet.
- **No rollback crosses a change of its Durable Object classes**, so
  [the steps](operations.md#roll-back) need a line. It declares the
  class with [`exports`](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/),
  and can never go back to `migrations`. `wrangler versions upload` refuses such a Worker.

## TFT's own data

- **Riot changed the files on 1 December 2026**, with
  [Set 19.1](https://developer.riotgames.com/docs/tft): their names, schemas and image sizes, and
  when they come out. Build for the new ones only.
