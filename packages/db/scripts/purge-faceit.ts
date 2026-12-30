import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import { getPlatformProxy, unstable_readConfig } from "wrangler";
import * as z from "zod";
import { readDatabaseUrl, type Environment } from "../src/database-url.js";
import { assertEnvironmentIdentity } from "../src/environment-identity.js";
import { lockLink } from "../src/link-lock.js";
import { withDb, type Database } from "../src/request-database.js";
import { endedLink, platformAccount, privacyEpoch, suppression } from "../src/schema/index.js";

// `pnpm --filter @mytuums-gaming/db purge:faceit --environment=preview|production`: deletes all that
// we hold of FACEIT, for when it ends our access. It only counts until `--apply` is given and
// confirmed. Only the owner runs this, after MyTuums's own purge: docs/operations.md, "If FACEIT ends
// our access". It prints counts and never an account.

/** A refusal whose message is safe to print. */
export class PurgeError extends Error {}

const optionsSchema = z.object({
  environment: z.enum(["preview", "production"], {
    error: "--environment must be preview or production.",
  }),
  apply: z.boolean().default(false),
  "forget-opt-outs": z.boolean().default(false),
});
export type PurgeOptions = z.output<typeof optionsSchema>;
type HostedEnvironment = PurgeOptions["environment"];

export function readOptions(args: string[]): PurgeOptions {
  const { values } = parseArgs({
    // pnpm passes on the `--` that separates its own options.
    args: args.filter((arg) => arg !== "--"),
    options: {
      environment: { type: "string" },
      apply: { type: "boolean" },
      "forget-opt-outs": { type: "boolean" },
    },
  });
  const options = optionsSchema.safeParse(values);
  if (options.success) return options.data;
  throw new PurgeError(options.error.issues.map((issue) => issue.message).join("\n"));
}

