import { localizePath, type RiotGame } from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { PrimaryLink } from "../components/link.js";
import { MatchRow } from "../components/match-row.js";
import { RankLadder } from "../components/rank-ladder.js";
import { formatPercent, formatQueue, formatTier } from "../format.js";
import { m } from "../paraglide/messages.js";
import { SAMPLES } from "../sample-data.js";
import { MYTUUMS_ORIGIN, PATHS, type PageContext } from "../site.js";

const GAMES = [
  { game: "lol", name: "League of Legends", path: PATHS.sampleLol },
  { game: "tft", name: "Teamfight Tactics", path: PATHS.sampleTft },
] as const;
const TIER_DOT = {
  PLATINUM: "bg-tier-platinum",
  EMERALD: "bg-tier-emerald",
  DIAMOND: "bg-tier-diamond",
};

export function SamplePage({ game, ...context }: PageContext & { game: RiotGame }) {
  const { locale, origin } = context;
  const o = { locale };
  const { gameName, tagLine, rank, history, matches } = SAMPLES[game];
  const { name, path } = game === "lol" ? GAMES[0] : GAMES[1];
  const title = m.sample_title({ name: gameName, tag: tagLine, game: name }, o);
  const description = m.sample_description({ game: name }, o);

  const total = rank.wins + rank.losses;
  const winRate = rank.wins / total;
  const good = matches.filter((match) =>
    match.placement === null ? match.result === "win" : match.placement <= 4,
  ).length;

  return (
    <Layout
      {...context}
      title={title}
      description={description}
      path={path}
      isIndexable={false}
      jsonLd={{
        "@type": "ProfilePage",
        name: title,
        description,
        url: new URL(localizePath(path, locale), origin).href,
        mainEntity: { "@type": "Person", name: `${gameName} #${tagLine}`, description },
      }}
    >
      <div class="bg-notice text-notice-foreground">
        <p class="mx-auto max-w-6xl px-4 py-3 text-pretty sm:px-6">
          <strong class="font-bold">{m.sample_banner(undefined, o)}.</strong>{" "}
          {m.sample_banner_text(undefined, o)}
        </p>
      </div>

      <div class="mx-auto max-w-6xl px-4 pt-10 sm:px-6">
        <div class="flex flex-wrap items-end justify-between gap-6">
          <div>
            <h1 class="text-4xl font-bold tracking-tight sm:text-5xl">
              {gameName} <span class="text-muted-foreground font-normal">#{tagLine}</span>
            </h1>
            <p class="text-muted-foreground mt-2">{m.sample_region(undefined, o)}</p>
          </div>
          <PrimaryLink href={MYTUUMS_ORIGIN}>{m.sample_claim(undefined, o)}</PrimaryLink>
        </div>

        <nav aria-label={m.sample_games_label(undefined, o)} class="mt-8 flex gap-6 border-b">
          {GAMES.map((item) => (
            <a
              href={localizePath(item.path, locale)}
              aria-current={item.game === game ? "page" : undefined}
              class="text-muted-foreground hover:text-foreground aria-[current=page]:border-link aria-[current=page]:text-foreground -mb-px inline-flex min-h-11 items-center border-b-2 border-transparent font-medium"
            >
              {item.name}
            </a>
          ))}
        </nav>

        <div class="mt-10 grid gap-10 lg:grid-cols-[1fr_2fr]">
          <section>
            <h2 class="text-lg font-semibold">{m.sample_rank_title(undefined, o)}</h2>
            <p class="text-muted-foreground mt-1 text-sm">{formatQueue(game, locale)}</p>
            <p class="mt-5 inline-flex items-center gap-2.5 rounded-full border py-1.5 pr-4 pl-3 text-xl font-semibold">
              <span class={`size-3 rotate-45 ${TIER_DOT[rank.tier]}`} aria-hidden="true" />
              {formatTier(rank.tier, rank.division, locale)}
            </p>
            <p class="mt-4 text-4xl font-bold tracking-tight">
              {m.league_points({ count: rank.leaguePoints }, o)}
            </p>
            {game === "lol" ? (
              <div class="mt-6 max-w-sm">
                <p class="font-medium">
                  {m.sample_win_rate({ rate: formatPercent(winRate, locale) }, o)}
                </p>
                <svg width="100%" height="10" class="mt-2 rounded-full" aria-hidden="true">
                  <rect width="100%" height="10" class="fill-loss" />
                  <rect width={`${winRate * 100}%`} height="10" class="fill-win" />
                  <line
                    x1={`${winRate * 100}%`}
                    x2={`${winRate * 100}%`}
                    y1="0"
                    y2="10"
                    class="stroke-background"
                    stroke-width="3"
                  />
                </svg>
                <p class="text-muted-foreground mt-2 flex justify-between text-sm">
                  <span>{m.sample_wins({ count: rank.wins }, o)}</span>
                  <span>{m.sample_losses({ count: rank.losses }, o)}</span>
                </p>
              </div>
            ) : (
              <p class="mt-6 font-medium">
                {m.sample_first_places({ count: rank.wins, total }, o)}
              </p>
            )}
          </section>

          <section>
            <h2 class="mb-5 text-lg font-semibold">{m.sample_ladder_title(undefined, o)}</h2>
            <RankLadder history={history} locale={locale} />
          </section>
        </div>

        <section class="mt-16">
          <h2 class="text-lg font-semibold">{m.sample_matches_title(undefined, o)}</h2>
          <p class="text-muted-foreground mt-1 text-sm">
            {game === "lol"
              ? m.sample_record_lol(
                  { wins: good, losses: matches.length - good, total: matches.length },
                  o,
                )
              : m.sample_top_four({ count: good, total: matches.length }, o)}
          </p>
          <ul class="mt-5 space-y-1.5">
            {matches.map((match) => (
              <MatchRow match={match} locale={locale} />
            ))}
          </ul>
        </section>

        <section class="bg-card mt-16 flex flex-wrap items-center justify-between gap-6 rounded-sm px-6 py-8">
          <div class="max-w-[60ch]">
            <h2 class="text-xl font-bold tracking-tight">{m.sample_claim_title(undefined, o)}</h2>
            <p class="text-muted-foreground mt-2 leading-relaxed">
              {m.sample_claim_text(undefined, o)}
            </p>
          </div>
          <PrimaryLink href={MYTUUMS_ORIGIN}>{m.sample_claim(undefined, o)}</PrimaryLink>
        </section>
      </div>
    </Layout>
  );
}
