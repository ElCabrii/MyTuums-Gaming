import type { Child } from "hono/jsx";
import { CONTAINER } from "./ui.js";

/** A text page. */
export const Document = ({
  title,
  lead,
  updated,
  children,
}: {
  title: string;
  lead: Child;
  updated?: string;
  children: Child;
}) => (
  <article class={`${CONTAINER} space-y-8 py-10`}>
    <header class="space-y-3">
      <h1 class="text-3xl font-bold tracking-tight">{title}</h1>
      <p class="text-muted-foreground leading-relaxed">{lead}</p>
      {updated && <p class="text-muted-foreground text-sm">{updated}</p>}
    </header>
    {children}
  </article>
);

/** On a wide screen the title stands beside its text, which keeps the lines readable. */
export const Section = ({ title, children }: { title: string; children: Child }) => (
  <section class="grid gap-x-10 gap-y-2 lg:grid-cols-[1fr_2fr]">
    <h2 class="text-lg font-semibold tracking-tight">{title}</h2>
    <div class="text-muted-foreground space-y-3 leading-relaxed">{children}</div>
  </section>
);

export const Bullets = ({ items }: { items: Child[] }) => (
  <ul class="list-disc space-y-2 pl-5">
    {items.map((item) => (
      <li>{item}</li>
    ))}
  </ul>
);

/** A bullet that opens with its subject. */
export const Term = ({ name, children }: { name: string; children: Child }) => (
  <>
    <strong class="text-foreground font-semibold">{name}</strong> {children}
  </>
);
