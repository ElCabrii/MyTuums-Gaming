import type { Child } from "hono/jsx";

/** A text page: one readable column. */
export const Document = ({
  title,
  lead,
  updated,
  children,
}: {
  title: string;
  lead: string;
  updated?: string;
  children: Child;
}) => (
  <article class="mx-auto max-w-6xl px-4 pt-14 sm:px-6">
    <h1 class="text-4xl font-bold tracking-tight text-balance sm:text-5xl">{title}</h1>
    {updated && <p class="text-muted-foreground mt-3 text-sm">{updated}</p>}
    <p class="mt-6 max-w-[65ch] text-lg leading-relaxed text-pretty">{lead}</p>
    {children}
  </article>
);

export const Section = ({ title, children }: { title: string; children: Child }) => (
  <section class="mt-10 max-w-[70ch] space-y-4 leading-relaxed">
    <h2 class="text-xl font-semibold tracking-tight text-balance">{title}</h2>
    {children}
  </section>
);

export const Bullets = ({ items }: { items: Child[] }) => (
  <ul class="marker:text-muted-foreground list-disc space-y-2 pl-5">
    {items.map((item) => (
      <li>{item}</li>
    ))}
  </ul>
);

/** A bullet that opens with its subject. */
export const Term = ({ name, children }: { name: string; children: Child }) => (
  <>
    <strong class="font-semibold">{name}</strong> {children}
  </>
);
