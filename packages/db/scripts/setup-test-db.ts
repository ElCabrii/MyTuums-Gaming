import { dropStaleTestDatabases } from "../src/testing/index.js";
import { compose } from "./compose.js";

// `pnpm db:test:setup`: the test Postgres and PgBouncer, empty and ready.
compose("up", "-d", "--wait", "--wait-timeout", "120", "test", "pgbouncer");
await dropStaleTestDatabases();
