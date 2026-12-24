# `apps/stats-web`

The only public Worker, `stats.mytuums.com`. It renders every page on the server with
Hono JSX, in English and French. The design is in [TRD.md](../../TRD.md).

| File                                   | Owns                                                              |
| -------------------------------------- | ----------------------------------------------------------------- |
| `src/handler.ts`, `src/access.ts`      | what every request passes: host, Access, method, headers, the log |
| `src/app.tsx`                          | the routes, the health checks, the text files                     |
| `src/site.ts`                          | the paths, which of them are indexed, the site's name and contact |
| `src/search.ts`                        | the language links of a page, and the sitemap                     |
| `src/pages/`, `src/components/`        | the pages; `layout.tsx` has the `<head>`, the header, the footer  |
| `src/sample-data.ts`                   | the invented player of the sample pages                           |
| `src/format.ts`                        | dates, numbers and ranks in both languages                        |
| `messages/en.json`, `messages/fr.json` | every text a visitor reads                                        |
| `client/`                              | the styles, the font and the optional theme script                |
| `public/`                              | files served as they are, and `_headers` and `.assetsignore`      |
| `wrangler*.jsonc`                      | one configuration per environment; `wrangler.jsonc` is local only |
| `tests/`, `scripts/check-pages.ts`     | the unit tests, and the check in a real browser                   |

## Invariants

- **The sample player can never be a real one.** A Riot tag line has three to five
  characters and `#SAMPLE` has six. A sample is `noindex`, stays out of the sitemap and
  has no structured data. No text offers to claim a profile: profiles are opt-in.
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
- **`/live` names the version that answers**, by its tag or else its ID, so that a deploy
  can wait for its own.

## Commands

Start each with `pnpm --filter @mytuums-gaming/stats-web`. The others read what `build`
writes, so build first.

| Command       | What it does                                                                         |
| ------------- | ------------------------------------------------------------------------------------ |
| `build`       | compiles the messages and the browser files, and bundles the Worker without a deploy |
| `dev`         | builds once, then serves `http://localhost:3011`                                     |
| `check:pages` | opens every page of the running server in a browser, in about a minute               |

`check:pages` needs `agent-browser`. Run it after a visual change. In both languages, both
themes and five widths, it looks for sideways scrolling, text wider than its box, a header
on two rows, targets under 24 px, console errors, failed or foreign requests, cookies and
axe violations.

## Riot's domain check

Riot asks for a text at `/riot.txt` to prove who owns the domain. Put it in
`RIOT_VERIFY_TOKEN` of `wrangler.production.jsonc` and deploy. It is public, not a secret,
and a value typed in the dashboard is lost at the next deploy. Once Riot has verified the
domain, empty it and deploy again: `/riot.txt` is then a 404.
