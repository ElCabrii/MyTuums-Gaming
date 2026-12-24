// The Phase 1A tables. TRD.md, "Data model", holds the reasons.
//
// - IDs are text. Instants are `timestamptz(3)`.
// - CHECK constraints, not Postgres enums.
// - List indexes are ascending; Postgres reads them backwards for newest-first lists.
// - Text from a provider goes through `stripNul` of packages/providers before it is written.
import { sql, type SQLWrapper } from "drizzle-orm";
import {
  boolean,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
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
    provider: text("provider", { enum: ["steam", "riot"] }).notNull(),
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
    check("platform_account_provider", sql`${t.provider} in ('steam', 'riot')`),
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
    scope: text("scope").notNull(),
    region: text("region"),
    platformRouting: text("platform_routing"),
    priorityTier: smallint("priority_tier").notNull().default(1),
    sourceState: text("source_state", { enum: ["unknown", "visible", "private", "not_found"] })
      .notNull()
      .default("unknown"),
    privateSince: ts("private_since"),
    /** What a sync remembers for the next one. `cron.ts` in gaming-api checks it when it reads it. */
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
    index("account_sync_due_idx")
      .on(t.priorityTier, t.nextSyncAt)
      .where(sql`${t.nextSyncAt} is not null`),
    index("account_sync_private_since_idx")
      .on(t.privateSince)
      .where(sql`${t.privateSince} is not null`),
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
  ],
);
