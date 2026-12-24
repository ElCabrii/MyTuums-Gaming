import {
  assertEnvironmentIdentity,
  EnvironmentMismatchError,
  readDatabaseUrl,
  withDb,
  type Database,
} from "@mytuums-gaming/db";
import type { GamingConfig } from "./config.js";

/** Per isolate. An outage is not a verdict, so it is never remembered. */
const verdicts = new Map<string, "ok" | EnvironmentMismatchError>();

/**
 * `withDb` on the database of this environment, and no other. Never call a
 * provider inside `work`: it holds the connection.
 */
export async function withGamingDb<T>(
  config: GamingConfig,
  work: (db: Database) => Promise<T>,
): Promise<T> {
  const url = readDatabaseUrl(config.DATABASE_URL, config.ENVIRONMENT);
  const key = `${config.ENVIRONMENT} ${url}`;
  const verdict = verdicts.get(key);
  if (verdict instanceof EnvironmentMismatchError) throw verdict;
  return withDb(url, async (db) => {
    if (verdict === undefined) {
      try {
        await assertEnvironmentIdentity(db, config.ENVIRONMENT);
      } catch (error) {
        if (error instanceof EnvironmentMismatchError) verdicts.set(key, error);
        throw error;
      }
      verdicts.set(key, "ok");
    }
    return work(db);
  });
}
