import type { Locale } from "@mytuums-gaming/contract";
import { DIVISIONS, formatDate, formatTier, TIERS } from "../format.js";
import { m } from "../paraglide/messages.js";
import type { RankPoint } from "../sample-data.js";

const RUNG_HEIGHT = 44;
const TIER_FILL = {
  PLATINUM: "fill-tier-platinum/15",
  EMERALD: "fill-tier-emerald/15",
  DIAMOND: "fill-tier-diamond/15",
};

/** Divisions counted from the lowest tier shown: where a point sits, never a score we display. */
const rungOf = (point: RankPoint) =>
  TIERS.indexOf(point.tier) * DIVISIONS.length + DIVISIONS.indexOf(point.division);

/**
 * Riot's ladder drawn as a ladder: one rung per division, climbed week by week. Widths are
 * percentages and heights pixels, so its text keeps its size on a phone.
 */
export function RankLadder({ history, locale }: { history: RankPoint[]; locale: Locale }) {
  const o = { locale };
  const rungs = history.map(rungOf);
  const top = Math.max(...rungs);
  const shown = Array.from({ length: top - Math.min(...rungs) + 1 }, (_, index) => top - index);
  const height = shown.length * RUNG_HEIGHT;

  const rows = shown.map((rung, index) => ({
    y: index * RUNG_HEIGHT,
    tier: TIERS[Math.floor(rung / DIVISIONS.length)] ?? "PLATINUM",
    division: DIVISIONS[rung % DIVISIONS.length] ?? "IV",
  }));
  const points = history.map((point, index) => ({
    x: 3 + (index / Math.max(1, history.length - 1)) * 93,
    y: Math.round((top + 1 - rungOf(point) - point.leaguePoints / 100) * RUNG_HEIGHT),
    date: formatDate(point.capturedAt, locale),
    rank: formatTier(point.tier, point.division, locale),
    leaguePoints: point.leaguePoints,
  }));
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return null;

  return (
    <figure>
      <div class="flex">
        <svg width="104" height={height} class="shrink-0" aria-hidden="true">
          {rows.map((row) => (
            <text x="0" y={row.y + RUNG_HEIGHT / 2 + 5} class="fill-muted-foreground text-[13px]">
              {formatTier(row.tier, row.division, locale)}
            </text>
          ))}
        </svg>
        <svg
          height={height}
          class="w-0 flex-1 overflow-visible"
          role="img"
          aria-label={m.ladder_summary(
            { from: first.rank, start: first.date, to: last.rank, end: last.date },
            o,
          )}
        >
          {rows.map((row) => (
            <g>
              <rect y={row.y} width="100%" height={RUNG_HEIGHT} class={TIER_FILL[row.tier]} />
              <line
                x1="0"
                x2="100%"
                y1={row.y}
                y2={row.y}
                class="stroke-background"
                stroke-width="2"
              />
            </g>
          ))}
          <g class="stroke-link" stroke-width="2" stroke-linecap="round">
            {points.slice(1).map((point, index) => {
              const previous = points[index] ?? point;
              return (
                <g>
                  <line x1={`${previous.x}%`} x2={`${point.x}%`} y1={previous.y} y2={previous.y} />
                  <line x1={`${point.x}%`} x2={`${point.x}%`} y1={previous.y} y2={point.y} />
                </g>
              );
            })}
          </g>
          {points.map((point) => (
            <g class="group">
              <title>{`${point.date}: ${point.rank}, ${m.league_points({ count: point.leaguePoints }, o)}`}</title>
              <circle cx={`${point.x}%`} cy={point.y} r="16" class="fill-transparent" />
              <circle
                cx={`${point.x}%`}
                cy={point.y}
                r={point === last ? 7 : 4}
                class="fill-link stroke-background group-hover:fill-foreground"
                stroke-width="2"
              />
            </g>
          ))}
        </svg>
      </div>
      <figcaption class="text-muted-foreground mt-2 flex justify-between pl-[104px] text-sm">
        <span>{first.date}</span>
        <span>{last.date}</span>
      </figcaption>
      <details class="mt-3 text-sm">
        <summary class="text-muted-foreground hover:text-foreground w-fit cursor-pointer">
          {m.ladder_table(undefined, o)}
        </summary>
        <table class="mt-2 w-full max-w-md text-left tabular-nums">
          <thead class="text-muted-foreground">
            <tr>
              <th class="py-1 font-medium">{m.ladder_date(undefined, o)}</th>
              <th class="py-1 font-medium">{m.ladder_rank(undefined, o)}</th>
              <th class="py-1 text-right font-medium">{m.ladder_points(undefined, o)}</th>
            </tr>
          </thead>
          <tbody>
            {points.map((point) => (
              <tr class="border-t">
                <td class="py-1">{point.date}</td>
                <td class="py-1">{point.rank}</td>
                <td class="py-1 text-right">{point.leaguePoints}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}
