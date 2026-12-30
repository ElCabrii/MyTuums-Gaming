import {
  canonicalMatchPath,
  canonicalStatsPath,
  type ProfilePageDto,
} from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { MatchList } from "../components/match-list.js";
import { MatchRow } from "../components/match-row.js";
import { RankChart, weeklyHistory } from "../components/rank-chart.js";
import { RiotIdText } from "../components/riot-id.js";
import { Sync } from "../components/sync.js";
import { CARD, CONTAINER, PrimaryLink } from "../components/ui.js";
import { formatQueue, formatRecord, formatTier, GAME_NAMES, MAIN_QUEUE } from "../format.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_REGISTER, type PageContext } from "../site.js";

type ProfileProps = PageContext & {
  profile: ProfilePageDto;
  /** The cursor of this page of matches. Left out on the first one. */
  cursor?: string;
  /** Decides whether the refresh is open. A cached page must not outlive `nextRefreshAt`. */
  now: Date;
};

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
  const gameTitle = GAME_NAMES[game];
  const player = { name: gameName, tag: tagLine, game: gameTitle };
  const path = canonicalStatsPath(profile);
  const localPath = canonicalStatsPath(profile, locale);

  return (
    <Layout
      {...context}
      title={m.profile_title(player, o)}
      description={m.profile_description({ ...player, region: region.toUpperCase() }, o)}
      path={path}
      query={cursor && `?cursor=${cursor}`}
      // Its owner made it public, not something to find by a search for their name.
      isIndexable={false}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div class="space-y-2">
            <h1 class="text-3xl font-bold tracking-tight wrap-anywhere">
              <RiotIdText {...{ gameName, tagLine }} />
            </h1>
            <p class="flex items-center gap-x-3 font-medium">
              {gameTitle}
              <span class="text-muted-foreground">{region.toUpperCase()}</span>
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Sync path={localPath} {...{ sync, locale, now }} />
            <PrimaryLink href={MYTUUMS_REGISTER}>{m.create_account(undefined, o)}</PrimaryLink>
          </div>
        </div>

        {sync.lastSyncedAt === null ? (
          // Nothing was read yet, so "Unranked" would be a guess.
          <p class="text-muted-foreground py-10">{m.profile_first_update(undefined, o)}</p>
        ) : (
          <div class="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
            <Ranks {...{ profile, locale }} />
            <MatchList
              rows={recentMatches.map((match) => (
                <MatchRow
                  match={match}
                  locale={locale}
                  href={canonicalMatchPath(profile, match.matchId, locale)}
                />
              ))}
              path={localPath}
              {...{ cursor, nextCursor, locale }}
            />
          </div>
        )}
      </div>
    </Layout>
  );
}
