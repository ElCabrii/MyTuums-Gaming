import type { Child } from "hono/jsx";
import { raw } from "hono/html";
import { CONTACT_EMAIL } from "../site.js";

// The classes below are those of MyTuums' own shadcn components (apps/web/src/components/ui).
// It has no tooltip: ours is the official one of the same preset, base-maia.

/** Every page, header and footer lines up on it. */
export const CONTAINER = "mx-auto w-full max-w-6xl px-4 sm:px-6";
export const CARD = "bg-card text-card-foreground ring-foreground/10 rounded-2xl ring-1";
const FOCUS =
  "border border-transparent bg-clip-padding outline-none transition-all focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring/50";
export const BUTTON = `${FOCUS} inline-flex h-9 shrink-0 items-center justify-center gap-1.5 rounded-4xl px-3 text-sm font-medium whitespace-nowrap select-none active:translate-y-px`;
const PRIMARY = "bg-primary text-primary-foreground hover:bg-primary/80";
export const SECONDARY =
  "bg-secondary text-secondary-foreground hover:bg-[color-mix(in_oklch,var(--secondary),var(--foreground)_5%)]";
export const GHOST = "hover:bg-muted hover:text-foreground dark:hover:bg-muted/50";
/** 24 px high, where the preset has 20, because ours opens a tooltip: WCAG 2.5.8. */
const BADGE = `${FOCUS} bg-secondary text-secondary-foreground inline-flex h-6 w-fit shrink-0 items-center justify-center rounded-4xl px-2 text-xs font-medium whitespace-nowrap`;

/** The one filled button of a page. */
export const PrimaryLink = ({ href, children }: { href: string; children: Child }) => (
  <a href={href} class={`${BUTTON} ${PRIMARY}`}>
    {children}
  </a>
);
/** The same, in a form. */
export const SubmitButton = ({ children }: { children: Child }) => (
  <button type="submit" class={`${BUTTON} ${PRIMARY}`}>
    {children}
  </button>
);

/** The padding makes it easier to tap and moves nothing: an inline box adds no height. */
export const TextLink = ({
  href,
  rel,
  children,
}: {
  href: string;
  rel?: string;
  children: Child;
}) => (
  <a href={href} rel={rel} class="text-link py-1 underline underline-offset-2">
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

/** Icons of Lucide, as in MyTuums. */
const ICONS = {
  sun: "M8 12a4 4 0 1 0 8 0 4 4 0 1 0-8 0M12 2v2M12 20v2m-7.07-17.07 1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41",
  moon: "M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401",
  info: "M2 12a10 10 0 1 0 20 0 10 10 0 1 0-20 0M12 16v-4M12 8h.01",
  chevron: "m9 18 6-6-6-6",
  back: "m15 18-6-6 6-6",
};
export const Icon = ({
  name,
  class: classes = "",
}: {
  name: keyof typeof ICONS;
  class?: string;
}) => (
  <svg
    viewBox="0 0 24 24"
    class={`size-4 shrink-0 fill-none stroke-current ${classes}`}
    stroke-width="2"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    <path d={ICONS[name]} />
  </svg>
);

/** The box of shadcn's tooltip. The space around it lets the pointer reach it. */
export const TooltipBox = ({ id, children }: { id: string; children: Child }) => (
  <span id={id} role="tooltip" class="tip-content tip-anchored w-max max-w-xs px-2 py-1">
    <span class="bg-foreground text-background block rounded-2xl px-3 py-1.5 text-left text-xs font-normal whitespace-normal">
      {children}
    </span>
  </span>
);

/** For what a visitor must notice, such as invented data. The tooltip says why. */
export const Badge = ({
  id,
  tooltip,
  children,
}: {
  id: string;
  tooltip: string;
  children: Child;
}) => (
  <span class="tip relative inline-flex">
    <button type="button" class={`tip-trigger ${BADGE}`} aria-describedby={id}>
      {children}
    </button>
    <TooltipBox id={id}>{tooltip}</TooltipBox>
  </span>
);

export const InfoTooltip = ({
  id,
  label,
  children,
}: {
  id: string;
  label: string;
  children: Child;
}) => (
  <span class="tip relative inline-flex align-middle">
    <button
      type="button"
      class={`tip-trigger text-muted-foreground inline-flex size-6 items-center justify-center rounded-4xl ${FOCUS} ${GHOST}`}
      aria-label={label}
      aria-describedby={id}
    >
      <Icon name="info" />
    </button>
    <TooltipBox id={id}>{children}</TooltipBox>
  </span>
);

/** One number or word of a `<dl>`, under its name. */
export const Fact = ({
  label,
  color = "",
  children,
}: {
  label: string;
  color?: string;
  children: Child;
}) => (
  <div>
    <dt class="text-muted-foreground text-sm">{label}</dt>
    <dd class={`text-2xl font-semibold tracking-tight tabular-nums ${color}`}>{children}</dd>
  </div>
);

/** From a match up to the profile it belongs to. */
export const BackLink = ({ href, children }: { href: string; children: Child }) => (
  <a
    href={href}
    class="hover:bg-muted -ml-2 inline-flex min-h-9 max-w-full items-center gap-1.5 rounded-4xl px-2 text-sm font-medium transition-colors"
  >
    <Icon name="back" />
    <span class="min-w-0 wrap-anywhere">{children}</span>
  </a>
);
