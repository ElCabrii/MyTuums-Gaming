import {
  canonicalMatchPath,
  canonicalStatsPath,
  type ProfilePageDto,
} from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { Logo, LOGOS } from "../components/logo.js";
import { MatchRow } from "../components/match-row.js";
import { RankChart, weeklyHistory } from "../components/rank-chart.js";
import { RiotIdText } from "../components/riot-id.js";
import {
  Badge,
  BUTTON,
  CARD,
  CONTAINER,
  GHOST,
  PrimaryLink,
  SECONDARY,
  TooltipBox,
} from "../components/ui.js";
import { formatQueue, formatRecord, formatTier, formatTime, MAIN_QUEUE } from "../format.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_REGISTER, type PageContext } from "../site.js";

type ProfileProps = PageContext & {
  profile: ProfilePageDto;
  /** The cursor of this page of matches. Left out on the first one. */
  cursor?: string;
  /** Decides whether the refresh is open. A cached page must not outlive `nextRefreshAt`. */
  now: Date;
};

/** Posts to the address of the profile itself, so that reloading the answer opens the profile. */
function RefreshForm({ profile, locale, now }: Pick<ProfileProps, "profile" | "locale" | "now">) {
  const o = { locale };
  const { status, lastSyncedAt, nextRefreshAt } = profile.sync;
  const isUpdating = status === "queued" || status === "running";
  const isWaiting = nextRefreshAt !== null && Date.parse(nextRefreshAt) > now.getTime();
  const isOpen = !isUpdating && !isWaiting;
  const time = lastSyncedAt && formatTime(lastSyncedAt, locale);
  const note = isUpdating
    ? m.profile_updating_note(undefined, o)
    : isWaiting
      ? m.profile_refresh_wait({ next: formatTime(nextRefreshAt, locale) }, o)
      : time && m.profile_updated({ time }, o);
  return (
    <form method="post" action={canonicalStatsPath(profile, locale)} class="tip relative">
      {/* Not `disabled`, which would keep a keyboard from the reason. */}
      <button
        type={isOpen ? "submit" : "button"}
        aria-disabled={isOpen ? undefined : "true"}
        aria-describedby={note ? "tip-refresh" : undefined}
        class={`tip-trigger ${BUTTON} ${SECONDARY} aria-disabled:cursor-default aria-disabled:opacity-50`}
      >
        {isUpdating ? m.profile_updating(undefined, o) : m.profile_refresh(undefined, o)}
      </button>
      {note && <TooltipBox id="tip-refresh">{note}</TooltipBox>}
    </form>
  );
}

/** The main queue with its chart, then the others by their rank alone. */
function Ranks({ profile, locale }: Pick<ProfileProps, "profile" | "locale">) {
  const o = { locale };
  const { game, ranks, rankHistory = [] } = profile;
  const main = ranks.find(({ queue }) => queue === MAIN_QUEUE[game]) ?? ranks[0];
  const queue = main?.queue ?? MAIN_QUEUE[game];
  const history = weeklyHistory(rankHistory, queue);
  const record = main && formatRecord(main, game, locale);
  return (
    <section class={`${CARD} p-4 sm:p-5`}>
      <div class="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h2 class="font-medium">{formatQueue(queue, locale)}</h2>
        {record && <p class="text-sm">{record}</p>}
      </div>
      <p class="mt-1 flex flex-wrap items-baseline gap-x-3 text-3xl font-bold tracking-tight">
        {formatTier(main?.tier ?? "UNRANKED", main?.division ?? null, locale)}
        {main && (
          <span class="text-muted-foreground text-xl font-medium tracking-normal tabular-nums">
            {m.league_points({ count: main.leaguePoints }, o)}
          </span>
        )}
      </p>
      {history.length > 0 && (
        // The tooltips of the chart open in this space.
        <div class="mt-10">
          <RankChart history={history} locale={locale} />
        </div>
      )}
      {ranks.length > 1 && (
        <dl class="mt-5 space-y-2 text-sm">
          {ranks
            .filter((rank) => rank !== main)
            .map((rank) => (
              <div class="flex flex-wrap justify-between gap-x-4">
                <dt>{formatQueue(rank.queue, locale)}</dt>
                <dd class="flex gap-x-2 font-medium tabular-nums">
                  {formatTier(rank.tier, rank.division, locale)}
                  <span class="text-muted-foreground font-normal">
                    {m.league_points({ count: rank.leaguePoints }, o)}
                  </span>
                </dd>
              </div>
            ))}
        </dl>
      )}
    </section>
  );
}

/** The public page of a player who chose to have one, for one game. */
export function ProfilePage({ profile, cursor, now, ...context }: ProfileProps) {
  const { locale } = context;
  const o = { locale };
  const { game, region, gameName, tagLine, recentMatches, nextCursor, sync } = profile;
  const { name: gameTitle } = LOGOS[game];
  const player = { name: gameName, tag: tagLine, game: gameTitle };
  const path = canonicalStatsPath(profile);

  return (
    <Layout
      {...context}
      title={m.profile_title(player, o)}
      description={m.profile_description({ ...player, region: region.toUpperCase() }, o)}
      path={path}
      query={cursor && `?cursor=${cursor}`}
      // Its address changes with every match, so only the first page is one to find.
      isIndexable={cursor === undefined}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div class="space-y-2">
            <h1 class="text-3xl font-bold tracking-tight wrap-anywhere">
              <RiotIdText {...{ gameName, tagLine }} />
            </h1>
            <p class="flex items-center gap-x-3 font-medium">
              <Logo of={game} class="h-6" />
              <span class="sr-only">{gameTitle}</span>
              {region.toUpperCase()}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            {sync.status === "failed" && (
              <Badge id="tip-sync" tooltip={m.profile_failed_note(undefined, o)}>
                {m.profile_failed(undefined, o)}
              </Badge>
            )}
            <RefreshForm {...{ profile, locale, now }} />
            <PrimaryLink href={MYTUUMS_REGISTER}>{m.create_account(undefined, o)}</PrimaryLink>
          </div>
        </div>

        {sync.lastSyncedAt === null ? (
          // Nothing was read yet, so "Unranked" would be a guess.
          <p class="text-muted-foreground py-10">{m.profile_first_update(undefined, o)}</p>
        ) : (
          <div class="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
            <Ranks {...{ profile, locale }} />
            <section class={`${CARD} p-4 sm:p-5`}>
              <h2 class="mb-2 font-medium">{m.sample_matches_title(undefined, o)}</h2>
              {recentMatches.length ? (
                <ul class="-mx-2">
                  {recentMatches.map((match) => (
                    <MatchRow
                      match={match}
                      locale={locale}
                      href={canonicalMatchPath(profile, match.matchId, locale)}
                    />
                  ))}
                </ul>
              ) : (
                <p class="text-muted-foreground text-sm">{m.profile_no_matches(undefined, o)}</p>
              )}
              {(cursor ?? nextCursor) && (
                <nav class="mt-2 -ml-3 flex flex-wrap">
                  {cursor && (
                    <a href={canonicalStatsPath(profile, locale)} class={`${BUTTON} ${GHOST}`}>
                      {m.profile_latest(undefined, o)}
                    </a>
                  )}
                  {nextCursor && (
                    <a href={`?cursor=${nextCursor}`} class={`${BUTTON} ${GHOST}`}>
                      {m.profile_older(undefined, o)}
                    </a>
                  )}
                </nav>
              )}
            </section>
          </div>
        )}
      </div>
    </Layout>
  );
}
