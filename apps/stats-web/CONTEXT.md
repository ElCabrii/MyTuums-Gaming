# `apps/stats-web`

The only public Worker, `stats.mytuums.com`. It renders every page on the server with
Hono JSX, in English and French. The design is in [TRD.md](../../TRD.md).

| File                                   | Owns                                                              |
| -------------------------------------- | ----------------------------------------------------------------- |
| `src/handler.ts`, `src/access.ts`      | what every request passes: host, Access, method, headers, the log |
| `src/app.tsx`                          | the routes, the health checks, the text files                     |
| `src/profiles.tsx`                     | the pages of real players: the gate, the cache, the refresh       |
| `src/opt-out.tsx`                      | the opt-out through Riot's or FACEIT's sign-in, and its form      |
| `src/client-ip.ts`                     | what the limits of pages and opt-outs count as one visitor        |
| `src/gaming.ts`                        | one call to `gaming-api`: its deadline, and its answer parsed     |
| `src/routes.ts`                        | what those pages share: never listed, same-origin forms           |
| `src/site.ts`                          | the paths, which of them are indexed, the site's name and contact |
| `src/search.ts`                        | the language links of a page, and the sitemap                     |
| `src/pages/`, `src/components/`        | the pages; `layout.tsx` has the `<head>`, the header, the footer  |
| `src/sample-data.ts`                   | the invented player of the sample pages                           |
| `src/format.ts`                        | dates, ranks and queues in both languages                         |
| `src/riot-names.ts`, `riot-names.json` | champions and traits in both languages, from Data Dragon          |
| `messages/en.json`, `messages/fr.json` | every text a visitor reads                                        |
| `client/`                              | the styles, the font and one optional script (theme, Show more)   |
| `public/`                              | files served as they are, and `_headers` and `.assetsignore`      |
| `wrangler*.jsonc`                      | one configuration per environment; `wrangler.jsonc` is local only |
| `tests/`, `scripts/check-pages.ts`     | the unit tests, and the check in a real browser                   |

## Invariants

- **The sample player can never be a real one.** A Riot tag line has three to five
  characters and `#SAMPLE` has six. A sample is `noindex`, stays out of the sitemap and
  has no structured data. No text offers to claim a profile: profiles are opt-in.
- **`PUBLIC_PROFILE_SCOPE` is the ceiling, and each provider has its own flag below it.** Without
  `opted-in`, the address of any player is a 404 and `gaming-api` is never asked. CS2 also needs
  `FACEIT_LINKING_STATUS=live`. Riot also needs `RIOT_LINKING_STATUS=live` in production; elsewhere its
  pages show the accounts of the seed script. Without its flag, a provider's opt-out has no address.
- **The home page, the terms and the footer follow the same flags**, mostly through `openSources()` in
  `src/site.ts`: they name FACEIT only while it is open. **The privacy notice describes Riot and FACEIT whatever
  their flags**, because closing one keeps what is stored; only its first section follows them. It describes Dota 2 too, which has no page here.
- **The opt-out page puts what a person can do alone before our address.** While Riot is closed, it says what
  Riot's section will hold, because Riot reviews this page. Riot or
  FACEIT on `live` needs Steam on `live`: no text exists for one without it, and `src/handler.ts` refuses it.
- **`resolveProfile`, or `resolveCs2Profile`, answers before the cache is read, on every request.** So an opt-out or a pause
  shows at once, whatever is cached. Never move the cache in front of it.
- **`PAGE_LIMIT` answers before that**, because it opens a database connection: 120 a minute for
  each IPv4 address or IPv6 `/64`, then a `429`. It is in `resolve()` and `resolveCs2()`, one of which
  profiles, matches and the refresh all pass. Without the binding, all are refused. The sample pages ask nothing and have no limit.
- **The key of a cached page has the release, the address, the cursor, `accountId`, `rev` and
  `privacyEpoch`.** It lives 5 minutes at most, 30 seconds while a sync waits or runs, because a sync
  that fails does not raise `rev`, and never past `nextRefreshAt`, or the refresh button would stay closed.
- **A page about one person is `noindex` and `no-store`**, in production too, and never in the sitemap.
  Browsers keep no copy: only the Worker's own cache does.
- **Only a profile, to refresh it, and the two return addresses of the opt-out take a `POST`**:
  `/opt-out/callback` for Riot and `/opt-out/faceit/callback` for FACEIT. `Origin` must be this site. There is no cookie, so nothing else protects a form.
  `REFRESH_LIMIT` counts both, each under its own key: a refresh for each IP address, an opt-out for
  each IPv4 address or IPv6 `/64`.
- **A `GET` of a return address changes nothing.** It has `referrer-policy: same-origin`, because the
  provider's code is in its address, and under `no-referrer` its form would send `Origin: null` and be refused.
- **The opt-out starts from a link.** `form-action 'self'` stops a form that is redirected to
  another site.
- **FACEIT has one return address for both languages**, `/opt-out/faceit/callback`, because its client can have only
  one. The language comes from the `state`, and only words the page in the wrong language when somebody changed it:
  `gaming-api` checks the signature.
