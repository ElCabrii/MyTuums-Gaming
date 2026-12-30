import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { unstable_readConfig as readConfig } from "wrangler";

const read = (file: string) => readConfig({ config: join(import.meta.dirname, "..", file) });

describe.each([
  {
    environment: "preview",
    host: "preview-stats.mytuums.com",
    access: "access",
    scope: "opted-in",
    steam: "live",
    // The Worker checks Access, so no file may be served without it.
    isWorkerFirst: true,
  },
  {
    environment: "production",
    host: "stats.mytuums.com",
    access: "public",
    scope: "sample",
    steam: "live",
    // Files skip the Worker in Frankfurt and take their headers from public/_headers.
    isWorkerFirst: false,
  },
])("wrangler.$environment.jsonc", ({ environment, host, access, scope, steam, isWorkerFirst }) => {
  const config = read(`wrangler.${environment}.jsonc`);

  it("serves one host, with the Worker in Frankfurt", () => {
    expect(config.name).toBe(`mytuums-gaming-${environment}-stats`);
    expect(config.routes).toEqual([{ pattern: host, custom_domain: true }]);
    expect(config.placement).toEqual({ region: "aws:eu-central-1" });
    expect(config.workers_dev).toBe(false);
    expect(config.preview_urls).toBe(false);
    expect(config.assets).toMatchObject({
      run_worker_first: isWorkerFirst,
      not_found_handling: "none",
    });
    expect(config.minify).toBe(true);
    // The deploy reads the running version from /live.
    expect(config.version_metadata).toEqual({ binding: "CF_VERSION_METADATA" });
    expect(config.vars).toMatchObject({
      ENVIRONMENT: environment,
      STATS_ORIGIN: `https://${host}`,
      ACCESS_MODE: access,
      PUBLIC_PROFILE_SCOPE: scope,
      STEAM_LINKING_STATUS: steam,
      // Until Riot approves its sign-in.
      RIOT_LINKING_STATUS: "coming-soon",
      // Until FACEIT has given us its clients. It opens in all three Workers together.
      FACEIT_LINKING_STATUS: "coming-soon",
    });
  });

  it("reaches data only through StatsPublicService of its own environment", () => {
    expect(config.services).toEqual([
      {
        binding: "GAMING_PUBLIC",
        service: `mytuums-gaming-${environment}-api`,
        entrypoint: "StatsPublicService",
        props: { caller: "stats-web", environment },
      },
    ]);
    expect(config.hyperdrive).toEqual([]);
    expect(JSON.stringify(config)).not.toMatch(
      /DATABASE_URL|postgres|STEAM_(?!LINKING_STATUS)|RIOT_(?!VERIFY_TOKEN|LINKING_STATUS)|TWITCH_|IGDB_|API_KEY|CLIENT_SECRET/,
    );
  });

  it("logs without query strings, invocation logs or traces", () => {
    expect(config.observability).toMatchObject({
      enabled: true,
      redact_query_string: true,
      issues: { enabled: true },
      logs: { enabled: true, head_sampling_rate: 1, invocation_logs: false, persist: true },
      traces: { enabled: false },
    });
  });
});

it("counts the refreshes and the look-ups of each environment apart", () => {
  const files = ["wrangler.jsonc", "wrangler.preview.jsonc", "wrangler.production.jsonc"];
  const limits = (name: string, namespace_id: string, limit: number) => ({
    name,
    namespace_id,
    simple: { limit, period: 60 },
  });
  // Cloudflare adds up the counts of two bindings that have the same ID.
  expect(files.map((file) => read(file).ratelimits)).toEqual([
    [limits("REFRESH_LIMIT", "1000", 20), limits("PAGE_LIMIT", "1003", 120)],
    [limits("REFRESH_LIMIT", "2001", 20), limits("PAGE_LIMIT", "2003", 120)],
    [limits("REFRESH_LIMIT", "2002", 20), limits("PAGE_LIMIT", "2004", 120)],
  ]);
});
