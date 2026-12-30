import type { Child } from "hono/jsx";
import { m } from "../paraglide/messages.js";
import type { PageContext } from "../site.js";
import { BUTTON, CARD, GHOST } from "./ui.js";

/** One page of a player's matches, newest first, and the links to the others. */
export const MatchList = ({
  rows,
  path,
  cursor,
  nextCursor,
  locale,
}: Pick<PageContext, "locale"> & {
  rows: Child[];
  /** The address of the profile, which has the newest ones. */
  path: string;
  cursor: string | undefined;
  nextCursor: string | null;
}) => {
  const o = { locale };
  return (
    <section class={`${CARD} p-4 sm:p-5`}>
      <h2 class="mb-2 font-medium">{m.sample_matches_title(undefined, o)}</h2>
      {rows.length ? (
        <ul class="-mx-2">{rows}</ul>
      ) : (
        <p class="text-muted-foreground text-sm">{m.profile_no_matches(undefined, o)}</p>
      )}
      {(cursor ?? nextCursor) && (
        <nav class="mt-2 -ml-3 flex flex-wrap">
          {cursor && (
            <a href={path} class={`${BUTTON} ${GHOST}`}>
              {m.profile_latest(undefined, o)}
            </a>
          )}
          {nextCursor && (
            <a href={`?cursor=${nextCursor}`} class={`${BUTTON} ${GHOST}`}>
              {m.profile_older(undefined, o)}
            </a>
          )}
        </nav>
      )}
    </section>
  );
};
