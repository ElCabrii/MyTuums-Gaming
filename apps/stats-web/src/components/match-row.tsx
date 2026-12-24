import type { Locale, MatchCardDto } from "@mytuums-gaming/contract";
import { formatDate, formatDuration, formatRatio } from "../format.js";
import { m } from "../paraglide/messages.js";

/** A League win. In TFT, the first four of eight gain points. */
export const isGoodResult = ({ placement, result }: MatchCardDto) =>
  placement === null ? result === "win" : placement <= 4;

/** The player's own side of one match, never another player's. */
export function MatchRow({ match, locale }: { match: MatchCardDto; locale: Locale }) {
  const o = { locale };
  const { stats, placement } = match;
  const isGood = isGoodResult(match);
  const outcome =
    placement === null
      ? isGood
        ? m.match_win(undefined, o)
        : m.match_loss(undefined, o)
      : m.match_placement({ place: placement }, o);
  const takedowns = stats ? stats.kills + stats.assists : 0;

  return (
    <li
      class={`bg-card grid grid-cols-[4.5rem_1fr_auto] items-center gap-x-3 gap-y-1 rounded-sm border-l-4 px-4 py-3 max-[22rem]:grid-cols-[3.5rem_1fr_auto] max-[22rem]:gap-x-2 max-[22rem]:px-3 max-[22rem]:text-sm md:grid-cols-[4.5rem_1fr_9rem_8rem_8rem] ${isGood ? "border-l-win" : "border-l-loss"}`}
    >
      <p class="font-semibold">{outcome}</p>
      <p class={`min-w-0 font-semibold wrap-break-word ${stats ? "" : "max-md:col-span-2"}`}>
        {match.unit?.name ?? match.traits.map((trait) => `${trait.name} ${trait.tier}`).join(", ")}
      </p>
      {stats ? (
        <p class="text-right tabular-nums md:text-left">
          <span class="font-semibold">{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
          <span class="text-muted-foreground block text-sm">
            {m.match_kda({ ratio: formatRatio(takedowns / Math.max(1, stats.deaths), locale) }, o)}
          </span>
        </p>
      ) : (
        <p class="max-md:hidden" />
      )}
      <p class="text-muted-foreground text-sm tabular-nums max-md:col-span-2">
        {stats && <span class="block">{m.match_cs({ count: stats.cs }, o)}</span>}
        <span class="block">{m.match_patch({ patch: match.patch }, o)}</span>
      </p>
      <p class="text-muted-foreground text-right text-sm tabular-nums">
        <span class="block">{formatDuration(match.durationSeconds)}</span>
        <time class="block" dateTime={match.startedAt}>
          {formatDate(match.startedAt, locale)}
        </time>
      </p>
    </li>
  );
}
