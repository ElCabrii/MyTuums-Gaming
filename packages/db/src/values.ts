/** 96 random bits as 16 base64url characters: the contract's `opaqueIdSchema`. */
export function newId(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString("base64url");
}

/** Postgres text cannot hold NUL, and one in a provider's name would fail the whole write. */
export function stripNul(text: string): string {
  return text.replaceAll("\0", "");
}
