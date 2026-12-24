/** Random text switches case every couple of letters; a name is made of whole words. */
function looksRandom(letters: string): boolean {
  const words = letters.match(/[A-Z]?[a-z]+|[A-Z]+/g) ?? [];
  return letters.length >= 12 && letters.length / words.length < 4;
}

/**
 * True for a name written in code: "linkAccount", "ALREADY_LINKED", "TimeoutError".
 * It allows no digit, "-", space, "/" or "@", so SteamIDs, link IDs, PUUIDs, URLs
 * and free text fail.
 * shortcut: a judgment on the text alone, so a one-word display name passes; the
 * closed field list in events.ts is what keeps display names out.
 */
export function isCodeWord(text: string): boolean {
  return /^[A-Za-z][A-Za-z_]{0,47}$/.test(text) && !looksRandom(text.replaceAll("_", ""));
}
