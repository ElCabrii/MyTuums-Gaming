import type { Locale, MatchCardDto } from "@mytuums-gaming/contract";
import { activeTraits, formatDate, formatDay, formatName, formatQueue } from "../format.js";
import { m } from "../paraglide/messages.js";
import { Icon } from "./ui.js";

/** The page of the match has the others. */
const FIRST_TRAITS = 3;

/** How it ended, with a color for good and bad: in TFT, the first four of eight gain points. */
export function matchResult({ placement, result }: MatchCardDto, locale: Locale) {
  const o = { locale };
  if (placement !== null)
    return {
      text: m.match_placement({ place: placement }, o),
      color: placement <= 4 ? "text-win" : "text-loss",
    };
  if (result === "win") return { text: m.match_win(undefined, o), color: "text-win" };
  if (result === "loss") return { text: m.match_loss(undefined, o), color: "text-loss" };
  if (result === "remake")
    return { text: m.match_remake(undefined, o), color: "text-muted-foreground" };
  return null;
}

/** The player's own side of one match, never another player's. */
export function MatchRow({
  match,
  locale,
  more,
  href,
}: {
  match: MatchCardDto;
  locale: Locale;
  /** Set on the matches after the first ones: which it is, and whether it waits for "Show more". */
  more?: { isFirst: boolean; isHidden: boolean };
  /** The page of the match. The whole row leads there, and also names the mode. A sample has none. */
  href?: string;
}) {
  const o = { locale };
  const { stats, unit } = match;
  const result = matchResult(match, locale);
  const played = unit
    ? formatName(unit, locale)
    : activeTraits(match)
        .slice(0, FIRST_TRAITS)
        .map((trait) => <span>{`${formatName(trait, locale)} ${trait.tier}`}</span>);
  const outcome = <span class={`font-medium ${result?.color ?? ""}`}>{result?.text}</span>;
  const score = stats && (
    <span
      role="img"
      class="whitespace-nowrap"
      aria-label={m.match_kda(
        { kills: stats.kills, deaths: stats.deaths, assists: stats.assists },
        o,
      )}
    >{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
  );

  if (href)
    return (
      <li>
        <a
          href={href}
          class="hover:bg-muted grid min-h-14 grid-cols-[3.5rem_1fr_auto_1rem] items-center gap-x-2 rounded-lg px-2 py-1.5 text-sm tabular-nums transition-colors min-[30rem]:grid-cols-[4.5rem_1fr_auto_1rem] min-[30rem]:gap-x-3"
        >
          {outcome}
          <span>
            <span class="flex flex-wrap gap-x-3">{played}</span>
            <span class="text-muted-foreground block">{formatQueue(match.queue, locale)}</span>
          </span>
          <span class="flex flex-col items-end">
            {score}
            <time class="text-muted-foreground whitespace-nowrap" dateTime={match.startedAt}>
              {formatDate(match.startedAt, locale)}
            </time>
          </span>
          <Icon name="chevron" class="text-muted-foreground" />
        </a>
      </li>
    );
  return (
    <li
      class="grid min-h-11 grid-cols-[3.5rem_1fr_auto] items-center gap-x-2 text-sm tabular-nums min-[30rem]:grid-cols-[4.5rem_1fr_auto_3.5rem] min-[30rem]:gap-x-3"
      id={more?.isFirst ? "more" : undefined}
      tabindex={more?.isFirst ? -1 : undefined}
      data-more={more ? "" : undefined}
      hidden={more?.isHidden}
    >
      {outcome}
      <span class="flex flex-wrap gap-x-3">{played}</span>
      {score ?? <span />}
      <time class="text-muted-foreground text-right max-[30rem]:hidden" dateTime={match.startedAt}>
        {formatDay(match.startedAt, locale)}
      </time>
    </li>
  );
}
