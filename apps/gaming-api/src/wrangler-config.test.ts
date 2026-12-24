import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";
import { unstable_readConfig } from "wrangler";

const read = (file: string) =>
  unstable_readConfig({ config: fileURLToPath(new URL(`../${file}`, import.meta.url).href) });

test.each([
  ["wrangler.jsonc", "mytuums-gaming-build-api", "development", "local"],
  ["wrangler.preview.jsonc", "mytuums-gaming-preview-api", "preview", "preview"],
  ["wrangler.production.jsonc", "mytuums-gaming-production-api", "production", "production"],
])("%s stays private, scheduled and traceless", (file, name, environment, bucket) => {
  const config = read(file);
  expect(config).toMatchObject({
    name,
    workers_dev: false,
    preview_urls: false,
    minify: true,
    upload_source_maps: true,
    triggers: { crons: ["* * * * *"] },
    r2_buckets: [{ bucket_name: `mytuums-gaming-${bucket}-public`, jurisdiction: "eu" }],
    vars: { ENVIRONMENT: environment, MAINTENANCE_MODE: "off", INGEST_MODE: "on" },
    secrets: {
      required: ["DATABASE_URL", "STEAM_WEB_API_KEY", "IGDB_CLIENT_ID", "IGDB_CLIENT_SECRET"],
    },
    observability: {
      redact_query_string: true,
      logs: { head_sampling_rate: 1, invocation_logs: false },
      traces: { enabled: false },
    },
  });
  // No route and no custom domain: only a binding reaches this Worker.
  expect(config.routes ?? []).toEqual([]);
  if (environment !== "development") expect(Object.keys(config.vars)).toHaveLength(3);
});
