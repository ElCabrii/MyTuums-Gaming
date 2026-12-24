import { environmentSchema, publicProfileScopeSchema } from "@mytuums-gaming/contract";
import { emitStructuredEvent, reportBackendFailure } from "@mytuums-gaming/observability";
import { createAccessVerifier } from "./access.js";
import { createApp } from "./app.js";
import type { StatsEnv } from "./env.js";

/** Production serves files without this Worker, so public/_headers repeats these. */
const SECURITY_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "content-security-policy": [
    "default-src 'none'",
    "base-uri 'none'",
    "object-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; "),
};

/** Reads the configuration once. It throws rather than serve an environment it does not know. */
function configure(env: StatsEnv, fetchKeys?: typeof fetch) {
  const environment = environmentSchema.parse(env.ENVIRONMENT);
  const isOpen = env.ACCESS_MODE === "public";
  if (isOpen && environment === "preview") throw new Error("Preview must stay behind Access.");
  const steamLinking = env.STEAM_LINKING_STATUS;
  if (steamLinking !== "coming-soon" && steamLinking !== "live")
    throw new Error("STEAM_LINKING_STATUS must be coming-soon or live.");
  return {
    environment,
    authorize: isOpen
      ? () => Promise.resolve(true)
      : createAccessVerifier({
          teamDomain: env.ACCESS_TEAM_DOMAIN ?? "",
          audience: env.ACCESS_AUDIENCE ?? "",
          fetch: fetchKeys,
        }),
    app: createApp({
      environment,
      scope: publicProfileScopeSchema.parse(env.PUBLIC_PROFILE_SCOPE),
      origin: env.STATS_ORIGIN,
      isSteamLive: steamLinking === "live",
      assets: env.ASSETS,
      gaming: env.GAMING_PUBLIC,
      riotToken: env.RIOT_VERIFY_TOKEN,
      version: env.CF_VERSION_METADATA,
    }),
  };
}

const refuse = (status: number, text: string, headers?: HeadersInit) =>
  new Response(text, { status, headers });

/** Everything a request passes before and after the pages: host, Access, method, headers, log. */
export function createHandler(env: StatsEnv, fetchKeys?: typeof fetch) {
  let site: ReturnType<typeof configure> | undefined;

  async function respond(request: Request, requestId: string): Promise<Response> {
    if (new URL(request.url).origin !== env.STATS_ORIGIN) return refuse(404, "Not found");
    site ??= configure(env, fetchKeys);
    if (!(await site.authorize(request))) return refuse(403, "Forbidden");
    if (request.method !== "GET" && request.method !== "HEAD")
      return refuse(405, "Method not allowed", { allow: "GET, HEAD" });
    return site.app.fetch(request, { requestId });
  }

  return async (request: Request): Promise<Response> => {
    const requestId = crypto.randomUUID();
    const startedAt = Date.now();
    const seen = { service: "stats-web", requestId, route: request.url } as const;

    let response: Response;
    try {
      response = await respond(request, requestId);
      emitStructuredEvent({
        ...seen,
        event: "stats_request_completed",
        level: "info",
        method: request.method,
        status: response.status,
        durationMs: Date.now() - startedAt,
      });
    } catch (error) {
      reportBackendFailure({ ...seen, event: "stats_request_failed", status: 500 }, error);
      response = refuse(500, "Something went wrong. Try again in a moment.");
    }

    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(SECURITY_HEADERS)) headers.set(name, value);
    headers.set("x-request-id", requestId);
    if (env.ENVIRONMENT !== "production" || response.status >= 400)
      headers.set("x-robots-tag", "noindex, nofollow");
    if (env.ENVIRONMENT === "preview" || response.status >= 400)
      headers.set("cache-control", "private, no-store");

    if (request.method === "HEAD") {
      await response.body?.cancel().catch(() => {});
      return new Response(null, { status: response.status, headers });
    }
    return new Response(response.body, { status: response.status, headers });
  };
}
