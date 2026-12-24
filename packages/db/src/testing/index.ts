import { randomBytes } from "node:crypto";
import pg from "pg";
import { assertDisposableDatabase } from "../database-url.js";
import { migrateDatabase } from "../migrate.js";

/** The fixed local logins of compose.dev.yml, which reads the same two ports. */
const ADMIN = `postgres://gaming:gaming_local_only@127.0.0.1:${process.env.PG_TEST_PORT || "55442"}/postgres`;
const POOLED_HOST = `127.0.0.1:${process.env.PGBOUNCER_TEST_PORT || "55443"}`;
const PASSWORD = "gaming_local_only";
const PREFIX = "gaming_test_";

/** Runs statements as the test server's superuser, in `databaseUrl` or its `postgres` database. */
export async function asAdmin<T>(
  run: (client: pg.Client) => Promise<T>,
  databaseUrl?: string,
): Promise<T> {
  const url = new URL(ADMIN);
  if (databaseUrl) {
    assertDisposableDatabase(databaseUrl);
    url.pathname = new URL(databaseUrl).pathname;
  }
  const client = new pg.Client({ connectionString: url.href });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

export interface TestDatabase {
  appRole: string;
  /** As the role that owns the database and its tables. */
  migratorUrl: string;
  /** As the app login, straight to Postgres. */
  appUrl: string;
  /** As the app login, through PgBouncer in transaction mode, as in production. */
  pooledUrl: string;
  drop(): Promise<void>;
}

/**
 * A new database with its own two logins, neither a superuser, so a missing grant
 * fails here and not in production. Migrated unless `migrated` is false.
 */
export async function createTestDatabase({ migrated = true } = {}): Promise<TestDatabase> {
  const name = PREFIX + randomBytes(6).toString("hex");
  const database = `${name}_test`;
  const [migratorRole, appRole] = [`${name}_migrator`, `${name}_app`];
  const urlFor = (role: string, host = new URL(ADMIN).host) =>
    `postgres://${role}:${PASSWORD}@${host}/${database}`;

  await asAdmin(async (admin) => {
    for (const role of [migratorRole, appRole]) {
      await admin.query(`create role ${role} login password '${PASSWORD}'`);
    }
    await admin.query(
      `create database ${database} owner ${migratorRole}
       locale_provider builtin builtin_locale 'C.UTF-8' template template0`,
    );
  });
  const migratorUrl = urlFor(migratorRole);
  if (migrated) await migrateDatabase(migratorUrl, "test", appRole);

  return {
    appRole,
    migratorUrl,
    appUrl: urlFor(appRole),
    pooledUrl: urlFor(appRole, POOLED_HOST),
    async drop() {
      assertDisposableDatabase(migratorUrl);
      await asAdmin(async (admin) => {
        await admin.query(`drop database if exists ${database} with (force)`);
        await admin.query(`drop role if exists ${migratorRole}, ${appRole}`);
      });
    },
  };
}

/** Removes what stopped test runs left behind. Never call it while tests run. */
export async function dropStaleTestDatabases(): Promise<void> {
  await asAdmin(async (admin) => {
    const databases = await admin.query<{ name: string }>(
      "select datname as name from pg_database where starts_with(datname, $1)",
      [PREFIX],
    );
    for (const { name } of databases.rows) {
      const url = new URL(ADMIN);
      url.pathname = `/${name}`;
      assertDisposableDatabase(url.href);
      await admin.query(`drop database ${pg.escapeIdentifier(name)} with (force)`);
    }
    const roles = await admin.query<{ name: string }>(
      "select rolname as name from pg_roles where starts_with(rolname, $1)",
      [PREFIX],
    );
    for (const { name } of roles.rows) await admin.query(`drop role ${pg.escapeIdentifier(name)}`);
  });
}
