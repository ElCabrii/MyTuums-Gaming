# Operations

How the hosted environments are set up, deployed and repaired. Only the owner does any of
this, and a paid resource needs their approval first.

## Resources

|              | Preview                                                                                          | Production                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Site         | `preview-stats.mytuums.com`, behind Access                                                       | `stats.mytuums.com`                                                                                |
| Workers      | `mytuums-gaming-preview-` and `ingest`, `api` or `stats`                                         | `mytuums-gaming-production-` and `ingest`, `api` or `stats`                                        |
| Postgres 18  | the database `mytuums_gaming` on MyTuums's own preview branch, `5cvdpl88im3b`: **$0**            | its own PlanetScale cluster `mytuums-gaming`, one PS-5 node, branch `8turrfs1kds0`: **$5 a month** |
| EU R2 bucket | `mytuums-gaming-preview-state`                                                                   | `mytuums-gaming-production-state`                                                                  |
| EU queues    | `mytuums-gaming-preview-` and `interactive`, `background`, `interactive-dlq` or `background-dlq` | `mytuums-gaming-production-` and the same four                                                     |

A Durable Object for each Riot key and host, and the Workflow of the backfills come with `gaming-ingest`: its
deploy creates them, in the EU.

`mytuums-gaming-preview-public` and `mytuums-gaming-production-public` also exist in R2, but the
wrangler files no longer name them, and no code ever used them. Keep them while a `gaming-api` from
before that change may have to [come back](#roll-back): its version still names them.

One node has no standby: while PlanetScale repairs or resizes it, the database is away.

The wrangler files and `packages/db/pg-environments.json` are the source of truth. The
account, zone and Access team are in [TRD.md](../TRD.md#infrastructure).

## Configuration

`pnpm docs:check` compares the names with the preview and production wrangler files.

<!-- docs:check=worker-variables -->

| Name                           | Worker                        | What it does                                                                                        |
| ------------------------------ | ----------------------------- | --------------------------------------------------------------------------------------------------- |
| `ENVIRONMENT`                  | all                           | `development`, `test`, `preview` or `production`                                                    |
| `MAINTENANCE_MODE`             | `gaming-api`, `gaming-ingest` | `off` or `writes-blocked` ([freeze](#freeze-writes-or-pause-the-providers))                         |
| `INGEST_MODE`                  | `gaming-api`, `gaming-ingest` | `on` or `paused`                                                                                    |
| `DATABASE_URL`                 | `gaming-api`, `gaming-ingest` | secret: the app login on the pooled port `6432`, with `sslmode=require`                             |
| `STEAM_WEB_API_KEY`            | `gaming-api`, `gaming-ingest` | secret, the same for both: the name of a new link, and the syncs                                    |
| `IGDB_CLIENT_ID`               | `gaming-ingest`               | secret, from a Twitch application of its own, not the one MyTuums uses                              |
| `IGDB_CLIENT_SECRET`           | `gaming-ingest`               | secret, from the same application                                                                   |
| `RIOT_LINKING_STATUS`          | `gaming-api`, `stats-web`     | `coming-soon` or `live` ([when to change it](#open-riot-linking))                                   |
| `FACEIT_LINKING_STATUS`        | all                           | `coming-soon` or `live`, the same in all three ([when to change it](#open-faceit-linking))          |
| `FACEIT_CLIENT_ID`             | `gaming-api`                  | secret, only where FACEIT linking is open: the client to link ([how](#open-faceit-linking))         |
| `FACEIT_CLIENT_SECRET`         | `gaming-api`                  | secret, from the same client                                                                        |
| `FACEIT_OPT_OUT_CLIENT_ID`     | `gaming-api`                  | secret, only where FACEIT linking is open: the client to opt out                                    |
| `FACEIT_OPT_OUT_CLIENT_SECRET` | `gaming-api`                  | secret, from the same client                                                                        |
| `PRIVACY_HMAC_KEY`             | `gaming-api`                  | secret, only where Riot or FACEIT linking is open. Never replace it ([why](security.md#opting-out)) |
| `FACEIT_API_KEY`               | `gaming-ingest`               | secret, only where FACEIT linking is open: the key of its Data API                                  |
| `DOTA2_STATUS`                 | `gaming-api`, `gaming-ingest` | `coming-soon` or `live`, the same in both ([when to change it](#open-dota-2))                       |
| `STATS_ORIGIN`                 | `gaming-api`, `stats-web`     | the only address the site answers on, and where Riot and FACEIT send people back after an opt-out   |
| `ACCESS_MODE`                  | `stats-web`                   | `access` in preview, `public` in production                                                         |
| `ACCESS_TEAM_DOMAIN`           | `stats-web`                   | preview only: the Access team                                                                       |
| `ACCESS_AUDIENCE`              | `stats-web`                   | preview only: the audience tag of the Access application                                            |
| `PUBLIC_PROFILE_SCOPE`         | `stats-web`                   | which profiles can be public at most: `sample` or `opted-in`                                        |
| `STEAM_LINKING_STATUS`         | `stats-web`                   | `coming-soon` or `live` ([when to change it](#open-steam-linking))                                  |
| `RIOT_VERIFY_TOKEN`            | `stats-web`                   | the text at `/riot.txt` ([how it is used](#prove-the-domain-to-riot))                               |

`gaming-api` takes three more secrets once Riot linking is open: `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY`
and `PRIVACY_HMAC_KEY` ([how](#open-riot-linking)).

`gaming-ingest` also takes the keys of Riot's API, as secrets. Riot gives
[each game a key of its own](https://developer.riotgames.com/docs/faqs):

- `RIOT_LOL_API_KEY`: League of Legends, Riot's application `930699`.
- `RIOT_TFT_API_KEY`: Teamfight Tactics, Riot's application `930703`.
- `RIOT_API_KEY`: used for a game that has none of its own. It is all that an environment needs until
  Riot linking opens.

Riot's limits hold for each key. An application more than one for each game, to get more calls, is
forbidden.

`stats-web` takes no secret. It has two rate-limit bindings, which each Cloudflare location counts
apart. Without one, what it limits is refused with a `429`:

- `REFRESH_LIMIT`: each IP address refreshes 20 profiles a minute, and each IPv4 address or IPv6
  `/64` sends the opt-out form 20 times a minute. Its `namespace_id` is `2001` in preview and `2002`
  in production.
- `PAGE_LIMIT`: each IPv4 address or IPv6 `/64` asks for 120 pages of players a minute, refreshes
  included. Its `namespace_id` is `2003` in preview and `2004` in production.

Each `namespace_id` must be one of a kind in the Cloudflare account.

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

### 3. The bucket

```bash
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket create \
  mytuums-gaming-preview-state --jurisdiction eu
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket lifecycle add \
  mytuums-gaming-preview-state opt-outs opt-out/ --expire-days 90 --jurisdiction eu
```

For production, write `production` in the place of `preview` in both. The jurisdiction can never
be changed later. A deploy never creates a bucket: it stops when this one is missing. It does
not check the rule, so look at it once:

```bash
pnpm --filter @mytuums-gaming/gaming-api exec wrangler r2 bucket lifecycle list \
  mytuums-gaming-preview-state --jurisdiction eu
```

`state` holds the journal of [opt-outs](architecture.md#opting-out). Keep it private. The rule is
what deletes an entry after 90 days, as long as a backup could bring the account back: no code does.

### 4. The queues

Create all four before the first deploy of `gaming-ingest`:

```bash
for queue in interactive-dlq background-dlq interactive background; do
  pnpm --filter @mytuums-gaming/gaming-ingest exec wrangler queues create \
    "mytuums-gaming-preview-$queue" --jurisdiction eu
done
```

For production, write `production` in the place of `preview`. The jurisdiction can only be chosen
here, and a dead letter queue must have that of its queue. A deploy stops when a queue is missing or
is not in the EU, and prints the command that makes it. Nobody reads the two `-dlq`: a message that
failed eleven times stays there for four days, to be looked at. Its row in `account_sync` is still
due, so nothing is lost with it.

### 5. The secrets

Set each secret of the [list above](#configuration), on the Worker that it names. The first one
creates the Worker.

```bash
pnpm --filter @mytuums-gaming/gaming-api exec wrangler secret put DATABASE_URL \
  --config wrangler.preview.jsonc
pnpm --filter @mytuums-gaming/gaming-ingest exec wrangler secret put DATABASE_URL \
  --config wrangler.preview.jsonc
pnpm --filter @mytuums-gaming/gaming-ingest exec wrangler secret put RIOT_API_KEY \
  --config wrangler.preview.jsonc
```

- `DATABASE_URL` is the same for both Workers: the app login, on port `6432`.
- `STEAM_WEB_API_KEY` is the same for both too. `IGDB_CLIENT_ID` and `IGDB_CLIENT_SECRET` go on
  `gaming-ingest` alone.
- `RIOT_API_KEY` of preview is a Development key, which
  [ends after 24 hours](https://developer.riotgames.com/docs/portal). We expect it to read both games, but
  Riot's documentation does not promise it: the first sync shows whether it reads TFT. Put a new one there on the day you
  [try live data](#try-live-riot-data-on-preview). An old one harms nothing: each sync fails and is
  tried again later. It is no Personal key, because Riot gives one of those to one application, and so to
  one game.
- **Production cannot be deployed without a key of Riot, even before Riot has approved ours.** Until
  then, `RIOT_API_KEY` holds the words `not-approved-yet`. Nobody can link an account, so Riot is never
  asked. Never put a Development or a Personal key in production: Riot allows neither for the public.

### 6. Access, for preview

Create an Access application for `preview-stats.mytuums.com`, with a service token of its
own. Put its audience tag in `ACCESS_AUDIENCE` of `apps/stats-web/wrangler.preview.jsonc`.
While it is empty, preview answers `500` to everyone, and a deploy stops.

### 7. No analytics on the stats site

Cloudflare adds Zaraz, and Google Analytics with it, to every page of the zone. One
Configuration Rule, `Stats site: no Zaraz, no Web Analytics`, turns Zaraz and Web Analytics
(RUM) off for `stats.mytuums.com` and `preview-stats.mytuums.com`.

- [x] It is on, under **Rules** of `mytuums.com`, and names both hosts (2026-12-25).

Then [deploy](#deploy), with a dry run first.

### When Steam's Cron moves to `gaming-ingest`

Once for each environment that was deployed before the move, **before** the deploy that brings it. The
deploy stops without them, and changes nothing:

```bash
for name in STEAM_WEB_API_KEY IGDB_CLIENT_ID IGDB_CLIENT_SECRET; do
  pnpm --filter @mytuums-gaming/gaming-ingest exec wrangler secret put "$name" \
    --config wrangler.preview.jsonc
done
```

- For production, write `production` in the place of `preview`. The values are those of `gaming-api`.
  The version that runs now ignores them.
- Steam then follows the modes of `gaming-ingest`. If the dry run shows that the two Workers differ,
  `--ingest` sets both.
- `gaming-api` keeps its Cron, its bucket and `STEAM_WEB_API_KEY`. Its two IGDB secrets are not used any
  more. Delete them once no rollback to a version from before the move is wanted.
- Until `gaming-api` is replaced too, both Workers sync Steam. Their leases keep them apart.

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

| Check                                                                                                                                                                                                             | Preview     | Production |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------- | ---------- |
| the git tree is clean                                                                                                                                                                                             | stops       | stops      |
| the commit is `main` on GitHub                                                                                                                                                                                    | not checked | stops      |
| `Verify` and `Postgres suites` passed on exactly this commit                                                                                                                                                      | warns       | stops      |
| writes are not frozen, or a flag says what to do                                                                                                                                                                  | stops       | stops      |
| `MIGRATION_DATABASE_URL` opens the recorded database, as its migration login                                                                                                                                      | stops       | stops      |
| every migration still to run is dated after those that already ran                                                                                                                                                | stops       | stops      |
| `gaming-api` and `stats-web` have the same `RIOT_LINKING_STATUS`                                                                                                                                                  | stops       | stops      |
| all three Workers have the same `FACEIT_LINKING_STATUS`                                                                                                                                                           | stops       | stops      |
| `gaming-api` and `gaming-ingest` have the same `DOTA2_STATUS`                                                                                                                                                     | stops       | stops      |
| `gaming-ingest` and `gaming-api` have their secrets: with `RIOT_LINKING_STATUS` on `live`, also the three of Riot's sign-in and a key for each game; with `FACEIT_LINKING_STATUS` on `live`, also those of FACEIT | stops       | stops      |
| the EU bucket exists                                                                                                                                                                                              | stops       | stops      |
| the four queues exist, in the EU                                                                                                                                                                                  | stops       | stops      |
| `ACCESS_AUDIENCE` is set                                                                                                                                                                                          | stops       | not needed |

Then it builds, migrates the database, reads the live modes again, and deploys `gaming-ingest`,
`gaming-api` and `stats-web`, in this order, each tagged with the commit. Whoever is sent to or called
comes first: `gaming-api` sends to a queue that `gaming-ingest` reads, and `stats-web` calls
`gaming-api`. Wrangler bundles the files on disk, whatever
the tag says, so leave the checkout alone until the end: before each step the deploy checks
again that the git tree is clean and still at that commit, and stops if not.

It ends only once that commit answers.
Cloudflare has to confirm it for `gaming-ingest` and `gaming-api`, which have no address. In production `/live` must name it and
`/health` must say `ok`. Access protects preview, so open
`https://preview-stats.mytuums.com/health` yourself.

A migration that waits ten seconds for a table gives up, because every other query on that
table waits behind it. The deploy then stops with `lock timeout`, and the database is as it was.

On `40P01`, run the deploy again. The migration met a query that locks the same tables in the other order, Postgres
ended one of the two, and the database is as it was. For `0008_dota2` the chance is small: one claim of `gaming-ingest` a
minute, for the length of one round trip.

A deploy that stops halfway can be run again. When the new version still does not answer after
two minutes, it fails, and the old one may need to [come back](#roll-back).

**Never run a raw `wrangler deploy` of `gaming-api` or `gaming-ingest`.** It writes the `off` and `on` of the
wrangler file over the live modes, which ends a freeze.

### Freeze writes or pause the providers

`gaming-ingest` and `gaming-api` each have both modes. Each keeps its own at the next deploy, unless a
flag changes them, and a flag changes both Workers. While writes are frozen on one of them, a deploy
without `--maintenance` stops. One that was never deployed starts with the modes of the other.

| Flag                           | What stops                                                                                                                                     | What goes on                                           |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------ |
| `--maintenance=writes-blocked` | every change that MyTuums asks for, starting a link included, which gets `MAINTENANCE`, both Crons, and all reading of Riot, FACEIT and Dota 2 | reading, and the public site                           |
| `--ingest=paused`              | every call that a Cron, a queue or a backfill makes to Steam, IGDB, Riot or FACEIT, and a refresh that a person asks for                       | linking, unlinking, the Cron's deletions, and opt-outs |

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

2. Before you roll back `gaming-api` or `gaming-ingest`, look at the version you want. `MAINTENANCE_MODE` and
   `INGEST_MODE` belong to a version, so one from before a freeze **ends the freeze**. If
   writes must stay frozen, fix the code and deploy with `--maintenance=writes-blocked`.

   ```bash
   pnpm --filter @mytuums-gaming/gaming-api exec wrangler versions view <version ID> \
     --config wrangler.production.jsonc
   ```

3. Roll back `stats-web` first, then `gaming-api`, then `gaming-ingest`, the reverse of a deploy: an
   older `gaming-api` may lack a method that a newer caller uses. That includes MyTuums. Leave alone
   a Worker that has nothing to do with the problem.

   ```bash
   pnpm --filter @mytuums-gaming/stats-web exec wrangler rollback <version ID> \
     --config wrangler.production.jsonc
   ```

   Do not add `--yes`. Wrangler asks before it brings back a secret that has changed since,
   such as an old database password, and that question is the only warning.

4. Check that `https://stats.mytuums.com/live` names the older commit, and that `/health`
   says `ok`.
5. Revert the change on `main`, or the next deploy brings the problem back.

**Once MyTuums sends `syncAchievements`, never roll `gaming-api` back to a version before contract
`1.2.0`.** An older one ignores the field and still confirms the revision, so somebody who turns achievements off would
keep their counts here, and MyTuums would believe them erased. Deploy a fix instead, with
`--ingest=paused` if the counting is the problem. If it was rolled back all the same, deploy `1.2.0` or
newer again, then raise every revision in MyTuums, with the `update user_gaming_account` that its own
`docs/operations.md` gives for a restored database. MyTuums then sends every choice again. Sent under
the same revision, a choice changes nothing here.

**Once MyTuums sends `syncDota2`, the same holds for contract `1.8.0`**: an older `gaming-api` would confirm that
somebody turned Dota 2 off, and keep their matches. To stop Dota 2, no rollback is needed: set `DOTA2_STATUS` to
`coming-soon` in both wrangler files, and deploy. After a rollback all the same, the repair is the same too.

**Never roll `gaming-ingest` alone back to a version from before Steam's Cron moved there.** Nobody would
read Steam then, nor delete what is expired. Roll `gaming-api` back first, to a version from before the
move too: its trigger is still there. The other way round is safe, and both sync Steam.

**Once `stats-web` sends `provider: "faceit"`, never roll `gaming-api` back to a version before contract
`1.7.0`.** An older one ignores the field, and would take a FACEIT opt-out for one of Riot. `stats-web` sends it
as soon as `FACEIT_LINKING_STATUS` is `live`.

To stop FACEIT, no rollback is needed: set `FACEIT_LINKING_STATUS` to `coming-soon` in all three wrangler files, and
deploy.

**`gaming-ingest` cannot go back past a change of its Durable Object classes**, the one that created
`RateLimitCoordinator` included
([Cloudflare refuses it](https://developers.cloudflare.com/durable-objects/reference/durable-objects-migrations/)).
Then deploy with `--ingest=paused`, which stops it and loses nothing, but pauses Steam too, and fix
the code. Its wrangler
files declare the class with `exports`, and can never go back to `migrations`. Cloudflare also
refuses to bring back a version whose queue or bucket is gone.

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

## Try live Riot data on preview

Riot gives its sign-in to Production keys only, and no deployed Worker has a fake one. So on preview
the owner stores a few accounts with a script, and `gaming-ingest` reads them with a Development key.
**Only take accounts whose owners have agreed to it.**

1. [Set preview up](#set-up-an-environment), and [deploy](#deploy) it. `RIOT_LINKING_STATUS` stays
   `coming-soon`. Renew the Development key on Riot's portal, and put it in `RIOT_API_KEY` of
   `gaming-ingest`: it ends after 24 hours.
2. In a terminal of your own, give the script the two secrets of `gaming-ingest`: the app login of
   preview, and the same Development key. Typed this way, they stay out of the history:

   ```bash
   read -rs DATABASE_URL && export DATABASE_URL
   read -rs RIOT_API_KEY && export RIOT_API_KEY
   ```

3. Store an account. Without `--public`, its pages are a 404. `--routing` is `europe`, `americas` or
   `asia`, and any of them finds every account.

   ```bash
   pnpm --filter @mytuums-gaming/db seed:preview-riot \
     --environment=preview --riot-id "GameName#TAG" --public
   ```

4. Wait two minutes, and open `https://preview-stats.mytuums.com/lol/euw/GameName-TAG`, with the
   region where they play. In the [logs](#logs), look for `riot_ingest_completed` with matches, for
   no `riot_rate_limited`, and for `cacheHit` on `public_profile_served` once you load a page again:
   Cloudflare does not say whether its cache works behind Access. Without it, a page is only slower.
5. When you are done, run the same command with `--remove` in the place of `--public`, for each
   account. It deletes the account, its ranks, and the matches that were only theirs. **Do it
   before the Development key ends:** another key can know the same person by another ID, and then no
   longer finds them.

The script refuses any other environment, by the option, by the address of the database and by what
the database says it is. It prints no name, ID or secret. It also refuses an account that MyTuums has
linked, and stores nobody once someone has opted out there, because it cannot tell who that was.

MyTuums does not know these accounts, so its daily check unlinks them. Run the script again if you
still need them. Store four at most: with five that it does not know and no other, MyTuums takes the
database for a restored one, and its check stops.

## Open Riot linking

Riot gives its sign-in to Production keys only. Once it has approved ours, do this for preview, try
it there, and then for production.

Before any change:

- [ ] Riot has approved both applications, `930699` for League of Legends and `930703` for TFT, and
      tied them together.
- [ ] Both keys give the same `puuid` for your own Riot ID, asked of
      `/riot/account/v1/accounts/by-riot-id`. If they do not, stop: TFT would not work
      ([why](phase-1b.md#settle-first)).
- [ ] The MyTuums of that environment reads `endedLinkIds`, and deletes those links with their posted
      cards. An opt-out promises that.
- [ ] Preview only: every account of the [script](#try-live-riot-data-on-preview) is removed, with the
      old key.
- [ ] At Riot, both addresses that it may send people back to after an opt-out are registered:
      `/opt-out/callback` and `/fr/opt-out/callback` on `STATS_ORIGIN`. MyTuums has its own.

The secrets, each with `wrangler secret put` as [the others](#5-the-secrets):

- [ ] `RIOT_LOL_API_KEY` on `gaming-ingest`: the Production key of `930699`.
- [ ] `RIOT_TFT_API_KEY` on `gaming-ingest`: the Production key of `930703`. With both, `RIOT_API_KEY` is
      not used any more.
- [ ] `RSO_CLIENT_ID` on `gaming-api`.
- [ ] `RSO_PRIVATE_KEY` on `gaming-api`: the private key, as PKCS#8 PEM or as a JWK.
- [ ] `PRIVACY_HMAC_KEY` on `gaming-api`: at least 32 random characters, such as those of
      `openssl rand -base64 48`, and other ones in each environment. Keep a copy in the password
      manager: [it cannot simply be changed](security.md#opting-out).

One pull request, with all of this:

- [ ] `apps/gaming-api/wrangler.<environment>.jsonc`: `RIOT_LINKING_STATUS` is `live`, and the names
      `RSO_CLIENT_ID`, `RSO_PRIVATE_KEY` and `PRIVACY_HMAC_KEY` are in `secrets.required`.
- [ ] `apps/gaming-ingest/wrangler.<environment>.jsonc`: `RIOT_LOL_API_KEY` and `RIOT_TFT_API_KEY` are in
      `secrets.required`.
- [ ] `apps/stats-web/wrangler.<environment>.jsonc`: `RIOT_LINKING_STATUS` is `live`, which opens the
      opt-out and changes what the pages say, and `PUBLIC_PROFILE_SCOPE` is `opted-in`, which opens
      the public profiles. Preview has the second one already, and production too once FACEIT is open.
- [ ] `apps/stats-web/src/site.ts`: `LEGAL_UPDATED` is the day of the production deploy.
- [ ] The two tests that pin `coming-soon` until then, `apps/gaming-api/src/wrangler-config.test.ts`
      and `apps/stats-web/tests/wrangler.test.ts`, the one that pins the secrets of `gaming-ingest`,
      `apps/gaming-ingest/src/wrangler-config.test.ts`, and the five names in the table of
      [Configuration](#configuration). `pnpm verify` fails without them.

Then:

- [ ] Deploy with a dry run first. It refuses a status that differs between the two Workers, and one
      of the five secrets that is missing.
- [ ] After the first sync, look for `riot_ingest_completed` with the `scope` `lol` and with `tft` in the
      [logs](#logs), and for no `riot_ingest_failed`. One with the `scope` `riot_account` can mean that the key of a
      single game fails, while the other goes on.
- [ ] Link an account of your own in MyTuums. If the first sign-in fails with `rso_token`, see
      [what Riot's guide leaves open](phase-1b.md#settle-first).
- [ ] Make its profile public, open it, and refresh it.
- [ ] Opt out at `/opt-out`. The page of the profile is a 404 at once. Within a day, the link and its
      posted cards are gone from MyTuums.

Back to `coming-soon`, in both files, stops new links and opt-outs, so a person can then only write to
us to opt out. `PUBLIC_PROFILE_SCOPE` back to `sample` closes every public profile. Accounts that are
linked stay. The Cron still finishes the journal as long as `PRIVACY_HMAC_KEY` is there.

## Open FACEIT linking

FACEIT is built. The files of preview and of production say `live`, and a deploy opens it. Do this for preview, try it there, and then for production. The status of `stats-web` opens the
pages of CS2 and the opt-out, and names FACEIT on the home page and in the terms. The privacy notice describes FACEIT already, and
stops saying that its linking is closed. People must be able to opt out from the first link on. The deploy replaces `stats-web` last, so **nobody links before it has ended**:
MyTuums offers FACEIT only after that.

Before any change:

- [ ] FACEIT's Developer Terms still say what the [decision](../TRD.md#decisions-log) accepted (v2.0.1).
- [ ] The MyTuums of that environment accepts the provider `faceit` and can link it. That version is then the oldest that it
      may be rolled back to.
- [ ] In FACEIT's App Studio, each environment has **two clients**, because a client has one return address, HTTPS
      only, that can never be changed. The type is confidential, with a secret:
  - to link: `/settings/gaming/callback/faceit` on the address of MyTuums;
  - to opt out: `/opt-out/faceit/callback` on `STATS_ORIGIN`.
- [ ] There is one server-side Data API key. FACEIT gives **one for each developer account**, so preview and production
      share it, and its limits.

The secrets, each with `wrangler secret put` as [the others](#5-the-secrets):

- [ ] `FACEIT_CLIENT_ID` and `FACEIT_CLIENT_SECRET` on `gaming-api`: the client to link.
- [ ] `FACEIT_OPT_OUT_CLIENT_ID` and `FACEIT_OPT_OUT_CLIENT_SECRET` on `gaming-api`: the client to opt out.
- [ ] `PRIVACY_HMAC_KEY` on `gaming-api`, if Riot has not brought it already. Never replace one that is there
      ([why](security.md#opting-out)).
- [ ] `FACEIT_API_KEY` on `gaming-ingest`.

One pull request, with all of this:

- [ ] `FACEIT_LINKING_STATUS` is `live` in the `wrangler.<environment>.jsonc` of all three Workers.
- [ ] The five names of `gaming-api` and the one of `gaming-ingest` are in their `secrets.required`.
- [ ] Production: `PUBLIC_PROFILE_SCOPE` of `stats-web` is `opted-in`. Riot stays closed by its own status,
      its public pages included.
- [ ] `apps/stats-web/src/site.ts`: `LEGAL_UPDATED` is the day of the production deploy.
- [ ] The three tests that pin the status and the secrets of each environment, `apps/gaming-api/src/wrangler-config.test.ts`,
      `apps/gaming-ingest/src/wrangler-config.test.ts` and `apps/stats-web/tests/wrangler.test.ts`, and the new names in
      the table of [Configuration](#configuration). `pnpm verify` fails without them.

Then:

- [ ] Deploy with a dry run first. It refuses a status that differs between the Workers, and a secret that is missing.
- [ ] Link an account of your own in MyTuums. Within two minutes, look for `faceit_sync_completed` with a `count` in the
      [logs](#logs), and for no `faceit_sync_failed`. A `status` of 403 can mean that FACEIT blocks Cloudflare's addresses.
- [ ] Preview only: look at the `Cache-Control` and `ratelimit-*` headers of the Data API. The terms forbid keeping an answer
      longer than its cache header says. If one is short, **decide again before production opens**. On 2026-12-31 there was
      no `Cache-Control` at all, and the limit was 20 requests a second ([question 5](../TRD.md#open-questions)).
- [ ] Make the profile public, open it at `/cs2/<nickname>` in the exact case, open one of its matches, and refresh it.
- [ ] Read `/legal/privacy`, `/legal/terms` and `/opt-out` in both languages: each names FACEIT, and
      the first no longer says that its linking is closed.
- [ ] Opt out at `/opt-out`, once in each language: FACEIT has one return address, and the answer must be in the language
      of the start. The page of the profile is a 404 at once. Within a day, the link and its posted cards are gone from MyTuums.

Back to `coming-soon`, in all three files, closes everything at the next deploy: the sign-in, the syncs, the public pages,
and what MyTuums is told. The accounts stay linked, and what is stored stays until its 13 months end. People can still unlink.
Whoever has no account on MyTuums can then only write to us to opt out. The privacy notice still describes FACEIT's data, and
says that its linking is closed. `LEGAL_UPDATED` is the day of that deploy.

## Open Dota 2

Dota 2 on Steam is built: `live` in the files of preview, and closed in those of production. It needs no new secret: its calls use
`STEAM_WEB_API_KEY`. Do this for preview, try it there for a day, and then for production.

- [ ] The MyTuums of that environment has contract `1.8.0` and sends `syncDota2`. It offers the switch only once Gaming says
      that Dota 2 is open.
- [ ] One pull request: `DOTA2_STATUS` is `live` in the `wrangler.<environment>.jsonc` of `gaming-api` and `gaming-ingest`, and in the two tests that pin it, `apps/gaming-api/src/wrangler-config.test.ts` and `apps/gaming-ingest/src/wrangler-config.test.ts`.
- [ ] Deploy with a dry run first. It refuses a status that differs between the two.
- [ ] Turn Dota 2 on in MyTuums for an account that plays and shares its matches. Within two minutes, look for `dota2_sync_completed`
      with a `count` in the [logs](#logs), and for no `dota2_sync_failed`. Compare some matches with the game.
- [ ] Turn it off. Within two minutes, `dota2_match` has no row of that account.
- [ ] Look at the logs again after a day. A `429` means that one call a second is too much for Valve, which has never said what it
      allows: raise `CALL_EVERY_MS` and lower `CALLS_PER_RUN` in `apps/gaming-ingest/src/dota2.ts`. So does a library sync that
      comes close to 55,000 calls a day, because both share the 100,000 of the key.

Whether the lane keeps up:

```sql
select count(*) as due, min(next_sync_at) as oldest
from account_sync where scope = 'dota2' and next_sync_at < now();
```

Back to `coming-soon`, in both files, closes it at the next deploy: nothing asks Valve for a match, and MyTuums is told of none.
What is stored stays until its 13 months end, and people can still turn Dota 2 off or unlink, which deletes it. To delete
everybody's, withdraw the consents in MyTuums: its queue then turns Dota 2 off here, account by account. Steam's
libraries and the links stay as they are.

## If FACEIT ends our access

FACEIT has not approved that we keep its data ([the decision](../TRD.md#decisions-log)), and can ask us to stop. Then everything of
it goes, in this order:

1. **Close it.** Set `FACEIT_LINKING_STATUS` to `coming-soon` in all three wrangler files, and [deploy](#deploy). Nothing
   asks FACEIT any more, and nothing of it is shown, except the cards that were posted on MyTuums.
2. **Purge MyTuums first**, with the script that its own `docs/operations.md` gives. That deletes the posted cards and ends the links,
   and each one that ends deletes its account here. The other way round, its daily check would see many links gone at once, take this
   database for a wiped one, and stop.
3. **Purge what is left here.** In a terminal of your own, give the script the app login of that environment, the `DATABASE_URL` of
   `gaming-api`. The first command only counts. The second asks you to type `purge faceit production`:

   ```bash
   read -rs DATABASE_URL && export DATABASE_URL
   pnpm --filter @mytuums-gaming/db purge:faceit --environment=production
   pnpm --filter @mytuums-gaming/db purge:faceit --environment=production --apply
   ```

   It deletes each account with its numbers and maps, lists its link as ended for 90 days, and empties the cache of the
   public pages. It can be run again, and goes on where it was cut off.

4. **Keep the opt-outs, unless FACEIT will never come back.** They are hashes that protect whoever opted out, in the
   database and in the journal. To delete them too, sign in to wrangler and add `--forget-opt-outs` to both commands. This part reaches the bucket
   through wrangler, and was tried on the hosted one of preview on 2026-12-31, not on that of production: look at the counts first. If it fails, delete the prefix
   `opt-out/faceit/` of the `state` bucket in the dashboard, then run the script again.
5. **Check.** Run it once more without `--apply`: every count is 0. The [logs](#logs) show no `faceit_sync_completed`.
6. Take the names of FACEIT's secrets out of `secrets.required` of both Workers and deploy. Then delete the
   secrets, but not `PRIVACY_HMAC_KEY`, and the clients in App Studio.
7. **Only now, and once no backup holds the accounts**, may FACEIT leave the privacy notice, `apps/stats-web/src/pages/privacy.tsx`.
   Until then it must say what is stored.

A backup still holds the accounts until it expires. After any restore from one, run both purges again before anybody can reach the
service. Preview has its own database: do the same there.

## Update Riot's names

When a champion or a TFT set comes out, take their names from
[Data Dragon](https://developer.riotgames.com/docs/lol), in English and French, and open a pull request
with what changed in `apps/stats-web/src/riot-names.json`:

```bash
pnpm --filter @mytuums-gaming/stats-web sync-ddragon
```

Until then, a new trait has a name made from its ID, often a wrong one. The script only adds and corrects,
because Data Dragon forgets a set while we keep its matches for 13 months. So run it at least once during
each set. For one that was missed, `--version=<version>` reads an older Data Dragon: `16.22.1` is where the
names of sets 16 to 18 came from on 2026-12-27.

The file holds only the names that an ID does not give. It is part of the Worker, so look at
`pnpm check:bundles` too. Once no match of a set is left, its lines can be deleted by hand.

## Logs

Each Worker writes one line per request, message or run to Cloudflare Workers Logs. No line holds an ID, a
name, an address with its query, SQL or a secret ([why](security.md#logs)).

| Event                                       | What it tells                                                                                                                                        |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `steam_cron_completed`                      | Steam's Cron, in `gaming-ingest`, is alive: one line a minute, with its failures. None while writes are frozen                                       |
| `opt_out_replay_completed`                  | the Cron of `gaming-api` is alive: one line a minute. None while writes are frozen                                                                   |
| `opt_out_replay_failed`                     | the journal of opt-outs could not be carried out. It is tried again each minute                                                                      |
| `environment_mismatch`                      | a wrong database, login or caller. Nothing is served until it is fixed; `check` says which                                                           |
| `rpc_failed`, `stats_request_failed`        | something unexpected, with the class and the code of the error                                                                                       |
| `steam_sync_completed`                      | Steam was read. For `achievements`, `outcome` is `private` when Steam hides them, or `ok` with how many games were checked                           |
| `provider_call_failed`, `steam_sync_failed` | Steam or IGDB refused or was too slow. A sync is tried again, later each time, up to a day                                                           |
| `public_profile_served`                     | a page of a real player was served. `cacheHit` says whether it came from the cache                                                                   |
| `opt_out_completed`                         | someone came back from Riot or FACEIT to opt out. `outcome` is `done`, `expired` or `unavailable`. It never says whether the account was known       |
| `riot_ingest_completed`                     | a sync ended, with how many matches it stored. With `operation` `schedule`, Riot's Cron is alive: one line a minute, with how many rows it queued    |
| `riot_ingest_failed`                        | Riot refused or was too slow, or something unexpected. The sync is tried again, later each time, up to a day                                         |
| `riot_rate_limited`                         | Riot answered 429. `outcome` says whose limit it was. Often, it means that something else uses the key                                               |
| `riot_backfill_step`                        | one step of a backfill: `ok`, `limited` or `stopped`                                                                                                 |
| `faceit_sync_completed`                     | a run read FACEIT: `count` accounts, and `failures`. None when nothing was due, or while FACEIT is closed                                            |
| `faceit_sync_failed`                        | FACEIT refused or was too slow, or something unexpected. The account is tried again, later each time, up to a day. A 401 or 403 pauses all of FACEIT |
| `dota2_sync_completed`                      | a run read Dota 2: `count` accounts, and `failures`. None when nothing was due, or while Dota 2 is closed                                            |
| `dota2_sync_failed`                         | Valve refused or was too slow, or something unexpected. What was read before is kept, and the account is tried again, later each time, up to a day   |
| `db_query_failed`, `db_slow_query`          | a query that failed, or took half a second or more                                                                                                   |
