import type { Locale } from "@mytuums-gaming/contract";
import { DIVISIONS, formatDate, formatTier, TIERS } from "../format.js";
import { m } from "../paraglide/messages.js";
import type { RankPoint } from "../sample-data.js";

/** The same for every player, so that nothing moves from one game to the other. */
const HEIGHT = 216;
const MARK = 8;
const TIP_WIDTH = 152;

/** Divisions counted from the lowest tier shown: where a point sits, never a score we display. */
const rungOf = (point: RankPoint) =>
  TIERS.indexOf(point.tier) * DIVISIONS.length + DIVISIONS.indexOf(point.division);

/**
 * The rank week by week, one line per division. Widths are percentages and heights pixels, so
 * its text keeps its size on a phone. A single week shows as a single mark.
 */
export function RankChart({
  history,
  locale,
  isImage = false,
}: {
  history: RankPoint[];
  locale: Locale;
  /** One image with one label. Without it, each week opens a tooltip and takes the focus. */
  isImage?: boolean;
}) {
  const o = { locale };
  const rungs = history.map(rungOf);
  const top = Math.max(...rungs);
  const shown = Array.from({ length: top - Math.min(...rungs) + 1 }, (_, index) => top - index);
  const rungHeight = HEIGHT / shown.length;

  /** From one week to the next, in percent, and never the whole chart for a lone week. */
  const step = 94 / Math.max(5, history.length - 1);
  const points = history.map((point, index) => ({
    x: 3 + (index / Math.max(1, history.length - 1)) * 94,
    y: Math.round((top + 1 - rungOf(point) - point.leaguePoints / 100) * rungHeight),
    date: formatDate(point.capturedAt, locale),
    rank: `${formatTier(point.tier, point.division, locale)}, ${m.league_points({ count: point.leaguePoints }, o)}`,
  }));
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return null;

  return (
    <figure>
      <div class="flex">
        <svg width="88" height={HEIGHT} class="shrink-0" aria-hidden="true">
          {shown.map((rung, index) => (
            <text
              x="0"
              y={(index + 0.5) * rungHeight + 4}
              class="fill-muted-foreground text-xs tabular-nums"
            >
              {formatTier(
                TIERS[Math.floor(rung / DIVISIONS.length)] ?? "PLATINUM",
                DIVISIONS[rung % DIVISIONS.length] ?? "IV",
                locale,
              )}
            </text>
          ))}
        </svg>
        <svg
          height={HEIGHT}
          class="w-0 flex-1 overflow-visible"
          role={isImage ? "img" : "group"}
          aria-label={
            isImage
              ? m.chart_summary(
                  { from: first.rank, start: first.date, to: last.rank, end: last.date },
                  o,
                )
              : m.chart_label(undefined, o)
          }
        >
          {[...shown, null].map((_, index) => (
            <line
              x2="100%"
              y1={index * rungHeight}
              y2={index * rungHeight}
              class="stroke-foreground/10"
            />
          ))}
          {points.slice(1).map((point, index) => {
            const previous = points[index] ?? point;
            return (
              <line
                x1={`${previous.x}%`}
                x2={`${point.x}%`}
                y1={previous.y}
                y2={point.y}
                class="stroke-foreground"
                stroke-width="2"
              />
            );
          })}
          {points.map(({ x, y }) => (
            <rect
              x={`${x}%`}
              y={y - MARK / 2}
              width={MARK}
              height={MARK}
              transform={`translate(${-MARK / 2})`}
              class="fill-foreground"
            />
          ))}
          {/* Drawn last, so that no mark covers a tooltip. */}
          {!isImage && (
            <g class="tips">
              {points.map(({ x, y, date, rank }) => {
                // As wide as a week, so that two of them touch and never overlap.
                const left = Math.max(0, x - step / 2);
                return (
                  <g
                    class="tip group outline-none"
                    tabindex={0}
                    role="img"
                    aria-label={m.chart_point({ date, rank }, o)}
                  >
                    <rect
                      x={`${left}%`}
                      y={y - 12}
                      width={`${Math.min(100, x + step / 2) - left}%`}
                      height="24"
                      class="fill-transparent"
                    />
                    <svg x={`${x}%`} y={y} class="overflow-visible">
                      <rect
                        x={-MARK}
                        y={-MARK}
                        width={MARK * 2}
                        height={MARK * 2}
                        class="group-focus-visible:stroke-ring pointer-events-none fill-none"
                        stroke-width="2"
                      />
                      {/* Shifted along the chart, so that it never leaves it. */}
                      <g
                        class="tip-content"
                        transform={`translate(${Math.round((-TIP_WIDTH * x) / 100)} -56)`}
                      >
                        <rect width={TIP_WIDTH} height="44" rx="16" class="fill-foreground" />
                        <g class="fill-background text-xs" text-anchor="middle">
                          <text x={TIP_WIDTH / 2} y="18">
                            {date}
                          </text>
                          <text x={TIP_WIDTH / 2} y="34" class="font-medium">
                            {rank}
                          </text>
                        </g>
                      </g>
                    </svg>
                  </g>
                );
              })}
            </g>
          )}
        </svg>
      </div>
      <figcaption class="text-muted-foreground mt-2 flex justify-between pl-22 text-xs">
        <span>{first.date}</span>
        {last !== first && <span>{last.date}</span>}
      </figcaption>
    </figure>
  );
}
