import { describe, expect, it } from "vitest";
import {
  createDatabaseQueryTracer,
  emitStructuredEvent,
  reportBackendFailure,
  safeErrorDetails,
  sanitizeRoutePath,
  type EventSink,
  type ObservabilityEvent,
  type SafeEvent,
} from "./index.js";

/** Values that must never reach Cloudflare Logs, one per kind of private data. */
const SECRETS = {
  steamId: "76561198012345678",
  puuid: "q7Xb2LmN9pRt4VwY8zAc3DfG-hJ5kM_nP6qS7tU8vW9xYzA1bC2dE3fG4hJ5kL6mN7pQ8rS9tU0vWx",
  linkId: "aB3-dE5fG7hI9jK_",
  lettersOnlyLinkId: "aBxdEqfGzhIwjKpT",
  riotId: "Planted Player#EUW",
  displayName: "Planted Player",
  userId: "0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10",
  email: "planted.person@example.com",
  steamUrl:
    "https://api.steampowered.com/IPlayerService/GetOwnedGames/v1/?key=0123456789ABCDEF0123456789ABCDEF",
  riotUrl:
    "https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Planted%20Player/EUW?api_key=RGAPI-0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10",
  riotApiKey: "RGAPI-0b9f6a52-6f0e-4c8e-9d2f-3a1c5e7b9d10",
  riotMatchId: "EUW1_7012345678",
  rsoCode: "dXJuOnBsYW50ZWQ6Y29kZTphYmNkZWZnaGlqa2xtbm9w",
  rsoToken: "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJwbGFudGVkIn0.c2lnbmF0dXJlLXBsYW50ZWQ",
  // Why Chess.com closed an account can be an accusation of cheating.
  chessStatus: "closed:fair_play_violations",
  chessUrl: "https://api.chess.com/pub/player/planted_player/stats",
  databaseUrl: "postgresql://gaming_app:planted-password@db.example:6432/mytuums_gaming",
  sql: `select "display_name" from "platform_account" where "link_id" = $1`,
};
const secrets = Object.entries(SECRETS);
const REQUEST_ID = "5d0c2f7e-1b3a-4e6d-8c9f-2a4b6c8d0e1f";

function capture() {
  const lines: { method: keyof EventSink; event: SafeEvent }[] = [];
  const sink: EventSink = {
    log: (event) => lines.push({ method: "log", event }),
    warn: (event) => lines.push({ method: "warn", event }),
    error: (event) => lines.push({ method: "error", event }),
  };
  return { lines, sink };
}

/** An error carrying every secret everywhere an error can. */
function plantedError(): Error {
  const everything = Object.values(SECRETS).join(" ");
  const driver = Object.assign(new Error(everything), { code: "57014", detail: everything });
  driver.name = SECRETS.puuid;
  const error = Object.assign(new Error(everything, { cause: driver }), { sql: SECRETS.sql });
  error.name = SECRETS.lettersOnlyLinkId;
  error.stack = everything;
  return error;
}

describe("sanitizeRoutePath", () => {
  it.each([
    ["/", "/"],
    ["/fr/legal/privacy", "/fr/legal/privacy"],
    ["/.well-known/security.txt", "/.well-known/security.txt"],
    ["/riot.txt", "/riot.txt"],
    ["/favicon.ico", "/favicon.ico"],
    ["/sitemap.xml", "/sitemap.xml"],
    ["/.well-known/planted", "/.well-known/*"],
    ["https://stats.mytuums.com/opt-out?token=planted#planted", "/opt-out"],
    ["/lol/euw/Planted-EUW", "/lol/euw/*"],
    // A Riot ID may equal a route word: name "opt", tag "out".
    ["/lol/euw/opt-out", "/lol/euw/*"],
    ["/fr/tft/na/Planted-NA1/more", "/fr/tft/na/*"],
    [`/p/${SECRETS.linkId}`, "/p/*"],
    ["/assets/index-B4tR9xQz.js", "/assets/*"],
    ["/lol/planted/steam", "/lol/*/steam"],
    ["//evil.example/planted", "/*"],
    ["http://[", "/*"],
  ])("%s becomes %s", (input, expected) => {
    expect(sanitizeRoutePath(input)).toBe(expected);
    expect(sanitizeRoutePath(expected)).toBe(expected);
  });
});

describe("safeErrorDetails", () => {
  it("keeps only the class and the SQLSTATE of a hidden cause", () => {
    expect(safeErrorDetails(plantedError())).toEqual({ errorClass: "Error", dbCode: "57014" });
  });

  it("names platform, database and application errors", () => {
    expect(safeErrorDetails(new DOMException(SECRETS.steamUrl, "TimeoutError"))).toEqual({
      errorClass: "TimeoutError",
    });
    class DatabaseError extends Error {
      code = "23505";
    }
    const database = new DatabaseError(SECRETS.sql);
    database.name = "error";
    class ProviderError extends Error {
      code = "PROVIDER_UNAVAILABLE";
      status = 503;
    }
    expect(safeErrorDetails(new ProviderError(SECRETS.steamUrl, { cause: database }))).toEqual({
      errorClass: "ProviderError",
      appCode: "PROVIDER_UNAVAILABLE",
      status: 503,
      dbCode: "23505",
    });
  });

  it("survives non-errors and hostile errors", () => {
    expect(safeErrorDetails(SECRETS.displayName)).toEqual({ errorClass: "Error" });
    const hostile = Object.defineProperty(new TypeError("x"), "code", {
      get() {
        throw new Error("getter");
      },
    });
    expect(safeErrorDetails(hostile)).toEqual({ errorClass: "TypeError" });
  });
});

