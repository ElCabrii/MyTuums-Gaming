import type { Locale } from "@mytuums-gaming/contract";
import names from "./riot-names.json" with { type: "json" };

/**
 * The names that Riot gives champions and traits, in English and then in French where it differs.
 * `sync-ddragon` writes the file. It holds only what `nameFromId` gets wrong in either language.
 */
const NAMES = new Map<string, string[]>(Object.entries(names));

/**
 * A name made from an ID, such as "AurelionSol", "TFT19_Bruiser" or "DA_Bruiser19": right for most
 * champions, and the best there is for a set that came out since the last sync. After a change here,
 * sync every set of the file again: a name that this got right is not in it.
 */
export const nameFromId = (id: string) =>
  id.replace(/^(?:TFT\d*|DA)_|\d+$/g, "").replace(/(?<=\p{Ll})(?=\p{Lu})/gu, " ");

export function riotName(id: string, locale: Locale): string {
  const [en = nameFromId(id), fr = en] = NAMES.get(id) ?? [];
  return locale === "fr" ? fr : en;
}
