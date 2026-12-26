import { Bullets, Document, Section } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { ContactLink, TextLink } from "../components/ui.js";
import { formatDate } from "../format.js";
import { m } from "../paraglide/messages.js";
import { LEGAL_UPDATED, MYTUUMS_ORIGIN, PATHS, type PageContext } from "../site.js";

export function TermsPage(context: PageContext) {
  const { locale, isSteamLive, isRiotLive } = context;
  const o = { locale };
  const title = m.terms_title(undefined, o);
  return (
    <Layout
      {...context}
      title={m.terms_page_title(undefined, o)}
      description={m.terms_description(undefined, o)}
      path={PATHS.terms}
    >
      <Document
        title={title}
        updated={m.legal_updated({ date: formatDate(LEGAL_UPDATED, locale, "long") }, o)}
        lead={
          <>
            {m.terms_lead(undefined, o)}{" "}
            <TextLink href={`${MYTUUMS_ORIGIN}/terms`}>{m.terms_core_link(undefined, o)}</TextLink>
          </>
        }
      >
        <Section title={m.terms_service_title(undefined, o)}>
          <p>
            {isRiotLive
              ? m.terms_service_riot_text(undefined, o)
              : isSteamLive
                ? m.terms_service_text(undefined, o)
                : m.terms_service_soon_text(undefined, o)}
          </p>
          <p>{m.terms_service_basis(undefined, o)}</p>
        </Section>
        <Section title={m.terms_riot_title(undefined, o)}>
          <p>{m.terms_riot_text(undefined, o)}</p>
        </Section>
        <Section title={m.terms_profiles_title(undefined, o)}>
          <p>{m.terms_profiles_text(undefined, o)}</p>
        </Section>
        <Section title={m.terms_use_title(undefined, o)}>
          <p>{m.terms_use_intro(undefined, o)}</p>
          <Bullets
            items={[
              m.terms_use_scrape(undefined, o),
              m.terms_use_harass(undefined, o),
              m.terms_use_impersonate(undefined, o),
              m.terms_use_trade(undefined, o),
              m.terms_use_attack(undefined, o),
            ]}
          />
        </Section>
        <Section title={m.terms_accuracy_title(undefined, o)}>
          <p>{m.terms_accuracy_text(undefined, o)}</p>
        </Section>
        <Section title={m.terms_warranty_title(undefined, o)}>
          <p>{m.terms_warranty_text(undefined, o)}</p>
          <p>{m.terms_warranty_law(undefined, o)}</p>
        </Section>
        <Section title={m.terms_ip_title(undefined, o)}>
          <p>{m.terms_ip_text(undefined, o)}</p>
        </Section>
        <Section title={m.terms_law_title(undefined, o)}>
          <p>{m.terms_law_text(undefined, o)}</p>
        </Section>
        <Section title={m.terms_contact_title(undefined, o)}>
          <p>
            {m.terms_contact_before(undefined, o)} <ContactLink />
          </p>
        </Section>
      </Document>
    </Layout>
  );
}
