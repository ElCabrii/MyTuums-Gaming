# Security

What protects the service, and where each check lives. To report a problem, see
[SECURITY.md](../SECURITY.md).

## Trust boundaries

| Who sends it                              | What is checked                                                        | Where                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| a visitor of the public site              | the address, the method and, in preview, Access                        | `apps/stats-web/src/handler.ts`                                              |
| a form of the public site                 | that it comes from this site, its size and how often it is sent        | `apps/stats-web/src/routes.ts`, `profiles.tsx` and `opt-out.tsx`             |
| another Worker, over its binding          | who it is, its environment, the method it may use, and its input       | `apps/gaming-api/src/rpc.ts`                                                 |
| Steam, through the person's browser       | the sign-in proof, below                                               | `packages/providers/src/steam-openid.ts`                                     |
| Riot, through the person's browser        | the sign-in code, below                                                | `packages/providers/src/riot-rso.ts`, `apps/gaming-api/src/opt-out.ts`       |
| Chess.com, through the person's browser   | the sign-in code, below                                                | `packages/providers/src/chesscom-oauth.ts`                                   |
| Steam, Riot, Chess.com or IGDB, answering | time, size, no redirect, and the shape of the answer                   | `packages/providers/src/http.ts`                                             |
| the database URL and what it opens        | host, port, branch, login, TLS, name, and whose database it says it is | `packages/db/src/database-url.ts`, `packages/db/src/environment-identity.ts` |

`gaming-api` has no address on the internet: no route, no `workers.dev` and no preview URL.

## Steam sign-in

A proof that arrives with the browser can be forged, so all of this must hold:

1. There are only fields that OpenID 2.0 defines, each one once and at most 2 KiB long.
2. It is a positive answer (`id_res`) of OpenID 2.0.
3. It names Steam's endpoint, letter for letter.
4. It was made for exactly the return address of this sign-in.
5. The claimed ID is a Steam account, and the same as the identity.
6. Steam signed every field that matters: endpoint, claimed ID, identity, return address,
   nonce and handle.
7. The nonce was made within five minutes of now.
8. Steam confirms the signature when Gaming asks it directly, at the fixed address
   `https://steamcommunity.com/openid/login`. A redirect, five seconds without an answer, more
   than 4 KiB, or two verdicts count as no.
9. The nonce was never used before. Its hash is stored in the same transaction as the link,
   for 24 hours.

MyTuums ties the sign-in to the person's session with a `state` of its own, before it calls
Gaming. Apart from that hash, Gaming keeps only the account's ID and name.

## Riot sign-in

`RIOT_LINKING_STATUS` opens it. The code that comes back with the browser is worth nothing alone:

1. Gaming exchanges it directly at `https://auth.riotgames.com/token`, with the exact return address
   and the PKCE verifier of this sign-in. Riot takes a code once.
2. Gaming proves who it is with a JWT that it signs with its own key for each exchange, valid for 60
   seconds (`private_key_jwt`). Riot's ready-made one lasts 100 years, so it is never used. `gaming-api`
   has no Riot client secret.
3. The ID token must name Riot, our client and the `nonce` of this sign-in, and not have ended more
   than a minute ago. It comes straight from
   Riot over TLS, so its signature is not checked again (OpenID Connect Core, 3.1.3.7).
4. The access token is used once, to ask Riot whose account it is.

Only the account's ID and name leave that function. The three tokens are dropped, and the scope is
`openid` alone. No error holds the code, a token, the assertion or the key.

## Chess.com sign-in

`CHESSCOM_LINKING_STATUS` opens it. It works as Riot's does, with these differences:

1. Gaming exchanges the code at `https://oauth.chess.com/token`, with the exact return address and the PKCE
   verifier. PKCE is what protects the exchange; a client secret is sent too when Chess.com gave one. Five
   seconds without an answer, more than 32 KiB or a redirect count as no answer.
2. The ID token must name Chess.com (`iss`), our client alone (`aud`, and `azp` if it is there) and the `nonce`
   of this sign-in, not have ended more than a minute ago, and hold a `sub` and a `preferred_username` of letters,
   digits, `_` and `-`. It comes straight from Chess.com over TLS, so its signature is not checked again
   (OpenID Connect Core, 3.1.3.7).
3. **The access and refresh tokens are never read.** The scope is `openid profile`, never `email` or one of the
   `chess.*` scopes.

`sub` is the account. The username only finds it in the public API, and can pass to somebody else, so the
first sync pins Chess.com's `player_id`. A new sign-in clears it, because that proves who has the name now.
An account that Chess.com closed is only "not found" here: the reason, which can be cheating, is neither
stored, shown nor logged.

## Opting out

Whoever opts out has no session, so `gaming-api` makes everything that the sign-in needs.

- **The `state` is signed** with `PRIVACY_HMAC_KEY` and ends after 30 minutes. The PKCE verifier and
  the `nonce` are made from it with the same key, each for its own purpose, so nothing is stored and
  no cookie is set. Whoever sees the address of the sign-in cannot make them.
- **Riot takes a code once**, so a confirmation that is sent twice does nothing the second time.
- **The person confirms on a page of ours.** What a browser or a scanner opens by itself changes
  nothing.