describe("emitStructuredEvent", () => {
  it("routes each level and keeps safe fields as they are", () => {
    const { lines, sink } = capture();
    const rpc: ObservabilityEvent = {
      event: "rpc_completed",
      level: "info",
      service: "gaming-api",
      requestId: REQUEST_ID,
      caller: "core-app",
      method: "getUserGamingSummary",
      outcome: "ALREADY_LINKED",
      durationMs: 1.5,
      created: false,
      count: 0,
    };
    emitStructuredEvent({ ...rpc, provider: undefined }, sink);
    emitStructuredEvent({ ...rpc, level: "warn" }, sink);
    emitStructuredEvent({ ...rpc, level: "error" }, sink);
    expect(lines).toEqual([
      { method: "log", event: rpc },
      { method: "warn", event: { ...rpc, level: "warn" } },
      { method: "error", event: { ...rpc, level: "error" } },
    ]);
  });

  const EVENTS = [
    undefined,
    "riot_ingest_completed",
    "riot_ingest_failed",
    "riot_rate_limited",
    "riot_backfill_step",
    "chess_sync_completed",
    "chess_sync_failed",
    "opt_out_completed",
    "opt_out_replay_completed",
    "opt_out_replay_failed",
    "public_profile_served",
  ];
  it.each(
    secrets.flatMap(([kind, secret]) => EVENTS.map((event) => [kind, event, secret] as const)),
  )("never writes a planted %s in %s", (kind, event, secret) => {
    const { lines, sink } = capture();
    const planted = {
      event: event ?? secret,
      level: "error",
      service: secret,
      route: `/lol/euw/${secret}?q=${secret}`,
      method: secret,
      operation: secret,
      outcome: secret,
      check: secret,
      caller: secret,
      provider: secret,
      scope: secret,
      status: secret,
      durationMs: secret,
      count: Number(secret),
      errorClass: secret,
      dbCode: secret,
      appCode: secret,
      // Fields that do not exist are dropped, whatever they hold.
      displayName: secret,
      nested: { secret },
      // A user ID and a request ID are both UUIDs, so only this field cannot tell them apart.
      requestId: kind === "userId" ? undefined : secret,
    };
    // SAFETY: deliberately breaks the type, as an untyped caller could.
    emitStructuredEvent(planted as never, sink);
    expect(lines).toHaveLength(1);
    expect(JSON.stringify(lines)).not.toContain(secret);
    expect(lines[0]?.event.event).toBe(event ?? "[redacted]");
    expect(Object.keys(lines[0]?.event ?? {})).not.toContain("displayName");
    // JavaScript rounds a numeric SteamID, so the text check above would miss it.
    expect(lines[0]?.event.count).toBe("[redacted]");
  });

  it("keeps what the Riot events have to say", () => {
    const { lines, sink } = capture();
    const step: ObservabilityEvent = {
      event: "riot_backfill_step",
      level: "info",
      service: "gaming-ingest",
      provider: "riot",
      scope: "riot_account",
      outcome: "ok",
      count: 20,
    };
    const served: ObservabilityEvent = {
      event: "public_profile_served",
      level: "info",
      service: "stats-web",
      route: `/lol/euw/${SECRETS.riotId}`,
      cacheHit: true,
    };
    emitStructuredEvent(step, sink);
    emitStructuredEvent(served, sink);
    expect(lines.map(({ event }) => event)).toEqual([step, { ...served, route: "/lol/euw/*" }]);
  });

  it("reports a failure's safe details", () => {
    const { lines, sink } = capture();
    const failure = {
      event: "steam_sync_failed",
      service: "gaming-api",
      scope: "library",
    } as const;
    reportBackendFailure(failure, plantedError(), sink);
    expect(lines).toEqual([
      {
        method: "error",
        event: { ...failure, level: "error", errorClass: "Error", dbCode: "57014" },
      },
    ]);
  });

  it("never throws when the sink does", () => {
    const broken = () => {
      throw new Error("sink down");
    };
    reportBackendFailure({ event: "rpc_failed", service: "gaming-api" }, undefined, {
      log: broken,
      warn: broken,
      error: broken,
    });
  });
});

describe("createDatabaseQueryTracer", () => {
  function tracer(slowQueryMs?: number) {
    const events: ObservabilityEvent[] = [];
    const trace = createDatabaseQueryTracer({
      service: "gaming-api",
      slowQueryMs,
      emit: (event) => events.push(event),
    });
    return { events, trace };
  }

  it("says nothing about a fast query and warns about a slow one", async () => {
    const fast = tracer();
    expect(await fast.trace("select", () => Promise.resolve("rows"))).toBe("rows");
    expect(fast.events).toEqual([]);
    const slow = tracer(0);
    expect(await slow.trace("select", () => Promise.resolve("rows"))).toBe("rows");
    expect(slow.events).toMatchObject([{ event: "db_slow_query", operation: "select" }]);
  });

  it("reports a failed query and rethrows the same error, even if the emitter throws", async () => {
    const failure = plantedError();
    const { events, trace } = tracer();
    await expect(trace("insert", () => Promise.reject(failure))).rejects.toBe(failure);
    expect(events).toMatchObject([
      { event: "db_query_failed", operation: "insert", errorClass: "Error", dbCode: "57014" },
    ]);
    const broken = createDatabaseQueryTracer({
      service: "gaming-api",
      emit() {
        throw new Error("emitter down");
      },
    });
    await expect(broken("insert", () => Promise.reject(failure))).rejects.toBe(failure);
  });
});