/** The part of an R2 bucket that this uses. */
export interface Journal {
  list: (options: { prefix: string; cursor?: string }) => Promise<{
    objects: { key: string }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete: (keys: string[]) => Promise<void>;
}
/** Every version of the key, unlike the Cron, which reads only its own. */
const JOURNAL_PREFIX = "opt-out/faceit/";

const isFaceit = eq(platformAccount.provider, "faceit");
const isOptOut = eq(suppression.provider, "faceit");

/** Deletes each page of the journal when `remove` is set. Returns how many entries there were. */
async function sweep(journal: Journal, remove: boolean): Promise<number> {
  let count = 0;
  let cursor: string | undefined;
  do {
    const page = await journal.list({ prefix: JOURNAL_PREFIX, cursor });
    const keys = page.objects.map(({ key }) => key);
    if (remove && keys.length > 0) await journal.delete(keys);
    count += keys.length;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return count;
}

/** What the database holds of FACEIT. */
export async function countFaceit(db: Database, environment: Environment) {
  await assertEnvironmentIdentity(db, environment);
  return {
    accounts: await db.$count(platformAccount, isFaceit),
    suppressed: await db.$count(suppression, isOptOut),
  };
}

/** Does to each account what an unlink does. Returns how many there were. */
export async function deleteAccounts(db: Database, environment: Environment): Promise<number> {
  await assertEnvironmentIdentity(db, environment);
  const links = await db
    .select({ linkId: platformAccount.linkId })
    .from(platformAccount)
    .where(isFaceit);
  let deleted = 0;
  for (const { linkId } of links) {
    deleted += await db.transaction(async (tx) => {
      // In the order of an unlink, which MyTuums may be sending right now.
      await lockLink(tx, linkId);
      const account = and(isFaceit, eq(platformAccount.linkId, linkId));
      const [held] = await tx
        .select({ id: platformAccount.id })
        .from(platformAccount)
        .where(account)
        .for("update");
      if (!held) return 0;
      await tx.insert(endedLink).values({ linkId }).onConflictDoNothing();
      // Its numbers, its maps and its sync go with it.
      await tx.delete(platformAccount).where(account);
      return 1;
    });
  }
  // No cached page survives. Also when no account was left: an earlier run can have been cut off here.
  await db.update(privacyEpoch).set({ epoch: sql`${privacyEpoch.epoch} + 1` });
  return deleted;
}

/** Only once the journal is empty, or the Cron of gaming-api would bring these back from it. */
async function deleteSuppressions(db: Database, environment: Environment): Promise<number> {
  await assertEnvironmentIdentity(db, environment);
  const deleted = await db
    .delete(suppression)
    .where(isOptOut)
    .returning({ keyVersion: suppression.keyVersion });
  return deleted.length;
}

/** `journal` is null when the opt-outs stay. */
const describeCounts = (accounts: number, journal: number | null, suppressed: number) =>
  [
    `FACEIT accounts: ${accounts}`,
    ...(journal === null
      ? []
      : [`opt-outs in the journal: ${journal}`, `opt-outs in the database: ${suppressed}`]),
  ].join("\n");

/** What this reads or changes outside of itself, so that a test can stand in for it. */
export interface System {
  /** Throws for any other database than that of `environment`. */
  databaseUrl: (environment: HostedEnvironment) => string;
  ask: (question: string) => Promise<string>;
  withJournal: (
    environment: HostedEnvironment,
    work: (journal: Journal) => Promise<string>,
  ) => Promise<string>;
}

/** The bucket of a hosted gaming-api, with the owner's own wrangler login. No token passes through here. */
async function withHostedJournal(
  environment: HostedEnvironment,
  work: (journal: Journal) => Promise<string>,
): Promise<string> {
  const file = new URL(`../../../apps/gaming-api/wrangler.${environment}.jsonc`, import.meta.url);
  const config = unstable_readConfig({ config: fileURLToPath(file) });
  const bucket = config.r2_buckets.find(({ binding }) => binding === "STATE_BUCKET");
  const directory = await mkdtemp(join(tmpdir(), "purge-faceit-"));
  try {
    const configPath = join(directory, "wrangler.json");
    // wrangler has no command that lists a bucket, but a remote binding can. The Worker's own file
    // must keep `remote: false`, so this one is thrown away.
    await writeFile(
      configPath,
      JSON.stringify({
        name: `mytuums-gaming-${environment}-purge`,
        account_id: config.account_id,
        compatibility_date: config.compatibility_date,
        r2_buckets: [{ ...bucket, remote: true }],
      }),
    );
    const proxy = await getPlatformProxy<{ STATE_BUCKET: Journal }>({
      configPath,
      persist: false,
    });
    try {
      return await work(proxy.env.STATE_BUCKET);
    } finally {
      await proxy.dispose();
    }
  } finally {
    await rm(directory, { recursive: true });
  }
}

export const realSystem: System = {
  databaseUrl: (environment) => readDatabaseUrl(process.env.DATABASE_URL, environment),
  async ask(question) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    try {
      return await terminal.question(question);
    } finally {
      terminal.close();
    }
  },
  withJournal: withHostedJournal,
};

export async function run(args: string[], system: System = realSystem): Promise<string> {
  const { environment, apply, "forget-opt-outs": forgetOptOuts } = readOptions(args);
  // It refuses the host, branch, login or name of any other database, before the bucket is opened.
  const databaseUrl = system.databaseUrl(environment);
  // Never a connection open while the bucket is read.
  const inDb = <T>(work: (db: Database, environment: Environment) => Promise<T>) =>
    withDb(databaseUrl, (db) => work(db, environment));

  const purge = async (journal: Journal | null) => {
    const found = await inDb(countFaceit);
    const entries = journal && (await sweep(journal, false));
    const counted = describeCounts(found.accounts, entries, found.suppressed);
    if (!apply) return `${counted}\nNothing was changed. Add --apply to delete them.`;
    const phrase = `purge faceit ${environment}`;
    const question = `${counted}\nThis cannot be undone. Type "${phrase}" to delete them: `;
    if ((await system.ask(question)).trim() !== phrase) {
      throw new PurgeError("Not confirmed. Nothing was changed.");
    }
    const accounts = await inDb(deleteAccounts);
    const cleared = journal && (await sweep(journal, true));
    const forgotten = journal ? await inDb(deleteSuppressions) : 0;
    const deleted = describeCounts(accounts, cleared, forgotten);
    return `Deleted.\n${deleted}\nRun it again without --apply: every count must be 0.`;
  };
  return forgetOptOuts ? system.withJournal(environment, purge) : purge(null);
}

if (import.meta.main) {
  try {
    console.log(await run(process.argv.slice(2)));
  } catch (error) {
    // None of these messages holds the database URL or an account.
    console.error(error instanceof Error ? error.message : "The purge failed.");
    process.exitCode = 1;
  }
}
