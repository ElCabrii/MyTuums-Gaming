import { localizePath } from "@mytuums-gaming/contract";
import { Document } from "../components/document.js";
import { Layout } from "../components/layout.js";
import { SecondaryLink } from "../components/link.js";
import { m } from "../paraglide/messages.js";
import { PATHS, SITE_NAME, type PageContext } from "../site.js";

/** The same bytes for a typo, an unknown player and one who opted out. */
export function NotFoundPage(context: PageContext) {
  const o = { locale: context.locale };
  const title = m.not_found_title(undefined, o);
  const text = m.not_found_text(undefined, o);
  return (
    <Layout
      {...context}
      title={`${title} | ${SITE_NAME}`}
      description={text}
      path={null}
      isIndexable={false}
    >
      <Document title={title} lead={text}>
        <p class="mt-8">
          <SecondaryLink href={localizePath(PATHS.home, context.locale)}>
            {m.not_found_home(undefined, o)}
          </SecondaryLink>
        </p>
      </Document>
    </Layout>
  );
}
