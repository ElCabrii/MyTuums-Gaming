# Before Phase 1B

What Riot accounts still need. The three Workers, their deploy and the script that tries live data on
preview are built, and tested together on the mock. No hosted environment lets anyone sign in at
Riot yet. The steps that only the owner can take are in [operations.md](operations.md): the
[buckets, queues and secrets](operations.md#set-up-an-environment),
[live data on preview](operations.md#try-live-riot-data-on-preview), and
[opening the sign-in](operations.md#open-riot-linking) once Riot has approved it. Remove a point once
it is done, and this file with the last one.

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

## Keep in mind

- **`PRIVACY_HMAC_KEY` cannot simply be changed.** The opt-outs of 90 days are known by it alone
  ([why](security.md#opting-out)).
- **Nothing is stored of a player who is not linked**, and an unlink or an opt-out deletes the player's
  side of every match, shared ones too ([the decision](../TRD.md#decisions-log)). The database refuses a
  side without an account. A feature that shows the other players of a match needs a new decision.
- **MyTuums must read `endedLinkIds` before linking opens.** That is how it learns of an opt-out and
  deletes the posted cards ([the decision](../TRD.md#decisions-log)). An older version ignores the list.
  Gaming lists a link for 90 days, so a daily check that fails for longer loses opt-outs.
- **A new error code or sync status goes live in MyTuums first**, the reverse of the usual order:
  MyTuums answers `UNAVAILABLE` to one it does not know. A new optional field is safe.
- **A resume queues every sync row of the account**, because an empty `next_sync_at` means
  "paused" and nothing else. The wait is also Steam's day, whatever the provider.

## TFT's own data

- **Riot changed the files on 1 December 2026**, with
  [Set 19.1](https://developer.riotgames.com/docs/tft): their names, schemas and image sizes, and
  when they come out. Build for the new ones only.
