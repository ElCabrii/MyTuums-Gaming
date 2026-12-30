import {
  canonicalCs2MatchPath,
  canonicalCs2Path,
  type Cs2MatchCardDto,
  type Cs2MatchPageDto,
  type Cs2ProfilePageDto,
  type Locale,
} from "@mytuums-gaming/contract";
import { EloChart } from "../components/elo-chart.js";
import { Layout } from "../components/layout.js";
import { MatchList } from "../components/match-list.js";
import { Kda, MatchLink } from "../components/match-row.js";
import { Sync } from "../components/sync.js";
import { BackLink, CARD, CONTAINER, Fact, PrimaryLink, TextLink } from "../components/ui.js";
import {
  CS2_NAME,
  formatDate,
  formatDecimal,
  formatMap,
  formatPercent,
  formatTime,
} from "../format.js";
import { m } from "../paraglide/messages.js";
import { MYTUUMS_REGISTER, type PageContext } from "../site.js";

// Counter-Strike 2 on FACEIT. No logo and no level icon of FACEIT: the level is a plain number.

const RESULTS = {
  win: { text: m.match_win, color: "text-win" },
  loss: { text: m.match_loss, color: "text-loss" },
  draw: { text: m.cs2_draw, color: "text-muted-foreground" },
};
const resultOf = ({ result }: Cs2MatchCardDto, locale: Locale) => {
  const { text, color } = RESULTS[result];
  return { text: text(undefined, { locale }), color };
};
const scoreOf = ({ roundsWon, roundsLost }: Cs2MatchCardDto) => `${roundsWon}–${roundsLost}`;

/** Where the data comes from. `path` is the page of the same thing on FACEIT. */
const Attribution = ({ path, locale }: { path: string; locale: Locale }) => (
  <p class="text-muted-foreground text-sm">
    {m.cs2_attribution(undefined, { locale })}{" "}
    <TextLink href={`https://www.faceit.com/${locale}${path}`} rel="noopener noreferrer nofollow">
      {m.cs2_open_faceit(undefined, { locale })}
    </TextLink>
  </p>
);

/** What FACEIT says of the player now. Without the chart on the pages of older matches. */
function Level({
  account,
  eloHistory = [],
  locale,
}: Pick<Cs2ProfilePageDto, "eloHistory"> & {
  account: NonNullable<Cs2ProfilePageDto["account"]>;
  locale: Locale;
}) {
  const o = { locale };
  const { level, elo, lifetime } = account;
  return (
    <section class={`${CARD} space-y-6 p-4 sm:p-5`}>
      <h2 class="flex flex-wrap items-baseline gap-x-3 text-3xl font-bold tracking-tight">
        {level === null ? m.cs2_no_level(undefined, o) : m.cs2_level({ level }, o)}
        {elo !== null && (
          <span class="text-muted-foreground text-xl font-medium tracking-normal tabular-nums">
            {m.cs2_elo({ elo }, o)}
          </span>
        )}
      </h2>
      {eloHistory.length > 0 && <EloChart history={eloHistory} locale={locale} />}
      {lifetime && (
        <dl class="grid grid-cols-2 gap-x-6 gap-y-4 sm:grid-cols-4">
          <Fact label={m.cs2_matches_label(undefined, o)}>
            {formatDecimal(lifetime.matches, locale)}
          </Fact>
          <Fact label={m.cs2_win_rate_label(undefined, o)}>
            {formatPercent(lifetime.winRatePercent / 100, locale)}
          </Fact>
          <Fact label={m.cs2_kd_label(undefined, o)}>
            {formatDecimal(lifetime.kdRatio, locale)}
          </Fact>
          <Fact label={m.cs2_headshots_label(undefined, o)}>
            {formatPercent(lifetime.headshotPercent / 100, locale)}
          </Fact>
        </dl>
      )}
    </section>
  );
}

