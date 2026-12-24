import type { Locale, MatchCardDto } from "@mytuums-gaming/contract";
import { formatDate, formatDuration, formatNumber } from "../format.js";
import { m } from "../paraglide/messages.js";

/** The player's own side of one match, never another player's. */
export function MatchRow({ match, locale }: { match: MatchCardDto; locale: Locale }) {
  const o = { locale };
  const { stats, placement } = match;
  // In TFT, the first four of eight gain points.
  const isGood = placement === null ? match.result === "win" : placement <= 4;
  const outcome =
    placement === null
      ? isGood
        ? m.match_win(undefined, o)
        : m.match_loss(undefined, o)
      : m.match_placement({ place: placement }, o);
  const takedowns = stats ? stats.kills + stats.assists : 0;

  return (
    <li
      class={`bg-card grid grid-cols-[5rem_1fr_auto] items-center gap-x-4 gap-y-1 rounded-sm border-l-4 px-4 py-3 sm:grid-cols-[5rem_1fr_9rem_8rem_8rem] ${isGood ? "border-l-win" : "border-l-loss"}`}
    >
      <p class="font-semibold">{outcome}</p>
      <p class="min-w-0 font-semibold">
        {match.unit?.name ?? match.traits.map((trait) => `${trait.name} ${trait.tier}`).join(", ")}
      </p>
      {stats ? (
        <p class="text-right tabular-nums sm:text-left">
          <span class="font-semibold">{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
          <span class="text-muted-foreground block text-sm">
            {m.match_kda(
              { ratio: formatNumber(takedowns / Math.max(1, stats.deaths), locale, 1) },
              o,
            )}
          </span>
        </p>
      ) : (
        <p class="max-sm:hidden" />
      )}
      <p class="text-muted-foreground col-start-2 text-sm tabular-nums sm:col-start-auto">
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
