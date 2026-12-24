import { verifyWithJwks } from "hono/jwt";
import type { HonoJsonWebKey } from "hono/utils/jwt/jws";

const MAX_JWKS_BYTES = 1024 * 1024;
const KEYS_MAX_AGE_MS = 600_000;
const KEYS_COOLDOWN_MS = 30_000;

type Send = (url: string, init: RequestInit) => Promise<Response>;

/** Reads at most `MAX_JWKS_BYTES`, so a bad reply cannot fill the Worker's memory. */
async function readBounded(body: NonNullable<Response["body"]>): Promise<string> {
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
  let size = 0;
  let text = "";
  for await (const chunk of body) {
    const bytes: unknown = chunk;
    if (!(bytes instanceof Uint8Array)) throw new Error("Invalid Access signing keys.");
    size += bytes.byteLength;
    if (size > MAX_JWKS_BYTES) throw new Error("Access signing keys exceed the size limit.");
    text += decoder.decode(bytes, { stream: true });
  }
  return text + decoder.decode();
}

/**
 * Verifies the JWT Cloudflare Access adds to a request, for one Access application.
 * The rules are those of MyTuums' apps/server/src/access.ts.
 */
export function createAccessVerifier(options: {
  teamDomain: string;
  audience: string;
  fetch?: Send;
}) {
  if (
    !/^https:\/\/[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.cloudflareaccess\.com$/.test(
      options.teamDomain,
    ) ||
    !/^[a-f0-9]{64}$/.test(options.audience)
  )
    throw new Error("Invalid Cloudflare Access configuration.");
  const issuer = options.teamDomain;
  const send: Send = options.fetch ?? ((url, init) => fetch(url, init));

  // Only settled keys are kept: a Worker may not await another request's fetch.
  let keys: HonoJsonWebKey[] = [];
  let fetchedAt = -Infinity;

  async function loadKeys(): Promise<void> {
    const response = await send(`${issuer}/cdn-cgi/access/certs`, {
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel().catch(() => {});
      throw new Error("Access signing keys are unavailable.");
    }
    const text = await readBounded(response.body);
    const jwks = await new Response(text).json<{ keys?: HonoJsonWebKey[] } | null>();
    if (!Array.isArray(jwks?.keys)) throw new Error("Invalid Access signing keys.");
    keys = jwks.keys;
    fetchedAt = Date.now();
  }

  const check = async (token: string): Promise<boolean> => {
    const claims = await verifyWithJwks(token, {
      keys,
      allowedAlgorithms: ["RS256"],
      // jose, which MyTuums uses, does not judge `iat`; a skewed clock must not lock us out.
      verification: { iss: issuer, aud: options.audience, iat: false },
    });
    // Hono accepts a token without `exp`.
    return Number.isFinite(claims.exp);
  };

  return async (request: Request): Promise<boolean> => {
    const token = request.headers.get("cf-access-jwt-assertion");
    if (!token || token.length > 16 * 1024) return false;
    const age = Date.now() - fetchedAt;
    try {
      if (age < KEYS_MAX_AGE_MS) {
        try {
          return await check(token);
        } catch {
          // Access may have rotated its keys since the last load.
          if (age < KEYS_COOLDOWN_MS) return false;
        }
      }
      await loadKeys();
      return await check(token);
    } catch {
      // Neither the token nor the reason enters a log or a reply.
      return false;
    }
  };
}
