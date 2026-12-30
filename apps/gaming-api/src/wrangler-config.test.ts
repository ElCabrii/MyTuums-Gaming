import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { unstable_readConfig } from "wrangler";

const read = (file: string) =>
  unstable_readConfig({ config: fileURLToPath(new URL(`../${file}`, import.meta.url).href) });

test.each([
  ["wrangler.jsonc", "mytuums-gaming-build", "development", "local"],
  ["wrangler.preview.jsonc", "mytuums-gaming-preview", "preview", "preview"],
  ["wrangler.production.jsonc", "mytuums-gaming-production", "production", "production"],
])("%s stays private, scheduled and traceless", (file, name, environment, bucket) => {
  const config = read(file);
  expect(config).toMatchObject({
    name: `${name}-api`,
    workers_dev: false,
    preview_urls: false,
    minify: true,
    upload_source_maps: true,
    // For the opt-outs that were cut off. The syncs are gaming-ingest's.
    triggers: { crons: ["* * * * *"] },
    r2_buckets: [
      {
        binding: "STATE_BUCKET",
        bucket_name: `mytuums-gaming-${bucket}-state`,
        jurisdiction: "eu",
      },
    ],
    // The queue that gaming-ingest reads for people who wait. It alone asks Riot's API.
    queues: { producers: [{ binding: "INTERACTIVE_QUEUE", queue: `${name}-interactive` }] },
    vars: { ENVIRONMENT: environment, MAINTENANCE_MODE: "off", INGEST_MODE: "on" },
    observability: {
      redact_query_string: true,
      logs: { head_sampling_rate: 1, invocation_logs: false },
      traces: { enabled: false },
    },
  });
  // No route and no custom domain: only a binding reaches this Worker.
  expect(config.routes ?? []).toEqual([]);
  expect([config.workflows, config.durable_objects.bindings]).toEqual([[], []]);
  if (environment === "development") return;
  expect(config.vars).toMatchObject({
    RIOT_LINKING_STATUS: "coming-soon",
    FACEIT_LINKING_STATUS: environment === "preview" ? "live" : "coming-soon",
    STATS_ORIGIN: unstable_readConfig({
      config: fileURLToPath(new URL(`../../stats-web/${file}`, import.meta.url).href),
    }).vars.STATS_ORIGIN,
  });
  expect(Object.keys(config.vars)).toHaveLength(6);
  // Those of Riot and FACEIT only once their sign-in opens, or no deploy could pass before that.
  const faceit = [
    "FACEIT_CLIENT_ID",
    "FACEIT_CLIENT_SECRET",
    "FACEIT_OPT_OUT_CLIENT_ID",
    "FACEIT_OPT_OUT_CLIENT_SECRET",
    "PRIVACY_HMAC_KEY",
  ];
  expect(config.secrets).toEqual({
    required: ["DATABASE_URL", "STEAM_WEB_API_KEY", ...(environment === "preview" ? faceit : [])],
  });
});
