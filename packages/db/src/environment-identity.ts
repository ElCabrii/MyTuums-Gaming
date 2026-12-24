import { safeErrorDetails } from "@mytuums-gaming/observability";
import { sql } from "drizzle-orm";
import { EnvironmentMismatchError, type Environment } from "./database-url.js";
import type { Database } from "./request-database.js";

const UNDEFINED_TABLE = "42P01";

/**
 * Throws `EnvironmentMismatchError` unless this is the Gaming database of
 * `environment` and the login may only read and write rows. An outage throws
 * something else, so a caller may remember a mismatch but not an outage.
 */
export async function assertEnvironmentIdentity(
  db: Pick<Database, "execute">,
  environment: Environment,
): Promise<void> {
  const row = await readIdentity(db);
  if (row?.identity?.service !== "gaming") {
    throw new EnvironmentMismatchError("service", "This is not a MyTuums-Gaming database.");
  }
  if (row.identity.environment !== environment) {
    throw new EnvironmentMismatchError(
      "environment",
      `This is not the ${environment} MyTuums-Gaming database.`,
    );
  }
  // Last: in another service's database, whose it is says more than what the login may do.
  if (row.can_do_more !== false) {
    throw new EnvironmentMismatchError(
      "role_privileges",
      "The database login can change the schema or read beyond its grants.",
    );
  }
}

async function readIdentity(db: Pick<Database, "execute">) {
  try {
    // to_jsonb, because MyTuums's own table of this name has no `service` column.
    // MEMBER, because a login that can SET ROLE to an owner can do what the owner can.
    const { rows } = await db.execute<{
      identity: { environment: string; service?: string } | null;
      can_do_more: boolean;
    }>(sql`
      with app_namespace as (
        select oid, nspowner from pg_namespace
        where nspname !~ '^pg_' and nspname <> 'information_schema'
      )
      select
        (select to_jsonb(e) from public.environment_identity e where e.id) as identity,
        (
          r.rolsuper or r.rolcreaterole or r.rolcreatedb
          or has_database_privilege(current_database(), 'CREATE, TEMP')
          or has_table_privilege(
            'public.environment_identity', 'INSERT, UPDATE, DELETE, TRUNCATE'
          )
          or exists (
            select from pg_roles p
            where (p.rolsuper or p.rolname in ('pg_read_all_data', 'pg_write_all_data'))
              and pg_has_role(p.oid, 'MEMBER')
          )
          or exists (
            select from app_namespace n
            where has_schema_privilege(n.oid, 'CREATE') or pg_has_role(n.nspowner, 'MEMBER')
          )
          or exists (
            select from pg_class c join app_namespace n on n.oid = c.relnamespace
            where pg_has_role(c.relowner, 'MEMBER')
          )
          or exists (
            select from pg_proc f join app_namespace n on n.oid = f.pronamespace
            where pg_has_role(f.proowner, 'MEMBER')
          )
        ) as can_do_more
      from pg_roles r where r.rolname = current_user
    `);
    return rows[0];
  } catch (error) {
    if (safeErrorDetails(error).dbCode !== UNDEFINED_TABLE) throw error;
    throw new EnvironmentMismatchError("service", "This database has no environment_identity.");
  }
}
