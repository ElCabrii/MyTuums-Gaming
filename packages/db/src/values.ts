/** 96 random bits as 16 base64url characters: the contract's `opaqueIdSchema`. */
export function newId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
}

/**
 * `platform_account.search_key` of a Riot ID. Write it and look it up with this function only:
 * Postgres does not lower-case every letter as JavaScript does.
 */
export const riotSearchKey = (gameName: string, tagLine: string) =>
  `${gameName.trim()}#${tagLine.trim()}`.toLowerCase().normalize("NFC");
