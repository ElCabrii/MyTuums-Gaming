# Before Phase 1B

What Riot accounts still need. The three Workers, their deploy and the script that tries live data on
preview are built, and tested together on the mock. No hosted environment lets anyone sign in at
Riot yet. The steps that only the owner can take are in [operations.md](operations.md): the
[bucket, queues and secrets](operations.md#set-up-an-environment),
[live data on preview](operations.md#try-live-riot-data-on-preview), and
[opening the sign-in](operations.md#open-riot-linking) once Riot has approved it. Remove a point once
it is done, and this file with the last one.

## Settle first

- **Do our two keys know a player by the same ID?** One key cannot serve both games:
  ["We're unable to assign multiple game API's to a single application/key"](https://developer.riotgames.com/docs/faqs).
  So League of Legends is application `930699`, with `RIOT_LOL_API_KEY`, and TFT is `930703`, with
  `RIOT_TFT_API_KEY`. But Riot has said that
  [the PUUID of a player differs from one key holder to another](https://www.riotgames.com/en/DevRel/player-universally-unique-identifiers-and-a-new-security-layer),
  and a link stores one. If ours differ, every call for TFT fails: League of Legends goes on, and the account is
  tried again up to once a day. Riot's FAQ offers to tie approved applications together "so they
  can share data", and does not say whether that covers the PUUID. Once both are approved, ask for it, then
  [check it](operations.md#open-riot-linking) before the first account is linked.

- **What does Riot's token endpoint expect in `aud`?** Its guide does not say. We send the issuer,
  `https://auth.riotgames.com`, as OAuth now advises. If Riot refuses it, every sign-in fails with
  `rso_token` and the status 400 or 401. The guide does not show a `nonce` in the ID token either,
  and we refuse a sign-in without it. Try both with the first real client.

## Keep in mind

- **`PRIVACY_HMAC_KEY` cannot simply be changed.** The opt-outs of 90 days are known by it alone
  ([why](security.md#opting-out)).
- **Nothing is stored of a player who is not linked**, and an unlink or an opt-out deletes the player's
  side of every match, shared ones too ([the decision](../TRD.md#decisions-log)). The database refuses a
  side without an account. A feature that shows the other players of a match needs a new decision.
- **MyTuums must read `endedLinkIds` before linking opens.** That is how it learns of an opt-out and
  deletes the posted cards ([the decision](../TRD.md#decisions-log)). An older version ignores the list.
  Gaming lists a link for 90 days, so a daily check that fails for longer loses opt-outs.
- **A new error code, sync status or provider goes live in MyTuums first**, the reverse of the usual order:
  MyTuums answers `UNAVAILABLE` to one it does not know. A new optional field is safe.
- **A resume queues every sync row of the account**, because an empty `next_sync_at` means
  "paused" and nothing else. The wait is also Steam's day, whatever the provider.

## TFT's own data

- **The names come from Data Dragon, through a file that only grows**:
  `apps/stats-web/src/riot-names.json`. Data Dragon drops old sets, but we keep a match for 13 months, so
  a sync never removes a name. [Run it](operations.md#update-riots-names) when a set comes out.

- **Riot changed the files on 1 December 2026**, with
  [Set 19.1](https://developer.riotgames.com/docs/tft): their names, schemas and image sizes, and
  when they come out. Build for the new ones only.
