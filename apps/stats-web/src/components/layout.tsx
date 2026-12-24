import { localizePath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import manifest from "../../dist/manifest.json";
import { m } from "../paraglide/messages.js";
import { alternates } from "../search.js";
import { MYTUUMS_ORIGIN, PATHS, RIOT_DISCLAIMER, SITE_NAME, type PageContext } from "../site.js";

type JsonLd = { "@type": string; [property: string]: string | JsonLd };

type LayoutProps = PageContext & {
  title: string;
  description: string;
  /** The English path of this page; null on a 404, which has no address of its own. */
  path: string | null;
  /** False keeps the page out of search engines in every environment. */
  isIndexable?: boolean;
  jsonLd?: JsonLd;
  children?: Child;
};

const OG_LOCALES = { en: "en_GB", fr: "fr_FR" };
const NAV_LINK = "text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center";
const HEADER_BUTTON =
  "hover:bg-muted inline-flex min-h-11 items-center justify-center rounded-md border px-3 font-medium lg:min-h-9";

function Header({ locale, path }: Pick<LayoutProps, "locale" | "path">) {
  const o = { locale };
  const other = locale === "en" ? "fr" : "en";
  const pages = (
    <>
      <a href={localizePath(PATHS.sampleLol, locale)} class={NAV_LINK}>
        {m.nav_sample(undefined, o)}
      </a>
      <a href={localizePath(PATHS.optOut, locale)} class={NAV_LINK}>
        {m.nav_opt_out(undefined, o)}
      </a>
    </>
  );
  const controls = (
    <>
      <button
        type="button"
        data-theme-toggle
        class="text-muted-foreground hover:text-foreground js:inline-flex hidden min-h-11 items-center"
      >
        {m.theme_toggle(undefined, o)}
      </button>
      <a
        href={localizePath(path ?? PATHS.home, other)}
        hreflang={other}
        lang={other}
        class={NAV_LINK}
      >
        {other === "fr" ? "Français" : "English"}
      </a>
      <a href={MYTUUMS_ORIGIN} class={HEADER_BUTTON}>
        {m.open_mytuums(undefined, o)}
      </a>
    </>
  );
  // French needs some 900 px on one row, so a narrower screen gets a menu, which works without
  // JavaScript. Both are rendered: only recent browsers let CSS force a <details> open.
  return (
    <header class="relative border-b text-sm">
      <div class="mx-auto flex min-h-16 max-w-6xl flex-wrap items-center gap-x-2 px-4 sm:gap-x-5 sm:px-6">
        <a href={localizePath(PATHS.home, locale)} class="flex min-h-11 items-center gap-2.5">
          <img src="/icon.svg" alt="" width="28" height="28" />
          <span class="text-base font-semibold tracking-tight">
            MyTuums <span class="text-muted-foreground font-normal">Gaming Stats</span>
          </span>
        </a>
        <nav aria-label={m.nav_label(undefined, o)} class="hidden gap-5 lg:flex">
          {pages}
        </nav>
        <div class="ml-auto hidden items-center gap-4 lg:flex">{controls}</div>
        <details class="ml-auto lg:hidden">
          <summary
            class={`${HEADER_BUTTON} cursor-pointer list-none [&::-webkit-details-marker]:hidden`}
          >
            {m.nav_menu(undefined, o)}
          </summary>
          <nav
            aria-label={m.nav_label(undefined, o)}
            class="bg-background absolute inset-x-0 top-full z-10 flex flex-col border-y px-4 py-3 sm:left-auto sm:w-72 sm:border-l sm:px-6"
          >
            {pages}
            {controls}
          </nav>
        </details>
      </div>
    </header>
  );
}

function Footer({ locale }: Pick<LayoutProps, "locale">) {
  const o = { locale };
  return (
    <footer class="mt-20 border-t">
      <div class="mx-auto grid max-w-6xl gap-8 px-4 py-10 text-sm sm:px-6 md:grid-cols-[1fr_2fr]">
        <nav aria-label={m.footer_label(undefined, o)} class="flex flex-col items-start">
          <a href={localizePath(PATHS.sampleLol, locale)} class={NAV_LINK}>
            {m.nav_sample(undefined, o)}
          </a>
          <a href={localizePath(PATHS.optOut, locale)} class={NAV_LINK}>
            {m.nav_opt_out(undefined, o)}
          </a>
          <a href={localizePath(PATHS.privacy, locale)} class={NAV_LINK}>
            {m.privacy_title(undefined, o)}
          </a>
          <a href={localizePath(PATHS.terms, locale)} class={NAV_LINK}>
            {m.terms_title(undefined, o)}
          </a>
          <a href={MYTUUMS_ORIGIN} class={NAV_LINK}>
            {m.open_mytuums(undefined, o)}
          </a>
        </nav>
        <div class="text-muted-foreground max-w-[70ch] space-y-3 leading-relaxed">
          <p lang="en">{RIOT_DISCLAIMER}</p>
          <p>{m.valve_disclaimer(undefined, o)}</p>
        </div>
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
    manifest["client/theme.ts"].file,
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
        <meta name="theme-color" content="#09090b" />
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
            <meta
              property="og:image:alt"
              content={`${SITE_NAME} | ${m.home_title(undefined, { locale })}`}
            />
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
          class="bg-primary text-primary-foreground sr-only z-10 rounded-md px-4 py-3 focus:not-sr-only focus:absolute focus:top-2 focus:left-2"
        >
          {m.skip_to_content(undefined, { locale })}
        </a>
        <Header locale={locale} path={path} />
        <main id="main" class="flex-1">
          {children}
        </main>
        <Footer locale={locale} />
      </body>
    </html>
  );
}
