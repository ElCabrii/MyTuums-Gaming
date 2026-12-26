import { parseArgs } from "node:util";
import { createRiotApiClient, type FetchImpl, type RiotAccount } from "@mytuums-gaming/providers";
import { and, eq, sql } from "drizzle-orm";
import * as z from "zod";
import { readDatabaseUrl } from "../src/database-url.js";
import { assertEnvironmentIdentity } from "../src/environment-identity.js";
import { lockLink } from "../src/link-lock.js";
import { detachMatches } from "../src/match-lifetime.js";
import { withDb, type Database } from "../src/request-database.js";
import { accountSync, endedLink, platformAccount, suppression } from "../src/schema/index.js";
import { newId, riotSearchKey } from "../src/values.js";

// `pnpm --filter @mytuums-gaming/db seed:preview-riot --environment=preview --riot-id "Name#TAG"`:
// stores one Riot account in preview, as a sign-in would, so that gaming-ingest reads it. Riot gives
// its sign-in to Production keys only, and no deployed Worker has a fake one. Only the owner runs
// this, for accounts whose owners agreed: docs/operations.md, "Try live Riot data on preview".

const ENVIRONMENT = "preview";
/** How the link IDs of this script begin. The contract wants 16 characters, so four are random. */
const SEED_LINK = "preview-seed";

/** A refusal whose message is safe to print: it names no account. */
export class SeedError extends Error {}

const optionsSchema = z
  .object({
    environment: z.literal(ENVIRONMENT, {
      error: "--environment=preview is required. This never runs on another environment.",
    }),
    "riot-id": z
      .string({ error: '--riot-id "GameName#TAG" is required.' })
      .trim()
      .regex(/^[^#\p{C}]{3,16}#[^#\p{C}]{3,5}$/u, { error: '--riot-id must be "GameName#TAG".' }),
    routing: z
      .enum(["europe", "americas", "asia"], {
        error: "--routing must be europe, americas or asia.",
      })
      .default("europe"),
    public: z.boolean().default(false),
    remove: z.boolean().default(false),
  })
  .refine((options) => !(options.public && options.remove), {
    error: "Pass --public or --remove, not both.",
  });
export type SeedOptions = z.output<typeof optionsSchema>;

export function readOptions(args: string[]): SeedOptions {
  const { values } = parseArgs({
    // pnpm passes on the `--` that separates its own options.
    args: args.filter((arg) => arg !== "--"),
    options: {
      environment: { type: "string" },
      "riot-id": { type: "string" },
      routing: { type: "string" },
      public: { type: "boolean" },
      remove: { type: "boolean" },
    },
  });
  const options = optionsSchema.safeParse(values);
  if (options.success) return options.data;
  throw new SeedError(options.error.issues.map((issue) => issue.message).join("\n"));
}

/** Stores the account, or updates it and makes it due again. Returns what to tell the owner. */
export async function storeAccount(
  db: Database,
  { puuid, gameName, tagLine }: RiotAccount,
  publicProfile: boolean,
): Promise<string> {
  await assertEnvironmentIdentity(db, ENVIRONMENT);
  return db.transaction(async (tx) => {
    // Only gaming-api has the key that says whose they are.
    if ((await tx.$count(suppression)) > 0) {
      throw new SeedError(
        "Someone has opted out here, and this cannot tell who. Link through Riot's sign-in instead.",
      );
    }
    const existing = await lockAccount(tx, puuid);
    const profile = {
      displayName: gameName,
      tagLine,
      searchKey: riotSearchKey(gameName, tagLine),
      publicProfile,
    };
    const id = existing?.id ?? newId();
    if (existing) {
      // `rev` is part of the key of every cached page.
      await tx
        .update(platformAccount)
        .set({ ...profile, rev: sql`${platformAccount.rev} + 1` })
        .where(eq(platformAccount.id, id));
    } else {
      await tx.insert(platformAccount).values({
        ...profile,
        id,
        provider: "riot",
        providerAccountId: puuid,
        linkId: SEED_LINK + newId().slice(0, 4),
        linkedAt: new Date(),
      });
    }
    const due = { priorityTier: 0, nextSyncAt: sql`now()`, failures: 0 };
    await tx
      .insert(accountSync)
      .values({ platformAccountId: id, scope: "riot_account", ...due })
      .onConflictDoUpdate({
        target: [accountSync.platformAccountId, accountSync.scope],
        set: due,
      });
    return `${existing ? "Updated" : "Stored"}, ${publicProfile ? "public" : "hidden"}. The Cron of gaming-ingest reads it within a minute.`;
  });
}

/** Does what an unlink does: nothing of the account is left, nor any match that was only theirs. */
export async function removeAccount(db: Database, { puuid }: RiotAccount): Promise<string> {
  await assertEnvironmentIdentity(db, ENVIRONMENT);
  return db.transaction(async (tx) => {
    const existing = await lockAccount(tx, puuid);
    if (!existing) throw new SeedError("This account is not stored under this key of Riot.");
    await tx.insert(endedLink).values({ linkId: existing.linkId }).onConflictDoNothing();
    await detachMatches(tx, existing.id);
    await tx.delete(platformAccount).where(eq(platformAccount.id, existing.id));
    return "Removed, with its ranks and its matches.";
  });
}

/** Locks the stored account of a player. One that this script has not stored is refused. */
async function lockAccount(
  tx: Parameters<Parameters<Database["transaction"]>[0]>[0],
  puuid: string,
) {
  const account = and(
    eq(platformAccount.provider, "riot"),
    eq(platformAccount.idNamespace, "global"),
    eq(platformAccount.providerAccountId, puuid),
  );
  const [found] = await tx
    .select({ linkId: platformAccount.linkId })
    .from(platformAccount)
    .where(account);
  if (!found) return undefined;
  // In the order of an unlink, which MyTuums may be sending right now.
  await lockLink(tx, found.linkId);
  const [locked] = await tx
    .select({ id: platformAccount.id, linkId: platformAccount.linkId })
    .from(platformAccount)
    .where(account)
    .for("update");
  if (locked && !locked.linkId.startsWith(SEED_LINK)) {
    throw new SeedError("MyTuums has linked this account. Change or unlink it there.");
  }
  return locked;
}

export async function run(
  args: string[],
  env: { DATABASE_URL?: string; RIOT_API_KEY?: string },
  fetchImpl?: FetchImpl,
): Promise<string> {
  const options = readOptions(args);
  // Before Riot is asked: it refuses the host, branch, login or name of any other database.
  const databaseUrl = readDatabaseUrl(env.DATABASE_URL, ENVIRONMENT);
  if (!env.RIOT_API_KEY) throw new SeedError("RIOT_API_KEY is not set.");
  const [gameName = "", tagLine = ""] = options["riot-id"].split("#");
  const riot = createRiotApiClient({ apiKey: env.RIOT_API_KEY, fetchImpl });
  const { data: account } = await riot.getAccountByRiotId(options.routing, gameName, tagLine);
  if (!account) throw new SeedError("Riot knows nobody by this Riot ID.");
  return withDb(databaseUrl, (db) =>
    options.remove ? removeAccount(db, account) : storeAccount(db, account, options.public),
  );
}

if (import.meta.main) {
  try {
    console.log(await run(process.argv.slice(2), process.env));
  } catch (error) {
    // None of these messages holds the key, the database URL or a Riot ID.
    console.error(error instanceof Error ? error.message : "The seed failed.");
    process.exitCode = 1;
  }
}
