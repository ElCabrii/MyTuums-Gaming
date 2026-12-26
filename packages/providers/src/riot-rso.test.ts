import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { buildRiotAuthorizeUrl, exchangeRiotCode, type FetchImpl } from "./index.js";
import {
  buildMockRiotCallback,
  MOCK_RIOT_ACCOUNTS,
  MOCK_RIOT_CODES,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const clientId = "mock-client";
const clientSecret = "mock-client-secret";
const redirectUri = "https://mytuums.com/settings/gaming/callback/riot";
const state = "s".repeat(43);
const nonce = "n".repeat(43);
const codeVerifier = "v".repeat(43);
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");

const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = ec.privateKey.export({ type: "pkcs8", format: "pem" }).toString();

const invalid = { ok: false, reason: "proof_invalid" };
const unavailable = { ok: false, reason: "provider_unavailable" };
const account = { puuid: MOCK_RIOT_ACCOUNTS.both, gameName: "Mock both", tagLine: "MOCK" };

const idToken = (claims: Record<string, string | string[] | number | undefined>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
const goodClaims = {
  iss: "https://auth.riotgames.com",
  aud: clientId,
  nonce,
  exp: inSeconds(600),
};
/** Riot, answering the token request with `tokens` and the account request with `who`. */
const riotSays = (tokens: Response, who: Response = Response.json(account)) =>
  vi.fn<FetchImpl>((url) => Promise.resolve(url.endsWith("/token") ? tokens : who));
const tokensWith = (id_token?: string) =>
  Response.json({ access_token: "access", refresh_token: "refresh", id_token });
const formOf = (fetchImpl: ReturnType<typeof riotSays>) =>
  new URLSearchParams(z.string().parse(fetchImpl.mock.calls[0]?.[1].body));

describe("the sign-in URL", () => {
  it("asks for the identity alone, with PKCE, a state and a nonce", () => {
    const url = new URL(
      buildRiotAuthorizeUrl({ clientId, redirectUri, state, codeChallenge, nonce, locale: "fr" }),
    );
    expect(url.origin + url.pathname).toBe("https://auth.riotgames.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid",
      state,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      nonce,
      ui_locales: "fr",
    });
  });

  it("refuses an override off this machine, for each of the three endpoints", async () => {
    const evil = "https://evil.example/token";
    expect(() =>
      buildRiotAuthorizeUrl({ clientId, redirectUri, state, authorizeUrlOverride: evil }),
    ).toThrow("loopback");
    const fetchImpl = riotSays(tokensWith());
    const input = { clientId, clientSecret, code: "c", redirectUri, fetchImpl };
    await expect(exchangeRiotCode({ ...input, tokenUrlOverride: evil })).rejects.toThrow(
      "loopback",
    );
    await expect(exchangeRiotCode({ ...input, accountOriginOverride: evil })).rejects.toThrow(
      "loopback",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the client's proof", () => {
  it.each([
    ["an EC key in PEM", pem, "ES256", ec.publicKey, undefined],
    ["a PEM on one line", pem.replaceAll("\n", "\\n"), "ES256", ec.publicKey, undefined],
    [
      "an RSA key in PEM",
      rsa.privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      "RS256",
      rsa.publicKey,
      undefined,
    ],
    [
      "an EC key as a JWK",
      JSON.stringify({ ...ec.privateKey.export({ format: "jwk" }), kid: "k1", use: "sig" }),
      "ES256",
      ec.publicKey,
      "k1",
    ],
    [
      "an RSA key as a JWK",
      JSON.stringify(rsa.privateKey.export({ format: "jwk" })),
      "RS256",
      rsa.publicKey,
      undefined,
    ],
  ])("is signed with %s, for a minute", async (_name, privateKeyPemOrJwk, alg, key, kid) => {
    const fetchImpl = riotSays(tokensWith());
    const input = { clientId, privateKeyPemOrJwk, clientSecret, code: "c", redirectUri };
    expect(await exchangeRiotCode({ ...input, codeVerifier, fetchImpl })).toEqual({
      ok: true,
      ...account,
    });

    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://auth.riotgames.com/token");
    expect(init).toMatchObject({ method: "POST", redirect: "manual" });
    // The secret stays home when there is a key.
    expect(new Headers(init?.headers).has("authorization")).toBe(false);
    const { client_assertion: assertion = "", ...form } = Object.fromEntries(formOf(fetchImpl));
    expect(form).toEqual({
      grant_type: "authorization_code",
      code: "c",
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    });

    const [header = "", payload = "", signature = ""] = assertion.split(".");
    const decode = (part: string) => Buffer.from(part, "base64url").toString();
    expect(JSON.parse(decode(header))).toEqual({ alg, typ: "JWT", ...(kid && { kid }) });
    const claims = z
      .object({ iss: z.string(), sub: z.string(), aud: z.string(), iat: z.int(), exp: z.int() })
      .parse(JSON.parse(decode(payload)));
    expect(claims).toMatchObject({
      iss: clientId,
      sub: clientId,
      aud: "https://auth.riotgames.com",
      exp: claims.iat + 60,
    });
    expect(Math.abs(claims.iat - Date.now() / 1000)).toBeLessThan(30);
    expect(
      verify(
        "sha256",
        Buffer.from(`${header}.${payload}`),
        { key, dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      ),
    ).toBe(true);
  });

  it("is never the same twice", async () => {
    const fetchImpl = vi.fn<FetchImpl>(() => Promise.resolve(tokensWith()));
    const input = { clientId, privateKeyPemOrJwk: pem, code: "c", redirectUri, fetchImpl };
    await exchangeRiotCode(input);
    const first = formOf(fetchImpl).get("client_assertion");
    fetchImpl.mockClear();
    await exchangeRiotCode(input);
    expect(formOf(fetchImpl).get("client_assertion")).not.toBe(first);
  });

  it("is the secret when Riot gave no key", async () => {
    const fetchImpl = riotSays(tokensWith());
    await exchangeRiotCode({ clientId, clientSecret, code: "c", redirectUri, fetchImpl });
    expect(fetchImpl.mock.calls[0]?.[1].headers).toMatchObject({
      Authorization: `Basic ${Buffer.from(`${clientId}:${clientSecret}`).toString("base64")}`,
    });
    expect(formOf(fetchImpl).has("client_assertion")).toBe(false);
  });

  it("throws without quoting a key it cannot use, and without calling Riot", async () => {
    const fetchImpl = riotSays(tokensWith());
    const secretText = "c2VjcmV0LWtleS1tYXRlcmlhbA==";
    for (const privateKeyPemOrJwk of [
      secretText,
      `{"kty":"EC","d":"${secretText}`,
      `{"kty":"EC","crv":"P-256","x":"x","y":"y","d":"${secretText}"}`,
    ]) {
      const error: unknown = await exchangeRiotCode({
        clientId,
        privateKeyPemOrJwk,
        code: "c",
        redirectUri,
        fetchImpl,
      }).catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(Error);
      expect(inspect(error, { depth: null, showHidden: true })).not.toContain(secretText);
    }
    await expect(exchangeRiotCode({ clientId, code: "c", redirectUri, fetchImpl })).rejects.toThrow(
      "needs a client key",
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the answer", () => {
  const exchange = (fetchImpl: FetchImpl) =>
    exchangeRiotCode({
      clientId,
      clientSecret,
      code: "secret-code",
      redirectUri,
      expectedNonce: nonce,
      fetchImpl,
    });

  it("is the account alone, asked for with the access token", async () => {
    const who = Response.json({ ...account, gameName: "Mock\0 both", email: "a@b.example" });
    const fetchImpl = riotSays(tokensWith(idToken({ ...goodClaims, aud: [clientId] })), who);
    // toEqual: no token may come along.
    expect(await exchange(fetchImpl)).toEqual({ ok: true, ...account });
    const [url, init] = fetchImpl.mock.calls[1] ?? [];
    expect(url).toBe("https://americas.api.riotgames.com/riot/account/v1/accounts/me");
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      headers: { Authorization: "Bearer access" },
    });
  });

  it("has empty names for an account without a Riot ID, which can still opt out", async () => {
    const who = Response.json({ puuid: account.puuid });
    expect(await exchange(riotSays(tokensWith(idToken(goodClaims)), who))).toEqual({
      ok: true,
      puuid: account.puuid,
      gameName: "",
      tagLine: "",
    });
  });

  it.each([
    ["another nonce", idToken({ ...goodClaims, nonce: "other" })],
    ["no nonce", idToken({ ...goodClaims, nonce: undefined })],
    ["another audience", idToken({ ...goodClaims, aud: "other-client" })],
    ["another issuer", idToken({ ...goodClaims, iss: "https://evil.example" })],
    ["an ID token that ended two minutes ago", idToken({ ...goodClaims, exp: inSeconds(-120) })],
    ["an ID token without an end", idToken({ ...goodClaims, exp: undefined })],
    ["no ID token", undefined],
    ["an ID token that is not one", "x"],
  ])("refuses %s before it asks for the account", async (_name, token) => {
    const fetchImpl = riotSays(tokensWith(token));
    expect(await exchange(fetchImpl)).toEqual(invalid);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("allows for a clock that is a little behind ours", async () => {
    const token = idToken({ ...goodClaims, exp: inSeconds(-30) });
    expect(await exchange(riotSays(tokensWith(token)))).toMatchObject({ ok: true });
  });

  it("blames the sign-in only for invalid_grant", async () => {
    const refused = (error: string) => riotSays(Response.json({ error }, { status: 400 }));
    expect(await exchange(refused("invalid_grant"))).toEqual(invalid);
    expect(await exchange(refused("invalid_client"))).toMatchObject({
      ...unavailable,
      error: { code: "BAD_RESPONSE", status: 400 },
    });
  });

  it("never holds the code, a token, the assertion or a secret when it fails", async () => {
    const leaky = `secret-code access refresh ${clientSecret}`;
    for (const fetchImpl of [
      () => Promise.reject(new Error(leaky)),
      riotSays(new Response(leaky, { status: 401 })),
      riotSays(new Response(leaky)),
      riotSays(Response.json({ error: leaky }, { status: 400 })),
      riotSays(tokensWith(idToken(goodClaims)), new Response(leaky, { status: 403 })),
      riotSays(tokensWith(idToken(goodClaims)), Response.json({ puuid: leaky })),
      riotSays(new Response("x".repeat(64 * 1024))),
    ]) {
      const result = await exchange(fetchImpl);
      expect(result).toMatchObject(unavailable);
      const everything = inspect(result, { depth: null, showHidden: true });
      for (const secret of leaky.split(" ")) expect(everything).not.toMatch(`\\b${secret}\\b`);
    }
  });
});

describe("against the mock server", () => {
  let mock: MockProviderServer;
  beforeAll(async () => {
    mock = await startMockProviderServer({ port: 0 });
  });
  afterAll(() => mock.close());

  const authorizeUrl = () =>
    buildRiotAuthorizeUrl({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      nonce,
      authorizeUrlOverride: mock.riotAuthorizeUrl,
    });
  const exchange = (code: string, change: { redirectUri?: string; codeVerifier?: string } = {}) =>
    exchangeRiotCode({
      clientId,
      privateKeyPemOrJwk: pem,
      code,
      redirectUri,
      codeVerifier,
      expectedNonce: nonce,
      tokenUrlOverride: mock.riotTokenUrl,
      accountOriginOverride: mock.origin,
      ...change,
    });
  const codeFor = (puuid: string) =>
    buildMockRiotCallback({ authorizeUrl: authorizeUrl(), puuid }).get("code") ?? "";

  it("signs in through the redirect, and only once with each code", async () => {
    const answer = await fetch(authorizeUrl(), { redirect: "manual" });
    const back = new URL(answer.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe(state);
    const code = back.searchParams.get("code") ?? "";
    // The mock always sends a refresh token; nothing of it may be here.
    expect(await exchange(code)).toEqual({ ok: true, ...account });
    expect(await exchange(code)).toEqual(invalid);
  });

  it("refuses another redirect address and another PKCE verifier", async () => {
    const code = codeFor(MOCK_RIOT_ACCOUNTS.lolOnly);
    expect(await exchange(code, { redirectUri: `${redirectUri}/` })).toEqual(invalid);
    expect(await exchange(code, { codeVerifier: "w".repeat(43) })).toEqual(invalid);
    expect(await exchange(code)).toMatchObject({ ok: true, puuid: MOCK_RIOT_ACCOUNTS.lolOnly });
  });

  it.each([
    ["expired", invalid],
    ["serverError", { ...unavailable, error: { code: "SERVER_ERROR" } }],
    ["redirect", { ...unavailable, error: { code: "REDIRECTED" } }],
  ] as const)("answers the code %s with a typed failure", async (scenario, expected) => {
    expect(await exchange(MOCK_RIOT_CODES[scenario])).toMatchObject(expected);
  });

  it("reports a token that the account API refuses as Riot being unavailable", async () => {
    const result = await exchangeRiotCode({
      clientId,
      clientSecret,
      code: MOCK_RIOT_CODES.refusedToken,
      redirectUri,
      tokenUrlOverride: mock.riotTokenUrl,
      accountOriginOverride: mock.origin,
    });
    expect(result).toMatchObject({ ...unavailable, error: { code: "UNAUTHORIZED", status: 403 } });
  });
});
