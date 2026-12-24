import { localizePath } from "@mytuums-gaming/contract";
import { INDEXED_PATHS } from "./site.js";

/** One page in every language, as search engines ask for it. English is the default. */
export function alternates(path: string, origin: string) {
  const en = new URL(path, origin).href;
  return { en, fr: new URL(localizePath(path, "fr"), origin).href, "x-default": en };
}

/** One entry per language, and each entry lists them all, itself included. */
export function sitemap(origin: string): string {
  const entries = INDEXED_PATHS.flatMap((path) => {
    const urls = alternates(path, origin);
    const links = Object.entries(urls)
      .map(([lang, href]) => `<xhtml:link rel="alternate" hreflang="${lang}" href="${href}"/>`)
      .join("");
    return [urls.en, urls.fr].map((url) => `<url><loc>${url}</loc>${links}</url>`);
  });
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml">
${entries.join("\n")}
</urlset>
`;
}
