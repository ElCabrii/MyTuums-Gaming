import type { Locale, ProfilePageDto } from "@mytuums-gaming/contract";
import { formatTime } from "../format.js";
import { m } from "../paraglide/messages.js";
import { Badge, BUTTON, SECONDARY, TooltipBox } from "./ui.js";

/** How the last update went, and the form that asks for another. */
export function Sync({
  sync,
  path,
  locale,
  now,
}: {
  sync: ProfilePageDto["sync"];
  /** The address of the profile itself, so that reloading the answer opens the profile. */
  path: string;
  locale: Locale;
  /** Decides whether the refresh is open. A cached page must not outlive `nextRefreshAt`. */
  now: Date;
}) {
  const o = { locale };
  const { status, lastSyncedAt, nextRefreshAt } = sync;
  const isUpdating = status === "queued" || status === "running";
  const isWaiting = nextRefreshAt !== null && Date.parse(nextRefreshAt) > now.getTime();
  const isOpen = !isUpdating && !isWaiting;
  const time = lastSyncedAt && formatTime(lastSyncedAt, locale);
  const note = isUpdating
    ? m.profile_updating_note(undefined, o)
    : isWaiting
      ? m.profile_refresh_wait({ next: formatTime(nextRefreshAt, locale) }, o)
      : time && m.profile_updated({ time }, o);
  return (
    <>
      {status === "failed" && (
        <Badge id="tip-sync" tooltip={m.profile_failed_note(undefined, o)}>
          {m.profile_failed(undefined, o)}
        </Badge>
      )}
      <form method="post" action={path} class="tip relative">
        {/* Not `disabled`, which would keep a keyboard from the reason. */}
        <button
          type={isOpen ? "submit" : "button"}
          aria-disabled={isOpen ? undefined : "true"}
          aria-describedby={note ? "tip-refresh" : undefined}
          class={`tip-trigger ${BUTTON} ${SECONDARY} aria-disabled:cursor-default aria-disabled:opacity-50`}
        >
          {isUpdating ? m.profile_updating(undefined, o) : m.profile_refresh(undefined, o)}
        </button>
        {note && <TooltipBox id="tip-refresh">{note}</TooltipBox>}
      </form>
    </>
  );
}
