import environments from "../pg-environments.json" with { type: "json" };

export type Environment = "development" | "test" | "preview" | "production";

/** Which part of the target differed. Log it as the `check` of an `environment_mismatch` event. */
export type EnvironmentCheck =
  | "database_url"
  | "host"
  | "port"
  | "tls"
  | "branch"
  | "role"
  | "database_name"
  | "service"
  | "environment"
  | "role_privileges";

/** The database is not the one this process belongs to. A retry cannot help. */
export class EnvironmentMismatchError extends Error {
  readonly check: EnvironmentCheck;

  constructor(check: EnvironmentCheck, message: string) {
    super(message);
    this.name = "EnvironmentMismatchError";
    this.check = check;
  }
}

export const DEVELOPMENT_DATABASE = "mytuums_gaming_development";
const TEST_DATABASE = /^[a-z0-9_]{1,58}_test$/;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const TLS_MODES = new Set(["require", "verify-full"]);
/** PlanetScale's PgBouncer, for the Worker, and Postgres itself, for migrations. */
const HOSTED_PORTS = { pooled: "6432", direct: "5432" };

/**
 * Returns `value` when it names exactly the database of `environment`, and
 * throws otherwise. Preview shares its host, and its branch, with MyTuums, so the
 * host, the login (`<role>.<branch>`) and the database name must all match
 * `pg-environments.json`. No message repeats the URL: it holds the password.
 */
export function readDatabaseUrl(
  value: string | undefined,
  environment: Environment,
  connection: "pooled" | "direct" = "pooled",
): string {
  const refuse = (check: EnvironmentCheck, problem: string) =>
    new EnvironmentMismatchError(check, `The ${environment} database URL ${problem}.`);

  if (!value) throw refuse("database_url", "is not set");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse("database_url", "is not a valid URL");
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw refuse("database_url", "must start with postgres://");
  }
  // pg also reads `host`, `user` and more from the query, which would replace what is checked here.
  for (const name of url.searchParams.keys()) {
    if (name !== "sslmode") throw refuse("database_url", "may have no parameter but sslmode");
  }
  const database = url.pathname.slice(1);

  if (environment === "development" || environment === "test") {
    if (!LOOPBACK_HOSTS.has(url.hostname)) throw refuse("host", "must be on this machine");
    if (environment === "test" && !TEST_DATABASE.test(database)) {
      throw refuse("database_name", "must name a database that ends in _test");
    }
    if (environment === "development" && database !== DEVELOPMENT_DATABASE) {
      throw refuse("database_name", `must name ${DEVELOPMENT_DATABASE}`);
    }
    return value;
  }

  const expected = environments[environment];
  if (Object.values(expected).some((recorded) => recorded.startsWith("<"))) {
    throw refuse("host", "cannot be checked until packages/db/pg-environments.json is filled in");
  }
  if (url.hostname !== expected.host) throw refuse("host", "names another host");
  if ((url.port || "5432") !== HOSTED_PORTS[connection]) {
    throw refuse("port", `must use the ${connection} port ${HOSTED_PORTS[connection]}`);
  }
  // pg obeys the last of several values, so allow only one.
  const [tls = "", ...repeated] = url.searchParams.getAll("sslmode");
  if (!TLS_MODES.has(tls) || repeated.length > 0) {
    throw refuse("tls", "must set sslmode to require or verify-full, once");
  }
  const login = url.username;
  const role = connection === "pooled" ? expected.appRole : expected.migratorRole;
  if (!login.endsWith(`.${expected.branch}`)) throw refuse("branch", "names another branch");
  if (login !== `${role}.${expected.branch}`) throw refuse("role", `must log in as ${role}`);
  if (database !== expected.database) {
    throw refuse("database_name", `must name ${expected.database}`);
  }
  return value;
}

/** Call before anything that drops or empties a database: only a local `*_test` one passes. */
export function assertDisposableDatabase(databaseUrl: string): void {
  readDatabaseUrl(databaseUrl, "test");
}
