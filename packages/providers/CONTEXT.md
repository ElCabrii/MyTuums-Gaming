# `packages/providers`

The clients for Steam, Riot, FACEIT and IGDB, and a mock that stands in for all of them. The clients run in
a Worker; only the mock needs Node. The design is in [TRD.md](../../TRD.md), "Auth &
security".

| File                   | Owns                                                                             |
| ---------------------- | -------------------------------------------------------------------------------- |
| `src/http.ts`          | every request: time and size limits, no redirects, `ProviderError`               |
| `src/steam-openid.ts`  | the Steam sign-in URL, and the check of the proof that comes back                |
| `src/steam-web-api.ts` | names, libraries, achievements, and the signs of a private or hidden one         |
| `src/dota2-api.ts`     | Dota 2 in Steam's Web API: a player's history, their own line of a match, heroes |
| `src/igdb-external.ts` | which IGDB game a Steam app is, and the Twitch token for asking                  |
| `src/riot-rso.ts`      | the Riot sign-in URL, and the exchange of its code for an account                |
| `src/riot-api.ts`      | Riot's hosts, and its accounts, ranks and matches                                |
| `src/riot-account.ts`  | the shape of a Riot account, for both files above                                |
| `src/faceit-oauth.ts`  | the FACEIT sign-in URL, and the exchange of its code for a player                |
| `src/faceit-api.ts`    | FACEIT's players, their lifetime numbers and their own CS2 maps                  |
| `src/types.ts`         | `Lookup`: found, private or missing                                              |
| `src/mock-server.ts`   | the mock of every provider; the ID that is asked about picks the answer          |

## Invariants

- **A client returns an answer or throws `ProviderError`.** "Private" and "missing" are
  answers. The error has a few fixed fields and no `cause`, because the text of a
  failed request can quote its URL, which holds the Steam key.
- **An incomplete answer is an error.** A library cut short, or empty when Steam counts
  games in it, must not pass for one that lost its games. Only an answer with nothing in it
  means private: that hides the library, and deletes it a week later.
- **Steam's achievements are private only with `x-eresult: 15` and nothing in the answer.** Always send
  `max_achievements`, or Steam leaves unlocked ones out.
- **Check the ID of a Dota 2 match.** `GetMatchDetails` has answered `500` since 2024, so a match is asked for by its sequence
  number, which means "start at": the answer can be a match of strangers. Find the player by `account_id`, never by position, and return
  nothing of the other nine.
- **A SteamID64 does not fit a number.** Dota 2's `account_id` comes from it through `BigInt`.
- **`src/dota2-api.ts` stays apart from `src/steam-web-api.ts`**, or `gaming-api` would carry it.
- **Provider text goes through `stripNul`.** Postgres refuses a NUL.
- **An endpoint override must be on this machine**: `assertLoopbackOrigin` refuses any
  other, so no setting can send a key or a proof elsewhere.
- **IGDB is asked for 250 apps at a time**, half of the 500 rows that an answer can
  hold, because an app can have several. A full answer is asked again in halves.
- **Riot leaves out a zero, an empty text and an empty list.** So a number that is absent is 0,
  and a match without a `queueId` is a custom game.
- **Nothing of a custom or tournament game is returned**, only `skipped_custom`: Riot forbids
  showing one that the player did not agree to.
- **`match` holds no PUUID and no name; `participantPuuids` next to it does.** Use that list to
  find the linked players, then drop it. Never store, log or queue it.
- **No Riot token leaves `exchangeRiotCode`.** It returns the account alone, and never asks for
  `offline_access`.
- **A Riot answer and a Riot error both carry the limits** that its headers reported, because
  Riot counts a call that failed too. A 429 that does not say its type is `service`: only
  that method waits.
- **No FACEIT token leaves `exchangeFaceitCode`** either. It asks for `openid` alone, and refuses a sign-in
  whose return address lacks FACEIT's `iss`. FACEIT leaves the `nonce` out of its ID token, so only a
  wrong one is refused.
- **Never read `Team` or `Winner` of a FACEIT map**: the first holds the nickname of a captain, and the second
  can be the ID of a player. A test looks for both in what is returned.
- **FACEIT's lifetime numbers are `Matches` and `Average K/D Ratio`**, not `Total Matches` and `K/D Ratio`, which
  count something else. Percentages are rounded, because MyTuums refuses one that is not whole.
- **A map that FACEIT garbled is skipped**, and the page still counts as full, so the next one is read. A page
  without one good line is an error. Lifetime numbers that are garbled are null.
- **A `404` of FACEIT means "missing" only when it is JSON.** Any other comes from a gateway.
- **`getAccountByRiotId` is for the seed script of preview alone.** A name proves nothing: people link
  by signing in.
- **An account and its matches can be on different hosts.** `RIOT_PLATFORMS` says which.
- **Keep the IGDB client between uses.** It holds the Twitch token, and drops one that
  IGDB refuses.
- **Teach the mock every new request**, in the same change. No test calls a live
  provider.

## Commands

| Command                                             | What it does                          |
| --------------------------------------------------- | ------------------------------------- |
| `pnpm --filter @mytuums-gaming/providers mock`      | starts the mock on `127.0.0.1:3019`   |
| `pnpm --filter @mytuums-gaming/providers test:unit` | runs the clients against stub answers |
