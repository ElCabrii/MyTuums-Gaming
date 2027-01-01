// The tables. TRD.md, "Data model", holds the reasons.
//
// - IDs are text. Instants are `timestamptz(3)`.
// - CHECK constraints, not Postgres enums.
// - List indexes are ascending; Postgres reads them backwards for newest-first lists.
// - Text from a provider goes through `stripNul` of packages/providers before it is written.
import { sql, type SQLWrapper } from "drizzle-orm";
import {
  bigint,
  boolean,
  check,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";
import { newId } from "../values.js";

const ts = (name: string) => timestamp(name, { withTimezone: true, precision: 3, mode: "date" });

/**
 * When a game was last played, or 1970 for never, which sorts last and is never null.
 * `game_ownership_recent_idx` holds this expression, so a query can only use the index
 * with exactly the same one.
 */
export const lastPlayedOrNever = (lastPlayedAt: SQLWrapper) =>
  sql`coalesce(${lastPlayedAt}, to_timestamp(0))`;

/**
 * What `account_sync.scope` can be, by who reads it. Each list has a due index of its own, so
 * that one queue never slows the other. A claim must name its list, or Postgres can use neither.
 */
export const STEAM_SYNC_SCOPES = ["profile", "library"] as const;
/** A queue of its own, so counting achievements never delays a library. */
export const ACHIEVEMENTS_SCOPE = "achievements";
/** Read by one run of the Cron at a time, one request after the other. */
export const FACEIT_SCOPE = "faceit";
/** Dota 2 of a Steam account. A row exists once its owner has turned it on. */
export const DOTA2_SCOPE = "dota2";
export const RIOT_SYNC_SCOPES = ["riot_account", "lol", "tft"] as const;

/** One row saying whose database this is. Only a migration writes it; the app login reads it. */
export const environmentIdentity = pgTable(
  "environment_identity",
  {
    id: boolean("id").primaryKey().default(true),
    environment: text("environment", {
      enum: ["development", "test", "preview", "production"],
    }).notNull(),
    service: text("service").notNull().default("gaming"),
  },
  (t) => [
    check("environment_identity_single_row", sql`${t.id}`),
    check(
      "environment_identity_environment",
      sql`${t.environment} in ('development', 'test', 'preview', 'production')`,
    ),
    check("environment_identity_service", sql`${t.service} = 'gaming'`),
  ],
);

/** A game, whatever store it came from. */
export const gameTitle = pgTable(
  "game_title",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    igdbId: integer("igdb_id"),
    hasStats: boolean("has_stats").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex("game_title_igdb_id_unique")
      .on(t.igdbId)
      .where(sql`${t.igdbId} is not null`),
    check("game_title_id", sql`${t.id} ~ '^[a-z0-9][a-z0-9-]{0,47}$'`),
  ],
);

