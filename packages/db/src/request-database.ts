import {
  createDatabaseQueryTracer,
  safeErrorDetails,
  type ObservabilityService,
} from "@mytuums-gaming/observability";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";
import { corkClientSocket } from "./socket-cork.js";

export type Database = NodePgDatabase<typeof schema>;
export type Transaction = Parameters<Parameters<Database["transaction"]>[0]>[0];

/**
 * What a failed connection or query becomes when it leaves `withDb`. The driver's
 * message names the host and Drizzle's holds the SQL and its values, and an error
 * that crosses the binding or goes uncaught is logged with its message.
 */
export class DatabaseError extends Error {
  /** A SQLSTATE, or an errno when the connection failed. */
  readonly code: string | undefined;

  constructor(code: string | undefined) {
    super(`The database failed${code === undefined ? "" : ` (${code})`}.`);
    this.name = "DatabaseError";
    this.code = code;
  }
}

/** Postgres undid the whole transaction and asks for it again: serialization failure, deadlock. */
const RETRYABLE = new Set(["40001", "40P01"]);
const MAX_ATTEMPTS = 3;
/** Near the deadline a statement still gets this long: enough to end well, a ROLLBACK included. */
const MIN_QUERY_MS = 100;

const SQL_VERB =
  /^\s*(begin|commit|delete|insert|release|rollback|savepoint|select|set|update|with)\b/i;

/** The statement's verb from a fixed list, so no other SQL text reaches a log. */
function operationOf(text: string): string {
  return SQL_VERB.exec(text)?.[1]?.toLowerCase() ?? "query";
}

/**
 * One unit of database work on one connection, closed when `work` settles. Never
 * call a provider inside `work`: finish, call the provider, then open another.
 *
 * A statement is cut off after `queryTimeoutMillis`, or at `deadline` (epoch
 * milliseconds) when that comes first: the caller has given up, so it must not keep
 * a connection. One still opening at the deadline is cut off too. Both leave as
 * `ETIMEDOUT`.
 *
 * `db.transaction` runs its callback again, up to three times, after a deadlock or
 * a serialization failure, so the callback must have no effect outside the
 * database. A single statement is not retried.
 */
export async function withDb<T>(
  databaseUrl: string,
  work: (db: Database) => Promise<T>,
  {
    queryTimeoutMillis = 10_000,
    deadline = Infinity,
    service = "gaming-api",
  }: { queryTimeoutMillis?: number; deadline?: number; service?: ObservabilityService } = {},
): Promise<T> {
  const trace = createDatabaseQueryTracer({ service });
  const timeLeft = () =>
    Math.min(queryTimeoutMillis, Math.max(MIN_QUERY_MS, deadline - Date.now()));
  // No setting is sent to the server: PgBouncer lends the same server connection to other clients.
  const client = new pg.Client({
    connectionString: databaseUrl,
    // One more, because Node can fire a timer a millisecond early, before the deadline.
    connectionTimeoutMillis: Math.min(5_000, timeLeft() + 1),
    application_name: "mytuums-gaming",
  });
  // A lost connection also emits "error", which would crash the process. Queries still reject.
  client.on("error", () => {});
  corkClientSocket(client);

  const driverErrors = new WeakSet<Error>();
  let timedOut = false;
  const guarded = <R>(operation: string, run: () => Promise<R>) =>
    trace(operation, async () => {
      try {
        return await run();
      } catch (error) {
        if (error instanceof Error) {
          driverErrors.add(error);
          if (error.message === "Query read timeout") {
            // The server is still busy with it, so a ROLLBACK would wait as long again.
            timedOut = true;
            await client.end().catch(() => {});
            throw new DatabaseError("ETIMEDOUT");
          }
        }
        throw error;
      }
    });

  const send = client.query.bind(client);
  Object.assign(client, {
    // As Drizzle calls it. pg reads a timeout from each query, though its types leave that out.
    query: (query: pg.QueryConfig, values?: pg.QueryConfigValues<unknown[]>) => {
      const timed = { ...query, query_timeout: timeLeft() };
      return guarded(operationOf(query.text), () => send(timed, values));
    },
  });

  const db = drizzle(client, { schema });
  const begin = db.transaction.bind(db);
  let inTransaction = false;
  db.transaction = async (run, config) => {
    // A second BEGIN on the same connection would silently join the first one's work.
    if (inTransaction) throw new Error("This connection is already running a transaction.");
    inTransaction = true;
    try {
      for (let attempt = 1; ; attempt += 1) {
        try {
          return await begin(run, config);
        } catch (error) {
          const { dbCode = "" } = safeErrorDetails(error);
          if (attempt === MAX_ATTEMPTS || !RETRYABLE.has(dbCode)) throw error;
        }
      }
    } finally {
      inTransaction = false;
    }
  };

  try {
    await guarded("connect", async () => {
      await client.connect();
    });
    return await work(db);
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    if (error instanceof DrizzleQueryError || driverErrors.has(error)) {
      // A connection that was cut off has no code of its own.
      const isCutOff = timedOut || Date.now() >= deadline;
      throw new DatabaseError(isCutOff ? "ETIMEDOUT" : safeErrorDetails(error).dbCode);
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
