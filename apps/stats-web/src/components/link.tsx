import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { CONTACT_EMAIL } from "../site.js";

const BUTTON =
  "inline-flex min-h-11 items-center justify-center rounded-md px-5 py-2 text-center font-semibold";

export const PrimaryLink = ({ href, children }: { href: string; children: Child }) => (
  <a href={href} class={`${BUTTON} bg-primary text-primary-foreground hover:bg-primary/85`}>
    {children}
  </a>
);

export const SecondaryLink = ({ href, children }: { href: string; children: Child }) => (
  <a href={href} class={`${BUTTON} hover:bg-muted border`}>
    {children}
  </a>
);

/** The padding makes it easier to tap and moves nothing: an inline box adds no height. */
export const TextLink = ({ href, children }: { href: string; children: Child }) => (
  <a href={href} class="text-link py-1 font-medium underline underline-offset-4 hover:no-underline">
    {children}
  </a>
);

/** The comments stop Cloudflare from hiding the address behind a script. */
export const ContactLink = () => (
  <>
    {raw("<!--email_off-->")}
    <TextLink href={`mailto:${CONTACT_EMAIL}`}>{CONTACT_EMAIL}</TextLink>
    {raw("<!--/email_off-->")}
  </>
);
