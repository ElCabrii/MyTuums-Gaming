import { createDatabaseQueryTracer, safeErrorDetails } from "@mytuums-gaming/observability";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import * as schema from "./schema/index.js";
import { corkClientSocket } from "./socket-cork.js";

export type Database = NodePgDatabase<typeof schema>;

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

const SQL_VERB =
  /^\s*(begin|commit|delete|insert|release|rollback|savepoint|select|set|update|with)\b/i;

/** The statement's verb from a fixed list, so no other SQL text reaches a log. */
function operationOf(query: string | { text: string }): string {
  const text = query instanceof Object ? query.text : query;
  return SQL_VERB.exec(text)?.[1]?.toLowerCase() ?? "query";
}

const trace = createDatabaseQueryTracer({ service: "gaming-api" });

/**
 * One unit of database work on one connection, closed when `work` settles. Never
 * call a provider inside `work`: finish, call the provider, then open another.
 *
 * `db.transaction` runs its callback again, up to three times, after a deadlock or
 * a serialization failure, so the callback must have no effect outside the
 * database. A single statement is not retried.
 */
export async function withDb<T>(
  databaseUrl: string,
  work: (db: Database) => Promise<T>,
  { queryTimeoutMillis = 10_000 }: { queryTimeoutMillis?: number } = {},
): Promise<T> {
  // No setting is sent to the server: PgBouncer lends the same server connection to other clients.
  const client = new pg.Client({
    connectionString: databaseUrl,
    connectionTimeoutMillis: 5_000,
    query_timeout: queryTimeoutMillis,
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
    query: (...args: Parameters<pg.Client["query"]>) =>
      guarded(operationOf(args[0]), async () => Promise.resolve(send(...args))),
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
      throw new DatabaseError(timedOut ? "ETIMEDOUT" : safeErrorDetails(error).dbCode);
    }
    throw error;
  } finally {
    await client.end().catch(() => {});
  }
}
