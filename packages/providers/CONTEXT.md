# `packages/providers`

The clients for Steam, Riot, Chess.com and IGDB, and a mock that stands in for all of them. The clients run in
a Worker; only the mock needs Node. The design is in [TRD.md](../../TRD.md), "Auth &
security".

| File                     | Owns                                                                                |
| ------------------------ | ----------------------------------------------------------------------------------- |
| `src/http.ts`            | every request: time and size limits, no redirects, `ProviderError`                  |
| `src/steam-openid.ts`    | the Steam sign-in URL, and the check of the proof that comes back                   |
| `src/steam-web-api.ts`   | names, libraries, achievements, and the signs of a private or hidden one            |
| `src/igdb-external.ts`   | which IGDB game a Steam app is, and the Twitch token for asking                     |
| `src/riot-rso.ts`        | the Riot sign-in URL, and the exchange of its code for an account                   |
| `src/riot-api.ts`        | Riot's hosts, and its accounts, ranks and matches                                   |
| `src/riot-account.ts`    | the shape of a Riot account, for both files above                                   |
| `src/chesscom-oauth.ts`  | the Chess.com sign-in URL, and the exchange of its code for an account              |
| `src/chesscom-pubapi.ts` | the profile and the statistics of a Chess.com player, by name                       |
| `src/types.ts`           | `Lookup`: found, private or missing                                                 |
| `src/mock-server.ts`     | the mock of every provider; the SteamID, App ID, PUUID or username picks the answer |

## Invariants

- **A client returns an answer or throws `ProviderError`.** "Private" and "missing" are
  answers. The error has a few fixed fields and no `cause`, because the text of a
  failed request can quote its URL, which holds the Steam key.
- **An incomplete answer is an error.** A library cut short, or empty when Steam counts
  games in it, must not pass for one that lost its games. Only an answer with nothing in it
  means private: that hides the library, and deletes it a week later.
- **Steam's achievements are private only with `x-eresult: 15` and nothing in the answer.** Always send
  `max_achievements`, or Steam leaves unlocked ones out.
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
- **`exchangeChesscomCode` reads the ID token alone**, asks for `openid profile` and nothing more, and never
  reads, returns or logs the access and refresh tokens that come with it. Chess.com has no address that says
  whose token it is.
- **Chess.com's public API is asked serially, with our contact address in the `User-Agent`** and the `ETag` of
  the last answer. Never send `If-Modified-Since`: its `Last-Modified` is no HTTP date. A player who is gone
  is `missing`, whatever the reason, and the reason stays in that file.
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
