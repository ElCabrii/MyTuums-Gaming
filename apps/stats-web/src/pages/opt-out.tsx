import { localizePath } from "@mytuums-gaming/contract";
import { Document, Section } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { ContactLink, PrimaryLink, TextLink } from "../components/link.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_ORIGIN, PATHS, SITE_NAME, type PageContext } from "../site.js";

export function OptOutPage(context: PageContext) {
  const o = { locale: context.locale };
  const title = m.optout_title(undefined, o);
  return (
    <Layout
      {...context}
      title={`${title} | ${SITE_NAME}`}
      description={m.optout_description(undefined, o)}
      path={PATHS.optOut}
    >
      <Document title={title} lead={m.optout_lead(undefined, o)}>
        <Section title={m.optout_unlink_title(undefined, o)}>
          {!context.isSteamLive && <p>{m.optout_unlink_soon(undefined, o)}</p>}
          <ol class="marker:text-link list-decimal space-y-2 pl-5 marker:font-semibold">
            <li>{m.optout_unlink_step1(undefined, o)}</li>
            <li>{m.optout_unlink_step2(undefined, o)}</li>
            <li>{m.optout_unlink_step3(undefined, o)}</li>
          </ol>
          <p>{m.optout_unlink_after(undefined, o)}</p>
          <PrimaryLink href={MYTUUMS_ORIGIN}>{m.open_mytuums(undefined, o)}</PrimaryLink>
        </Section>
        <Section title={m.optout_hide_title(undefined, o)}>
          <p>{m.optout_hide_text(undefined, o)}</p>
        </Section>
        <Section title={m.optout_contact_title(undefined, o)}>
          <p>
            {m.optout_contact_before(undefined, o)} <ContactLink />{" "}
            {m.optout_contact_after(undefined, o)}
          </p>
        </Section>
        <Section title={m.optout_riot_title(undefined, o)}>
          <p>{m.optout_riot_text(undefined, o)}</p>
          <p>
            <TextLink href={localizePath(PATHS.privacy, context.locale)}>
              {m.optout_privacy_link(undefined, o)}
            </TextLink>
          </p>
        </Section>
      </Document>
    </Layout>
  );
}
