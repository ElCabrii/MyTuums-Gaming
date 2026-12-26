import type { Locale, RankPointDto } from "@mytuums-gaming/contract";
import { DIVISIONS, formatDate, formatTier, TIERS } from "../format.js";
import { m } from "../paraglide/messages.js";

/** The same for every player, so that nothing moves from one game to the other. */
const HEIGHT = 200;
const MARK = 8;
const TIP_WIDTH = 232;
const TIP_HEIGHT = 28;
const TIP_GAP = 4;
/** How far the first tooltip reaches over the names of the divisions, which are 88 px wide. */
const TIP_LEFT = 64;

/** What the name of a division needs. Where the ranks span more, only some rungs have theirs. */
const LABEL_HEIGHT = 16;
const DAY_MS = 86_400_000;
/** What fits a phone. The history can have a point for each day of 13 months. */
const MAX_WEEKS = 12;

type RankPoint = Omit<RankPointDto, "queue">;

/** Weeks start on Monday, and 1970 on a Thursday. */
const weekOf = ({ capturedAt }: RankPoint) => Math.floor((Date.parse(capturedAt) / DAY_MS + 3) / 7);

/** The last rank of each week in one queue, for the last weeks. `points` is oldest first. */
export function weeklyHistory(points: RankPointDto[], queue: string): RankPoint[] {
  const weeks = new Map(
    points
      .filter((point) => point.queue === queue && rungOf(point) !== null)
      .map((point) => [weekOf(point), point]),
  );
  const last = Math.max(...weeks.keys());
  return [...weeks].filter(([week]) => week > last - MAX_WEEKS).map(([, point]) => point);
}

/** Master, Grandmaster and Challenger share one ladder of points, with a rung for each 100. */
const APEX = TIERS.indexOf("MASTER") * DIVISIONS.length;

/**
 * Divisions counted from Iron IV: where a point sits, never a score we display. Null for a rank
 * that Riot has added since.
 */
function rungOf({ tier, division, leaguePoints }: RankPoint): number | null {
  const tierIndex = TIERS.findIndex((name) => name === tier);
  if (tierIndex === -1) return null;
  if (tierIndex >= TIERS.indexOf("MASTER")) return APEX + Math.floor(leaguePoints / 100);
  const divisionIndex = DIVISIONS.findIndex((name) => name === division);
  return divisionIndex === -1 ? null : tierIndex * DIVISIONS.length + divisionIndex;
}

/** What the axis says next to a rung. */
function rungLabel(rung: number, locale: Locale): string {
  if (rung > APEX) return m.league_points({ count: (rung - APEX) * 100 }, { locale });
  const tier = TIERS[Math.floor(rung / DIVISIONS.length)] ?? "MASTER";
  return formatTier(tier, DIVISIONS[rung % DIVISIONS.length] ?? null, locale);
}

/**
 * The rank week by week, one line per division. A week without a rank leaves its
 * place empty. Widths are percentages and heights pixels, so
 * its text keeps its size on a phone. A single week shows as a single mark.
 */
export function RankChart({
  history,
  locale,
  isImage = false,
}: {
  history: RankPoint[];
  locale: Locale;
  /**
   * One image with one label. Without it, each week takes the focus and opens a tooltip above
   * the chart, which needs 32 px there.
   */
  isImage?: boolean;
}) {
  const o = { locale };
  const known = history.flatMap((point) => {
    const rung = rungOf(point);
    return rung === null ? [] : [{ ...point, rung, week: weekOf(point) }];
  });
  const rungs = known.map(({ rung }) => rung);
  const weeks = known.map(({ week }) => week);
  if (!known.length) return null;
  const top = Math.max(...rungs);
  const shown = Array.from({ length: top - Math.min(...rungs) + 1 }, (_, index) => top - index);
  const rungHeight = HEIGHT / shown.length;
  const labelEvery = Math.ceil(LABEL_HEIGHT / rungHeight);

  /** From one week to the next, in percent, and never the whole chart for a lone week. */
  const firstWeek = Math.min(...weeks);
  const span = Math.max(...weeks) - firstWeek;
  const step = 94 / Math.max(5, span);
  const points = known.map((point) => {
    // The rungs of Master and above are its points already.
    const above = (point.rung >= APEX ? point.leaguePoints % 100 : point.leaguePoints) / 100;
    return {
      x: 3 + ((point.week - firstWeek) / Math.max(1, span)) * 94,
      y: Math.round((top + 1 - point.rung - above) * rungHeight),
      date: formatDate(point.capturedAt, locale),
      rank: `${formatTier(point.tier, point.division, locale)}, ${m.league_points({ count: point.leaguePoints }, o)}`,
    };
  });
  const first = points[0];
  const last = points.at(-1);
  if (!first || !last) return null;

  return (
    <figure>
      <div class="flex">
        <svg width="88" height={HEIGHT} class="shrink-0" aria-hidden="true">
          {shown.map(
            (rung, index) =>
              index % labelEvery === 0 && (
                <text
                  x="0"
                  y={(index + 0.5) * rungHeight + 4}
                  class="fill-muted-foreground text-xs tabular-nums"
                >
                  {rungLabel(rung, locale)}
                </text>
              ),
          )}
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
          {[...shown, null].map(
            (_, index) =>
              index % labelEvery === 0 && (
                <line
                  x2="100%"
                  y1={index * rungHeight}
                  y2={index * rungHeight}
                  class="stroke-foreground/10"
                />
              ),
          )}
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
                // A column as wide as a week, so that two of them touch and never overlap.
                const left = Math.max(0, x - step / 2);
                const column = { x: `${left}%`, width: `${Math.min(100, x + step / 2) - left}%` };
                // Along the chart from 0 to 1: the tooltip slides with it, and never leaves it.
                const along = (x - 3) / 94;
                return (
                  <g
                    class="tip group outline-none"
                    tabindex={0}
                    role="img"
                    aria-label={m.chart_point({ date, rank }, o)}
                  >
                    <rect {...column} height={HEIGHT} class="fill-transparent" />
                    {/* While it is open, the column goes on up to the top of the tooltip, so
                        that the pointer never falls beside it on the way. */}
                    <rect
                      {...column}
                      y={-TIP_GAP - TIP_HEIGHT}
                      height={TIP_GAP + TIP_HEIGHT}
                      class="tip-content fill-transparent"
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
                      <line
                        y1={-MARK / 2}
                        y2={-y - TIP_GAP}
                        class="tip-content stroke-muted-foreground pointer-events-none"
                      />
                    </svg>
                    {/* Above the plot, so that it covers no week. */}
                    <svg x={`${along * 100}%`} class="overflow-visible">
                      <g
                        class="tip-content"
                        transform={`translate(${Math.round(-TIP_LEFT - (TIP_WIDTH - TIP_LEFT) * along)} ${-TIP_GAP - TIP_HEIGHT})`}
                      >
                        <rect
                          width={TIP_WIDTH}
                          height={TIP_HEIGHT}
                          rx={TIP_HEIGHT / 2}
                          class="fill-foreground"
                        />
                        <text
                          x={TIP_WIDTH / 2}
                          y="18"
                          class="fill-background text-xs tabular-nums"
                          text-anchor="middle"
                        >
                          {date}
                          <tspan dx="8" class="font-medium">
                            {rank}
                          </tspan>
                        </text>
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
