import { readFile } from "node:fs/promises";
import { afterAll, expect, test } from "vitest";
import { assertEnvironmentIdentity } from "./environment-identity.js";
import { migrateDatabase, pendingMigrations } from "./migrate.js";
import { withDb } from "./request-database.js";
import { asAdmin, createTestDatabase, type TestDatabase } from "./testing/index.js";

const databases: TestDatabase[] = [];
async function newDatabase(options?: { migrated: boolean }): Promise<TestDatabase> {
  const database = await createTestDatabase(options);
  databases.push(database);
  return database;
}
afterAll(async () => {
  for (const database of databases) await database.drop();
});

const migrate = (database: TestDatabase) =>
  migrateDatabase(database.migratorUrl, "test", database.appRole);
const check = (url: string, environment: "test" | "preview" = "test") =>
  withDb(url, (db) => assertEnvironmentIdentity(db, environment));

test("an empty database is migrated once, however many runs start together", async () => {
  const database = await newDatabase({ migrated: false });
  await Promise.all([migrate(database), migrate(database), migrate(database)]);
  const found = await asAdmin(async (client) => {
    const { rows } = await client.query<{ tables: number; applied: number; locale: string }>(`
      select
        (select count(*)::int from pg_tables where schemaname = 'public') as tables,
        (select count(*)::int from drizzle.__drizzle_migrations) as applied,
        (select datlocale from pg_database where datname = current_database()) as locale`);
    return rows[0];
  }, database.migratorUrl);
  expect(found).toEqual({ tables: 18, applied: 9, locale: "C.UTF-8" });
  await check(database.appUrl);
});

test("the pending migrations are those a database still needs, and asking runs none", async () => {
  const database = await newDatabase({ migrated: false });
  const pending = () => pendingMigrations(database.migratorUrl, "test");
  const all = await pending();
  expect(all.slice(0, 3)).toEqual([
    "0000_init",
    "0001_link-revision-zero",
    "0002_game-external-id-miss-index",
  ]);
  expect(await pending()).toEqual(all);
  await migrate(database);
  expect(await pending()).toEqual([]);
  await asAdmin(
    (client) => client.query("delete from drizzle.__drizzle_migrations where id > 2"),
    database.migratorUrl,
  );
  expect(await pending()).toEqual(all.slice(2));
});

test("a migration dated before one that already ran is refused, not skipped", async () => {
  const database = await newDatabase();
  // As after a merge: 0003 went live first, and 0002 never ran here.
  await asAdmin(
    (client) => client.query("delete from drizzle.__drizzle_migrations where id = 3"),
    database.migratorUrl,
  );
  const refusal = /skip 0002_game-external-id-miss-index/;
  await expect(migrate(database)).rejects.toThrow(refusal);
  // So a deploy stops at its checks, before it changes anything.
  await expect(pendingMigrations(database.migratorUrl, "test")).rejects.toThrow(refusal);
});

test("a migration waits ten seconds for a table, and thirty for a client that is gone", async () => {
  const database = await newDatabase({ migrated: false });
  // Stops the first statement that changes the schema, and says which limits it runs under.
  await asAdmin(async (client) => {
    await client.query(`
      create function report_limits() returns event_trigger language plpgsql as $$
      begin
        raise exception '% %', current_setting('lock_timeout'),
          current_setting('idle_in_transaction_session_timeout');
      end $$`);
    await client.query(
      "create event trigger report_limits on ddl_command_start execute function report_limits()",
    );
  }, database.migratorUrl);
  await expect(migrate(database)).rejects.toMatchObject({ cause: { message: "10s 30s" } });
});

test("0003 takes only the accounts that do not sync out of the queue", async () => {
  const database = await newDatabase();
  const file = new URL("../drizzle-pg/0003_sync-queue-and-indexes.sql", import.meta.url);
  const byHand = (await readFile(file, "utf8")).split("--> statement-breakpoint").at(-1) ?? "";
  const queued = await asAdmin(async (client) => {
    await client.query(`
      insert into platform_account
        (id, link_id, provider_account_id, paused, sync_library, provider, display_name, linked_at)
      select id, id, id, paused, sync_library, 'steam', '', now()
      from (values ('active', false, true), ('paused', true, true), ('sync-off', false, false))
        as account (id, paused, sync_library)`);
    await client.query(`
      insert into account_sync (platform_account_id, scope, next_sync_at)
      select id, 'library', now() from platform_account`);
    await client.query(byHand);
    const { rows } = await client.query<{ id: string }>(
      "select platform_account_id as id from account_sync where next_sync_at is not null",
    );
    return rows;
  }, database.migratorUrl);
  expect(queued).toEqual([{ id: "active" }]);
});

test("a database that belongs to MyTuums is neither migrated nor used", async () => {
  const database = await newDatabase({ migrated: false });
  // MyTuums's own table: the same name, without `service`.
  await asAdmin(async (client) => {
    await client.query(
      "create table environment_identity (id boolean primary key, environment text)",
    );
    await client.query("insert into environment_identity values (true, 'test')");
    await client.query(`grant select on environment_identity to ${database.appRole}`);
  }, database.migratorUrl);
  await expect(migrate(database)).rejects.toMatchObject({ check: "service" });
  await expect(check(database.appUrl)).rejects.toMatchObject({ check: "service" });
});

