import { createHash } from "node:crypto";
import * as z from "zod";

export type LibrarySort = "playtime" | "recent" | "name";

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
}

/** Each key is cast to its column's type in SQL, so nothing that would fail the cast may pass. */
const keySchemas = {
  playtime: z.int32().nonnegative(),
  // Seconds. `to_timestamp` fails after the year 294276, which is 9.22e12.
  recent: z.number().nonnegative().max(9e12),
  name: z.string().regex(/^[^\0]*$/),
} satisfies Record<LibrarySort, z.ZodType<string | number>>;

/** A plain checksum: a forged cursor only moves within a library the caller may already read. */
function checksum(query: LibraryQuery, { key, externalId }: LibraryPosition): string {
  const { linkId, sort, q = "", matchedOnly = false, minPlaytimeMinutes = 0 } = query;
  return createHash("sha256")
    .update(JSON.stringify([linkId, sort, q, matchedOnly, minPlaytimeMinutes, key, externalId]))
    .digest("base64url")
    .slice(0, 16);
}

export function encodeLibraryCursor(query: LibraryQuery, position: LibraryPosition): string {
  const parts = [checksum(query, position), position.key, position.externalId];
  return z.util.uint8ArrayToBase64url(new TextEncoder().encode(JSON.stringify(parts)));
}

/** Null for a cursor this query did not issue. */
export function decodeLibraryCursor(query: LibraryQuery, cursor: string): LibraryPosition | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(new TextDecoder().decode(z.util.base64urlToUint8Array(cursor)));
  } catch {
    return null;
  }
  const parsed = z
    .tuple([z.string(), keySchemas[query.sort], z.string().regex(/^\d{1,10}$/)])
    .safeParse(decoded);
  if (!parsed.success) return null;
  const [sum, key, externalId] = parsed.data;
  const position = { key, externalId };
  return sum === checksum(query, position) ? position : null;
}
