import { readdirSync } from "node:fs";
import { is } from "drizzle-orm";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { expect, test } from "vitest";
import journal from "../../drizzle-pg/meta/_journal.json" with { type: "json" };
import * as schema from "./index.js";

const tables = Object.values(schema)
  .filter((value) => is(value, PgTable))
  .map((table) => getTableConfig(table));

test("the tables are those of Phase 1A, of Phase 1B and of Chess.com", () => {
  expect(tables.map((table) => table.name).sort()).toEqual([
    "account_sync",
    "chess_profile",
    "chess_rating",
    "current_rank",
    "ended_link",
    "environment_identity",
    "game_external_id",
    "game_ownership",
    "game_title",
    "match",
    "match_participant",
    "openid_nonce",
    "platform_account",
    "privacy_epoch",
    "rank_snapshot",
    "suppression",
  ]);
});

test("columns use plain types: no enum, and every instant is timestamptz(3)", () => {
  const types = new Set(tables.flatMap(({ columns }) => columns.map((c) => c.getSQLType())));
  expect([...types].sort()).toEqual([
    "bigint",
    "boolean",
    "date",
    "integer",
    "jsonb",
    "smallint",
    "text",
    "timestamp (3) with time zone",
  ]);
});

test("Chess.com's tables hold no name, place, activity or reason for a closed account", () => {
  const columnsOf = (name: string) =>
    tables.find((table) => table.name === name)?.columns.map((column) => column.name);
  expect(columnsOf("chess_profile")).toEqual([
    "platform_account_id",
    "player_id",
    "title",
    "league",
    "puzzle_highest",
    "puzzle_rush_best",
  ]);
  expect(columnsOf("chess_rating")).toEqual([
    "platform_account_id",
    "mode",
    "current",
    "best",
    "wins",
    "losses",
    "draws",
  ]);
});

test("a match holds nothing that names a player who is not linked", () => {
  const columnsOf = (name: string) =>
    tables.find((table) => table.name === name)?.columns.map((column) => column.name);
  expect(columnsOf("match_participant")).toEqual([
    "match_id",
    "started_at",
    "participant_no",
    "platform_account_id",
    "team_no",
    "result",
    "placement",
    "unit_id",
    "kills",
    "deaths",
    "assists",
    "cs",
    "traits",
  ]);
});

// Drizzle silently skips a migration dated before the last one applied, or one the
// journal does not list. Two branches that each add a migration cause both.
test("migrations are numbered in a row, dated in order, and none is left out", () => {
  const { entries } = journal;
  entries.forEach((entry, index) => {
    expect(entry.idx).toBe(index);
    expect(entry.tag.startsWith(`${String(index).padStart(4, "0")}_`), entry.tag).toBe(true);
    expect(entry.when, entry.tag).toBeGreaterThan(entries[index - 1]?.when ?? 0);
  });
  const files = readdirSync(new URL("../../drizzle-pg", import.meta.url));
  expect(files.filter((file) => file.endsWith(".sql")).sort()).toEqual(
    entries.map((entry) => `${entry.tag}.sql`),
  );
});
