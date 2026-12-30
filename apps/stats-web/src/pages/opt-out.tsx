import { faceitOptOutPath, optOutPath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { Document, Section } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { BUTTON, ContactLink, PrimaryLink, SECONDARY } from "../components/ui.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_SETTINGS, PATHS, type PageContext } from "../site.js";

const SignInLink = ({ href, children }: { href: string; children: Child }) => (
  // A link, because "form-action 'self'" stops a form that ends up at the provider.
  <a href={href} rel="nofollow" class={`${BUTTON} ${SECONDARY}`}>
    {children}
  </a>
);

export function OptOutPage(context: PageContext) {
  const { locale, isSteamLive, isRiotLive, isFaceitLive } = context;
  const o = { locale };
  return (
    <Layout
      {...context}
      title={m.optout_page_title(undefined, o)}
      description={
        isSteamLive ? m.optout_description(undefined, o) : m.optout_description_soon(undefined, o)
      }
      path={PATHS.optOut}
    >
      <Document
        title={m.optout_title(undefined, o)}
        lead={isSteamLive ? m.optout_lead(undefined, o) : m.optout_unlink_soon(undefined, o)}
      >
        {isSteamLive && (
          <>
            <Section title={m.optout_unlink_title(undefined, o)}>
              <p>{m.optout_unlink_text(undefined, o)}</p>
              <PrimaryLink href={MYTUUMS_SETTINGS}>
                {m.optout_open_settings(undefined, o)}
              </PrimaryLink>
            </Section>
            <Section title={m.optout_hide_title(undefined, o)}>
              <p>{m.optout_hide_text(undefined, o)}</p>
            </Section>
          </>
        )}
        {isRiotLive && (
          <Section title={m.optout_riot_title(undefined, o)}>
            <p>{m.optout_riot_live_text(undefined, o)}</p>
            <SignInLink href={optOutPath("start", locale)}>
              {m.optout_riot_start(undefined, o)}
            </SignInLink>
          </Section>
        )}
        {isFaceitLive && (
          <Section title={m.optout_faceit_title(undefined, o)}>
            <p>{m.optout_faceit_text(undefined, o)}</p>
            <SignInLink href={faceitOptOutPath("start", locale)}>
              {m.optout_faceit_start(undefined, o)}
            </SignInLink>
          </Section>
        )}
        <Section title={m.optout_contact_title(undefined, o)}>
          <p>
            {m.optout_contact_before(undefined, o)} <ContactLink />{" "}
            {m.optout_contact_after(undefined, o)}
          </p>
        </Section>
        {!isRiotLive && (
          <Section title={m.optout_riot_title(undefined, o)}>
            <p>{m.optout_riot_text(undefined, o)}</p>
          </Section>
        )}
      </Document>
    </Layout>
  );
}
