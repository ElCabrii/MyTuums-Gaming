import { createHash } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  buildSteamAuthorizeUrl,
  STEAM_OPENID_ENDPOINT,
  verifySteamOpenId,
  type FetchImpl,
  type SteamOpenIdParams,
} from "./index.js";
import {
  buildMockSteamCallback,
  MOCK_STEAM_IDS,
  startMockProviderServer,
  type MockProviderServer,
} from "./mock-server.js";

const now = new Date("2026-12-24T12:00:00Z");
const returnTo = "https://mytuums.com/settings/gaming/callback/steam?state=x";
const steamId64 = MOCK_STEAM_IDS.publicLibrary;
const invalid = { ok: false, reason: "proof_invalid" };
const unavailable = { ok: false, reason: "provider_unavailable" };

const callback = () => buildMockSteamCallback({ returnTo, steamId64, now });
const steamSays = (body: string, init?: ResponseInit) =>
  vi.fn<FetchImpl>(() => Promise.resolve(new Response(body, init)));
const verify = (params: SteamOpenIdParams, fetchImpl: FetchImpl) =>
  verifySteamOpenId({ params, expectedReturnTo: returnTo, now, fetchImpl });

it("accepts a proof and posts the received fields back to the fixed Steam endpoint", async () => {
  const params = callback();
  const fetchImpl = steamSays("ns:http://specs.openid.net/auth/2.0\r\nis_valid:true\r\n");

  expect(await verify(Object.fromEntries(params), fetchImpl)).toEqual({
    ok: true,
    steamId64,
    nonceHash: createHash("sha256")
      .update(params.get("openid.response_nonce") ?? "")
      .digest("hex"),
  });

  const [url, init] = fetchImpl.mock.calls[0] ?? [];
  expect(url).toBe("https://steamcommunity.com/openid/login");
  expect(init).toMatchObject({ method: "POST", redirect: "manual" });
  params.set("openid.mode", "check_authentication");
  expect(init?.body).toBe(params.toString());
});

// Steam counts accounts in 32 bits, so their IDs go on past 7656119...
it.each(["76561200000000000", "76561202255233023"])("accepts the account %s", async (newId) => {
  const params = buildMockSteamCallback({ returnTo, steamId64: newId, now });
  expect(await verify(params, steamSays("is_valid:true\n"))).toMatchObject({
    ok: true,
    steamId64: newId,
  });
});

