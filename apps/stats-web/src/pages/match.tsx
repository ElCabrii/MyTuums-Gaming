import {
  canonicalMatchPath,
  canonicalStatsPath,
  type MatchPageDto,
} from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { Layout } from "../components/layout.js";
import { Logo, LOGOS } from "../components/logo.js";
import { matchResult } from "../components/match-row.js";
import { RiotIdText } from "../components/riot-id.js";
import { Badge, CARD, CONTAINER, Icon } from "../components/ui.js";
import {
  activeTraits,
  formatDate,
  formatMinutes,
  formatName,
  formatQueue,
  formatTime,
} from "../format.js";
import { m } from "../paraglide/messages.js";
import type { PageContext } from "../site.js";

const Fact = ({
  label,
  color = "",
  children,
}: {
  label: string;
  color?: string;
  children: Child;
}) => (
  <div>
    <dt class="text-muted-foreground text-sm">{label}</dt>
    <dd class={`text-2xl font-semibold tracking-tight tabular-nums ${color}`}>{children}</dd>
  </div>
);

/**
 * One match, from the side of the player whose profile it belongs to. The contract carries nobody
 * else, not even without a name: the page must not become a way to look other players up.
 */
export function MatchPage({ page, ...context }: PageContext & { page: MatchPageDto }) {
  const { locale } = context;
  const o = { locale };
  const { game, gameName, tagLine, match } = page;
  const { unit, stats } = match;
  const { name: gameTitle } = LOGOS[game];
  const mode = formatQueue(match.queue, locale);
  const date = formatDate(match.startedAt, locale);
  const player = { name: gameName, tag: tagLine };
  const result = matchResult(match, locale);
  const traits = activeTraits(match);

  return (
    <Layout
      {...context}
      title={m.match_page_title({ ...player, mode, date }, o)}
      description={m.match_page_description({ ...player, game: gameTitle, date }, o)}
      path={canonicalMatchPath(page, match.matchId)}
      isIndexable={false}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <a
          href={canonicalStatsPath(page, locale)}
          class="hover:bg-muted -ml-2 inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-4xl px-2 text-sm font-medium transition-colors"
        >
          <Icon name="back" />
          <span class="min-w-0 wrap-anywhere">
            <RiotIdText {...{ gameName, tagLine }} />
          </span>
        </a>
        <div class="space-y-2">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h1 class="text-3xl font-bold tracking-tight">{mode}</h1>
            {match.result === "remake" && (
              <Badge id="tip-remake" tooltip={m.match_remake_note(undefined, o)}>
                {m.match_remake(undefined, o)}
              </Badge>
            )}
          </div>
          <div class="text-muted-foreground flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
            <Logo of={game} class="text-foreground h-6" />
            <span class="sr-only">{gameTitle}</span>
            <time dateTime={match.startedAt}>{formatTime(match.startedAt, locale)}</time>
            <span>{formatMinutes(match.durationSeconds, locale)}</span>
            {match.patch && <span>{m.match_patch({ patch: match.patch }, o)}</span>}
          </div>
        </div>

        <section class={`${CARD} space-y-6 p-4 sm:p-5`}>
          <dl class="flex flex-wrap gap-x-12 gap-y-4">
            {result && match.result !== "remake" && (
              <Fact
                label={
                  match.placement === null
                    ? m.match_result_label(undefined, o)
                    : m.match_placement_label(undefined, o)
                }
                color={result.color}
              >
                {result.text}
              </Fact>
            )}
            {unit && <Fact label={m.match_champion_label(undefined, o)}>{formatName(unit)}</Fact>}
            {stats && (
              <>
                <Fact label={m.match_kda_label(undefined, o)}>
                  {`${stats.kills} / ${stats.deaths} / ${stats.assists}`}
                </Fact>
                <Fact label={m.match_cs_label(undefined, o)}>{stats.cs}</Fact>
              </>
            )}
          </dl>
          {traits.length > 0 && (
            <div>
              <h2 class="text-muted-foreground text-sm">{m.match_traits_title(undefined, o)}</h2>
              <ul class="mt-1 grid gap-x-12 sm:grid-cols-2 lg:grid-cols-3">
                {traits.map((trait) => (
                  <li class="flex min-h-8 items-center justify-between gap-x-4">
                    <span class="font-medium">{formatName(trait)}</span>
                    <span class="text-muted-foreground text-sm">
                      {m.match_trait_tier({ tier: trait.tier }, o)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </div>
    </Layout>
  );
}
