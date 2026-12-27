import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { nameFromId } from "../src/riot-names.ts";

// `pnpm --filter @mytuums-gaming/stats-web sync-ddragon`: adds the names of the newest Data Dragon,
// Riot's public game data, to src/riot-names.json. Run it when a champion or a TFT set comes out, and
// commit the file: no visitor and no Worker ever asks Data Dragon. `--version=16.22.1` reads an older
// one, for sets that the newest has dropped.

/** English, then French where it differs. */
export type RiotNames = Record<string, string[]>;

const ORIGIN = "https://ddragon.leagueoflegends.com";
const FILE = join(import.meta.dirname, "../src/riot-names.json");
/**
 * TFT's sets from 16 on, the oldest that a match of the last 13 months can be of. An older file also
 * has tutorials and sets that came back for an event, which would only make the Worker larger.
 */
const TRAIT_ID = /^(?:(?:TFT|Set)(?:1[6-9]|[2-9]\d)|DA)_/;

/**
 * Adds to `known`, and removes nothing because Data Dragon dropped it: a match is kept for 13 months,
 * and Data Dragon forgets a set after a few. What it still names is replaced by what it says now.
 */
export function mergeNames(known: RiotNames, en: Map<string, string>, fr: Map<string, string>) {
  const merged = new Map(Object.entries(known));
  for (const [id, name] of en) {
    const french = fr.get(id) ?? name;
    const guess = nameFromId(id);
    if (name === guess && french === guess) merged.delete(id);
    else merged.set(id, french === name ? [name] : [name, french]);
  }
  return Object.fromEntries([...merged].sort(([a], [b]) => (a < b ? -1 : 1)));
}

async function read<T>(path: string): Promise<T> {
  const response = await fetch(`${ORIGIN}${path}`, { signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`Data Dragon answered ${response.status} for ${path}.`);
  // SAFETY: a list of versions, or a file whose entries `readNames` checks.
  return (await response.json()) as T;
}

async function readNames(version: string, language: "en_US" | "fr_FR") {
  const names = new Map<string, string>();
  for (const file of ["champion", "tft-trait"]) {
    const path = `/cdn/${version}/data/${language}/${file}.json`;
    const { data } = await read<{ data: Record<string, { id?: string; name?: string }> }>(path);
    for (const { id, name } of Object.values(data)) {
      if (!id || !name) throw new Error(`An entry of ${path} has no ID or no name.`);
      if (file === "champion" || TRAIT_ID.test(id)) names.set(id, name.trim());
    }
  }
  // match-v5 writes this one champion in another way than Data Dragon.
  const fiddlesticks = names.get("Fiddlesticks");
  if (fiddlesticks) names.set("FiddleSticks", fiddlesticks);
  return names;
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { version: { type: "string" } } });
  const version = values.version ?? (await read<string[]>("/api/versions.json"))[0];
  if (!version) throw new Error("Data Dragon lists no version.");
  const [en, fr] = await Promise.all([readNames(version, "en_US"), readNames(version, "fr_FR")]);
  // SAFETY: only this script writes the file.
  const known = JSON.parse(await readFile(FILE, "utf8")) as RiotNames;
  const merged = mergeNames(known, en, fr);
  const lines = Object.entries(merged).map(
    ([id, names]) =>
      `  ${JSON.stringify(id)}: [${names.map((it) => JSON.stringify(it)).join(", ")}]`,
  );
  await writeFile(FILE, `{\n${lines.join(",\n")}\n}\n`);
  console.log(
    `Data Dragon ${version}: ${en.size} names read, ${Object.keys(known).length} entries before, ` +
      `${lines.length} now.`,
  );
}
