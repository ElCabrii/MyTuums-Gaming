import pg from "pg";
import { DEVELOPMENT_DATABASE } from "../src/database-url.js";
import { migrateDatabase } from "../src/migrate.js";
import { compose } from "./compose.js";

// `pnpm dev:db:reset`: deletes the development data, then starts and migrates an
// empty database. The Worker uses the login printed at the end.
const OWNER_URL = `postgres://gaming:gaming_local_only@127.0.0.1:55444/${DEVELOPMENT_DATABASE}`;
const APP_ROLE = "gaming_app";

compose("down", "--volumes", "dev");
compose("up", "-d", "--wait", "--wait-timeout", "120", "dev");

const client = new pg.Client({ connectionString: OWNER_URL });
await client.connect();
await client.query(`create role ${APP_ROLE} login password 'gaming_local_only'`);
await client.end();
await migrateDatabase(OWNER_URL, "development", APP_ROLE);
console.log(`Ready: ${OWNER_URL.replace("//gaming:", `//${APP_ROLE}:`)}`);
