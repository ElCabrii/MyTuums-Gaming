import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";
import journal from "../drizzle-pg/meta/_journal.json" with { type: "json" };
import { EnvironmentMismatchError, readDatabaseUrl, type Environment } from "./database-url.js";
import { applyAppGrants } from "./grants.js";

const migrationsFolder = fileURLToPath(new URL("../drizzle-pg", import.meta.url));

/**
 * Brings one database up to date: the committed migrations, its identity row and
 * the app login's grants. Needs a direct connection as the role that owns the
 * database. Running it twice changes nothing; two runs at once wait in line.
 */
export async function migrateDatabase(
  databaseUrl: string | undefined,
  environment: Environment,
  appRole: string,
): Promise<void> {
  await asOwner(databaseUrl, environment, async (client) => {
    // Held by the session, so closing the connection releases it.
    await client.query("select pg_advisory_lock(hashtext('mytuums_gaming_migrate'))");
    // While a migration waits for a table, every later query on that table waits behind it. So it
    // gives up, and a connection that is lost halfway gives its locks back. Set only now, because
    // the first limit would also end the wait for another run above.
    await client.query("set lock_timeout = '10s'");
    await client.query("set idle_in_transaction_session_timeout = '30s'");
    await assertOwnDatabase(client, environment);
    await migrate(drizzle(client), { migrationsFolder });
    await client.query(
      "insert into public.environment_identity (environment) values ($1) on conflict do nothing",
      [environment],
    );
    await applyAppGrants(client, appRole);
  });
}

/** The committed migrations this database still needs, oldest first. It runs none of them. */
export function pendingMigrations(
  databaseUrl: string | undefined,
  environment: Environment,
): Promise<string[]> {
  return asOwner(databaseUrl, environment, async (client) => {
    await assertOwnDatabase(client, environment);
    const ledger = await client.query<{ exists: boolean }>(
      "select to_regclass('drizzle.__drizzle_migrations') is not null as exists",
    );
    // As Drizzle decides it: everything newer than the newest migration it has recorded.
    let newest = 0;
    if (ledger.rows[0]?.exists) {
      const { rows } = await client.query<{ newest: string | null }>(
        "select max(created_at) as newest from drizzle.__drizzle_migrations",
      );
      newest = Number(rows[0]?.newest ?? 0);
    }
    return journal.entries.filter(({ when }) => when > newest).map(({ tag }) => tag);
  });
}

async function asOwner<T>(
  databaseUrl: string | undefined,
  environment: Environment,
  run: (client: pg.Client) => Promise<T>,
): Promise<T> {
  const client = new pg.Client({
    connectionString: readDatabaseUrl(databaseUrl, environment, "direct"),
    application_name: "mytuums-gaming-migrate",
    connectionTimeoutMillis: 10_000,
  });
  // A lost connection also emits "error", which would crash the process. Queries still reject.
  client.on("error", () => {});
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** Only an empty database, or this environment's Gaming database, may be migrated. */
async function assertOwnDatabase(client: pg.Client, environment: Environment): Promise<void> {
  const { rows } = await client.query<{ has_tables: boolean; is_gaming: boolean }>(`
    select
      exists (
        select from pg_class
        where relnamespace = 'public'::regnamespace and relkind in ('r', 'p')
      ) as has_tables,
      exists (
        select from pg_attribute
        where attrelid = to_regclass('public.environment_identity') and attname = 'service'
      ) as is_gaming`);
  if (rows[0]?.has_tables === false) return;
  if (!rows[0]?.is_gaming) {
    throw new EnvironmentMismatchError("service", "The database holds another service's tables.");
  }
  const identity = await client.query<{ environment: string }>(
    "select environment from public.environment_identity",
  );
  // No row: an earlier run stopped between the migrations and the insert.
  const recorded = identity.rows[0]?.environment ?? environment;
  if (recorded !== environment) {
    throw new EnvironmentMismatchError(
      "environment",
      `This is not the ${environment} MyTuums-Gaming database.`,
    );
  }
}
