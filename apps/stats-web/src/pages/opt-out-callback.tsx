import { faceitOptOutPath, optOutPath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { Layout } from "../components/layout.js";
import { BUTTON, CONTAINER, GHOST, PrimaryLink, SubmitButton } from "../components/ui.js";
import { m } from "../paraglide/messages.js";
import type { PageContext } from "../site.js";

/**
 * What a callback of an opt-out shows. Its address holds the provider's code, so the page has no canonical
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

/** Whose sign-in proves the account. */
export type OptOutProvider = "riot" | "faceit";

/** What differs from one provider to the other. */
const TEXTS = {
  riot: {
    confirmTitle: m.optout_confirm_title,
    confirmText: m.optout_confirm_text,
    confirmButton: m.optout_confirm_button,
    done: m.optout_done_text,
    again: m.optout_expired_text,
    unavailableTitle: m.optout_unavailable_title,
  },
  faceit: {
    confirmTitle: m.optout_faceit_confirm_title,
    confirmText: m.optout_faceit_confirm_text,
    confirmButton: m.optout_faceit_confirm_button,
    done: m.optout_faceit_done_text,
    again: m.optout_faceit_expired_text,
    unavailableTitle: m.optout_faceit_unavailable_title,
  },
};

/** Asks first: a link that a browser or a scanner opens by itself must change nothing. */
export function OptOutConfirmPage({
  provider,
  code,
  state,
  issuer,
  ...context
}: PageContext & {
  provider: OptOutProvider;
  /** As the provider's redirect brought them. `completeOptOut` checks them all. */
  code: string;
  state: string;
  issuer?: string;
}) {
  const { locale } = context;
  const o = { locale };
  const texts = TEXTS[provider];
  const pathOf = provider === "faceit" ? faceitOptOutPath : optOutPath;
  return (
    <CallbackPage
      {...context}
      title={texts.confirmTitle(undefined, o)}
      text={texts.confirmText(undefined, o)}
    >
      <form method="post" action={pathOf("callback", locale)} class="flex flex-wrap gap-2">
        <input type="hidden" name="code" value={code} />
        <input type="hidden" name="state" value={state} />
        {issuer !== undefined && <input type="hidden" name="iss" value={issuer} />}
        <SubmitButton>{texts.confirmButton(undefined, o)}</SubmitButton>
        <a href={optOutPath("info", locale)} class={`${BUTTON} ${GHOST}`}>
          {m.optout_cancel(undefined, o)}
        </a>
      </form>
    </CallbackPage>
  );
}

const resultsOf = ({ done, again, unavailableTitle }: (typeof TEXTS)[OptOutProvider]) => ({
  done: { title: m.optout_done_title, text: done },
  expired: { title: m.optout_expired_title, text: again },
  invalid: { title: m.optout_invalid_title, text: again },
  unavailable: { title: unavailableTitle, text: m.optout_unavailable_text },
});

/**
 * The answers of `completeOptOut`, and "invalid" when the provider sent the person back without a code,
 * because they pressed Cancel there for one. "done" never says whether the account was here.
 */
export function OptOutResultPage({
  provider,
  status,
  ...context
}: PageContext & {
  provider: OptOutProvider;
  status: keyof ReturnType<typeof resultsOf>;
}) {
  const { locale } = context;
  const o = { locale };
  const { title, text } = resultsOf(TEXTS[provider])[status];
  return (
    <CallbackPage {...context} title={title(undefined, o)} text={text(undefined, o)}>
      {status !== "done" && (
        <PrimaryLink href={optOutPath("info", locale)}>{m.optout_retry(undefined, o)}</PrimaryLink>
      )}
    </CallbackPage>
  );
}
