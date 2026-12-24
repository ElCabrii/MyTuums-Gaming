import { dropStaleTestDatabases } from "../src/testing/index.js";
import { compose } from "./compose.js";

// `pnpm db:test:setup`: the test Postgres and PgBouncer, empty and ready. Other ports get
// containers of their own: under one project name, Compose would replace those in use.
const ports = [process.env.PG_TEST_PORT, process.env.PGBOUNCER_TEST_PORT].filter(Boolean);
const project = ports.length > 0 ? ["-p", `mytuums-gaming-test-${ports.join("-")}`] : [];
compose(...project, "up", "-d", "--wait", "--wait-timeout", "120", "test", "pgbouncer");
await dropStaleTestDatabases();
