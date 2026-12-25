import { assertLoopbackOrigin, fetchCappedText, ProviderError, type FetchImpl } from "./http.js";

export const STEAM_OPENID_ENDPOINT = "https://steamcommunity.com/openid/login";

const OPENID_NS = "http://specs.openid.net/auth/2.0";
const IDENTIFIER_SELECT = `${OPENID_NS}/identifier_select`;

/** Every field OpenID 2.0 section 10.1 allows in a positive assertion. */
const ASSERTION_FIELDS: ReadonlySet<string> = new Set([
  "openid.ns",
  "openid.mode",
  "openid.op_endpoint",
  "openid.claimed_id",
  "openid.identity",
  "openid.return_to",
  "openid.response_nonce",
  "openid.invalidate_handle",
  "openid.assoc_handle",
  "openid.signed",
  "openid.sig",
]);
const REQUIRED_SIGNED = [
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
  "assoc_handle",
];
const MAX_PARAMS = 32;
const MAX_VALUE_BYTES = 2048;
const MAX_NONCE_SKEW_MS = 5 * 60_000;

/** Accounts are numbered up to 76561202255233023, so new ones no longer start with 7656119. */
const CLAIMED_ID = /^https:\/\/steamcommunity\.com\/openid\/id\/(76561(?:19|20)\d{10})$/;
const RESPONSE_NONCE = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)Z[\x21-\x7e]*$/;

/** `URLSearchParams` keeps a repeated parameter visible, so it can be refused. */
export type SteamOpenIdParams = URLSearchParams | Readonly<Record<string, string>>;

export type SteamOpenIdResult =
  | {
      ok: true;
      steamId64: string;
      /** SHA-256 of the response nonce, in hex. The caller must store it once and refuse a repeat. */
      nonceHash: string;
    }
  | { ok: false; reason: "proof_invalid" }
  | { ok: false; reason: "provider_unavailable"; error: ProviderError };

/** Production passes no override. Local and test mode may only point at this machine. */
function resolveEndpoint(override: string | undefined): string {
  if (override === undefined) return STEAM_OPENID_ENDPOINT;
  assertLoopbackOrigin(override);
  return override;
}

export function buildSteamAuthorizeUrl({
  returnTo,
  realm,
  opEndpointOverride,
}: {
  returnTo: string;
  realm: string;
  opEndpointOverride?: string;
}): string {
  const query = new URLSearchParams({
    "openid.ns": OPENID_NS,
    "openid.mode": "checkid_setup",
    "openid.claimed_id": IDENTIFIER_SELECT,
    "openid.identity": IDENTIFIER_SELECT,
    "openid.return_to": returnTo,
    "openid.realm": realm,
  });
  return `${resolveEndpoint(opEndpointOverride)}?${query.toString()}`;
}

/** The fields by name, or null when one is repeated, unknown or oversized. */
function readFields(params: SteamOpenIdParams): Map<string, string> | null {
  const entries = params instanceof URLSearchParams ? [...params] : Object.entries(params);
  const fields = new Map(entries);
  if (entries.length > MAX_PARAMS || fields.size !== entries.length) return null;
  const encoder = new TextEncoder();
  const allowed = entries.every(
    ([name, value]) =>
      ASSERTION_FIELDS.has(name) && encoder.encode(value).byteLength <= MAX_VALUE_BYTES,
  );
  return allowed ? fields : null;
}

function isFreshNonce(nonce: string, now: Date): boolean {
  const timestamp = RESPONSE_NONCE.exec(nonce)?.[1];
  if (timestamp === undefined) return false;
  const issuedAt = new Date(`${timestamp}.000Z`);
  // Date.parse rolls 30 February over to March; a real timestamp survives the round trip.
  if (Number.isNaN(issuedAt.getTime()) || issuedAt.toISOString() !== `${timestamp}.000Z`) {
    return false;
  }
  return Math.abs(now.getTime() - issuedAt.getTime()) <= MAX_NONCE_SKEW_MS;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Verifies a Steam sign-in. `params` holds only the `openid.*` fields: the caller
 * takes its own parameters, such as `state`, out first. Everything that can be
 * refused locally is refused before Steam is called.
 */
export async function verifySteamOpenId({
  params,
  expectedReturnTo,
  now = new Date(),
  fetchImpl,
  opEndpointOverride,
}: {
  params: SteamOpenIdParams;
  expectedReturnTo: string;
  now?: Date;
  fetchImpl?: FetchImpl;
  opEndpointOverride?: string;
}): Promise<SteamOpenIdResult> {
  const endpoint = resolveEndpoint(opEndpointOverride);
  const invalid = { ok: false, reason: "proof_invalid" } as const;

  const fields = readFields(params);
  if (fields === null) return invalid;

  const claimedId = fields.get("openid.claimed_id") ?? "";
  const steamId64 = CLAIMED_ID.exec(claimedId)?.[1];
  const signed = (fields.get("openid.signed") ?? "").split(",");
  const nonce = fields.get("openid.response_nonce") ?? "";
  if (
    fields.get("openid.mode") !== "id_res" ||
    fields.get("openid.ns") !== OPENID_NS ||
    fields.get("openid.op_endpoint") !== endpoint ||
    fields.get("openid.return_to") !== expectedReturnTo ||
    fields.get("openid.identity") !== claimedId ||
    steamId64 === undefined ||
    !REQUIRED_SIGNED.every((name) => signed.includes(name)) ||
    !isFreshNonce(nonce, now)
  ) {
    return invalid;
  }

  const body = new URLSearchParams([...fields]);
  body.set("openid.mode", "check_authentication");
  let answer: string;
  try {
    answer = await fetchCappedText({
      provider: "steam",
      operation: "check_authentication",
      url: endpoint,
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: body.toString(),
      timeoutMs: 5000,
      maxBytes: 4096,
      fetchImpl,
    });
  } catch (error) {
    if (error instanceof ProviderError) return { ok: false, reason: "provider_unavailable", error };
    throw error;
  }

  // One verdict only: an answer that says both true and false proves nothing.
  const verdicts = answer.split(/\r?\n/).filter((line) => line.startsWith("is_valid:"));
  if (verdicts.length !== 1 || verdicts[0] !== "is_valid:true") return invalid;
  return { ok: true, steamId64, nonceHash: await sha256Hex(nonce) };
}
