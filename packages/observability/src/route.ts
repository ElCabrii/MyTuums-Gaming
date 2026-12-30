/**
 * Every fixed word in the stats-web routes. A list of what may be shown, not of
 * what to hide: a route missing here logs as `*`, never as a value.
 */
const ROUTE_WORDS = new Set(
  `.well-known assets cs2 faceit favicon.ico fr health legal live lol opt-out p privacy refresh riot.txt
  robots.txt sample security.txt sitemap.xml steam terms tft
  br eune euw jp kr lan las me na oce ru sg tr tw vn`.split(/\s+/),
);

/** Below these come a Riot ID, a FACEIT nickname, a profile ID or a file name, which can equal a route word. */
const PRIVATE_BELOW = new Set(
  "assets cs2 p br eune euw jp kr lan las me na oce ru sg tr tw vn".split(" "),
);

const MAX_SEGMENTS = 6;

/** A URL or path as a route template: no origin, query, hash, ID or player name. */
export function sanitizeRoutePath(rawUrlOrPath: string): string {
  let pathname: string;
  try {
    ({ pathname } = new URL(rawUrlOrPath, "https://route.invalid"));
  } catch {
    return "/*";
  }
  const safe: string[] = [];
  let previous = "";
  for (const segment of pathname.split("/").filter(Boolean).slice(0, MAX_SEGMENTS)) {
    if (PRIVATE_BELOW.has(previous)) {
      safe.push("*");
      break;
    }
    if (ROUTE_WORDS.has(segment)) safe.push(segment);
    else if (safe.at(-1) !== "*") safe.push("*");
    previous = segment;
  }
  return `/${safe.join("/")}`;
}
