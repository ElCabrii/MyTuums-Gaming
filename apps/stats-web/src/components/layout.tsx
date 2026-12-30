import { localizePath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import manifest from "../../dist/manifest.json";
import { BUTTON, CONTAINER, GHOST, Icon, TooltipBox } from "./ui.js";
import { m } from "../paraglide/messages.js";
import { alternates } from "../search.js";
import { PATHS, RIOT_DISCLAIMER, SITE_NAME, type PageContext } from "../site.js";

type JsonLd = { "@type": string; [property: string]: string | JsonLd };

type LayoutProps = PageContext & {
  title: string;
  description: string;
  /** The English path of this page; null on a 404, which has no address of its own. */
  path: string | null;
  /** What the visitor has opened on it, such as "?matches=all". The other language keeps it. */
  query?: string;
  /** False keeps the page out of search engines in every environment. */
  isIndexable?: boolean;
  jsonLd?: JsonLd;
  children?: Child;
};

const OG_LOCALES = { en: "en_GB", fr: "fr_FR" };
const FOOTER_LINK = "hover:text-foreground inline-flex min-h-6 items-center hover:underline";

function Header({ locale }: Pick<LayoutProps, "locale">) {
  const o = { locale };
  return (
    <header class={`${CONTAINER} flex h-14 items-center justify-between`}>
      <a
        href={localizePath(PATHS.home, locale)}
        class="flex min-h-9 items-center gap-2 font-semibold"
      >
        <img src="/icon.svg" alt="" width="28" height="28" />
        {SITE_NAME}
      </a>
      <span class="tip js:inline-flex relative -mr-2.5 hidden">
        <button
          type="button"
          data-theme-toggle
          aria-labelledby="tip-theme"
          class={`tip-trigger ${BUTTON} ${GHOST} w-9`}
        >
          <Icon name="sun" class="hidden dark:block" />
          <Icon name="moon" class="dark:hidden" />
        </button>
        <TooltipBox id="tip-theme">{m.theme_toggle(undefined, o)}</TooltipBox>
      </span>
    </header>
  );
}

function Footer({
  locale,
  path,
  query = "",
  isFaceitLive,
}: Pick<LayoutProps, "locale" | "path" | "query" | "isFaceitLive">) {
  const o = { locale };
  const other = locale === "en" ? "fr" : "en";
  return (
    <footer class={`${CONTAINER} text-muted-foreground space-y-4 pt-8 pb-6 text-sm`}>
      <nav aria-label={m.footer_label(undefined, o)} class="flex flex-wrap gap-x-6 gap-y-2">
        <a href={localizePath(PATHS.optOut, locale)} class={FOOTER_LINK}>
          {m.optout_title(undefined, o)}
        </a>
        <a href={localizePath(PATHS.privacy, locale)} class={FOOTER_LINK}>
          {m.privacy_title(undefined, o)}
        </a>
        <a href={localizePath(PATHS.terms, locale)} class={FOOTER_LINK}>
          {m.terms_title(undefined, o)}
        </a>
        <a
          href={`${localizePath(path ?? PATHS.home, other)}${query}`}
          data-language
          hreflang={other}
          lang={other}
          class={FOOTER_LINK}
        >
          {other === "fr" ? "Français" : "English"}
        </a>
      </nav>
      <div class="space-y-1 text-xs">
        <p>
          {isFaceitLive
            ? m.affiliation_notice_faceit(undefined, o)
            : m.affiliation_notice(undefined, o)}
        </p>
        <p lang="en">{RIOT_DISCLAIMER}</p>
      </div>
    </footer>
  );
}

export function Layout(props: LayoutProps) {
  const { locale, origin, environment, title, description, path, jsonLd, children } = props;
  const isIndexed = props.isIndexable !== false && environment === "production";
  const urls = path && alternates(path, origin);
  const [stylesheet, script, font] = [
    manifest["client/styles.css"].file,
    manifest["client/site.ts"].file,
    manifest["client/fonts/inter-latin-wght-normal.woff2"].file,
  ];

  return (
    <html lang={locale}>
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>{title}</title>
        <meta name="description" content={description} />
        <meta name="robots" content={isIndexed ? "index, follow" : "noindex, nofollow"} />
        <meta name="theme-color" content="#f7f7f8" />
        {urls && (
          <>
            <link rel="canonical" href={urls[locale]} />
            {Object.entries(urls).map(([language, href]) => (
              <link rel="alternate" hreflang={language} href={href} />
            ))}
            <meta property="og:type" content="website" />
            <meta property="og:site_name" content={SITE_NAME} />
            <meta property="og:title" content={title} />
            <meta property="og:description" content={description} />
            <meta property="og:url" content={urls[locale]} />
            <meta property="og:locale" content={OG_LOCALES[locale]} />
            <meta
              property="og:locale:alternate"
              content={OG_LOCALES[locale === "en" ? "fr" : "en"]}
            />
            <meta property="og:image" content={`${origin}/og.png`} />
            <meta property="og:image:width" content="1200" />
            <meta property="og:image:height" content="630" />
            <meta property="og:image:alt" content={m.home_title(undefined, { locale })} />
            <meta name="twitter:card" content="summary_large_image" />
          </>
        )}
        <link rel="preload" href={`/${font}`} as="font" type="font/woff2" crossorigin="anonymous" />
        <link rel="icon" type="image/svg+xml" href="/icon.svg" />
        <link rel="apple-touch-icon" href="/apple-touch-icon.png" />
        <link rel="stylesheet" href={`/${stylesheet}`} />
        <script src={`/${script}`} />
        {jsonLd &&
          raw(
            // "<" escaped, so no value can close the element.
            `<script type="application/ld+json">${JSON.stringify({ "@context": "https://schema.org", ...jsonLd }).replaceAll("<", "\\u003c")}</script>`,
          )}
      </head>
      <body class="flex min-h-dvh flex-col antialiased">
        <a
          href="#main"
          class="bg-primary text-primary-foreground sr-only z-10 rounded-4xl text-sm font-medium focus:not-sr-only focus:absolute focus:top-2 focus:left-2 focus:px-4 focus:py-2"
        >
          {m.skip_to_content(undefined, { locale })}
        </a>
        <Header locale={locale} />
        <main id="main" class="flex-1">
          {children}
        </main>
        <Footer {...{ locale, path }} query={props.query} isFaceitLive={props.isFaceitLive} />
      </body>
    </html>
  );
}
