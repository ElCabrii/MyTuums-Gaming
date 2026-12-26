import { localizePath } from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { CONTAINER, PrimaryLink } from "../components/ui.js";
import { m } from "../paraglide/messages.js";
import { PATHS, type PageContext } from "../site.js";

/** The same bytes for a typo, an unknown player and one who opted out. */
export function NotFoundPage(context: PageContext) {
  const o = { locale: context.locale };
  const title = m.not_found_title(undefined, o);
  const text = m.not_found_text(undefined, o);
  return (
    <Layout {...context} title={title} description={text} path={null} isIndexable={false}>
      <div class={`${CONTAINER} space-y-4 py-24 text-center`}>
        <h1 class="text-4xl font-bold tracking-tight text-balance">{title}</h1>
        <p class="text-muted-foreground text-pretty">{text}</p>
        <PrimaryLink href={localizePath(PATHS.home, context.locale)}>
          {m.not_found_home(undefined, o)}
        </PrimaryLink>
      </div>
    </Layout>
  );
}
