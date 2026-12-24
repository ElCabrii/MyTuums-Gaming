import { localizePath } from "@mytuums-gaming/contract";
import { Layout } from "../components/layout.js";
import { PrimaryLink, SecondaryLink, TextLink } from "../components/link.js";
import { RankLadder } from "../components/rank-ladder.js";
import { m } from "../paraglide/messages.js";
import { SAMPLES } from "../sample-data.js";
import { MYTUUMS_ORIGIN, PATHS, SITE_NAME, type PageContext } from "../site.js";

export function HomePage(context: PageContext) {
  const { locale, origin, isSteamLive } = context;
  const o = { locale };
  const sampleLol = localizePath(PATHS.sampleLol, locale);
  const sampleTft = localizePath(PATHS.sampleTft, locale);

  const games = [
    {
      name: "Steam",
      isLive: isSteamLive,
      status: isSteamLive ? m.home_status_live(undefined, o) : m.home_status_soon(undefined, o),
      text: isSteamLive ? m.home_steam_text(undefined, o) : m.home_steam_soon_text(undefined, o),
      sample: null,
    },
    {
      name: "League of Legends",
      isLive: false,
      status: m.home_status_pending(undefined, o),
      text: m.home_lol_text(undefined, o),
      sample: { href: sampleLol, label: m.home_lol_sample(undefined, o) },
    },
    {
      name: "Teamfight Tactics",
      isLive: false,
      status: m.home_status_pending(undefined, o),
      text: m.home_tft_text(undefined, o),
      sample: { href: sampleTft, label: m.home_tft_sample(undefined, o) },
    },
  ];
  const steps = [
    [m.home_step1_title(undefined, o), m.home_step1_text(undefined, o)],
    [m.home_step2_title(undefined, o), m.home_step2_text(undefined, o)],
    [m.home_step3_title(undefined, o), m.home_step3_text(undefined, o)],
  ];

  return (
    <Layout
      {...context}
      title={`${SITE_NAME} | ${m.home_title(undefined, o)}`}
      description={m.home_description(undefined, o)}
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
      <div class="mx-auto max-w-6xl px-4 sm:px-6">
        <section class="grid items-center gap-12 pt-14 lg:grid-cols-[5fr_6fr] lg:pt-24">
          <div>
            <h1 class="text-4xl leading-[1.05] font-bold tracking-tight text-balance sm:text-6xl">
              {m.home_title(undefined, o)}
            </h1>
            <p class="text-muted-foreground mt-6 max-w-[55ch] text-lg leading-relaxed text-pretty">
              {m.home_description(undefined, o)}
            </p>
            <div class="mt-8 flex flex-wrap gap-3">
              <PrimaryLink href={MYTUUMS_ORIGIN}>{m.open_mytuums(undefined, o)}</PrimaryLink>
              <SecondaryLink href={sampleLol}>{m.home_see_sample(undefined, o)}</SecondaryLink>
            </div>
          </div>
          <div>
            <h2 class="font-semibold">{m.home_ladder_title(undefined, o)}</h2>
            <p class="text-muted-foreground mt-1 mb-5 text-sm">
              {m.home_ladder_note(undefined, o)}
            </p>
            <RankLadder history={SAMPLES.lol.history} locale={locale} />
          </div>
        </section>

        <section class="mt-24">
          <h2 class="text-2xl font-bold tracking-tight">
            {isSteamLive ? m.home_games_title(undefined, o) : m.home_games_soon_title(undefined, o)}
          </h2>
          <ul class="mt-6 border-b">
            {games.map((game) => (
              <li class="grid gap-x-8 gap-y-2 border-t py-6 md:grid-cols-[1fr_1fr_2fr]">
                <h3 class="text-lg font-semibold">{game.name}</h3>
                <p class={game.isLive ? "font-medium" : "text-muted-foreground"}>{game.status}</p>
                <div class="max-w-[60ch] space-y-2 leading-relaxed">
                  <p>{game.text}</p>
                  {game.sample && (
                    <p>
                      <TextLink href={game.sample.href}>{game.sample.label}</TextLink>
                    </p>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </section>

        <section class="mt-24">
          <h2 class="text-2xl font-bold tracking-tight">{m.home_steps_title(undefined, o)}</h2>
          <ol class="mt-6 grid gap-8 md:grid-cols-3">
            {steps.map(([title, text], index) => (
              <li>
                <span class="text-link text-3xl font-bold tabular-nums" aria-hidden="true">
                  {index + 1}
                </span>
                <h3 class="mt-2 text-lg font-semibold">{title}</h3>
                <p class="text-muted-foreground mt-2 max-w-[50ch] leading-relaxed">{text}</p>
              </li>
            ))}
          </ol>
        </section>
      </div>
    </Layout>
  );
}