test("a database of another environment is neither migrated nor used", async () => {
  const database = await newDatabase();
  await expect(check(database.appUrl, "preview")).rejects.toMatchObject({ check: "environment" });
  await asAdmin(
    (client) => client.query("update environment_identity set environment = 'preview'"),
    database.migratorUrl,
  );
  await expect(migrate(database)).rejects.toMatchObject({ check: "environment" });
  await expect(check(database.appUrl)).rejects.toMatchObject({ check: "environment" });
});

test("a database without an identity is refused", async () => {
  const database = await newDatabase();
  await asAdmin((client) => client.query("delete from environment_identity"), database.migratorUrl);
  await expect(check(database.appUrl)).rejects.toMatchObject({ check: "service" });
  await asAdmin((client) => client.query("drop table environment_identity"), database.migratorUrl);
  await expect(check(database.appUrl)).rejects.toMatchObject({ check: "service" });
});

test("the app login can use the tables and nothing more", async () => {
  const { appUrl } = await newDatabase();
  for (const statement of [
    "create table extra (id int)",
    "create temporary table extra (id int)",
    "alter table game_title add column extra int",
    "truncate game_title",
    "insert into environment_identity (environment) values ('preview')",
    "update environment_identity set environment = 'preview'",
    "delete from environment_identity",
    "select * from drizzle.__drizzle_migrations",
    // What only a migration may do, or nobody: a stored match never changes.
    "update match set patch = ''",
    "update cs2_match set kills = 0",
    "update dota2_match set kills = 0",
    "delete from privacy_epoch",
    "insert into privacy_epoch (id) values (true)",
    "update suppression set key_version = 2",
  ]) {
    await expect(
      withDb(appUrl, (db) => db.execute(statement)),
      statement,
    ).rejects.toMatchObject({ code: "42501" });
  }
  const { rows } = await withDb(appUrl, (db) =>
    db.execute<{ name: string; privileges: string }>(`
      select relname as name, string_agg(privilege, ' ' order by privilege) as privileges
      from pg_class, unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE',
        'REFERENCES', 'TRIGGER', 'MAINTAIN']) as privilege
      where relnamespace = 'public'::regnamespace and relkind in ('r', 'p', 'v', 'm')
        and has_table_privilege(oid, privilege)
      group by relname`),
  );
  expect(Object.fromEntries(rows.map(({ name, privileges }) => [name, privileges]))).toEqual({
    account_sync: "INSERT SELECT UPDATE",
    cs2_elo_snapshot: "DELETE INSERT SELECT UPDATE",
    cs2_match: "DELETE INSERT SELECT",
    cs2_profile: "DELETE INSERT SELECT UPDATE",
    current_rank: "DELETE INSERT SELECT UPDATE",
    dota2_match: "DELETE INSERT SELECT",
    ended_link: "DELETE INSERT SELECT",
    environment_identity: "SELECT",
    game_external_id: "INSERT SELECT UPDATE",
    game_ownership: "DELETE INSERT SELECT UPDATE",
    game_title: "INSERT SELECT",
    match: "DELETE INSERT SELECT",
    match_participant: "DELETE INSERT SELECT UPDATE",
    openid_nonce: "DELETE INSERT SELECT",
    platform_account: "DELETE INSERT SELECT UPDATE",
    privacy_epoch: "SELECT UPDATE",
    rank_snapshot: "DELETE INSERT SELECT UPDATE",
    suppression: "DELETE INSERT SELECT",
  });
  const epoch = await withDb(appUrl, (db) =>
    db.execute("update privacy_epoch set epoch = epoch + 1 returning id, epoch::int"),
  );
  expect(epoch.rows).toEqual([{ id: true, epoch: 2 }]);
});

test("a login that can do more than the app needs is refused", async () => {
  const database = await newDatabase();
  await expect(check(database.migratorUrl)).rejects.toMatchObject({ check: "role_privileges" });

  const { appRole, appUrl } = database;
  const migratorRole = new URL(database.migratorUrl).username;
  const databaseName = new URL(database.migratorUrl).pathname.slice(1);
  for (const [extra, undo] of [
    [`grant pg_read_all_data to ${appRole}`, `revoke pg_read_all_data from ${appRole}`],
    [`grant pg_write_all_data to ${appRole}`, `revoke pg_write_all_data from ${appRole}`],
    [`grant ${migratorRole} to ${appRole}`, `revoke ${migratorRole} from ${appRole}`],
    [
      `grant create on schema public to ${appRole}`,
      `revoke create on schema public from ${appRole}`,
    ],
    // What every login has in a new database.
    [
      `grant temporary on database ${databaseName} to public`,
      `revoke temporary on database ${databaseName} from public`,
    ],
    [`alter role ${appRole} createrole`, `alter role ${appRole} nocreaterole`],
    [
      `grant update on environment_identity to ${appRole}`,
      `revoke update on environment_identity from ${appRole}`,
    ],
  ] as const) {
    await asAdmin((client) => client.query(extra), database.migratorUrl);
    await expect(check(appUrl), extra).rejects.toMatchObject({ check: "role_privileges" });
    await asAdmin((client) => client.query(undo), database.migratorUrl);
    await check(appUrl);
  }
});

test("a later migration run takes back a grant the owner made by hand", async () => {
  const database = await newDatabase();
  await withDb(database.migratorUrl, async (db) => {
    await db.execute(`grant insert on environment_identity to ${database.appRole}`);
    await db.execute(`grant create on schema public to ${database.appRole}`);
  });
  await expect(check(database.appUrl)).rejects.toMatchObject({ check: "role_privileges" });
  await migrate(database);
  await check(database.appUrl);
});
