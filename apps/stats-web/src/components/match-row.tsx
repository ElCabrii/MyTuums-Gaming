import type { Locale, MatchCardDto } from "@mytuums-gaming/contract";
import { formatDay } from "../format.js";
import { m } from "../paraglide/messages.js";

/** A League win. In TFT, the first four of eight gain points. */
const isGoodResult = ({ placement, result }: MatchCardDto) =>
  placement === null ? result === "win" : placement <= 4;

/** The player's own side of one match, never another player's. It leads to no page. */
export function MatchRow({
  match,
  locale,
  more,
}: {
  match: MatchCardDto;
  locale: Locale;
  /** Set on the matches after the first ones: which it is, and whether it waits for "Show more". */
  more?: { isFirst: boolean; isHidden: boolean };
}) {
  const o = { locale };
  const { stats, placement } = match;
  const isGood = isGoodResult(match);

  return (
    <li
      class="hidden:hidden grid min-h-11 grid-cols-[3.5rem_1fr_auto] items-center gap-x-2 text-sm tabular-nums outline-none sm:grid-cols-[4.5rem_1fr_auto_3.5rem] sm:gap-x-3"
      id={more?.isFirst ? "more" : undefined}
      tabindex={more?.isFirst ? -1 : undefined}
      data-more={more ? "" : undefined}
      hidden={more?.isHidden}
    >
      <span class={`font-medium ${isGood ? "text-win" : "text-loss"}`}>
        {placement === null
          ? isGood
            ? m.match_win(undefined, o)
            : m.match_loss(undefined, o)
          : m.match_placement({ place: placement }, o)}
      </span>
      <span class="flex flex-wrap gap-x-3">
        {match.unit?.name ?? match.traits.map(({ name, tier }) => <span>{`${name} ${tier}`}</span>)}
      </span>
      {stats ? (
        <span
          role="img"
          class="whitespace-nowrap"
          aria-label={m.match_kda(
            { kills: stats.kills, deaths: stats.deaths, assists: stats.assists },
            o,
          )}
        >{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
      ) : (
        <span />
      )}
      <time class="text-muted-foreground text-right max-sm:hidden" dateTime={match.startedAt}>
        {formatDay(match.startedAt, locale)}
      </time>
    </li>
  );
}