describe("refuses, without calling Steam,", () => {
  const signed = (fields: string) => ["openid.signed", fields] as const;
  it.each<[string, readonly [name: string, value: string]]>([
    ["a forged op_endpoint", ["openid.op_endpoint", "https://evil.example/openid/login"]],
    ["another mode", ["openid.mode", "cancel"]],
    ["another namespace", ["openid.ns", "http://openid.net/signon/1.1"]],
    ["an altered return_to", ["openid.return_to", `${returnTo}&next=evil`]],
    ["an identity that differs", ["openid.identity", "https://steamcommunity.com/openid/id/1"]],
    [
      "an unsigned claimed_id",
      signed("signed,op_endpoint,identity,return_to,response_nonce,assoc_handle"),
    ],
    [
      "a field whose name only contains a required one",
      signed("op_endpoint,xclaimed_id,identity,return_to,response_nonce,assoc_handle"),
    ],
    ["an expired nonce", ["openid.response_nonce", "2026-12-24T11:54:59Zabc"]],
    ["a nonce from the future", ["openid.response_nonce", "2026-12-24T12:05:01Zabc"]],
    ["a nonce without a UTC time", ["openid.response_nonce", "2026-12-24T12:00:00+00:00abc"]],
    ["an oversized value", ["openid.sig", "x".repeat(2049)]],
    ["an unknown openid field", ["openid.ext1.mode", "fetch_response"]],
    ["a field that is not openid.*", ["state", "x"]],
  ])("%s", async (_name, [name, value]) => {
    const params = callback();
    params.set(name, value);
    const fetchImpl = steamSays("is_valid:true\n");
    expect(await verify(params, fetchImpl)).toEqual(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it.each([
    "http://steamcommunity.com/openid/id/76561190000000001",
    "https://steamcommunity.com.evil.example/openid/id/76561190000000001",
    "https://steamcommunity.com/openid/id/765611900000000012",
    "https://steamcommunity.com/openid/id/76561210000000000",
    "https://steamcommunity.com/openid/id/76561190000000001\n",
  ])("the claimed_id %j", async (claimedId) => {
    const params = callback();
    params.set("openid.claimed_id", claimedId);
    params.set("openid.identity", claimedId);
    const fetchImpl = steamSays("is_valid:true\n");
    expect(await verify(params, fetchImpl)).toEqual(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("a repeated field, and a date that does not exist", async () => {
    const fetchImpl = steamSays("is_valid:true\n");
    const repeated = callback();
    repeated.append("openid.claimed_id", repeated.get("openid.claimed_id") ?? "");
    expect(await verify(repeated, fetchImpl)).toEqual(invalid);

    const params = callback();
    params.set("openid.response_nonce", "2026-02-30T00:00:00Zabc");
    const result = await verifySteamOpenId({
      params,
      expectedReturnTo: returnTo,
      now: new Date("2026-03-02T00:00:00Z"),
      fetchImpl,
    });
    expect(result).toEqual(invalid);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

it.each([
  "is_valid:false\n",
  "is_valid:true \n",
  "xis_valid:true\n",
  "is_valid:false\nerror:true\n",
  "is_valid:false\nis_valid:true\n",
  "",
])("does not take %j for a yes", async (body) => {
  expect(await verify(callback(), steamSays(body))).toEqual(invalid);
});

it("reports an oversized answer as Steam being unavailable", async () => {
  const fetchImpl = steamSays(`is_valid:true\n${"x".repeat(4096)}`);
  expect(await verify(callback(), fetchImpl)).toMatchObject({
    ...unavailable,
    error: { code: "TOO_LARGE" },
  });
});

it("builds the sign-in URL and refuses an endpoint override off this machine", async () => {
  const url = new URL(buildSteamAuthorizeUrl({ returnTo, realm: "https://mytuums.com" }));
  expect(url.origin + url.pathname).toBe(STEAM_OPENID_ENDPOINT);
  expect(Object.fromEntries(url.searchParams)).toEqual({
    "openid.ns": "http://specs.openid.net/auth/2.0",
    "openid.mode": "checkid_setup",
    "openid.claimed_id": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.identity": "http://specs.openid.net/auth/2.0/identifier_select",
    "openid.return_to": returnTo,
    "openid.realm": "https://mytuums.com",
  });

  const opEndpointOverride = "https://evil.example/openid/login";
  expect(() => buildSteamAuthorizeUrl({ returnTo, realm: "x", opEndpointOverride })).toThrow(
    "loopback",
  );
  await expect(
    verifySteamOpenId({ params: callback(), expectedReturnTo: returnTo, opEndpointOverride }),
  ).rejects.toThrow("loopback");
});

describe("against the mock server", () => {
  let mock: MockProviderServer;
  beforeAll(async () => {
    mock = await startMockProviderServer({ port: 0 });
  });
  afterAll(() => mock.close());

  const signIn = (steamId: string, tamper?: (params: URLSearchParams) => void) => {
    const opEndpoint = mock.openIdEndpoint;
    const params = buildMockSteamCallback({ returnTo, steamId64: steamId, opEndpoint });
    tamper?.(params);
    return verifySteamOpenId({
      params,
      expectedReturnTo: returnTo,
      opEndpointOverride: opEndpoint,
    });
  };

  it("accepts a signed callback and refuses one altered after signing", async () => {
    expect(await signIn(steamId64)).toMatchObject({ ok: true, steamId64 });
    const altered = await signIn(steamId64, (params) => {
      const other = `https://steamcommunity.com/openid/id/${MOCK_STEAM_IDS.emptyLibrary}`;
      params.set("openid.claimed_id", other);
      params.set("openid.identity", other);
    });
    expect(altered).toEqual(invalid);
  });

  it.each([
    ["openIdRejected", invalid],
    ["openIdServerError", { ...unavailable, error: { code: "SERVER_ERROR" } }],
    // Following it would reach a page that says is_valid:true.
    ["openIdRedirect", { ...unavailable, error: { code: "REDIRECTED" } }],
  ] as const)("answers %s with a typed failure", async (scenario, expected) => {
    expect(await signIn(MOCK_STEAM_IDS[scenario])).toMatchObject(expected);
  });
});
