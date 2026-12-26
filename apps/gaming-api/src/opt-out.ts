import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { localeSchema, type Locale } from "@mytuums-gaming/contract";
import {
  detachMatches,
  lockLink,
  newId,
  schema,
  withGamingDb,
  type Database,
  type Transaction,
} from "@mytuums-gaming/db";
import { and, eq, inArray, sql } from "drizzle-orm";
import * as z from "zod";
import type { GamingBindings, GamingConfig } from "./config.js";

// Opting out: the sign-in of someone without a session, the journal, and what it deletes.

const { endedLink, platformAccount, privacyEpoch, suppression } = schema;

/** Whose IDs the PUUIDs are, as `platform_account.id_namespace` has it by default. */
export const RIOT_NAMESPACE = "global";
/**
 * Which `PRIVACY_HMAC_KEY` made a hash.
 * shortcut: one key at a time. To replace it, raise this and keep the old key for 90 days, to
 * find the accounts of the journal, and for longer to clear its `suppression` rows on a new link.
 */
const KEY_VERSION = 1;

/** From reading Riot's page to confirming on ours. Riot's code ends sooner. */
const STATE_LIFETIME_MS = 30 * 60_000;
const JOURNAL = `opt-out/riot/${RIOT_NAMESPACE}/${KEY_VERSION}/`;
/** Each one reads every Riot account. The rest waits for the next minute. */
const REPLAYS_PER_RUN = 10;

/** A keyed hash for one purpose, so that what one use shows is worth nothing to another. */
const keyed = (key: string, purpose: string, ...parts: string[]) =>
  createHmac("sha256", key)
    .update(JSON.stringify([purpose, ...parts]))
    .digest("base64url");

/** What `suppression` and the journal know an account by. */
export const hashRiotAccount = (key: string, puuid: string) =>
  keyed(key, "account", "riot", RIOT_NAMESPACE, puuid);

/**
 * The `state` of an opt-out: the language, when it ends, something random, and a signature. The
 * PKCE verifier is made from it with the key, so nothing is stored, and whoever sees the address
 * of the sign-in still cannot redeem its code elsewhere.
 */
export function createOptOutState(key: string, locale: Locale): string {
  const claims = `${locale}.${Date.now() + STATE_LIFETIME_MS}.${newId()}`;
  return `${claims}.${keyed(key, "opt-out state", claims)}`;
}

/** The language of a state that we made and that has not ended, or null. */
export function readOptOutState(key: string, state: string): Locale | null {
  const end = state.lastIndexOf(".");
  const claims = state.slice(0, end);
  const bytes = new TextEncoder();
  const given = bytes.encode(state.slice(end + 1));
  const expected = bytes.encode(keyed(key, "opt-out state", claims));
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [locale, endsAt] = claims.split(".");
  return Number(endsAt) > Date.now() ? (localeSchema.safeParse(locale).data ?? null) : null;
}

/** The secrets of the sign-in that `state` belongs to. */
export function optOutSecrets(key: string, state: string) {
  const codeVerifier = keyed(key, "opt-out verifier", state);
  return {
    codeVerifier,
    codeChallenge: createHash("sha256").update(codeVerifier).digest("base64url"),
    nonce: keyed(key, "opt-out nonce", state),
  };
}

/**
 * Makes everything that is about one Riot account wait for each other until the transaction ends.
 * Take it after `lockLink` of a new link, and before the row of the account.
 */
