import { createHash } from "node:crypto";
import { inspect } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildFaceitAuthorizeUrl, exchangeFaceitCode, type FetchImpl } from "./index.js";
import {
  buildMockFaceitCallback,
  MOCK_FACEIT_PLAYERS,
  MOCK_FACEIT_PRIVATE,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const clientId = "mock-client";
const clientSecret = "mock:client/secret";
const redirectUri = "https://mytuums.com/settings/gaming/callback/faceit";
const state = "s".repeat(43);
const nonce = "n".repeat(43);
const codeVerifier = "v".repeat(43);
const codeChallenge = createHash("sha256").update(codeVerifier).digest("base64url");
const issuer = "https://api.faceit.com/auth";
const playerId = MOCK_FACEIT_PLAYERS.player;

const signIn = { clientId, redirectUri, state, nonce, codeChallenge };
const exchange = {
  clientId,
  clientSecret,
  code: "code",
  issuer,
  redirectUri,
  codeVerifier,
  expectedNonce: nonce,
};
const invalid = { ok: false, reason: "proof_invalid" };

const inSeconds = (seconds: number) => Math.floor(Date.now() / 1000) + seconds;
/** As FACEIT sends them: without a nonce. */
const goodClaims = {
  iss: issuer,
  aud: [clientId],
  sub: playerId,
  guid: playerId,
  exp: inSeconds(600),
};
type Claims = Partial<Record<string, string | string[] | number>>;
/** FACEIT, answering the token request with `tokens` and the other with who that is. */
const faceitSays = (tokens: Response) =>
  vi.fn<FetchImpl>((url) =>
    Promise.resolve(
      url.endsWith("/token") ? tokens : Response.json({ guid: playerId, nickname: "nick" }),
    ),
  );
const tokensWith = (claims: Claims) =>
  Response.json({
    access_token: "access",
    refresh_token: "refresh",
    id_token: `e30.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.c2ln`,
  });

describe("the sign-in URL", () => {
  it("asks for the identity alone, with PKCE, a state and a nonce", () => {
    const url = new URL(buildFaceitAuthorizeUrl(signIn));
    expect(url.origin).toBe("https://accounts.faceit.com");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid",
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: "S256",
      redirect_popup: "true",
    });
  });

  it("refuses an override off this machine, for each of the three endpoints", async () => {
    const evil = "https://evil.example/token";
    expect(() => buildFaceitAuthorizeUrl({ ...signIn, authorizeUrlOverride: evil })).toThrow(
      "loopback",
    );
    const fetchImpl = faceitSays(tokensWith(goodClaims));
    for (const override of [{ tokenUrlOverride: evil }, { userinfoUrlOverride: evil }]) {
      await expect(exchangeFaceitCode({ ...exchange, ...override, fetchImpl })).rejects.toThrow(
        "loopback",
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("the exchange", () => {
  it.each([
    ["no", undefined],
    ["another", "https://evil.example"],
    ["a longer", `${issuer}/`],
  ])("sends nothing to FACEIT when the return address has %s issuer", async (_name, wrong) => {
    const fetchImpl = faceitSays(tokensWith(goodClaims));
    expect(await exchangeFaceitCode({ ...exchange, issuer: wrong, fetchImpl })).toEqual(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each<[string, Claims]>([
    ["without a nonce, as FACEIT sends it", {}],
    ["with our nonce", { nonce }],
    ["whose audience is a text", { aud: clientId }],
    ["that ended within the minute", { exp: inSeconds(-30) }],
  ])("accepts an ID token %s", async (_name, change) => {
    const fetchImpl = faceitSays(tokensWith({ ...goodClaims, ...change }));
    const answer = await exchangeFaceitCode({ ...exchange, fetchImpl });
    expect(answer).toEqual({ ok: true, playerId, nickname: "nick" });
  });

  it.each<[string, Claims]>([
    ["of another issuer", { iss: "https://evil.example" }],
    ["for another client", { aud: "other" }],
    ["for us and another client", { aud: [clientId, "other"] }],
    ["for nobody", { aud: [] }],
    ["of another player", { guid: MOCK_FACEIT_PLAYERS.friend }],
    ["of another subject", { sub: MOCK_FACEIT_PLAYERS.friend }],
    ["without a player", { guid: undefined }],
    ["without a subject", { sub: undefined }],
    ["that ended", { exp: inSeconds(-120) }],
    ["without an end", { exp: undefined }],
    ["with another nonce", { nonce: "other" }],
  ])("refuses an ID token %s", async (_name, change) => {
    const fetchImpl = faceitSays(tokensWith({ ...goodClaims, ...change }));
    expect(await exchangeFaceitCode({ ...exchange, fetchImpl })).toEqual(invalid);
  });

  it("refuses an answer without an ID token", async () => {
    const fetchImpl = faceitSays(Response.json({ access_token: "access" }));
    expect(await exchangeFaceitCode({ ...exchange, fetchImpl })).toEqual(invalid);
  });

  it("blames the sign-in only for its own code", async () => {
    const says = (error: string) => faceitSays(Response.json({ error }, { status: 400 }));
    const grant = await exchangeFaceitCode({ ...exchange, fetchImpl: says("invalid_grant") });
    expect(grant).toEqual(invalid);
    const client = await exchangeFaceitCode({ ...exchange, fetchImpl: says("invalid_client") });
    expect(client).toMatchObject({ ok: false, reason: "provider_unavailable" });
    // Neither the code nor the secret is in what is logged.
    expect(inspect(client)).not.toMatch(/secret|mock-client|vvvv/);
  });
});

describe("against the mock", () => {
  let mock: MockProviderServer;
  beforeAll(async () => {
    mock = await startMockProviderServer({ port: 0 });
  });
  afterAll(() => mock.close());

  it("proves the player once, to who began the sign-in, and drops every other claim", async () => {
    const authorizeUrl = buildFaceitAuthorizeUrl({
      ...signIn,
      authorizeUrlOverride: `${mock.origin}/faceit/authorize`,
    });
    const answer = await fetch(authorizeUrl, { redirect: "manual" });
    const back = new URL(answer.headers.get("location") ?? "").searchParams;
    expect([back.get("state"), back.get("iss")]).toEqual([state, issuer]);
    const mine = {
      ...exchange,
      code: back.get("code") ?? "",
      issuer: back.get("iss") ?? undefined,
      tokenUrlOverride: `${mock.origin}/faceit/token`,
      userinfoUrlOverride: `${mock.origin}/faceit/userinfo`,
    };
    expect(await exchangeFaceitCode({ ...mine, codeVerifier: "w".repeat(43) })).toEqual(invalid);
    expect(await exchangeFaceitCode({ ...mine, clientId: "other" })).toEqual(invalid);
    const owner = await exchangeFaceitCode(mine);
    expect(owner).toEqual({ ok: true, playerId, nickname: "mock_player" });
    expect(JSON.stringify(owner)).not.toContain(MOCK_FACEIT_PRIVATE.email);
    expect(await exchangeFaceitCode(mine)).toEqual(invalid);

    const other = buildMockFaceitCallback({ authorizeUrl, playerId: MOCK_FACEIT_PLAYERS.renamed });
    const renamed = await exchangeFaceitCode({ ...mine, code: other.get("code") ?? "" });
    expect(renamed).toMatchObject({ ok: true, nickname: "mock_before" });
  });
});
