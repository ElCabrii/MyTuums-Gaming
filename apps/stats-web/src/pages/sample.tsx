import { localizePath, type RiotGame } from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { Logo, LOGOS } from "../components/logo.js";
import { MatchRow } from "../components/match-row.js";
import { RankChart } from "../components/rank-chart.js";
import { Badge, BUTTON, CARD, CONTAINER, GHOST, PrimaryLink } from "../components/ui.js";
import { formatPercent, formatTier } from "../format.js";
import { m } from "../paraglide/messages.js";
import { SAMPLES } from "../sample-data.js";
import { MYTUUMS_REGISTER, PATHS, type PageContext } from "../site.js";

const PATH_OF = { lol: PATHS.sampleLol, tft: PATHS.sampleTft };
const FIRST_MATCHES = 5;
/** Lists every match, so that the longer list can be shared and survives a refresh. */
export const ALL_MATCHES = { name: "matches", value: "all" };
const ALL_QUERY = `?${ALL_MATCHES.name}=${ALL_MATCHES.value}`;

export function SamplePage({
  game,
  showsAll,
  ...context
}: PageContext & { game: RiotGame; showsAll: boolean }) {
  const { locale } = context;
  const o = { locale };
  const { gameName, tagLine, rank, history, matches } = SAMPLES[game];
  const { name } = LOGOS[game];

  return (
    <Layout
      {...context}
      title={m.sample_title({ name: gameName, tag: tagLine, game: name }, o)}
      description={m.sample_description({ game: name }, o)}
      path={PATH_OF[game]}
      query={showsAll ? ALL_QUERY : undefined}
      isIndexable={false}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 class="text-3xl font-bold tracking-tight wrap-anywhere">
              {gameName} <span class="text-muted-foreground font-normal">#{tagLine}</span>
            </h1>
            <Badge
              id="tip-sample"
              tooltip={`${m.sample_note(undefined, o)} ${m.home_riot_soon(undefined, o)}`}
            >
              {m.sample_badge(undefined, o)}
            </Badge>
          </div>
          <PrimaryLink href={MYTUUMS_REGISTER}>{m.create_account(undefined, o)}</PrimaryLink>
        </div>

        <nav
          aria-label={m.sample_games_label(undefined, o)}
          class="bg-muted inline-flex rounded-4xl p-[3px]"
        >
          {(["lol", "tft"] as const).map((item) => (
            <a
              href={localizePath(PATH_OF[item], locale)}
              aria-label={LOGOS[item].name}
              aria-current={item === game ? "page" : undefined}
              class="text-muted-foreground hover:text-foreground focus-visible:border-ring focus-visible:ring-ring/50 aria-[current=page]:bg-background aria-[current=page]:text-foreground dark:aria-[current=page]:border-input dark:aria-[current=page]:bg-input/30 inline-flex h-10 items-center rounded-4xl border border-transparent px-4 transition-all outline-none focus-visible:ring-[3px]"
            >
              <Logo of={item} class="h-6" />
            </a>
          ))}
        </nav>

        <div class="grid items-start gap-4 lg:grid-cols-[3fr_2fr]">
          <section class={`${CARD} p-4 sm:p-5`}>
            <div class="mb-9 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
              <h2 class="flex flex-wrap items-baseline gap-x-3 text-3xl font-bold tracking-tight">
                {formatTier(rank.tier, rank.division, locale)}
                <span class="text-muted-foreground text-xl font-medium tracking-normal tabular-nums">
                  {m.league_points({ count: rank.leaguePoints }, o)}
                </span>
              </h2>
              <p class="text-sm">
                {game === "lol"
                  ? m.sample_win_rate(
                      { rate: formatPercent(rank.wins / (rank.wins + rank.losses), locale) },
                      o,
                    )
                  : m.sample_first_places({ count: rank.wins }, o)}
              </p>
            </div>
            <RankChart history={history} locale={locale} />
          </section>

          <section class={`${CARD} p-4 sm:p-5`}>
            <h2 class="mb-2 font-medium">{m.sample_matches_title(undefined, o)}</h2>
            <ul>
              {matches.map((match, index) => (
                <MatchRow
                  match={match}
                  locale={locale}
                  more={
                    index < FIRST_MATCHES
                      ? undefined
                      : { isFirst: index === FIRST_MATCHES, isHidden: !showsAll }
                  }
                />
              ))}
            </ul>
            {!showsAll && matches.length > FIRST_MATCHES && (
              <a href={`${ALL_QUERY}#more`} data-show-more class={`${BUTTON} ${GHOST} mt-2 -ml-3`}>
                {m.show_more(undefined, o)}
              </a>
            )}
          </section>
        </div>
      </div>
    </Layout>
  );
}
