import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as z from "zod";
import { buildChesscomAuthorizeUrl, exchangeChesscomCode, type FetchImpl } from "./index.js";
import {
  buildMockChesscomCallback,
  MOCK_CHESS_CODES,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const clientId = "mock-client";
const redirectUri = "https://mytuums.com/settings/gaming/callback/chesscom";
const state = "s".repeat(43);
const nonce = "n".repeat(43);
const codeVerifier = "v".repeat(43);
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
const signIn = { clientId, redirectUri, state, nonce, codeChallenge };

const invalid = { ok: false, reason: "proof_invalid" };
const unavailable = { ok: false, reason: "provider_unavailable" };
const owner = { ok: true, subject: "subject-1", username: "Planted_Player-1" };

const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
const goodClaims = {
  iss: "https://oauth.chess.com",
  aud: clientId,
  exp: inSeconds(600),
  nonce,
  sub: owner.subject,
  preferred_username: owner.username,
};
const idToken = (claims: Record<string, string | string[] | number | undefined>) =>
  `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`;
const says = (answer: Response) => vi.fn<FetchImpl>(() => Promise.resolve(answer));
const tokensWith = (id_token?: string) =>
  Response.json({ access_token: "access-token", refresh_token: "refresh-token", id_token });
const exchange = (fetchImpl: FetchImpl, clientSecret?: string) =>
  exchangeChesscomCode({
    clientId,
    clientSecret,
    code: "secret-code",
    redirectUri,
    codeVerifier,
    expectedNonce: nonce,
    fetchImpl,
  });

describe("the sign-in URL", () => {
  it("asks for the identity and the username alone, with PKCE, a state and a nonce", () => {
    const url = new URL(buildChesscomAuthorizeUrl(signIn));
    expect(url.origin + url.pathname).toBe("https://oauth.chess.com/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile",
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
    });
  });

  it("refuses an override off this machine, for both endpoints", async () => {
    const evil = "https://evil.example/token";
    expect(() => buildChesscomAuthorizeUrl({ ...signIn, authorizeUrlOverride: evil })).toThrow(
      "loopback",
    );
    const fetchImpl = says(tokensWith());
    const input = { clientId, code: "c", redirectUri, codeVerifier, expectedNonce: nonce };
    await expect(
      exchangeChesscomCode({ ...input, tokenUrlOverride: evil, fetchImpl }),
    ).rejects.toThrow("loopback");
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the exchange", () => {
  it.each([
    ["without a client secret", undefined],
    ["with one", "client-secret"],
  ])("sends the code and its verifier once, %s, and returns no token", async (_name, secret) => {
    const fetchImpl = says(tokensWith(idToken(goodClaims)));
    // toEqual: no token may come along.
    expect(await exchange(fetchImpl, secret)).toEqual(owner);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://oauth.chess.com/token");
    expect(init).toMatchObject({ method: "POST", redirect: "manual" });
    expect(Object.fromEntries(new URLSearchParams(z.string().parse(init?.body)))).toEqual({
      grant_type: "authorization_code",
      client_id: clientId,
      code: "secret-code",
      redirect_uri: redirectUri,
      code_verifier: codeVerifier,
      ...(secret && { client_secret: secret }),
    });
  });

  it.each([
    ["another issuer", { iss: "https://evil.example" }],
    ["another audience", { aud: "other-client" }],
    ["another audience next to ours", { aud: [clientId, "other"], azp: clientId }],
    ["an empty list of audiences", { aud: [] }],
    ["another authorized party", { azp: "other" }],
    ["an end two minutes ago", { exp: inSeconds(-120) }],
    ["no end", { exp: undefined }],
    ["another nonce", { nonce: "other" }],
    ["no subject", { sub: "" }],
    ["a NUL for a subject", { sub: "\0" }],
    ["a NUL in its subject", { sub: "a\0" }],
    ["a NUL in its username", { preferred_username: "a\0" }],
    ["no username", { preferred_username: undefined }],
    ["a username that would leave its place in an address", { preferred_username: "../titled" }],
  ])("refuses an ID token with %s", async (_name, change) => {
    const answer = tokensWith(idToken({ ...goodClaims, ...change }));
    expect(await exchange(says(answer))).toEqual(invalid);
  });

  it("allows for a clock a little behind ours, and for a list of audiences", async () => {
    const claims = { ...goodClaims, exp: inSeconds(-30), aud: [clientId], azp: clientId };
    expect(await exchange(says(tokensWith(idToken(claims))))).toEqual(owner);
  });

  it("blames the sign-in only for invalid_grant", async () => {
    const refused = (error: string) => says(Response.json({ error }, { status: 400 }));
    expect(await exchange(refused("invalid_grant"))).toEqual(invalid);
    expect(await exchange(refused("invalid_client"))).toMatchObject({
      ...unavailable,
      error: { code: "BAD_RESPONSE", status: 400 },
    });
  });

  it("never holds the code, a token or the secret when it fails", async () => {
    const leaky = "secret-code access-token refresh-token client-secret";
    for (const fetchImpl of [
      () => Promise.reject(new Error(leaky)),
      says(new Response(leaky, { status: 401 })),
      says(new Response(leaky)),
      says(Response.json({ error: leaky }, { status: 400 })),
      says(tokensWith()),
      says(new Response("x".repeat(33 * 1024))),
    ]) {
      const result = await exchange(fetchImpl, "client-secret");
      expect(result).toMatchObject(unavailable);
      const everything = inspect(result, { depth: null, showHidden: true });
      for (const secret of leaky.split(" ")) expect(everything).not.toContain(secret);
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
    buildChesscomAuthorizeUrl({ ...signIn, authorizeUrlOverride: mock.chesscomAuthorizeUrl });
  const redeem = (code: string, change: { redirectUri?: string; codeVerifier?: string } = {}) =>
    exchangeChesscomCode({
      clientId,
      code,
      redirectUri,
      codeVerifier,
      expectedNonce: nonce,
      tokenUrlOverride: mock.chesscomTokenUrl,
      ...change,
    });

  it("signs in through the redirect, and only once with each code", async () => {
    const answer = await fetch(authorizeUrl(), { redirect: "manual" });
    const back = new URL(answer.headers.get("location") ?? "");
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe(state);
    const code = back.searchParams.get("code") ?? "";
    expect(await redeem(code)).toEqual({
      ok: true,
      subject: "mock-chess-subject",
      username: "Mock-Titled",
    });
    expect(await redeem(code)).toEqual(invalid);
  });

  it("refuses another redirect address and another PKCE verifier", async () => {
    const code = buildMockChesscomCallback({ authorizeUrl: authorizeUrl() }).get("code") ?? "";
    expect(await redeem(code, { redirectUri: `${redirectUri}/` })).toEqual(invalid);
    expect(await redeem(code, { codeVerifier: "w".repeat(43) })).toEqual(invalid);
    expect(await redeem(code)).toMatchObject({ ok: true });
  });

  it.each([
    ["serverError", "SERVER_ERROR"],
    ["redirect", "REDIRECTED"],
  ] as const)("answers the code %s with a typed failure", async (scenario, code) => {
    expect(await redeem(MOCK_CHESS_CODES[scenario])).toMatchObject({
      ...unavailable,
      error: { code },
    });
  });
});
