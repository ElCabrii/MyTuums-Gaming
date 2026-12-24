import type { Call } from "@mytuums-gaming/contract";
import {
  assertEnvironmentIdentity,
  DatabaseError,
  EnvironmentMismatchError,
  readDatabaseUrl,
  withDb,
  type Database,
} from "@mytuums-gaming/db";
import type { GamingConfig } from "./config.js";

/** The caller has given up, or is about to. `runRpc` answers it with UNAVAILABLE. */
export class DeadlinePassed extends Error {}

/** Per isolate. An outage is not a verdict, so it is never remembered. */
const verdicts = new Map<string, "ok" | EnvironmentMismatchError>();

/**
 * `withDb` on the database of this environment, and no other. Never call a
 * provider inside `work`: it holds the connection.
 *
 * With a `call`, no connection is opened after its deadline, and one still opening
 * or a statement still running then is cut off. The Cron has no caller and passes none.
 */
export async function withGamingDb<T>(
  { config, call }: { config: GamingConfig; call?: Call },
  work: (db: Database) => Promise<T>,
): Promise<T> {
  const deadline = call && Date.parse(call.deadline);
  if (deadline !== undefined && deadline <= Date.now()) throw new DeadlinePassed();

  const url = readDatabaseUrl(config.DATABASE_URL, config.ENVIRONMENT);
  const key = `${config.ENVIRONMENT} ${url}`;
  const verdict = verdicts.get(key);
  if (verdict instanceof EnvironmentMismatchError) throw verdict;
  const checked = async (db: Database) => {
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
  };
  try {
    return await withDb(url, checked, { deadline });
  } catch (error) {
    // `withDb` has logged what was cut off.
    if (call && error instanceof DatabaseError && error.code === "ETIMEDOUT") {
      throw new DeadlinePassed();
    }
    throw error;
  }
}
