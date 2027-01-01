import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { unstable_readConfig } from "wrangler";

const read = (file: string) =>
  unstable_readConfig({ config: fileURLToPath(new URL(`../${file}`, import.meta.url).href) });

test.each([
  ["wrangler.jsonc", "mytuums-gaming-build", "development"],
  ["wrangler.preview.jsonc", "mytuums-gaming-preview", "preview"],
  ["wrangler.production.jsonc", "mytuums-gaming-production", "production"],
])("%s stays private, with its own secrets and queues", (file, name, environment) => {
  const config = read(file);
  expect(config).toMatchObject({
    name: `${name}-ingest`,
    workers_dev: false,
    preview_urls: false,
    minify: true,
    upload_source_maps: true,
    triggers: { crons: ["* * * * *"] },
    durable_objects: { bindings: [{ name: "RATE_LIMITS", class_name: "RateLimitCoordinator" }] },
    exports: { RateLimitCoordinator: { type: "durable-object", storage: "sqlite" } },
    workflows: [{ binding: "RIOT_BACKFILL", name: `${name}-riot-backfill`, jurisdiction: "eu" }],
    // The code reads the priority from the end of a queue's name.
    queues: {
      producers: [
        { binding: "INTERACTIVE_QUEUE", queue: `${name}-interactive` },
        { binding: "BACKGROUND_QUEUE", queue: `${name}-background` },
      ],
      consumers: [
        { queue: `${name}-interactive`, dead_letter_queue: `${name}-interactive-dlq` },
        { queue: `${name}-background`, dead_letter_queue: `${name}-background-dlq` },
      ],
    },
    vars: {
      ENVIRONMENT: environment,
      MAINTENANCE_MODE: "off",
      INGEST_MODE: "on",
      // FACEIT opens here together with gaming-api and stats-web.
      FACEIT_LINKING_STATUS: "live",
      // And Dota 2 together with gaming-api.
      DOTA2_STATUS: environment === "development" ? "live" : "coming-soon",
    },
    observability: {
      redact_query_string: true,
      logs: { head_sampling_rate: 1, invocation_logs: false },
      traces: { enabled: false },
    },
  });
  // No key of Riot's sign-in or of the opt-out, and no bucket.
  // Hosted, the deploy says which keys of Riot are needed: one for each game, or one for both.
  const riot = environment === "development" ? ["RIOT_API_KEY"] : [];
  const steam = ["STEAM_WEB_API_KEY", "IGDB_CLIENT_ID", "IGDB_CLIENT_SECRET"];
  expect(config.secrets).toEqual({
    required: ["DATABASE_URL", ...steam, ...riot, "FACEIT_API_KEY"],
  });
  expect(config.r2_buckets).toEqual([]);
  expect(config.routes ?? []).toEqual([]);
  if (environment === "development") return;
  expect(Object.keys(config.vars)).toHaveLength(5);
  // The login of preview may hold five connections, and each queue takes one for each consumer.
  const consumers = environment === "preview" ? 1 : 4;
  expect(config.queues.consumers?.map((it) => it.max_concurrency)).toEqual([consumers, consumers]);
});
