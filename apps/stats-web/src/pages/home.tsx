import { localizePath } from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { SteamLogo } from "../components/logo.js";
import { RankChart } from "../components/rank-chart.js";
import { Badge, CARD, CONTAINER, Icon, InfoTooltip, PrimaryLink } from "../components/ui.js";
import { CS2_NAME, GAME_NAMES } from "../format.js";
import { m } from "../paraglide/messages.js";
import { SAMPLES } from "../sample-data.js";
import {
  MYTUUMS_ORIGIN,
  MYTUUMS_REGISTER,
  MYTUUMS_SETTINGS,
  openSources,
  PATHS,
  SITE_NAME,
  type PageContext,
} from "../site.js";

const DESCRIPTIONS = {
  none: m.home_description_soon,
  steam: m.home_description,
  riot: m.home_description_riot,
  faceit: m.home_description_faceit,
  all: m.home_description_all,
};
const LINKING = {
  none: m.home_linking_text,
  steam: m.home_linking_text,
  riot: m.home_linking_text_riot,
  faceit: m.home_linking_text_faceit,
  all: m.home_linking_text_all,
};

export function HomePage(context: PageContext) {
  const { locale, origin, isSteamLive, isRiotLive, isFaceitLive } = context;
  const o = { locale };
  const sources = openSources(context);
  const description = DESCRIPTIONS[sources](undefined, o);
  const riot = {
    action: m.home_see_sample(undefined, o),
    ...(!isRiotLive && {
      badge: m.home_awaiting(undefined, o),
      reason: m.home_riot_soon(undefined, o),
    }),
  };
  /** `reason` is why the account cannot be linked yet. */
  const games: {
    id: string;
    name: string;
    href?: string;
    action?: string;
    badge?: string;
    reason?: string;
  }[] = [
    isSteamLive
      ? {
          id: "steam",
          name: "Steam",
          href: MYTUUMS_SETTINGS,
          action: m.home_link_account(undefined, o),
        }
      : {
          id: "steam",
          name: "Steam",
          badge: m.home_soon(undefined, o),
          reason: m.home_steam_soon(undefined, o),
        },
    ...(isFaceitLive
      ? [
          {
            id: "cs2",
            name: CS2_NAME,
            href: MYTUUMS_SETTINGS,
            action: m.home_faceit_action(undefined, o),
          },
        ]
      : []),
    { id: "lol", name: GAME_NAMES.lol, href: localizePath(PATHS.sampleLol, locale), ...riot },
    { id: "tft", name: GAME_NAMES.tft, href: localizePath(PATHS.sampleTft, locale), ...riot },
  ];

  return (
    <Layout
      {...context}
      title={SITE_NAME}
      description={description}
      path={PATHS.home}
      // Google reads the name of a site from its root address, on the French page too.
      jsonLd={{
        "@type": "WebSite",
        name: SITE_NAME,
        url: `${origin}/`,
        publisher: {
          "@type": "Organization",
          name: "MyTuums",
          url: MYTUUMS_ORIGIN,
          logo: `${origin}/icon.svg`,
        },
      }}
    >
      <div class={`${CONTAINER} space-y-6 py-8 lg:py-12`}>
        <section class="grid items-center gap-x-12 gap-y-8 lg:grid-cols-[5fr_6fr]">
          <div>
            <h1 class="text-4xl font-bold tracking-tight text-balance lg:text-5xl">
              {m.home_title(undefined, o)}
            </h1>
            <p class="text-muted-foreground mt-4 text-lg text-pretty">
              {description}{" "}
              <InfoTooltip id="tip-linking" label={m.home_linking_label(undefined, o)}>
                {LINKING[sources](undefined, o)}
              </InfoTooltip>
            </p>
            <p class="mt-6">
              <PrimaryLink href={MYTUUMS_REGISTER}>{m.create_account(undefined, o)}</PrimaryLink>
            </p>
          </div>
          <div class={`${CARD} p-4 sm:p-5`}>
            <div class="mb-4 flex items-center justify-between gap-3">
              <h2 class="font-medium">{m.chart_label(undefined, o)}</h2>
              <Badge id="tip-sample" tooltip={m.sample_note(undefined, o)}>
                {m.sample_badge(undefined, o)}
              </Badge>
            </div>
            <RankChart isImage history={SAMPLES.lol.history} locale={locale} />
          </div>
        </section>

        <ul
          class={`grid gap-3 ${isFaceitLive ? "sm:grid-cols-2 lg:grid-cols-4" : "lg:grid-cols-3"}`}
        >
          {games.map(({ id, name, href, action, badge, reason }) => (
            <li class={`${CARD} relative flex min-h-24 flex-col justify-between gap-3 p-4`}>
              <div class="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                {id === "steam" ? (
                  <>
                    <SteamLogo class="h-8" />
                    {!href && <span class="sr-only">{name}</span>}
                  </>
                ) : (
                  <span class="text-lg/8 font-semibold tracking-tight">{name}</span>
                )}
                {reason && (
                  <span class="relative z-10">
                    <Badge id={`tip-${id}`} tooltip={reason}>
                      {badge}
                    </Badge>
                  </span>
                )}
              </div>
              {href && (
                // The link covers the whole card, and the badge stays above it.
                <a
                  href={href}
                  // The action of Steam already names it.
                  aria-label={id === "steam" ? undefined : `${name}, ${action}`}
                  class="text-muted-foreground hover:text-foreground focus-visible:after:ring-ring flex min-h-6 items-center justify-between text-sm outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-[3px]"
                >
                  {action}
                  <Icon name="chevron" />
                </a>
              )}
            </li>
          ))}
        </ul>
      </div>
    </Layout>
  );
}
