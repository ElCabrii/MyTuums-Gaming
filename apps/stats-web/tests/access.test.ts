import { sign } from "hono/jwt";
import { expect, it } from "vitest";
import { createAccessVerifier } from "../src/access.js";
import { createHandler } from "../src/handler.js";
import { AUDIENCE, PREVIEW, TEAM } from "./support.js";

async function signingKey(kid: string) {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  if (!("privateKey" in pair)) throw new Error("Expected a key pair.");
  const [privateJwk, publicJwk] = await Promise.all([
    crypto.subtle.exportKey("jwk", pair.privateKey),
    crypto.subtle.exportKey("jwk", pair.publicKey),
  ]);
  if (privateJwk instanceof ArrayBuffer || publicJwk instanceof ArrayBuffer)
    throw new Error("Expected JWKs.");
  return {
    private: { ...privateJwk, kid, alg: "RS256" as const },
    public: { ...publicJwk, kid, alg: "RS256" },
  };
}

const [key, forged] = await Promise.all([signingKey("current"), signingKey("current")]);
const now = () => Math.floor(Date.now() / 1000);
const token = (claims: { [claim: string]: string | number | string[] | undefined } = {}) =>
  sign({ iss: TEAM, aud: [AUDIENCE], exp: now() + 3600, ...claims }, key.private);
const withToken = (jwt?: string, path = "/") =>
  new Request(`${PREVIEW.STATS_ORIGIN}${path}`, {
    headers: jwt ? { "cf-access-jwt-assertion": jwt } : {},
  });
const keys = () => Promise.resolve(Response.json({ keys: [key.public] }));

it("accepts a token signed for this application by this team, and fetches the keys once", async () => {
  const urls: string[] = [];
  const verify = createAccessVerifier({
    teamDomain: TEAM,
    audience: AUDIENCE,
    fetch(url, init) {
      urls.push(url);
      expect(init.redirect).toBe("manual");
      return keys();
    },
  });
  expect(await verify(withToken(await token()))).toBe(true);
  expect(await verify(withToken(await token()))).toBe(true);
  expect(urls).toEqual([`${TEAM}/cdn-cgi/access/certs`]);
});

it("rejects a wrong issuer or audience, a bad time, a forged signature and garbage", async () => {
  const verify = createAccessVerifier({ teamDomain: TEAM, audience: AUDIENCE, fetch: keys });
  const refused = await Promise.all([
    token({ iss: "https://other-team.cloudflareaccess.com" }),
    token({ aud: "b".repeat(64) }),
    token({ exp: now() - 1 }),
    token({ exp: undefined }),
    token({ nbf: now() + 60 }),
    sign({ iss: TEAM, aud: [AUDIENCE], exp: now() + 3600 }, forged.private),
    sign({ iss: TEAM, aud: [AUDIENCE], exp: now() + 3600 }, "shared-secret", "HS256"),
  ]);
  const garbage = ["eyJhbGciOiJub25lIn0.e30.", "x".repeat(16 * 1024 + 1), undefined];
  for (const jwt of [...refused, ...garbage]) expect(await verify(withToken(jwt))).toBe(false);
});

it("fails closed when the signing keys are missing, redirected, malformed or too large", async () => {
  const jwt = await token();
  for (const reply of [
    () => Promise.reject(new Error("synthetic network failure")),
    () => Promise.resolve(new Response(null, { status: 302 })),
    () => Promise.resolve(new Response("not JSON")),
    () => Promise.resolve(Response.json(null)),
    () => Promise.resolve(new Response("x".repeat(1024 * 1024 + 1))),
  ]) {
    const verify = createAccessVerifier({ teamDomain: TEAM, audience: AUDIENCE, fetch: reply });
    expect(await verify(withToken(jwt))).toBe(false);
  }
});

it("guards every preview route and asset, and marks what it serves as private", async () => {
  const handle = createHandler(PREVIEW, keys);
  const paths = `/ /fr /live /health /robots.txt /sitemap.xml /riot.txt /.well-known/security.txt
    /favicon.ico /icon.svg /assets/x.js /lol/euw/a-b`.split(/\s+/);
  for (const path of paths) expect((await handle(withToken(undefined, path))).status).toBe(403);

  const jwt = await token();
  for (const path of ["/", "/legal/terms", "/icon.svg", "/robots.txt"]) {
    const response = await handle(withToken(jwt, path));
    expect(response.status).toBe(200);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(await (await handle(withToken(jwt))).text()).toContain('content="noindex, nofollow"');
  const robots = await handle(withToken(jwt, "/robots.txt"));
  expect(await robots.text()).toBe("User-agent: *\nDisallow: /\n");
  expect((await handle(withToken(jwt, "/sitemap.xml"))).status).toBe(404);
  // Scope "opted-in" opens no profile either: none can be looked up yet.
  expect((await handle(withToken(jwt, "/lol/euw/a-b"))).status).toBe(404);
});

it("serves nothing when preview is misconfigured", async () => {
  for (const change of [{ ACCESS_AUDIENCE: "" }, { ACCESS_MODE: "public" }]) {
    const response = await createHandler({ ...PREVIEW, ...change }, keys)(withToken(await token()));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain("Access");
  }
});
