import { getTableName, is } from "drizzle-orm";
import { PgTable } from "drizzle-orm/pg-core";
import pg from "pg";
import * as schema from "./schema/index.js";

const quote = pg.escapeIdentifier;
const tables = Object.values(schema).filter((value) => is(value, PgTable));
/** Named one by one, so nothing else that lands in `public` is ever shared. */
const writableTables = tables.filter((table) => table !== schema.environmentIdentity);
const list = (names: PgTable[]) => names.map((table) => quote(getTableName(table))).join(", ");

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
    await client.query(`grant select on ${list([schema.environmentIdentity])} to ${role}`);
    await client.query(
      `grant select, insert, update, delete on ${list(writableTables)} to ${role}`,
    );
    await client.query("commit");
  } catch (error) {
    await client.query("rollback").catch(() => {});
    throw error;
  }
}