/** The public page of a player who chose to have one. */
export function Cs2ProfilePage({
  profile,
  cursor,
  now,
  ...context
}: PageContext & {
  profile: Cs2ProfilePageDto;
  /** The cursor of this page of matches. Left out on the first one. */
  cursor?: string;
  /** Decides whether the refresh is open. */
  now: Date;
}) {
  const { locale } = context;
  const o = { locale };
  const { nickname, account, eloHistory, recentMatches, nextCursor, sync } = profile;
  const localPath = canonicalCs2Path(nickname, locale);

  return (
    <Layout
      {...context}
      title={m.cs2_title({ name: nickname }, o)}
      description={m.cs2_description({ name: nickname }, o)}
      path={canonicalCs2Path(nickname)}
      query={cursor && `?cursor=${cursor}`}
      isIndexable={false}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-4">
          <div class="space-y-2">
            <h1 class="text-3xl font-bold tracking-tight wrap-anywhere">{nickname}</h1>
            <p class="flex items-center gap-x-3 font-medium">
              {CS2_NAME}
              {account?.region && <span class="text-muted-foreground">{account.region}</span>}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <Sync path={localPath} {...{ sync, locale, now }} />
            <PrimaryLink href={MYTUUMS_REGISTER}>{m.create_account(undefined, o)}</PrimaryLink>
          </div>
        </div>

        {sync.lastSyncedAt === null ? (
          // Nothing was read yet, so "No recent matches" would be a guess.
          <p class="text-muted-foreground py-10">{m.cs2_first_update(undefined, o)}</p>
        ) : (
          <div class={`grid items-start gap-4 ${account ? "lg:grid-cols-[3fr_2fr]" : ""}`}>
            {account && <Level {...{ account, eloHistory, locale }} />}
            <MatchList
              rows={recentMatches.map((match) => (
                <MatchLink
                  href={canonicalCs2MatchPath(nickname, match.matchId, locale)}
                  result={resultOf(match, locale)}
                  title={<span class="wrap-anywhere">{formatMap(match.map)}</span>}
                  note={scoreOf(match)}
                  score={<Kda stats={match} locale={locale} />}
                  time={match.finishedAt}
                  locale={locale}
                />
              ))}
              path={localPath}
              {...{ cursor, nextCursor, locale }}
            />
          </div>
        )}
        <Attribution path={`/players/${encodeURIComponent(nickname)}`} locale={locale} />
      </div>
    </Layout>
  );
}

/** One map, from the side of the player whose profile it belongs to, and of nobody else. */
export function Cs2MatchPage({ page, ...context }: PageContext & { page: Cs2MatchPageDto }) {
  const { locale } = context;
  const o = { locale };
  const { nickname, match } = page;
  const map = formatMap(match.map);
  const about = { name: nickname, map, date: formatDate(match.finishedAt, locale) };
  const result = resultOf(match, locale);

  return (
    <Layout
      {...context}
      title={m.cs2_match_title(about, o)}
      description={m.cs2_match_description(about, o)}
      path={canonicalCs2MatchPath(nickname, match.matchId)}
      isIndexable={false}
    >
      <div class={`${CONTAINER} space-y-4 py-6`}>
        <BackLink href={canonicalCs2Path(nickname, locale)}>{nickname}</BackLink>
        <div class="space-y-2">
          <h1 class="text-3xl font-bold tracking-tight wrap-anywhere">{map}</h1>
          <div class="text-muted-foreground flex flex-wrap items-center gap-x-5 gap-y-1 text-sm">
            <span class="text-foreground font-medium">{CS2_NAME}</span>
            <time dateTime={match.finishedAt}>
              {m.cs2_finished({ time: formatTime(match.finishedAt, locale) }, o)}
            </time>
          </div>
        </div>
        <section class={`${CARD} p-4 sm:p-5`}>
          <dl class="flex flex-wrap gap-x-12 gap-y-4">
            <Fact label={m.match_result_label(undefined, o)} color={result.color}>
              {result.text}
            </Fact>
            <Fact label={m.cs2_score_label(undefined, o)}>{scoreOf(match)}</Fact>
            <Fact label={m.match_kda_label(undefined, o)}>
              {`${match.kills} / ${match.deaths} / ${match.assists}`}
            </Fact>
            <Fact label={m.cs2_headshots_label(undefined, o)}>
              {formatPercent(match.headshotPercent / 100, locale)}
            </Fact>
            <Fact label={m.cs2_mvps_label(undefined, o)}>{match.mvps}</Fact>
            {match.adr !== null && (
              <Fact label={m.cs2_adr_label(undefined, o)}>{formatDecimal(match.adr, locale)}</Fact>
            )}
          </dl>
        </section>
        <Attribution path={`/cs2/room/${encodeURIComponent(match.roomId)}`} locale={locale} />
      </div>
    </Layout>
  );
}
