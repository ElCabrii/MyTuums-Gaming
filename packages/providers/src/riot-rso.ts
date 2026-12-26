import * as z from "zod";
import {
  assertLoopbackOrigin,
  fetchCappedJson,
  fetchCappedJsonResponse,
  ProviderError,
  type FetchImpl,
} from "./http.js";
import { riotAccountSchema, type RiotAccount } from "./riot-account.js";

/** All from https://auth.riotgames.com/.well-known/openid-configuration. */
const RIOT_ISSUER = "https://auth.riotgames.com";
const RIOT_AUTHORIZE_URL = `${RIOT_ISSUER}/authorize`;
const RIOT_TOKEN_URL = `${RIOT_ISSUER}/token`;
/** Each regional host gives the same answer. */
const RIOT_ACCOUNT_ORIGIN = "https://americas.api.riotgames.com";

/** Two calls must fit in the 12 seconds that MyTuums gives `linkAccount`. */
const TIMEOUT_MS = 5000;
const MAX_BYTES = 32 * 1024;
const ASSERTION_LIFETIME_SECONDS = 60;
/** How far behind ours the clock of Riot may be. */
const CLOCK_SKEW_SECONDS = 60;

/** The refresh token that Riot also sends is not even read. */
const tokenSchema = z.union([
  z.object({ access_token: z.string().min(1), id_token: z.string().optional() }),
  z.object({ error: z.string() }),
]);
const idTokenSchema = z.object({
  iss: z.literal(RIOT_ISSUER),
  aud: z.union([z.string(), z.array(z.string())]),
  nonce: z.string(),
  exp: z.number(),
});

const keyPart = z.string();
/** Only what a key needs: `use`, `alg` or `key_ops` could make Web Crypto refuse a good one. */
const jwkSchema = z.discriminatedUnion("kty", [
  z.object({
    kty: z.literal("EC"),
    crv: z.literal("P-256"),
    x: keyPart,
    y: keyPart,
    d: keyPart,
  }),
  z.object({
    kty: z.literal("RSA"),
    n: keyPart,
    e: keyPart,
    d: keyPart,
    p: keyPart,
    q: keyPart,
    dp: keyPart,
    dq: keyPart,
    qi: keyPart,
  }),
]);
const kidSchema = z.object({ kid: z.string().optional() });

const ALGORITHMS = {
  ES256: { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" },
  RS256: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
} as const;

export type RiotSignInResult =
  | ({ ok: true } & RiotAccount)
  | { ok: false; reason: "proof_invalid" }
  | { ok: false; reason: "provider_unavailable"; error: ProviderError };

/** Production passes no override. Local and test mode may only point at this machine. */
function resolveEndpoint(override: string | undefined, endpoint: string): string {
  if (override === undefined) return endpoint;
  assertLoopbackOrigin(override);
  return override;
}

/** Never asks for `offline_access`: one sign-in proves who it is, and nothing more is needed. */
export function buildRiotAuthorizeUrl({
  clientId,
  redirectUri,
  state,
  codeChallenge,
  nonce,
  locale,
  authorizeUrlOverride,
}: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge?: string;
  nonce?: string;
  /** The language of Riot's page, such as "fr". */
  locale?: string;
  authorizeUrlOverride?: string;
}): string {
  const endpoint = resolveEndpoint(authorizeUrlOverride, RIOT_AUTHORIZE_URL);
  const query = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid",
    state,
  });
  if (codeChallenge !== undefined) {
    query.set("code_challenge", codeChallenge);
    query.set("code_challenge_method", "S256");
  }
  if (nonce !== undefined) query.set("nonce", nonce);
  if (locale !== undefined) query.set("ui_locales", locale);
  return `${endpoint}?${query.toString()}`;
}

function base64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

async function importSigningKey(pemOrJwk: string) {
  const text = pemOrJwk.trim();
  try {
    if (text.startsWith("{")) {
      const parsed: unknown = JSON.parse(text);
      const jwk = jwkSchema.parse(parsed);
      const alg = jwk.kty === "EC" ? "ES256" : "RS256";
      const key = await crypto.subtle.importKey("jwk", jwk, ALGORITHMS[alg], false, ["sign"]);
      return { alg, key, kid: kidSchema.parse(parsed).kid } as const;
    }
    // A secret that was pasted on one line holds "\n" as two characters.
    const body = text.replace(/-----[^-]+-----|\\n|\s/g, "");
    const der = Uint8Array.from(atob(body), (char) => char.charCodeAt(0));
    const load = (alg: keyof typeof ALGORITHMS) =>
      crypto.subtle.importKey("pkcs8", der, ALGORITHMS[alg], false, ["sign"]);
    const ecKey = await load("ES256").catch(() => null);
    if (ecKey !== null) return { alg: "ES256", key: ecKey, kid: undefined } as const;
    return { alg: "RS256", key: await load("RS256"), kid: undefined } as const;
  } catch {
    // Without the cause: a parser's message can quote the key.
    throw new Error("The Riot client key must be PKCS#8 PEM or a private JWK, P-256 or RSA.");
  }
}