- **A CS2 nickname in another case is a 404**, never a redirect, which would tell whose it is.
- **When `gaming-api` does not answer, the page is a 503**, never a 404 and never an older copy.
- **A match page shows the profile's own side and nobody else**, not even without a name. The
  contract carries no other player.
- **A page never says how long ago something was**, because it can wait in a cache: write the date.
- **`src/riot-names.json` is written by `sync-ddragon` and only grows**, because Data Dragon forgets a
  TFT set while its matches are kept for 13 months. It leaves out each name that `nameFromId` gets right,
  so a change to that function needs a sync of every set in the file.
- **"Unranked" and a CS2 level need a finished sync.** Before the first one, the profile says that nothing was read.
- **Every address without a page gets the same 404**, a hidden player included. It never
  says why, and a redirect there would tell them apart.
- **Production serves files without the Worker**, with the headers of `public/_headers`.
  Preview must keep `run_worker_first: true`, because its Worker checks Access. A new
  public file needs a route in `src/app.tsx` and a cache rule in `public/_headers`.
- **Every page works without JavaScript**, and loads nothing inline or from another site:
  the CSP refuses both. The site sets no cookie.
- **The path alone picks the language.** No cookie and no `Accept-Language` is read.
- **French punctuation has its own spaces:** `\u00a0` before `:`, and `\u202f` before `;`,
  `!` and `?`, written as escapes in `fr.json` so that they stay visible. Text that code
  joins with `": "` breaks this: use a message.
- **The look is that of MyTuums.** `client/styles.css` copies the tokens of its shadcn preset,
  and `src/components/ui.tsx` the classes of its buttons, badges and cards. Change them there
  first. MyTuums has no tooltip, so ours is the official one of the same preset, `base-maia`.
  Two things differ: `--win` and `--loss` are ours, and a badge is 24 px high instead of 20,
  because it opens a tooltip and WCAG 2.5.8 wants that size.
- **Secondary explanations go in a tooltip**, which CSS alone opens on hover, tap or focus.
- **What a visitor opens stays in the address:** the game is in the path, and "Show more" is
  `?matches=all`. The script only saves the page load.
- **The home page says only what is true today:** Steam works when `STEAM_LINKING_STATUS` is
  `live`, CS2 when `FACEIT_LINKING_STATUS` is, and Riot's games wait for its approval. `public/og.svg` cannot follow that status.
- **Every footer says that we are not affiliated with Riot Games or Valve**, nor with
  ESL FACEIT Group once FACEIT is open, before Riot's own
  notice, which stays word for word.
- **A rank chart has straight lines and square marks**, and a single week shows as one mark.
  It has twelve weeks at most, which is what a phone can hold. From Master up, its lines are points,
  100 apart, because Riot has no divisions there.
  Its tooltips open above the plot: over it, they would cover the weeks beside them.
- **The Elo chart has a point for each day, up to 13 months of them**, too close for a tooltip each. It has six lines at
  most, whatever Elo FACEIT gives. It says its range
  in words to a screen reader, dates both ends, and marks each day only while the marks cannot touch.
- **No logo of FACEIT is shown**, only its name.
- **No logo of Riot Games, League of Legends or Teamfight Tactics is ever shown**, only their names
  in plain text. The agreement of Riot's developer portal lists "Use any of our official logos"
  under "Please Don't", so the owner had them removed on 2026-12-26. Steam's logo stays, in
  `src/components/logo.tsx`. It comes from Wikimedia Commons (`Steam logo.svg`).
- **`public/og.png` is `public/og.svg`** drawn by a browser with the site's own font.
- **`public/mytuums-60.png` is `public/icon.svg`** at 60 by 60, the logo that Riot shows on its sign-in.
- **`/live` names the version that answers**, by its tag or else its ID, so that a deploy
  can wait for its own.

## Commands

Start each with `pnpm --filter @mytuums-gaming/stats-web`. The others read what `build`
writes, so build first.

| Command        | What it does                                                                         |
| -------------- | ------------------------------------------------------------------------------------ |
| `build`        | compiles the messages and the browser files, and bundles the Worker without a deploy |
| `dev`          | builds once, then serves `http://localhost:3011`                                     |
| `check:pages`  | opens every page of the running server in a browser, in about a minute               |
| `sync-ddragon` | adds the names of new champions and TFT sets to `src/riot-names.json`                |

`check:pages` needs `agent-browser`. It opens the pages that need no player: look at those of a real one by hand. Run it after a visual change. In both languages, both
themes and seven widths, it looks for sideways scrolling, text wider than its box, a word
cut in two, a header on two rows, a box with a border inside another, a tooltip that stays
closed, leaves the page or covers a week of a chart, targets under 24 px, console errors, failed or foreign requests,
cookies and axe violations.

The steps for Riot's domain check, `RIOT_VERIFY_TOKEN`, are in
[docs/operations.md](../../docs/operations.md#prove-the-domain-to-riot).
