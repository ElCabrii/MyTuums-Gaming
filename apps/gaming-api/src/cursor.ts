import { createHash } from "node:crypto";
import * as z from "zod";

export type LibrarySort = "playtime" | "recent" | "name" | "achievements";

/** Where a page ended: the last row's sort key, then its App ID to break ties. */
export interface LibraryPosition {
  key: string | number;
  externalId: string;
}

/** What the cursor belongs to. The same position means nothing under another sort or filter. */
export interface LibraryQuery {
  linkId: string;
  sort: LibrarySort;
  q?: string;
  matchedOnly?: boolean;
  minPlaytimeMinutes?: number;
  appId?: number;
}

/** Each key is cast to its column's type in SQL, so nothing that would fail the cast may pass. */
const keySchemas = {
  playtime: z.int32().nonnegative(),
  // Seconds. `to_timestamp` fails after the year 294276, which is 9.22e12.
  recent: z.number().nonnegative().max(9e12),
  name: z.string().regex(/^[^\0]*$/),
  achievements: z.int32().min(-1),
} satisfies Record<LibrarySort, z.ZodType<string | number>>;

/** A plain checksum: a forged cursor only moves within a library the caller may already read. */
function checksum(query: LibraryQuery, { key, externalId }: LibraryPosition): string {
  const { linkId, sort, q = "", matchedOnly = false, minPlaytimeMinutes = 0, appId } = query;
  // Appended only when given, so that cursors from before contract 1.5.0 stay good.
  const game = appId === undefined ? [] : [appId];
  return createHash("sha256")
    .update(
      JSON.stringify([linkId, sort, q, matchedOnly, minPlaytimeMinutes, key, externalId, ...game]),
    )
    .digest("base64url")
    .slice(0, 16);
}

export const encode = (parts: (string | number)[]) =>
  z.util.uint8ArrayToBase64url(new TextEncoder().encode(JSON.stringify(parts)));

/** Null for anything that does not hold these parts. */
export function decode<T>(cursor: string, parts: z.ZodType<T>): T | null {
  try {
    const text = new TextDecoder().decode(z.util.base64urlToUint8Array(cursor));
    return parts.safeParse(JSON.parse(text)).data ?? null;
  } catch {
    return null;
  }
}

export const encodeLibraryCursor = (query: LibraryQuery, position: LibraryPosition) =>
  encode([checksum(query, position), position.key, position.externalId]);

/** Null for a cursor this query did not issue. */
export function decodeLibraryCursor(query: LibraryQuery, cursor: string): LibraryPosition | null {
  const parts = decode(
    cursor,
    z.tuple([z.string(), keySchemas[query.sort], z.string().regex(/^\d{1,10}$/)]),
  );
  if (!parts) return null;
  const [sum, key, externalId] = parts;
  const position = { key, externalId };
  return sum === checksum(query, position) ? position : null;
}

/** Where a list of matches ended: the start of the last one, then what breaks ties. */
export interface MatchPosition {
  startedAt: Date;
  /** Our own ID of the match, not Riot's. */
  matchId: string;
  participantNo: number;
}

/** The last instant of the year 9999. Later ones have another form, which Postgres refuses. */
const MAX_INSTANT_MS = 253_402_300_799_999;
const matchParts = z.tuple([
  z.int().nonnegative().max(MAX_INSTANT_MS),
  z.string().regex(/^[A-Za-z0-9_-]{16}$/),
  z.int().min(0).max(32_767),
]);

/**
 * It names a moment and nothing else, so it stays good when an account is linked or hidden
 * between two pages. A forged one only moves within what the caller may already read.
 */
export const encodeMatchCursor = ({ startedAt, matchId, participantNo }: MatchPosition) =>
  encode([startedAt.getTime(), matchId, participantNo]);

/** Undefined without a cursor, for the first page. Null for one that nobody issued. */
export function decodeMatchCursor(cursor: string | undefined): MatchPosition | null | undefined {
  if (cursor === undefined) return undefined;
  const parts = decode(cursor, matchParts);
  if (!parts) return null;
  const [startedAt, matchId, participantNo] = parts;
  return { startedAt: new Date(startedAt), matchId, participantNo };
}
