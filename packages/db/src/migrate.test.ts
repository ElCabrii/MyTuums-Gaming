import { expect, test } from "vitest";
import journal from "../drizzle-pg/meta/_journal.json" with { type: "json" };

// Drizzle runs only what is newer than the newest migration a database has. One that a merge put
// after a newer one would be skipped on a live database, while an empty test database runs them all.
test("each migration is dated after the one before it", () => {
  const dates = journal.entries.map(({ when }) => when);
  expect(dates).toEqual([...new Set(dates)].sort((a, b) => a - b));
});
