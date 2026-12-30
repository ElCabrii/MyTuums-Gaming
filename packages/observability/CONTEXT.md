# `packages/observability`

The only way to write a log line, and what a line may hold. It has no dependency, and
every Worker bundles it.

| File              | Owns                                                                 |
| ----------------- | -------------------------------------------------------------------- |
| `src/events.ts`   | the closed lists of events and fields, and the check of each field   |
| `src/errors.ts`   | `safeErrorDetails`: an error's class, codes and status, nothing more |
| `src/route.ts`    | `sanitizeRoutePath`: a URL as a template such as `/lol/euw/*`        |
| `src/words.ts`    | `isCodeWord`: whether a text is a name from the code                 |
| `src/database.ts` | the events for a failed query and a slow one                         |

## Invariants

- **Fields are a closed list.** None may hold a link ID, SteamID, PUUID, display name,
  URL, message, SQL or secret. A new field needs its check in `FIELD_CHECKS`.
- **`chess_sync_failed` never says why an account is gone.** Chess.com's reason can be an accusation of cheating.
- **Types are not trusted.** Each value is checked again when it is logged: a wrong one
  becomes `[redacted]`, and an unlisted field is dropped.
- **A route word is shown only if `ROUTE_WORDS` lists it.** Anything else logs as `*`,
  and so does everything below a region, `p` or `assets`.
- **Logging never throws**, and never replaces the error it describes.
- **Class and function names reach the logs**, as `errorClass` and as the Cron's
  `operation`. A minified Worker must keep them, which is wrangler's default
  (`keep_names`).

## Command

`pnpm --filter @mytuums-gaming/observability test:unit` plants one value of each kind of
private data in errors and events, and fails when one reaches a line.