async function lockRiotAccount(tx: Transaction, accountHmac: string): Promise<void> {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${accountHmac}, 0))`);
}

const isSuppressed = (accountHmacs: string[]) =>
  and(
    eq(suppression.provider, "riot"),
    eq(suppression.idNamespace, RIOT_NAMESPACE),
    eq(suppression.keyVersion, KEY_VERSION),
    inArray(suppression.accountHmac, accountHmacs),
  );

/**
 * Ends an earlier opt-out. Only for a link that is being made, whose owner has just signed in at
 * Riot and agreed again.
 */
export async function clearSuppression(tx: Transaction, key: string, puuid: string): Promise<void> {
  const accountHmac = hashRiotAccount(key, puuid);
  await lockRiotAccount(tx, accountHmac);
  await tx.delete(suppression).where(isSuppressed([accountHmac]));
}

const riotAccounts = and(
  eq(platformAccount.provider, "riot"),
  eq(platformAccount.idNamespace, RIOT_NAMESPACE),
);

/** The caller holds the account's lock. Changes nothing the second time. */
async function suppress(
  tx: Transaction,
  accountHmac: string,
  account: { id: string; linkId: string } | undefined,
): Promise<void> {
  await tx
    .insert(suppression)
    .values({
      provider: "riot",
      idNamespace: RIOT_NAMESPACE,
      keyVersion: KEY_VERSION,
      accountHmac,
    })
    .onConflictDoNothing();
  if (!account) return;
  const { id, linkId } = account;
  const row = eq(platformAccount.id, id);
  // In the order of an unlink, which may be deleting the same account right now.
  await lockLink(tx, linkId);
  const locked = await tx
    .select({ id: platformAccount.id })
    .from(platformAccount)
    .where(row)
    .for("update");
  if (locked.length === 0) return;
  await tx.insert(endedLink).values({ linkId }).onConflictDoNothing();
  await detachMatches(tx, id);
  await tx.delete(platformAccount).where(row);
  await tx.update(privacyEpoch).set({ epoch: sql`${privacyEpoch.epoch} + 1` });
}

/** The name holds all that a replay needs, so that a sweep lists the journal and reads nothing. */
const journalName = (accountHmac: string, optedOutAt: Date) =>
  `${JOURNAL}${accountHmac}/${optedOutAt.getTime()}.json`;
const journalNameSchema = z.tuple([
  z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  z.string().regex(/^\d{13}\.json$/),
]);

/**
 * Carries out an opt-out. The journal comes first: once it is written, the Cron finishes what is
 * cut off here, and repeats it on a database that was restored to an earlier day.
 */
export async function optOut(
  context: { config: GamingConfig; bindings: GamingBindings; call: { deadline: string } },
  key: string,
  puuid: string,
): Promise<void> {
  const accountHmac = hashRiotAccount(key, puuid);
  const optedOutAt = new Date();
  await context.bindings.STATE_BUCKET.put(
    journalName(accountHmac, optedOutAt),
    JSON.stringify({
      idNamespace: RIOT_NAMESPACE,
      keyVersion: KEY_VERSION,
      accountHmac,
      optedOutAt: optedOutAt.toISOString(),
    }),
  );
  await withGamingDb(context, (db) =>
    db.transaction(async (tx) => {
      await lockRiotAccount(tx, accountHmac);
      const [account] = await tx
        .select({ id: platformAccount.id, linkId: platformAccount.linkId })
        .from(platformAccount)
        .where(and(riotAccounts, eq(platformAccount.providerAccountId, puuid)));
      await suppress(tx, accountHmac, account);
    }),
  );
}

interface JournalEntry {
  name: string;
  accountHmac: string;
  optedOutAt: Date;
}

/** False when the account was linked again since, which ended that opt-out. */
function replay(db: Database, key: string, entry: JournalEntry): Promise<boolean> {
  const { accountHmac, optedOutAt } = entry;
  return db.transaction(async (tx) => {
    // No link of this account can be made from here to the commit.
    await lockRiotAccount(tx, accountHmac);
    // shortcut: the hash finds the account only by hashing them all; store it with each account
    // when a restore has more to replay than a few minutes of the Cron can take.
    const accounts = await tx
      .select({
        id: platformAccount.id,
        linkId: platformAccount.linkId,
        linkedAt: platformAccount.linkedAt,
        puuid: platformAccount.providerAccountId,
      })
      .from(platformAccount)
      .where(riotAccounts);
    const account = accounts.find(({ puuid }) => hashRiotAccount(key, puuid) === accountHmac);
    if (account && account.linkedAt > optedOutAt) return false;
    await suppress(tx, accountHmac, account);
    return true;
  });
}

/**
 * Repeats each opt-out of the journal that the database does not know: one that was cut off, or
 * all since the moment that a restored database is from. An entry whose account was linked again
 * is deleted, because it would otherwise be looked at every minute.
 */
export async function replayOptOuts({
  config,
  bindings: { STATE_BUCKET: journal },
}: {
  config: GamingConfig;
  bindings: GamingBindings;
}): Promise<void> {
  const key = config.PRIVACY_HMAC_KEY;
  if (!key) return;
  const ended: string[] = [];
  let left = REPLAYS_PER_RUN;
  let cursor: string | undefined;
  do {
    const page = await journal.list({ prefix: JOURNAL, cursor });
    const entries = page.objects.flatMap(({ key: name }): JournalEntry[] => {
      const parts = journalNameSchema.safeParse(name.slice(JOURNAL.length).split("/")).data;
      if (!parts) return [];
      const [accountHmac, file] = parts;
      return [{ name, accountHmac, optedOutAt: new Date(Number.parseInt(file, 10)) }];
    });
    if (entries.length > 0) {
      await withGamingDb({ config }, async (db) => {
        const stored = await db
          .select({ accountHmac: suppression.accountHmac })
          .from(suppression)
          .where(isSuppressed(entries.map(({ accountHmac }) => accountHmac)));
        const known = new Set(stored.map(({ accountHmac }) => accountHmac));
        for (const entry of entries) {
          if (left === 0) return;
          if (known.has(entry.accountHmac)) continue;
          left -= 1;
          if (await replay(db, key, entry)) known.add(entry.accountHmac);
          else ended.push(entry.name);
        }
      });
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined && left > 0);
  if (ended.length > 0) await journal.delete(ended);
}
