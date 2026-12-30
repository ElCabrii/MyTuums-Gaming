import { localizePath } from "@mytuums-gaming/contract";
import { Bullets, Document, Section, Term } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { ContactLink, TextLink } from "../components/ui.js";
import { formatDate } from "../format.js";
import { m } from "../paraglide/messages.js";
import { LEGAL_UPDATED, MYTUUMS_ORIGIN, openSources, PATHS, type PageContext } from "../site.js";

const TODAY = {
  none: m.privacy_today_soon_text,
  steam: m.privacy_today_text,
  riot: m.privacy_today_riot_text,
  faceit: m.privacy_today_faceit_text,
  all: m.privacy_today_all_text,
};

/**
 * The Article 14 GDPR notice. Keep it in step with TRD.md: retention, sources, scope. It names FACEIT
 * from the deploy that opens it, and Riot ahead of time.
 */
export function PrivacyPage(context: PageContext) {
  const { locale, isFaceitLive } = context;
  const o = { locale };
  const title = m.privacy_title(undefined, o);
  return (
    <Layout
      {...context}
      title={m.privacy_page_title(undefined, o)}
      description={
        isFaceitLive
          ? m.privacy_description_faceit(undefined, o)
          : m.privacy_description(undefined, o)
      }
      path={PATHS.privacy}
    >
      <Document
        title={title}
        updated={m.legal_updated({ date: formatDate(LEGAL_UPDATED, locale, "long") }, o)}
        lead={
          <>
            {isFaceitLive ? m.privacy_lead_faceit(undefined, o) : m.privacy_lead(undefined, o)}{" "}
            {m.privacy_core_before(undefined, o)}{" "}
            <TextLink href={`${MYTUUMS_ORIGIN}/privacy`}>
              {m.privacy_core_link(undefined, o)}
            </TextLink>
            .
          </>
        }
      >
        <Section title={m.privacy_today_title(undefined, o)}>
          <p>{TODAY[openSources(context)](undefined, o)}</p>
        </Section>

        <Section title={m.privacy_controller_title(undefined, o)}>
          <p>
            {m.privacy_controller_before(undefined, o)}{" "}
            <TextLink href={`${MYTUUMS_ORIGIN}/mentions-legales`}>
              {m.privacy_controller_link(undefined, o)}
            </TextLink>
            . {m.privacy_controller_contact(undefined, o)} <ContactLink />.
          </p>
          <p>{m.privacy_controller_dpo(undefined, o)}</p>
        </Section>

        <Section title={m.privacy_data_title(undefined, o)}>
          <Bullets
            items={[
              <Term name={m.privacy_data_valve_name(undefined, o)}>
                {m.privacy_data_valve(undefined, o)}
              </Term>,
              <Term name={m.privacy_data_riot_name(undefined, o)}>
                {m.privacy_data_riot(undefined, o)}
              </Term>,
              ...(isFaceitLive
                ? [
                    <Term name={m.privacy_data_faceit_name(undefined, o)}>
                      {m.privacy_data_faceit(undefined, o)}
                    </Term>,
                  ]
                : []),
              <Term name={m.privacy_data_you_name(undefined, o)}>
                {m.privacy_data_you(undefined, o)}
              </Term>,
              <Term name={m.privacy_data_visit_name(undefined, o)}>
                {m.privacy_data_visit(undefined, o)}
              </Term>,
            ]}
          />
          <p>
            {isFaceitLive
              ? m.privacy_data_never_faceit(undefined, o)
              : m.privacy_data_never(undefined, o)}
          </p>
        </Section>

        <Section title={m.privacy_scope_title(undefined, o)}>
          <p>
            {isFaceitLive
              ? m.privacy_scope_text_faceit(undefined, o)
              : m.privacy_scope_text(undefined, o)}
          </p>
        </Section>

        <Section title={m.privacy_why_title(undefined, o)}>
          <Bullets
            items={[
              <Term name={m.privacy_why_link_name(undefined, o)}>
                {m.privacy_why_link(undefined, o)}
              </Term>,
              <Term name={m.privacy_why_publish_name(undefined, o)}>
                {m.privacy_why_publish(undefined, o)}
              </Term>,
              <Term name={m.privacy_why_optout_name(undefined, o)}>
                {m.privacy_why_optout(undefined, o)}
              </Term>,
              <Term name={m.privacy_why_security_name(undefined, o)}>
                {m.privacy_why_security(undefined, o)}
              </Term>,
            ]}
          />
          <p>{m.privacy_why_never(undefined, o)}</p>
        </Section>

        <Section title={m.privacy_who_title(undefined, o)}>
          <Bullets
            items={[
              <Term name={m.privacy_who_public_name(undefined, o)}>
                {m.privacy_who_public(undefined, o)}
              </Term>,
              <Term name={m.privacy_who_cloudflare_name(undefined, o)}>
                {m.privacy_who_cloudflare(undefined, o)}
              </Term>,
              <Term name={m.privacy_who_planetscale_name(undefined, o)}>
                {m.privacy_who_planetscale(undefined, o)}
              </Term>,
              <Term
                name={
                  isFaceitLive
                    ? m.privacy_who_providers_name_faceit(undefined, o)
                    : m.privacy_who_providers_name(undefined, o)
                }
              >
                {m.privacy_who_providers(undefined, o)}{" "}
                <TextLink href="https://store.steampowered.com/privacy_agreement/">
                  {m.privacy_who_steam_link(undefined, o)}
                </TextLink>
                ,{" "}
                <TextLink href="https://www.riotgames.com/en/privacy-notice">
                  {m.privacy_who_riot_link(undefined, o)}
                </TextLink>
                {isFaceitLive && (
                  <>
                    ,{" "}
                    <TextLink href="https://www.faceit.com/en/privacy">
                      {m.privacy_who_faceit_link(undefined, o)}
                    </TextLink>
                  </>
                )}
                .
              </Term>,
            ]}
          />
        </Section>

        <Section title={m.privacy_transfer_title(undefined, o)}>
          <p>{m.privacy_transfer_text(undefined, o)}</p>
          {isFaceitLive && <p>{m.privacy_transfer_faceit(undefined, o)}</p>}
        </Section>

        <Section title={m.privacy_keep_title(undefined, o)}>
          <Bullets
            items={[
              <Term name={m.privacy_keep_steam_name(undefined, o)}>
                {m.privacy_keep_steam(undefined, o)}
              </Term>,
              <Term name={m.privacy_keep_riot_name(undefined, o)}>
                {m.privacy_keep_riot(undefined, o)}
              </Term>,
              ...(isFaceitLive
                ? [
                    <Term name={m.privacy_keep_faceit_name(undefined, o)}>
                      {m.privacy_keep_faceit(undefined, o)}
                    </Term>,
                  ]
                : []),
              <Term name={m.privacy_keep_nonce_name(undefined, o)}>
                {m.privacy_keep_nonce(undefined, o)}
              </Term>,
              <Term name={m.privacy_keep_optout_name(undefined, o)}>
                {m.privacy_keep_optout(undefined, o)}
              </Term>,
              <Term name={m.privacy_keep_ended_name(undefined, o)}>
                {m.privacy_keep_ended(undefined, o)}
              </Term>,
              <Term name={m.privacy_keep_account_name(undefined, o)}>
                {m.privacy_keep_account(undefined, o)}
              </Term>,
            ]}
          />
          <p>{m.privacy_keep_backup(undefined, o)}</p>
        </Section>

        <Section title={m.privacy_rights_title(undefined, o)}>
          <p>
            {m.privacy_rights_withdraw_before(undefined, o)}{" "}
            <TextLink href={localizePath(PATHS.optOut, locale)}>
              {m.privacy_rights_withdraw_link(undefined, o)}
            </TextLink>
            . {m.privacy_rights_withdraw_after(undefined, o)}
          </p>
          <p>
            {isFaceitLive
              ? m.privacy_rights_list_faceit(undefined, o)
              : m.privacy_rights_list(undefined, o)}
          </p>
          <p>
            {m.privacy_rights_contact_before(undefined, o)} <ContactLink />.{" "}
            {m.privacy_rights_contact_after(undefined, o)}
          </p>
          <p>
            {m.privacy_rights_cnil_before(undefined, o)}{" "}
            <TextLink href="https://www.cnil.fr">www.cnil.fr</TextLink>,{" "}
            {m.privacy_rights_cnil_after(undefined, o)}
          </p>
        </Section>

        <Section title={m.privacy_minors_title(undefined, o)}>
          <p>{m.privacy_minors_text(undefined, o)}</p>
        </Section>
        <Section title={m.privacy_cookies_title(undefined, o)}>
          <p>{m.privacy_cookies_text(undefined, o)}</p>
        </Section>
        <Section title={m.privacy_changes_title(undefined, o)}>
          <p>{m.privacy_changes_text(undefined, o)}</p>
        </Section>
      </Document>
    </Layout>
  );
}
