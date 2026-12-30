import type { EloPointDto, Locale } from "@mytuums-gaming/contract";
import { formatDate } from "../format.js";
import { m } from "../paraglide/messages.js";

const HEIGHT = 200;
const MARK = 8;

/** 1, 2 or 5 times a power of ten: the lines are never more than six, whatever Elo FACEIT gives. */
function stepFor(range: number) {
  const raw = Math.max(range / 4, 1);
  const power = 10 ** Math.floor(Math.log10(raw));
  return ([1, 2, 5].find((size) => size * power >= raw) ?? 10) * power;
}

/** With more points than this, their marks would touch on a phone, and only the last has one. */
const MAX_MARKS = 24;

/**
 * The Elo day by day, and its history in words for a screen reader. Up to 13 months of days are too
 * close for a tooltip each. Widths are percentages and heights pixels, so its text keeps its size.
 */
export function EloChart({ history, locale }: { history: EloPointDto[]; locale: Locale }) {
  const [first, last] = [history[0], history.at(-1)];
  if (!first || !last) return null;
  const elos = history.map(({ elo }) => elo);
  const [lowest, highest] = [Math.min(...elos), Math.max(...elos)];
  const step = stepFor(highest - lowest);
  // An Elo that never changed is drawn in the middle, unless it is 0.
  const pad = lowest === highest && lowest > 0 ? step : 0;
  const bottom = Math.floor(lowest / step) * step - pad;
  const top = Math.max(Math.ceil(highest / step) * step + pad, bottom + step);
  const yOf = (elo: number) =>
    MARK + Math.round(((top - elo) / (top - bottom)) * (HEIGHT - 2 * MARK));
  const start = Date.parse(first.capturedAt);
  const span = Math.max(1, Date.parse(last.capturedAt) - start);
  const points = history.map(({ elo, capturedAt }) => ({
    x: 3 + ((Date.parse(capturedAt) - start) / span) * 94,
    y: yOf(elo),
  }));
  const rungs = Array.from({ length: (top - bottom) / step + 1 }, (_, index) => top - index * step);
  const [from, to] = [first, last].map(({ capturedAt }) => formatDate(capturedAt, locale));
  const summary =
    first === last
      ? m.cs2_chart_single({ elo: first.elo, date: from ?? "" }, { locale })
      : m.cs2_chart_summary(
          { from: first.elo, start: from ?? "", to: last.elo, end: to ?? "", lowest, highest },
          { locale },
        );

  return (
    <figure>
      <div class="flex">
        <svg width="40" height={HEIGHT} class="shrink-0" aria-hidden="true">
          {rungs.map((elo) => (
            <text x="0" y={yOf(elo) + 4} class="fill-muted-foreground text-xs tabular-nums">
              {elo}
            </text>
          ))}
        </svg>
        <svg height={HEIGHT} class="w-0 flex-1" role="img" aria-label={summary}>
          {rungs.map((elo) => (
            <line x2="100%" y1={yOf(elo)} y2={yOf(elo)} class="stroke-foreground/10" />
          ))}
          <svg viewBox={`0 0 100 ${HEIGHT}`} preserveAspectRatio="none">
            <polyline
              points={points.map(({ x, y }) => `${x.toFixed(2)},${y}`).join(" ")}
              class="stroke-foreground fill-none"
              stroke-width="2"
              vector-effect="non-scaling-stroke"
            />
          </svg>
          {(points.length > MAX_MARKS ? points.slice(-1) : points).map(({ x, y }) => (
            <rect
              x={`${x.toFixed(2)}%`}
              y={y - MARK / 2}
              width={MARK}
              height={MARK}
              transform={`translate(${-MARK / 2})`}
              class="fill-foreground"
            />
          ))}
        </svg>
      </div>
      <figcaption class="text-muted-foreground mt-2 flex justify-between pl-10 text-xs">
        <span>{from}</span>
        {last !== first && <span>{to}</span>}
      </figcaption>
    </figure>
  );
}
