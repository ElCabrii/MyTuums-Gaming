import { optOutPath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { Layout } from "../components/layout.js";
import { BUTTON, CONTAINER, GHOST, PrimaryLink, SubmitButton } from "../components/ui.js";
import { m } from "../paraglide/messages.js";
import type { PageContext } from "../site.js";

/**
 * What /opt-out/callback shows. Its address holds Riot's code, so the page has no canonical
 * address, and the link to the other language does not repeat it.
 */
const CallbackPage = ({
  title,
  text,
  children,
  ...context
}: PageContext & { title: string; text: string; children?: Child }) => (
  <Layout {...context} title={title} description={text} path={null} isIndexable={false}>
    <div class={`${CONTAINER} space-y-4 py-16`}>
      <h1 class="text-3xl font-bold tracking-tight">{title}</h1>
      <p class="text-muted-foreground leading-relaxed">{text}</p>
      {children}
    </div>
  </Layout>
);

/** Asks first: a link that a browser or a scanner opens by itself must change nothing. */
export function OptOutConfirmPage({
  code,
  state,
  ...context
}: PageContext & {
  /** As Riot's redirect brought them. `completeOptOut` checks both. */
  code: string;
  state: string;
}) {
  const { locale } = context;
  const o = { locale };
  return (
    <CallbackPage
      {...context}
      title={m.optout_confirm_title(undefined, o)}
      text={m.optout_confirm_text(undefined, o)}
    >
      <form method="post" action={optOutPath("callback", locale)} class="flex flex-wrap gap-2">
        <input type="hidden" name="code" value={code} />
        <input type="hidden" name="state" value={state} />
        <SubmitButton>{m.optout_confirm_button(undefined, o)}</SubmitButton>
        <a href={optOutPath("info", locale)} class={`${BUTTON} ${GHOST}`}>
          {m.optout_cancel(undefined, o)}
        </a>
      </form>
    </CallbackPage>
  );
}

const RESULTS = {
  done: { title: m.optout_done_title, text: m.optout_done_text },
  expired: { title: m.optout_expired_title, text: m.optout_expired_text },
  invalid: { title: m.optout_invalid_title, text: m.optout_expired_text },
  unavailable: { title: m.optout_unavailable_title, text: m.optout_unavailable_text },
};

/**
 * The answers of `completeOptOut`, and "invalid" when Riot sent the person back without a code,
 * because they pressed Cancel there for one. "done" never says whether the account was here.
 */
export function OptOutResultPage({
  status,
  ...context
}: PageContext & { status: keyof typeof RESULTS }) {
  const { locale } = context;
  const o = { locale };
  const { title, text } = RESULTS[status];
  return (
    <CallbackPage {...context} title={title(undefined, o)} text={text(undefined, o)}>
      {status !== "done" && (
        <PrimaryLink href={optOutPath("info", locale)}>{m.optout_retry(undefined, o)}</PrimaryLink>
      )}
    </CallbackPage>
  );
}