- **The answer is the same for an account that we never had.**
- **What is kept is an HMAC of the account's ID**, in `suppression` and for 90 days in the journal,
  a private EU bucket. Without the key, nobody can test an ID against it.

So `PRIVACY_HMAC_KEY` must last. With another one, a new link no longer finds the opt-out that it
ends, and the journal no longer finds its accounts after a restore. `KEY_VERSION` in
`apps/gaming-api/src/opt-out.ts` says how to change it.

## The public site

- **It holds no secret:** no database URL and no key. A test reads its wrangler files for one,
  and ESLint refuses an import of `db`, `providers` or `gaming-api`. Whoever broke into it
  could ask only what `StatsPublicService` answers to everyone.
- **The policy starts from `default-src 'none'`.** Scripts, styles and fonts come from the
  site itself, nothing runs inline, no other site can frame it, and it sets no cookie.
- **Production files get the same headers** from `apps/stats-web/public/_headers`. A test
  compares the two lists.
- **No page about a player is listed by search engines**: a snippet would outlive an opt-out
  ([the decision](../TRD.md#decisions-log)).
- **A profile that is unknown, private, paused or opted out is the same 404**, so nobody can
  tell that a person opted out. The reason stays in `publicationDecision()`.
- **That is asked of the database on every request**, before the cache, so a page that is still cached
  is never shown after an opt-out. `PAGE_LIMIT` comes first: 120 a minute for each IPv4 address or
  IPv6 `/64`, then a `429` without a question to the database. That slows one host, but not many
  hosts together.
- **Two forms change something**: the refresh of a profile and the end of an opt-out. The browser's
  `Origin` must be this site. `REFRESH_LIMIT` limits both: the refresh for each IP address, and
  the end of an opt-out for each IPv4 address or IPv6 `/64`. The refresh also has a limit for each
  account.
- **`/health` opens a connection at most once every five seconds** for each running copy of
  the Worker while all is well, however often it is asked.

## Access on preview

Cloudflare Access protects preview, and the Worker verifies it again, so a wrong route or DNS
record exposes nothing. The token of a request must:

- be signed with RS256 by a key of the Access team, and no other algorithm;
- name the team as its issuer and this one application as its audience;
- have an end date that has not passed, and be at most 16 KiB long.

The keys are kept for ten minutes. A token with an unknown key loads them again, at most once
every 30 seconds. Anything else is a `403` that does not say why, and a missing setting is a
`500` for everyone, never an open door.

## Database logins

- **The Worker's login can only read and write rows.** It owns nothing and inherits nothing,
  not even `pg_read_all_data`. Each deploy takes back every right and grants exactly the ones
  it needs, [table by table](postgres-design.md#rights-of-the-app-login).
- **The Worker checks that itself** on the first connection of each copy: the right service,
  the right environment, and a login that can do no more. If not, it answers `UNAVAILABLE`.
- **`PUBLIC` loses `TEMPORARY`** on this database at every deploy. Postgres would otherwise
  let every login create temporary tables.
- **`PUBLIC` must also lose `CONNECT`**, because preview shares its cluster with MyTuums and
  Postgres lets every login open every database. No code does this. The owner does it
  [when they create the database](operations.md#1-the-roles-and-the-database), which keeps
  MyTuums's logins out of this one. The other way round, `gaming_app` can still open MyTuums's
  preview database, though it can read no table there. Closing that needs a `grant connect` to
  MyTuums's own login first ([TRD.md](../TRD.md#open-questions), question 1).
- **The migration login stays on the owner's machine.** No Worker and no CI job has it.
- **One script writes to a hosted database, in preview only**: `packages/db/scripts/seed-preview-riot.ts`,
  with the app login ([how it is used](operations.md#try-live-riot-data-on-preview)). It stands in for
  Riot's sign-in, which no deployed Worker imitates.

## Secrets

- Only the `gaming-api` and `gaming-ingest` Workers hold secrets, set with `wrangler secret put`.
  Local ones are in the `.dev.vars` of each, which git ignores, and are fake.
- `gaming-api` has the key that signs in at Riot and the one that hashes opt-outs, but no key of
  Riot's API. It has Steam's key, for the name of a new link.
- `CHESSCOM_CLIENT_ID`, and `CHESSCOM_CLIENT_SECRET` if there is one, are on `gaming-api` alone.
- `gaming-ingest` has the keys of the APIs of Riot, Steam and IGDB, and the database, but no key that
  signs anyone in or hashes opt-outs, and no access to their journal.
- CI has none. The deploy uses the owner's own `gh` and wrangler logins.
- An error about a database URL says what is wrong with it, never what it is.
- To change one, set the new value, which takes effect at once, and then end the old one at its
  source. A later [rollback](operations.md#roll-back) can bring the old value back.
- No setting can send a key elsewhere: another address for Steam, Riot, Chess.com or IGDB is accepted only
  outside preview and production, and only on the same machine.

## Logs

`packages/observability` is the only way to write a line. It has a closed list of fields, none
of which can hold an ID, a name, an address with its query, an error message, SQL or a
secret. Each value is checked again when it is written, and a wrong one becomes `[redacted]`.
Cloudflare's own request logs and traces are off.
