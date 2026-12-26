import { optOutPath } from "@mytuums-gaming/contract";
import { Document, Section } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { BUTTON, ContactLink, PrimaryLink, SECONDARY } from "../components/ui.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_SETTINGS, PATHS, type PageContext } from "../site.js";

export function OptOutPage({
  isRiotLive = false,
  ...context
}: PageContext & {
  /** Whether Riot's sign-in works. Until then the page says that we hold nothing from Riot. */
  isRiotLive?: boolean;
}) {
  const o = { locale: context.locale };
  const { isSteamLive } = context;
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
        <Section title={m.optout_contact_title(undefined, o)}>
          <p>
            {m.optout_contact_before(undefined, o)} <ContactLink />{" "}
            {m.optout_contact_after(undefined, o)}
          </p>
        </Section>
        <Section title={m.optout_riot_title(undefined, o)}>
          {isRiotLive ? (
            <>
              <p>{m.optout_riot_live_text(undefined, o)}</p>
              {/* A link, because "form-action 'self'" stops a form that ends up at Riot. */}
              <a
                href={optOutPath("start", context.locale)}
                rel="nofollow"
                class={`${BUTTON} ${SECONDARY}`}
              >
                {m.optout_riot_start(undefined, o)}
              </a>
            </>
          ) : (
            <p>{m.optout_riot_text(undefined, o)}</p>
          )}
        </Section>
      </Document>
    </Layout>
  );
}
