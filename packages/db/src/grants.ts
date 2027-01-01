import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema/index.js";

const quote = pg.escapeIdentifier;

type Schema = typeof schema;
type TableName = {
  [Name in keyof Schema]: Schema[Name] extends PgTable ? Name : never;
}[keyof Schema];

/**
 * What the app login may do, table by table: a new table does not compile until it is here.
 * `select ... for update` needs `update`, and a cascade needs nothing, because Postgres runs it
 * as the owner of the table.
 */
const APP_PRIVILEGES = {
  environmentIdentity: "select",
  gameTitle: "select, insert",
  gameExternalId: "select, insert, update",
  platformAccount: "select, insert, update, delete",
  endedLink: "select, insert, delete",
  openidNonce: "select, insert, delete",
  accountSync: "select, insert, update",
  gameOwnership: "select, insert, update, delete",
  match: "select, insert, delete",
  matchParticipant: "select, insert, update, delete",
  currentRank: "select, insert, update, delete",
  rankSnapshot: "select, insert, update, delete",
  cs2Profile: "select, insert, update, delete",
  cs2EloSnapshot: "select, insert, update, delete",
  cs2Match: "select, insert, delete",
  dota2Match: "select, insert, delete",
  suppression: "select, insert, delete",
  privacyEpoch: "select, update",
} satisfies Record<TableName, string>;

/**
 * Gives the app login exactly what a request needs and takes back everything
 * else. It runs after every migration, as the owner of the database. It takes no
 * password: whoever creates the login sets it.
 */
export async function applyAppGrants(
  client: Pick<pg.Client, "query">,
  appRole: string,
): Promise<void> {
  const role = quote(appRole);
  const { rows } = await client.query<{ database: string; has_ledger: boolean }>(
    `select current_database() as database, to_regnamespace('drizzle') is not null as has_ledger`,
  );
  const database = quote(rows[0]?.database ?? "");
  await client.query("begin");
  try {
    await client.query(`revoke all on database ${database} from ${role}`);
    // Postgres lets every login create temporary tables unless PUBLIC loses the right.
    await client.query(`revoke temporary on database ${database} from public`);
    for (const name of rows[0]?.has_ledger ? ["public", "drizzle"] : ["public"]) {
      await client.query(`revoke all on schema ${name} from ${role}`);
      await client.query(`revoke all on all tables in schema ${name} from ${role}`);
      await client.query(`revoke all on all sequences in schema ${name} from ${role}`);
      await client.query(`revoke all on all routines in schema ${name} from ${role}`);
    }
    await client.query(`grant connect on database ${database} to ${role}`);
    await client.query(`grant usage on schema public to ${role}`);
    for (const [name, table] of Object.entries(schema)) {
      if (!is(table, PgTable)) continue;
      // SAFETY: every table of the schema is a key of APP_PRIVILEGES, or this file does not compile.
      const privileges = APP_PRIVILEGES[name as TableName];
      await client.query(`grant ${privileges} on ${quote(getTableName(table))} to ${role}`);
    }
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}
