import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJson,
  fetchCappedJsonResponse,
  ProviderError,
  type FetchImpl,
} from "./http.js";

/** All from https://api.faceit.com/auth/v1/openid_configuration. */
const FACEIT_ISSUER = "https://api.faceit.com/auth";
const FACEIT_AUTHORIZE_URL = "https://accounts.faceit.com";
const FACEIT_TOKEN_URL = `${FACEIT_ISSUER}/v1/oauth/token`;
const FACEIT_USERINFO_URL = `${FACEIT_ISSUER}/v1/resources/userinfo`;

/** Two calls must fit in the 12 seconds that MyTuums gives `linkAccount`. */
const TIMEOUT_MS = 5000;
const MAX_BYTES = 32 * 1024;
/** How far behind ours the clock of FACEIT may be. */
const CLOCK_SKEW_SECONDS = 60;

/** The refresh token that can also come is not even read. */
const tokenSchema = z.union([
  z.object({ access_token: z.string().min(1), id_token: z.string().optional() }),
  z.object({ error: z.string() }),
]);
const idTokenSchema = z.object({
  iss: z.literal(FACEIT_ISSUER),
  aud: z.union([z.string(), z.array(z.string()).min(1)]),
  exp: z.number(),
  sub: z.string(),
  guid: z.string(),
  /** FACEIT leaves it out (seen 2026-12-30), although the sign-in sends one. */
  nonce: z.string().optional(),
});
/** Whatever else FACEIT may add, such as an email, is dropped here. */
const userinfoSchema = z.object({
  guid: z.uuid(),
  nickname: z
    .string()
    .regex(/^[A-Za-z0-9_-]{1,32}$/)
    .nullable()
    .catch(null),
});

/** `nickname` is null when FACEIT gave none that an address can hold. */
export type FaceitSignInResult =
  | { ok: true; playerId: string; nickname: string | null }
  | { ok: false; reason: "proof_invalid" }
  | { ok: false; reason: "provider_unavailable"; error: ProviderError };

/** Production passes no override. Local and test mode may only point at this machine. */
function resolveEndpoint(override: string | undefined, endpoint: string): string {
  if (override === undefined) return endpoint;
  assertLoopbackOrigin(override);
  return override;
}

/** Asks for `openid` alone: `profile` and `email` would add data that we have no use for. */
export function buildFaceitAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  nonce,
  codeChallenge,
  authorizeUrlOverride,
}: {
  clientId: string;
  redirectUri: string;
  state: string;
  nonce: string;
  codeChallenge: string;
  authorizeUrlOverride?: string;
}): string {
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    // Without it FACEIT answers the window that opened its page, and there is none.
    redirect_popup: "true",
  });
  return `${resolveEndpoint(authorizeUrlOverride, FACEIT_AUTHORIZE_URL)}?${query.toString()}`;
}

/**
 * True when the ID token is about this player, made for us alone, and has not ended. It came straight
 * from FACEIT over TLS, which OpenID Connect Core 3.1.3.7 accepts in place of checking its signature.
 */
function isIdTokenFor(
  idToken: string | undefined,
  { clientId, nonce, playerId }: { clientId: string; nonce: string; playerId: string },
): boolean {
  try {
    const payload = idToken?.split(".")[1] ?? "";
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const json = new TextDecoder().decode(Uint8Array.from(binary, (char) => char.charCodeAt(0)));
    const claims = idTokenSchema.parse(JSON.parse(json));
    return (
      [claims.aud].flat().every((audience) => audience === clientId) &&
      claims.exp + CLOCK_SKEW_SECONDS > Date.now() / 1000 &&
      claims.sub === playerId &&
      claims.guid === playerId &&
      (claims.nonce === undefined || claims.nonce === nonce)
    );
  } catch {
    return false;
  }
}

/**
 * Exchanges the code of a FACEIT sign-in for the player it proves, and forgets every token.
 * `issuer` is the `iss` of the return address (RFC 9207), which FACEIT always sends, so a code that
 * another service issued never reaches FACEIT. `redirectUri` is the one of `buildFaceitAuthorizeUrl`.
 */
export async function exchangeFaceitCode({
  clientId,
  clientSecret,
  code,
  issuer,
  redirectUri,
  codeVerifier,
  expectedNonce,
  tokenUrlOverride,
  userinfoUrlOverride,
  fetchImpl,
}: {
  clientId: string;
  clientSecret: string;
  code: string;
  issuer: string | undefined;
  redirectUri: string;
  codeVerifier: string;
  expectedNonce: string;
  tokenUrlOverride?: string;
  userinfoUrlOverride?: string;
  fetchImpl?: FetchImpl;
}): Promise<FaceitSignInResult> {
  const tokenUrl = resolveEndpoint(tokenUrlOverride, FACEIT_TOKEN_URL);
  const userinfoUrl = resolveEndpoint(userinfoUrlOverride, FACEIT_USERINFO_URL);
  const invalid = { ok: false, reason: "proof_invalid" } as const;
  if (issuer !== FACEIT_ISSUER) return invalid;

  const credentials = [clientId, clientSecret].map(encodeURIComponent).join(":");
  const limits = { provider: "faceit", timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES } as const;
  try {
    const operation = "oauth_token";
    const { data: tokens } = await fetchCappedJsonResponse({
      ...limits,
      operation,
      url: tokenUrl,
      method: "POST",
      headers: {
        Authorization: `Basic ${btoa(credentials)}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        code,
        redirect_uri: redirectUri,
        code_verifier: codeVerifier,
      }).toString(),
      acceptStatus: 400,
      fetchImpl,
      schema: tokenSchema,
    });
    if ("error" in tokens) {
      // Any other error is about our client, and must not blame the person's sign-in.
      if (tokens.error === "invalid_grant") return invalid;
      throw new ProviderError({
        provider: "faceit",
        operation,
        code: "BAD_RESPONSE",
        status: 400,
      });
    }
    const { guid: playerId, nickname } = await fetchCappedJson({
      ...limits,
      operation: "oauth_userinfo",
      url: userinfoUrl,
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      fetchImpl,
      schema: userinfoSchema,
    });
    const expected = { clientId, nonce: expectedNonce, playerId };
    return isIdTokenFor(tokens.id_token, expected) ? { ok: true, playerId, nickname } : invalid;
  } catch (error) {
    if (error instanceof ProviderError) return { ok: false, reason: "provider_unavailable", error };
    throw error;
  }
}
