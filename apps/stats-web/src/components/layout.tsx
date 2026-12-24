import { localizePath } from "@mytuums-gaming/contract";
import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import manifest from "../../dist/manifest.json";
import { m } from "../paraglide/messages.js";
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

const NAV_LINK = "text-muted-foreground hover:text-foreground inline-flex min-h-11 items-center";

function Header({ locale, path }: Pick<LayoutProps, "locale" | "path">) {
  const o = { locale };
  const other = locale === "en" ? "fr" : "en";
  return (
    <header class="border-b">
      <div class="mx-auto flex min-h-16 max-w-6xl flex-wrap items-center gap-x-5 px-4 sm:px-6">
        <a href={localizePath(PATHS.home, locale)} class="flex min-h-11 items-center gap-2.5">
          <img src="/icon.svg" alt="" width="28" height="28" />
          <span class="font-semibold tracking-tight">
            MyTuums <span class="text-muted-foreground font-normal">Gaming Stats</span>
          </span>
        </a>
        <nav aria-label={m.nav_label(undefined, o)} class="hidden gap-5 text-sm md:flex">
          <a href={localizePath(PATHS.sampleLol, locale)} class={NAV_LINK}>
            {m.nav_sample(undefined, o)}
          </a>
          <a href={localizePath(PATHS.optOut, locale)} class={NAV_LINK}>
            {m.nav_opt_out(undefined, o)}
          </a>
        </nav>
        <div class="ml-auto flex items-center gap-4 text-sm">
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
          <a
            href={MYTUUMS_ORIGIN}
            class="hover:bg-muted hidden min-h-9 items-center rounded-md border px-3 font-medium sm:inline-flex"
          >
            {m.open_mytuums(undefined, o)}
          </a>
        </div>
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
  const url = (to: "en" | "fr") => new URL(localizePath(path ?? PATHS.home, to), origin).href;
  const [stylesheet, script] = [
    manifest["client/styles.css"].file,
    manifest["client/theme.ts"].file,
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
        {path && (
          <>
            <link rel="canonical" href={url(locale)} />
            <link rel="alternate" hreflang="en" href={url("en")} />
            <link rel="alternate" hreflang="fr" href={url("fr")} />
            <link rel="alternate" hreflang="x-default" href={url("en")} />
            <meta property="og:type" content="website" />
            <meta property="og:site_name" content={SITE_NAME} />
            <meta property="og:title" content={title} />
            <meta property="og:description" content={description} />
            <meta property="og:url" content={url(locale)} />
            <meta property="og:locale" content={locale === "en" ? "en_GB" : "fr_FR"} />
            <meta property="og:image" content={`${origin}/og.png`} />
            <meta property="og:image:width" content="1200" />
            <meta property="og:image:height" content="630" />
            <meta name="twitter:card" content="summary_large_image" />
          </>
        )}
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