/** A store's own ID for a game, such as a Steam app ID, and its IGDB match. */
export const gameExternalId = pgTable(
  "game_external_id",
  {
    provider: text("provider", { enum: ["steam", "riot", "epic"] }).notNull(),
    externalId: text("external_id").notNull(),
    gameTitleId: text("game_title_id").references(() => gameTitle.id, { onDelete: "restrict" }),
    providerName: text("provider_name"),
    iconHash: text("icon_hash"),
    igdbStatus: text("igdb_status", { enum: ["pending", "matched", "miss", "ambiguous"] })
      .notNull()
      .default("pending"),
    igdbCheckedAt: ts("igdb_checked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.externalId] }),
    index("game_external_id_game_title_idx").on(t.gameTitleId),
    index("game_external_id_pending_idx")
      .on(t.provider, t.externalId)
      .where(sql`${t.igdbStatus} = 'pending'`),
    index("game_external_id_miss_idx")
      .on(t.provider, t.igdbCheckedAt, t.externalId)
      .where(sql`${t.igdbStatus} = 'miss'`),
    check("game_external_id_provider", sql`${t.provider} in ('steam', 'riot', 'epic')`),
    check(
      "game_external_id_igdb_status",
      sql`${t.igdbStatus} in ('pending', 'matched', 'miss', 'ambiguous')`,
    ),
  ],
);

/**
 * A linked gaming account. `linkId` is the only ID MyTuums knows. The unique
 * provider account is what refuses a second owner (`ALREADY_LINKED`).
 */
export const platformAccount = pgTable(
  "platform_account",
  {
    id: text("id").primaryKey().$defaultFn(newId),
    provider: text("provider", { enum: ["steam", "riot", "faceit"] }).notNull(),
    idNamespace: text("id_namespace").notNull().default("global"),
    providerAccountId: text("provider_account_id").notNull(),
    displayName: text("display_name").notNull(),
    tagLine: text("tag_line"),
    searchKey: text("search_key"),
    linkId: text("link_id").notNull().unique(),
    /** 0 until MyTuums sends the first preferences, which are revision 1. */
    linkRevision: integer("link_revision").notNull().default(0),
    linkedAt: ts("linked_at").notNull(),
    publicProfile: boolean("public_profile").notNull().default(false),
    syncLibrary: boolean("sync_library").notNull().default(true),
    /** On only after its own consent in MyTuums. */
    syncAchievements: boolean("sync_achievements").notNull().default(false),
    /** The same, for the matches of Dota 2. */
    syncDota2: boolean("sync_dota2").notNull().default(false),
    paused: boolean("paused").notNull().default(false),
    rev: integer("rev").notNull().default(1),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    unique("platform_account_provider_account_unique").on(
      t.provider,
      t.idNamespace,
      t.providerAccountId,
    ),
    index("platform_account_search_idx")
      .on(t.provider, t.searchKey)
      .where(sql`${t.searchKey} is not null`),
    check("platform_account_provider", sql`${t.provider} in ('steam', 'riot', 'faceit')`),
    check("platform_account_revisions", sql`${t.linkRevision} >= 0 and ${t.rev} >= 1`),
  ],
);

/** An unlink leaves its link ID here, so a link request that arrives late is refused. */
export const endedLink = pgTable(
  "ended_link",
  {
    linkId: text("link_id").primaryKey(),
    endedAt: ts("ended_at").notNull().defaultNow(),
  },
  (t) => [index("ended_link_ended_at_idx").on(t.endedAt)],
);

/** Steam OpenID nonces already used, hashed, so a proof is accepted once. */
export const openidNonce = pgTable(
  "openid_nonce",
  {
    nonceHash: text("nonce_hash").primaryKey(),
    expiresAt: ts("expires_at").notNull(),
  },
  (t) => [index("openid_nonce_expires_at_idx").on(t.expiresAt)],
);

/** When each part of an account is next read from its provider, and who is reading it now. */
export const accountSync = pgTable(
  "account_sync",
  {
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id, { onDelete: "cascade" }),
    scope: text("scope", {
      enum: [
        ...STEAM_SYNC_SCOPES,
        ACHIEVEMENTS_SCOPE,
        ...RIOT_SYNC_SCOPES,
        FACEIT_SCOPE,
        DOTA2_SCOPE,
      ],
    }).notNull(),
    region: text("region"),
    platformRouting: text("platform_routing"),
    priorityTier: smallint("priority_tier").notNull().default(1),
    sourceState: text("source_state", { enum: ["unknown", "visible", "private", "not_found"] })
      .notNull()
      .default("unknown"),
    privateSince: ts("private_since"),
    /** What a sync remembers for the next one. `steam-cron.ts` in gaming-ingest checks it when it reads it. */
    cursor: jsonb("cursor")
      .$type<Record<string, string | number | boolean | null>>()
      .notNull()
      .default({}),
    /** Null while the account is paused or its sync is off, which keeps it out of the Cron's queue. */
    nextSyncAt: ts("next_sync_at"),
    leaseId: text("lease_id"),
    leaseUntil: ts("lease_until"),
    lastSuccessAt: ts("last_success_at"),
    lastManualRefreshAt: ts("last_manual_refresh_at"),
    failures: integer("failures").notNull().default(0),
    lastErrorCode: text("last_error_code"),
  },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.scope] }),
    index("account_sync_steam_due_idx")
      .on(t.priorityTier, t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null and ${t.scope} in ('profile', 'library')`),
    index("account_sync_achievements_due_idx")
      .on(t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null and ${t.scope} = 'achievements'`),
    index("account_sync_riot_due_idx")
      .on(t.priorityTier, t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null and ${t.scope} in ('riot_account', 'lol', 'tft')`),
    index("account_sync_faceit_due_idx")
      .on(t.priorityTier, t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null and ${t.scope} = 'faceit'`),
    index("account_sync_dota2_due_idx")
      .on(t.priorityTier, t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null and ${t.scope} = 'dota2'`),
    index("account_sync_private_since_idx")
      .on(t.privateSince)
      .where(sql`${t.privateSince} is not null`),
    check(
      "account_sync_scope",
      sql`${t.scope} in ('profile', 'library', 'achievements', 'riot_account', 'lol', 'tft', 'faceit', 'dota2')`,
    ),
    check("account_sync_priority_tier", sql`${t.priorityTier} between 0 and 3`),
    check(
      "account_sync_source_state",
      sql`${t.sourceState} in ('unknown', 'visible', 'private', 'not_found')`,
    ),
    check("account_sync_lease", sql`(${t.leaseId} is null) = (${t.leaseUntil} is null)`),
  ],
);

/** A game in an account's library. `removedAt` keeps the row when the store stops listing it. */
export const gameOwnership = pgTable(
  "game_ownership",
  {
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id, { onDelete: "cascade" }),
    provider: text("provider", { enum: ["steam", "riot", "epic"] }).notNull(),
    externalId: text("external_id").notNull(),
    playtimeMinutes: integer("playtime_minutes").notNull().default(0),
    playtime2wMinutes: integer("playtime_2w_minutes").notNull().default(0),
    lastPlayedAt: ts("last_played_at"),
    firstSeenAt: ts("first_seen_at").notNull().defaultNow(),
    /** When a sync last changed this row. One that finds nothing new does not write it. */
    syncedAt: ts("synced_at").notNull(),
    removedAt: ts("removed_at"),
    /** Both null until Steam has counted them, and again once the owner turns achievements off. */
    achievementsUnlocked: integer("achievements_unlocked"),
    achievementsTotal: integer("achievements_total"),
    /** Null when the game waits to be counted: never asked, or played since. */
    achievementsCheckedAt: ts("achievements_checked_at"),
  },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.provider, t.externalId] }),
    foreignKey({
      name: "game_ownership_external_id_fk",
      columns: [t.provider, t.externalId],
      foreignColumns: [gameExternalId.provider, gameExternalId.externalId],
    }),
    index("game_ownership_playtime_idx")
      .on(t.platformAccountId, t.playtimeMinutes, t.externalId)
      .where(sql`${t.removedAt} is null`),
    index("game_ownership_recent_idx")
      .on(t.platformAccountId, lastPlayedOrNever(t.lastPlayedAt), t.externalId)
      .where(sql`${t.removedAt} is null`),
    // For the foreign key: deleting a game would otherwise scan every library.
    index("game_ownership_external_id_idx").on(t.provider, t.externalId),
    check(
      "game_ownership_playtime",
      sql`${t.playtimeMinutes} >= 0 and ${t.playtime2wMinutes} >= 0`,
    ),
    check(
      "game_ownership_achievements",
      sql`(${t.achievementsUnlocked} is null) = (${t.achievementsTotal} is null) and (${t.achievementsUnlocked} is null or ${t.achievementsUnlocked} between 0 and ${t.achievementsTotal})`,
    ),
  ],
);

const riotGame = () => text("game", { enum: ["lol", "tft"] }).notNull();

/**
 * A match that at least one linked player played. Its start is in every key, so that the table
 * can become one partition per month. Nothing changes a match once it is stored.
 */
export const match = pgTable(
  "match",
  {
    id: text("id").notNull().$defaultFn(newId),
    startedAt: ts("started_at").notNull(),
    game: riotGame(),
    platform: text("platform").notNull(),
    providerMatchId: text("provider_match_id").notNull(),
    queueId: integer("queue_id").notNull(),
    patch: text("patch").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    /** TFT only. */
    setNumber: smallint("set_number"),
    isRemake: boolean("is_remake").notNull().default(false),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.id, t.startedAt] }),
    unique("match_provider_match_unique").on(t.providerMatchId, t.startedAt),
    index("match_started_at_idx").on(t.startedAt, t.id),
    check("match_game", sql`${t.game} in ('lol', 'tft')`),
  ],
);

/**
 * A linked player's side of a match. Nobody else has a row, not even one without a name: never store
 * a side whose player is not linked, nor add a PUUID or a name.
 */
export const matchParticipant = pgTable(
  "match_participant",
  {
    matchId: text("match_id").notNull(),
    startedAt: ts("started_at").notNull(),
    participantNo: smallint("participant_no").notNull(),
    /** No cascade: whoever deletes an account calls `detachMatches` first, or Postgres refuses. */
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id),
    teamNo: smallint("team_no"),
    result: text("result", { enum: ["win", "loss", "remake"] }),
    placement: smallint("placement"),
    unitId: text("unit_id"),
    kills: integer("kills"),
    deaths: integer("deaths"),
    assists: integer("assists"),
    cs: integer("cs"),
    traits: jsonb("traits").$type<{ id: string; tier: number }[]>().notNull().default([]),
  },
  (t) => [
    primaryKey({ columns: [t.matchId, t.startedAt, t.participantNo] }),
    foreignKey({
      name: "match_participant_match_fk",
      columns: [t.matchId, t.startedAt],
      foreignColumns: [match.id, match.startedAt],
    }).onDelete("cascade"),
    index("match_participant_account_idx").on(t.platformAccountId, t.startedAt, t.matchId),
    check(
      "match_participant_result",
      sql`${t.result} is null or ${t.result} in ('win', 'loss', 'remake')`,
    ),
    check(
      "match_participant_placement",
      sql`${t.placement} is null or ${t.placement} between 1 and 8`,
    ),
  ],
);

/** Riot's own rank, never a computed one. */
const rankColumns = () => ({
  platformAccountId: text("platform_account_id")
    .notNull()
    .references(() => platformAccount.id, { onDelete: "cascade" }),
  game: riotGame(),
  queue: text("queue").notNull(),
  region: text("region").notNull(),
  tier: text("tier").notNull(),
  division: text("division"),
  leaguePoints: integer("league_points").notNull(),
  wins: integer("wins").notNull(),
  losses: integer("losses").notNull(),
});

export const currentRank = pgTable(
  "current_rank",
  { ...rankColumns(), capturedAt: ts("captured_at").notNull() },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.game, t.queue] }),
    check("current_rank_game", sql`${t.game} in ('lol', 'tft')`),
  ],
);

/** The rank chart: the last rank read on each day, in UTC. */
export const rankSnapshot = pgTable(
  "rank_snapshot",
  { ...rankColumns(), capturedOn: date("captured_on", { mode: "string" }).notNull() },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.game, t.queue, t.capturedOn] }),
    index("rank_snapshot_captured_on_idx").on(t.capturedOn),
    check("rank_snapshot_game", sql`${t.game} in ('lol', 'tft')`),
  ],
);

/** What FACEIT says of a linked player in CS2: the latest reading only. */
export const cs2Profile = pgTable("cs2_profile", {
  platformAccountId: text("platform_account_id")
    .primaryKey()
    .references(() => platformAccount.id, { onDelete: "cascade" }),
  level: smallint("level"),
  elo: integer("elo"),
  region: text("region"),
  /** The four are null together, until the player has finished a match. */
  matches: integer("matches"),
  winRatePercent: smallint("win_rate_percent"),
  headshotPercent: smallint("headshot_percent"),
  kdRatio: real("kd_ratio"),
});

/** The Elo chart: the last Elo read on each day, in UTC. FACEIT gives none for a single match. */
export const cs2EloSnapshot = pgTable(
  "cs2_elo_snapshot",
  {
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id, { onDelete: "cascade" }),
    capturedOn: date("captured_on", { mode: "string" }).notNull(),
    elo: integer("elo").notNull(),
    level: smallint("level").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.capturedOn] }),
    index("cs2_elo_snapshot_captured_on_idx").on(t.capturedOn),
  ],
);

/**
 * A linked player's own line of one map, which never changes. Nobody else has a row, and no column
 * names or counts them: FACEIT's `Team` holds the nickname of a captain, and must never be stored.
 */
export const cs2Match = pgTable(
  "cs2_match",
  {
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id, { onDelete: "cascade" }),
    roomId: text("room_id").notNull(),
    mapNumber: smallint("map_number").notNull(),
    finishedAt: ts("finished_at").notNull(),
    map: text("map").notNull(),
    result: text("result", { enum: ["win", "loss", "draw"] }).notNull(),
    roundsWon: smallint("rounds_won").notNull(),
    roundsLost: smallint("rounds_lost").notNull(),
    kills: smallint("kills").notNull(),
    deaths: smallint("deaths").notNull(),
    assists: smallint("assists").notNull(),
    headshotPercent: smallint("headshot_percent").notNull(),
    mvps: smallint("mvps").notNull(),
    adr: real("adr"),
  },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.roomId, t.mapNumber] }),
    index("cs2_match_account_idx").on(t.platformAccountId, t.finishedAt, t.roomId, t.mapNumber),
    index("cs2_match_finished_at_idx").on(t.finishedAt),
    check("cs2_match_result", sql`${t.result} in ('win', 'loss', 'draw')`),
    check("cs2_match_map_number", sql`${t.mapNumber} between 1 and 9`),
  ],
);

/**
 * A linked player's own line of one Dota 2 match, which never changes. Valve's answer holds all ten
 * players; nobody else has a row, and no column names or counts them.
 */
export const dota2Match = pgTable(
  "dota2_match",
  {
    platformAccountId: text("platform_account_id")
      .notNull()
      .references(() => platformAccount.id, { onDelete: "cascade" }),
    matchId: bigint("match_id", { mode: "number" }).notNull(),
    startedAt: ts("started_at").notNull(),
    durationSeconds: integer("duration_seconds").notNull(),
    heroId: smallint("hero_id").notNull(),
    /** As Valve named it that day. English and French names are the same. */
    heroName: text("hero_name").notNull(),
    gameMode: smallint("game_mode").notNull(),
    isRanked: boolean("is_ranked").notNull(),
    isRadiant: boolean("is_radiant").notNull(),
    isWin: boolean("is_win").notNull(),
    kills: smallint("kills").notNull(),
    deaths: smallint("deaths").notNull(),
    assists: smallint("assists").notNull(),
    lastHits: smallint("last_hits").notNull(),
    denies: smallint("denies").notNull(),
    goldPerMinute: smallint("gold_per_minute").notNull(),
    experiencePerMinute: smallint("experience_per_minute").notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.platformAccountId, t.matchId] }),
    index("dota2_match_account_idx").on(t.platformAccountId, t.startedAt, t.matchId),
    index("dota2_match_started_at_idx").on(t.startedAt),
    check("dota2_match_duration", sql`${t.durationSeconds} > 0`),
  ],
);

/** Accounts whose owner opted out, as a keyed hash. `keyVersion` says which key made it. */
export const suppression = pgTable(
  "suppression",
  {
    provider: text("provider", { enum: ["steam", "riot", "faceit"] }).notNull(),
    /** As in `platform_account`: whose IDs these are. */
    idNamespace: text("id_namespace").notNull(),
    keyVersion: smallint("key_version").notNull(),
    accountHmac: text("account_hmac").notNull(),
    createdAt: ts("created_at").notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.provider, t.idNamespace, t.keyVersion, t.accountHmac] }),
    check("suppression_provider", sql`${t.provider} in ('steam', 'riot', 'faceit')`),
  ],
);

/** One row, in the key of every cached page: raising `epoch` makes all of them unreachable. */
export const privacyEpoch = pgTable(
  "privacy_epoch",
  {
    id: boolean("id").primaryKey().default(true),
    epoch: bigint("epoch", { mode: "number" }).notNull().default(1),
  },
  (t) => [check("privacy_epoch_single_row", sql`${t.id}`)],
);
