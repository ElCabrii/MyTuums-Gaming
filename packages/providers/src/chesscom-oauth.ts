import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJsonResponse,
  ProviderError,
  type FetchImpl,
} from "./http.js";

/** All from https://oauth.chess.com/.well-known/openid-configuration, which lists no userinfo endpoint. */
const ISSUER = "https://oauth.chess.com";
const AUTHORIZE_URL = `${ISSUER}/authorize`;
const TOKEN_URL = `${ISSUER}/token`;
/** `profile` is for `preferred_username`. Never `email`, `chess.*` or anything else. */
const SCOPE = "openid profile";

const TIMEOUT_MS = 5000;
const MAX_BYTES = 32 * 1024;
const CLOCK_SKEW_SECONDS = 60;

/** The access and refresh tokens that also come are not even read. */
const tokenSchema = z.union([
  z.object({ id_token: z.string().min(1) }),
  z.object({ error: z.string() }),
]);
const claimsSchema = z.object({
  iss: z.literal(ISSUER),
  aud: z.union([z.string(), z.array(z.string()).min(1)]),
  azp: z.string().optional(),
  exp: z.number(),
  nonce: z.string(),
  // Refused and not stripped, as a name would be: it identifies the account, and Postgres takes no NUL.
  sub: z
    .string()
    .min(1)
    .max(255)
    .refine((sub) => !sub.includes("\0")),
  preferred_username: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/),
});

export type ChesscomSignInResult =
  | { ok: true; subject: string; username: string }
  | { ok: false; reason: "proof_invalid" }
  | { ok: false; reason: "provider_unavailable"; error: ProviderError };

function resolveEndpoint(override: string | undefined, endpoint: string): string {
  if (override === undefined) return endpoint;
  assertLoopbackOrigin(override);
  return override;
}

export function buildChesscomAuthorizeUrl({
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
    scope: SCOPE,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
  });
  return `${resolveEndpoint(authorizeUrlOverride, AUTHORIZE_URL)}?${query.toString()}`;
}

/**
 * Who signed in, or null. The ID token came straight from Chess.com over TLS, which OpenID Connect
 * Core 3.1.3.7 accepts in place of checking its signature.
 */
function readIdToken(idToken: string, clientId: string, nonce: string) {
  try {
    const payload = (idToken.split(".")[1] ?? "").replaceAll("-", "+").replaceAll("_", "/");
    const bytes = Uint8Array.from(atob(payload), (char) => char.charCodeAt(0));
    const claims = claimsSchema.parse(JSON.parse(new TextDecoder().decode(bytes)));
    const isOurs =
      // We trust no other audience, so a token that is also for another one is not for us.
      [claims.aud].flat().every((audience) => audience === clientId) &&
      (claims.azp === undefined || claims.azp === clientId) &&
      claims.nonce === nonce &&
      claims.exp + CLOCK_SKEW_SECONDS > Date.now() / 1000;
    return isOurs ? { subject: claims.sub, username: claims.preferred_username } : null;
  } catch {
    return null;
  }
}

/** Exchanges the code of a sign-in for the account it proves, and forgets every token. */
export async function exchangeChesscomCode({
  clientId,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
  expectedNonce,
  tokenUrlOverride,
  fetchImpl,
}: {
  clientId: string;
  /** Absent for a public client: the discovery document allows `none`. */
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier: string;
  expectedNonce: string;
  tokenUrlOverride?: string;
  fetchImpl?: FetchImpl;
}): Promise<ChesscomSignInResult> {
  const provider = "chesscom";
  const operation = "oauth_token";
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: redirectUri,
    code_verifier: codeVerifier,
  });
  if (clientSecret) form.set("client_secret", clientSecret);
  try {
    const { data } = await fetchCappedJsonResponse({
      provider,
      operation,
      url: resolveEndpoint(tokenUrlOverride, TOKEN_URL),
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
      timeoutMs: TIMEOUT_MS,
      maxBytes: MAX_BYTES,
      acceptStatus: 400,
      fetchImpl,
      schema: tokenSchema,
    });
    if ("error" in data) {
      if (data.error === "invalid_grant") return { ok: false, reason: "proof_invalid" };
      throw new ProviderError({ provider, operation, code: "BAD_RESPONSE", status: 400 });
    }
    const owner = readIdToken(data.id_token, clientId, expectedNonce);
    return owner ? { ok: true, ...owner } : { ok: false, reason: "proof_invalid" };
  } catch (error) {
    if (error instanceof ProviderError) return { ok: false, reason: "provider_unavailable", error };
    throw error;
  }
}
