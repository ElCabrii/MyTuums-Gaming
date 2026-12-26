import type { ObservabilityService } from "@mytuums-gaming/observability";
import { EnvironmentMismatchError, readDatabaseUrl, type Environment } from "./database-url.js";
import { assertEnvironmentIdentity } from "./environment-identity.js";
import { DatabaseError, withDb, type Database } from "./request-database.js";

/** The caller has given up, or is about to. gaming-api answers it with UNAVAILABLE. */
export class DeadlinePassed extends Error {}

/** Per isolate. An outage is not a verdict, so it is never remembered. */
const verdicts = new Map<string, "ok" | EnvironmentMismatchError>();

/**
 * `withDb` on the database of this environment, and no other. Never call a
 * provider inside `work`: it holds the connection.
 *
 * With a `call`, no connection is opened after its deadline, and one still opening
 * or a statement still running then is cut off. A Cron has no caller and passes none.
 * `service` is the Worker that a failed or slow query is logged under.
 */
export async function withGamingDb<T>(
  {
    config,
    call,
    service,
  }: {
    config: { DATABASE_URL: string; ENVIRONMENT: Environment };
    call?: { deadline: string };
    service?: ObservabilityService;
  },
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
    return await withDb(url, checked, { deadline, service });
  } catch (error) {
    // `withDb` has logged what was cut off.
    if (call && error instanceof DatabaseError && error.code === "ETIMEDOUT") {
      throw new DeadlinePassed();
    }
    throw error;
  }
}
