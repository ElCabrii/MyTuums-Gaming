# Operations

How the hosted environments are set up, deployed and repaired. Only the owner does any of
this, and a paid resource needs their approval first.

## Resources

|               | Preview                                                                               | Production                                                                                         |
| ------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| Site          | `preview-stats.mytuums.com`, behind Access                                            | `stats.mytuums.com`                                                                                |
| Workers       | `mytuums-gaming-preview-api`, `mytuums-gaming-preview-stats`                          | `mytuums-gaming-production-api`, `mytuums-gaming-production-stats`                                 |
| Postgres 18   | the database `mytuums_gaming` on MyTuums's own preview branch, `5cvdpl88im3b`: **$0** | its own PlanetScale cluster `mytuums-gaming`, one PS-5 node, branch `8turrfs1kds0`: **$5 a month** |
| EU R2 buckets | `mytuums-gaming-preview-public`, `mytuums-gaming-preview-state`                       | `mytuums-gaming-production-public`, `mytuums-gaming-production-state`                              |

One node has no standby: while PlanetScale repairs or resizes it, the database is away.

The wrangler files and `packages/db/pg-environments.json` are the source of truth. The
account, zone and Access team are in [TRD.md](../TRD.md#infrastructure).

## Configuration

`pnpm docs:check` compares the names with the preview and production wrangler files.

<!-- docs:check=worker-variables -->

| Name                   | Worker                        | What it does                                                                            |
| ---------------------- | ----------------------------- | --------------------------------------------------------------------------------------- |
| `ENVIRONMENT`          | all                           | `development`, `test`, `preview` or `production`                                        |
| `MAINTENANCE_MODE`     | `gaming-api`, `gaming-ingest` | `off` or `writes-blocked` ([freeze](#freeze-writes-or-pause-the-providers))             |
| `INGEST_MODE`          | `gaming-api`, `gaming-ingest` | `on` or `paused`                                                                        |
| `DATABASE_URL`         | `gaming-api`, `gaming-ingest` | secret: the app login on the pooled port `6432`, with `sslmode=require`                 |
| `STEAM_WEB_API_KEY`    | `gaming-api`                  | secret                                                                                  |
| `IGDB_CLIENT_ID`       | `gaming-api`                  | secret, from a Twitch application of its own, not the one MyTuums uses                  |
| `IGDB_CLIENT_SECRET`   | `gaming-api`                  | secret, from the same application                                                       |
| `RIOT_API_KEY`         | `gaming-ingest`               | secret: Riot's Personal key in preview, the Production key in production                |
| `RIOT_LINKING_STATUS`  | `gaming-api`, `stats-web`     | `coming-soon` or `live` ([when to change it](#open-riot-linking))                       |
| `STATS_ORIGIN`         | `gaming-api`, `stats-web`     | the only address the site answers on, and where Riot sends people back after an opt-out |
| `ACCESS_MODE`          | `stats-web`                   | `access` in preview, `public` in production                                             |
| `ACCESS_TEAM_DOMAIN`   | `stats-web`                   | preview only: the Access team                                                           |
| `ACCESS_AUDIENCE`      | `stats-web`                   | preview only: the audience tag of the Access application                                |
| `PUBLIC_PROFILE_SCOPE` | `stats-web`                   | which profiles can be public at most: `sample` or `opted-in`                            |
| `STEAM_LINKING_STATUS` | `stats-web`                   | `coming-soon` or `live` ([when to change it](#open-steam-linking))                      |
| `RIOT_VERIFY_TOKEN`    | `stats-web`                   | the text at `/riot.txt` ([how it is used](#prove-the-domain-to-riot))                   |

`gaming-api` takes three more secrets once Riot linking is open: `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY`
and `PRIVACY_HMAC_KEY` ([how](#open-riot-linking)).

`stats-web` takes no secret. Its binding `REFRESH_LIMIT` lets each IP address refresh 20 profiles a
minute, counted by each Cloudflare location. Its `namespace_id`, `1001` in preview and `1002` in
production, must be one of a kind in the Cloudflare account.

A value typed in the Cloudflare dashboard is lost at the next deploy, except for a secret.

## Set up an environment

Once for each environment, in this order.

### 1. The roles and the database

Connect to port `5432` as PlanetScale's default role, `postgres`. Create the roles with SQL,
because the dashboard gives a role a name of its own.

```sql
create role gaming_migrator login password '<one password>';
create role gaming_app login password '<another>' connection limit 5;
-- Postgres gives a database only to a role that you may become.
grant gaming_migrator to current_user with set true;
create database mytuums_gaming owner gaming_migrator
  locale_provider builtin builtin_locale 'C.UTF-8' template template0;
-- MyTuums's logins share the preview cluster. Without this they can open this database.
revoke connect on database mytuums_gaming from public;
```

- The locale can never be changed later.
- Grant `gaming_app` nothing, not even `pg_read_all_data`: the Worker refuses to run with a
  login that can do more than its job. Each deploy gives it exactly the rights it needs.
- The limit of 5 is for the shared preview cluster. Leave it out in production.
- A login is written `<role>.<branch>` in a database URL.

Done on 2026-12-25 for both environments. `packages/db/pg-environments.json` records the host,
the branch, the database and the roles, written without `.<branch>`. Any other database URL is
refused, so a change of one of them starts there.

The privacy policy promises that backups are gone within 90 days (`privacy_keep_backup` in
`apps/stats-web/messages/en.json`). In production, check it now and whenever a backup or a
schedule is added:

- [x] On the **Backups** page of `mytuums-gaming`, nothing is kept for more than 90 days, and no
      backup has **Prevent backup deletion** on. PlanetScale's
      [own backups](https://planetscale.com/docs/postgres/backups) last two days, and **Prevent
      backup deletion** was confirmed off on all four backups on 2026-12-26.

### 2. The time limits of PgBouncer

Both are off by default. Without them, a Worker that is stopped halfway through a
transaction can leave its locks behind.

- [x] `query_timeout` = 30 seconds (production: 2026-12-25)
- [x] `idle_transaction_timeout` = 30 seconds (production: 2026-12-25)

```bash
pscale branch resize mytuums-gaming <branch name> --wait \
  --parameters pgbouncer.query_timeout=30 --parameters pgbouncer.idle_transaction_timeout=30
```

The dashboard has them under Clusters, on the PgBouncers tab. They apply without a restart,
and only to port `6432`, so a long migration is safe.

Preview shares its PgBouncer with MyTuums, which reports both as set since 2026-12-05. Check
them there, and change nothing without looking at MyTuums too.

### 3. The buckets

```bash
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket create \
  mytuums-gaming-preview-public --jurisdiction eu
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket create \
  mytuums-gaming-preview-state --jurisdiction eu
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket lifecycle add \
  mytuums-gaming-preview-state opt-outs opt-out/ --expire-days 90 --jurisdiction eu
```

The jurisdiction can never be changed later. A deploy never creates a bucket. It stops when the
first one is missing, and does not check the second one yet.

`state` holds the journal of [opt-outs](architecture.md#opting-out). Keep it private. The rule is
what deletes an entry after 90 days, as long as a backup could bring the account back: no code does.

### 4. The secrets

Set each secret of the [list above](#configuration). The first one creates the Worker.

```bash
pnpm --filter @mytuums-gaming/gaming-api exec wrangler secret put DATABASE_URL \
  --config wrangler.preview.jsonc
```

### 5. Access, for preview

Create an Access application for `preview-stats.mytuums.com`, with a service token of its
own. Put its audience tag in `ACCESS_AUDIENCE` of `apps/stats-web/wrangler.preview.jsonc`.
While it is empty, preview answers `500` to everyone, and a deploy stops.

### 6. No analytics on the stats site

Cloudflare adds Zaraz, and Google Analytics with it, to every page of the zone. One
Configuration Rule, `Stats site: no Zaraz, no Web Analytics`, turns Zaraz and Web Analytics
(RUM) off for `stats.mytuums.com` and `preview-stats.mytuums.com`.

- [x] It is on, under **Rules** of `mytuums.com`, and names both hosts (2026-12-25).

Then [deploy](#deploy), with a dry run first.

## Deploy

Sign in to `gh` and to wrangler. Set `MIGRATION_DATABASE_URL` to the address of the migration
login of that environment, on the direct port `5432`. Then:

```bash
pnpm --filter @mytuums-gaming/db run deploy -- --target=production --dry-run
pnpm --filter @mytuums-gaming/db run deploy -- --target=production
```

Keep the word `run`: without it, pnpm starts its own `deploy` command.

It first checks everything below. A dry run makes the same checks and changes nothing. It
prints the commit, the CI results, the versions and modes that are live, and the migrations
to run.

| Check                                                                        | Preview     | Production |
| ---------------------------------------------------------------------------- | ----------- | ---------- |
| the git tree is clean                                                        | stops       | stops      |
| the commit is `main` on GitHub                                               | not checked | stops      |
| `Verify` and `Postgres suites` passed on exactly this commit                 | warns       | stops      |
| writes are not frozen, or a flag says what to do                             | stops       | stops      |
| `MIGRATION_DATABASE_URL` opens the recorded database, as its migration login | stops       | stops      |
| every migration still to run is dated after those that already ran           | stops       | stops      |
| `gaming-api` has its four secrets, and its EU bucket exists                  | stops       | stops      |
| `ACCESS_AUDIENCE` is set                                                     | stops       | not needed |

Then it builds, migrates the database, reads the live modes again, and deploys `gaming-api`
and then `stats-web`, each tagged with the commit. Wrangler bundles the files on disk, whatever
the tag says, so leave the checkout alone until the end: before each step the deploy checks
again that the git tree is clean and still at that commit, and stops if not.

It ends only once that commit answers.
Cloudflare has to confirm it for `gaming-api`. In production `/live` must name it and
`/health` must say `ok`. Access protects preview, so open
`https://preview-stats.mytuums.com/health` yourself.

A migration that waits ten seconds for a table gives up, because every other query on that
table waits behind it. The deploy then stops with `lock timeout`, and the database is as it was.

A deploy that stops halfway can be run again. When the new version still does not answer after
two minutes, it fails, and the old one may need to [come back](#roll-back).

**Never run a raw `wrangler deploy` of `gaming-api` or `gaming-ingest`.** It writes the `off` and `on` of the
wrangler file over the live modes, which ends a freeze.

### Freeze writes or pause the providers

Both modes stay as they are at the next deploy, unless a flag changes them. While writes are
frozen, a deploy without `--maintenance` stops.

| Flag                           | What stops                                                                                                 | What goes on                                 |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| `--maintenance=writes-blocked` | every change that MyTuums asks for, starting a link included, which gets `MAINTENANCE`, and the whole Cron | reading, and the public site                 |
| `--ingest=paused`              | the Cron's calls to Steam and IGDB, and a refresh that a person asks for                                   | linking, unlinking, and the Cron's deletions |

`--maintenance=off` and `--ingest=on` end them. Keep a freeze short: it also stops the
deletions that the privacy policy promises.

If the live modes cannot be read, a deploy stops, because writes may be frozen. Passing both
flags deploys anyway.

## Roll back

A rollback puts an older version of one Worker back within seconds. A version holds the code,
the files, the variables **and the secrets** of its time. The database stays as it is.

1. List the versions. The tag of each one is its commit. Cloudflare keeps the last 100.

   ```bash
   pnpm --filter @mytuums-gaming/stats-web exec wrangler versions list \
     --config wrangler.production.jsonc
   ```

2. Before you roll back `gaming-api`, look at the version you want. `MAINTENANCE_MODE` and
   `INGEST_MODE` belong to a version, so one from before a freeze **ends the freeze**. If
   writes must stay frozen, fix the code and deploy with `--maintenance=writes-blocked`.

   ```bash
   pnpm --filter @mytuums-gaming/gaming-api exec wrangler versions view <version ID> \
     --config wrangler.production.jsonc
   ```

3. Roll back `stats-web` first and `gaming-api` second, the reverse of a deploy: an older
   `gaming-api` may lack a method that a newer caller uses. That includes MyTuums.

   ```bash
   pnpm --filter @mytuums-gaming/stats-web exec wrangler rollback <version ID> \
     --config wrangler.production.jsonc
   ```

   Do not add `--yes`. Wrangler asks before it brings back a secret that has changed since,
   such as an old database password, and that question is the only warning.

4. Check that `https://stats.mytuums.com/live` names the older commit, and that `/health`
   says `ok`.
5. Revert the change on `main`, or the next deploy brings the problem back.

No migration is ever undone. That is why a migration must leave the version before it
working ([the rule](postgres-design.md#migrations)).

## Prove the domain to Riot

Riot asks for a text at `/riot.txt` to know who owns `stats.mytuums.com`. The text is public.

1. Put it in `RIOT_VERIFY_TOKEN` of `apps/stats-web/wrangler.production.jsonc`, and deploy.
2. Check that `https://stats.mytuums.com/riot.txt` shows exactly that text, then let Riot
   verify it.
3. Empty the variable and deploy again. `/riot.txt` is a 404 while it is empty.

## Open Steam linking

Once MyTuums lets people link Steam, set `STEAM_LINKING_STATUS` to `live` in
`apps/stats-web/wrangler.production.jsonc`, move `LEGAL_UPDATED` in
`apps/stats-web/src/site.ts` with it, and deploy. Until then the site says that it is coming.

## Open Riot linking

Riot gives its sign-in to Production keys only. Once it has approved ours, for each environment:

1. Register both addresses that Riot may send people back to after an opt-out:
   `/opt-out/callback` and `/fr/opt-out/callback` on `STATS_ORIGIN`. MyTuums has its own.
2. Set `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY` (the private key as PKCS#8 PEM or as a JWK) and
   `PRIVACY_HMAC_KEY` (at least 32 random characters, another one in each environment), as
   [the other secrets](#4-the-secrets). Keep a copy of the last one:
   [it cannot simply be changed](security.md#opting-out).
3. In the wrangler file of `gaming-api`, set `RIOT_LINKING_STATUS` to `live` and add the three names
   to `secrets.required`. Without one of them the Worker refuses to run.
4. In that of `stats-web`, set `RIOT_LINKING_STATUS` to `live`, which changes what the pages say and
   opens the opt-out, and `PUBLIC_PROFILE_SCOPE` to `opted-in`, which opens the public profiles.
   Move `LEGAL_UPDATED` in `apps/stats-web/src/site.ts`, and deploy both Workers together.

Back to `coming-soon` stops new links and opt-outs, so a person can then only write to us to opt out.
`PUBLIC_PROFILE_SCOPE` back to `sample` closes every public profile. Accounts that are linked stay.
The Cron still finishes the journal as long as `PRIVACY_HMAC_KEY` is there.

## Logs

Each Worker writes one line per request, message or run to Cloudflare Workers Logs. No line holds an ID, a
name, an address with its query, SQL or a secret ([why](security.md#logs)).

| Event                                       | What it tells                                                                                                                                     |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `steam_cron_completed`                      | the Cron is alive: one line a minute, with its failures. None while writes are frozen                                                             |
| `environment_mismatch`                      | a wrong database, login or caller. Nothing is served until it is fixed; `check` says which                                                        |
| `rpc_failed`, `stats_request_failed`        | something unexpected, with the class and the code of the error                                                                                    |
| `provider_call_failed`, `steam_sync_failed` | Steam or IGDB refused or was too slow. A sync is tried again, later each time, up to a day                                                        |
| `public_profile_served`                     | a page of a real player was served. `cacheHit` says whether it came from the cache                                                                |
| `opt_out_completed`                         | someone came back from Riot to opt out. `outcome` is `done`, `expired` or `unavailable`. It never says whether the account was known              |
| `riot_ingest_completed`                     | a sync ended, with how many matches it stored. With `operation` `schedule`, Riot's Cron is alive: one line a minute, with how many rows it queued |
| `riot_ingest_failed`                        | Riot refused or was too slow, or something unexpected. The sync is tried again, later each time, up to a day                                      |
| `riot_rate_limited`                         | Riot answered 429. `outcome` says whose limit it was. Often, it means that something else uses the key                                            |
| `riot_backfill_step`                        | one step of a backfill: `ok`, `limited` or `stopped`                                                                                              |
| `db_query_failed`, `db_slow_query`          | a query that failed, or took half a second or more                                                                                                |