/**
 * Proves that we are the client (RFC 7523), for a minute and once. Riot also hands out a token
 * that lasts 100 years; that one would be a password.
 */
async function signClientAssertion(clientId: string, pemOrJwk: string): Promise<string> {
  const { alg, key, kid } = await importSigningKey(pemOrJwk);
  const encoder = new TextEncoder();
  const encode = (part: string) => base64Url(encoder.encode(part));
  const issuedAt = Math.floor(Date.now() / 1000);
  const header = encode(JSON.stringify({ alg, typ: "JWT", kid }));
  const claims = encode(
    JSON.stringify({
      iss: clientId,
      sub: clientId,
      aud: RIOT_ISSUER,
      jti: crypto.randomUUID(),
      iat: issuedAt,
      exp: issuedAt + ASSERTION_LIFETIME_SECONDS,
    }),
  );
  const signature = await crypto.subtle.sign(
    ALGORITHMS[alg],
    key,
    encoder.encode(`${header}.${claims}`),
  );
  return `${header}.${claims}.${base64Url(new Uint8Array(signature))}`;
}

/**
 * True when the ID token answers the sign-in that sent `nonce` and has not ended. It came straight from Riot over
 * TLS, which OpenID Connect Core 3.1.3.7 accepts in place of checking its signature.
 */
function isIdTokenFor(idToken: string | undefined, clientId: string, nonce: string): boolean {
  try {
    const payload = idToken?.split(".")[1] ?? "";
    const json = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const claims = idTokenSchema.parse(JSON.parse(json));
    return (
      [claims.aud].flat().includes(clientId) &&
      claims.nonce === nonce &&
      claims.exp + CLOCK_SKEW_SECONDS > Date.now() / 1000
    );
  } catch {
    return false;
  }
}

/**
 * Exchanges the code of a Riot sign-in for the account it proves, and forgets every token.
 * `redirectUri` is the one of `buildRiotAuthorizeUrl`, letter for letter. The private key is
 * preferred over the secret, whichever of the two Riot granted. Throws only when neither is
 * usable, which is our own mistake and not an answer about the person.
 */
export async function exchangeRiotCode({
  clientId,
  privateKeyPemOrJwk,
  clientSecret,
  code,
  redirectUri,
  codeVerifier,
  expectedNonce,
  tokenUrlOverride,
  accountOriginOverride,
  fetchImpl,
}: {
  clientId: string;
  privateKeyPemOrJwk?: string;
  clientSecret?: string;
  code: string;
  redirectUri: string;
  codeVerifier?: string;
  expectedNonce?: string;
  tokenUrlOverride?: string;
  accountOriginOverride?: string;
  fetchImpl?: FetchImpl;
}): Promise<RiotSignInResult> {
  const tokenUrl = resolveEndpoint(tokenUrlOverride, RIOT_TOKEN_URL);
  const accountOrigin = resolveEndpoint(accountOriginOverride, RIOT_ACCOUNT_ORIGIN);
  const invalid = { ok: false, reason: "proof_invalid" } as const;

  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirectUri,
  });
  if (codeVerifier !== undefined) form.set("code_verifier", codeVerifier);
  const headers = new Map([["Content-Type", "application/x-www-form-urlencoded"]]);
  if (privateKeyPemOrJwk) {
    form.set("client_assertion_type", "urn:ietf:params:oauth:client-assertion-type:jwt-bearer");
    form.set("client_assertion", await signClientAssertion(clientId, privateKeyPemOrJwk));
  } else if (clientSecret) {
    headers.set("Authorization", `Basic ${btoa(`${clientId}:${clientSecret}`)}`);
  } else {
    throw new Error("Riot sign-in needs a client key or a client secret.");
  }

  const limits = { provider: "riot", timeoutMs: TIMEOUT_MS, maxBytes: MAX_BYTES } as const;
  try {
    const operation = "rso_token";
    const { data: tokens } = await fetchCappedJsonResponse({
      ...limits,
      operation,
      url: tokenUrl,
      method: "POST",
      headers: Object.fromEntries(headers),
      body: form.toString(),
      acceptStatus: 400,
      fetchImpl,
      schema: tokenSchema,
    });
    if ("error" in tokens) {
      // Any other error is about our client, and must not blame the person's sign-in.
      if (tokens.error === "invalid_grant") return invalid;
      throw new ProviderError({ provider: "riot", operation, code: "BAD_RESPONSE", status: 400 });
    }
    if (expectedNonce !== undefined && !isIdTokenFor(tokens.id_token, clientId, expectedNonce)) {
      return invalid;
    }
    const account = await fetchCappedJson({
      ...limits,
      operation: "rso_account",
      url: new URL("/riot/account/v1/accounts/me", accountOrigin).href,
      headers: { Authorization: `Bearer ${tokens.access_token}` },
      fetchImpl,
      schema: riotAccountSchema,
    });
    return { ok: true, ...account };
  } catch (error) {
    if (error instanceof ProviderError) return { ok: false, reason: "provider_unavailable", error };
    throw error;
  }
}
