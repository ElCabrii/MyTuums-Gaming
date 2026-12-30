import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";
import { createTestHarness } from "wrangler";
import type { CoordinatorCall } from "./caller.js";

// The built Worker in workerd, for what only a real object can show: its SQLite and its eviction.
// The counting itself is tested in src/limiter.test.ts.

const INGEST = "mytuums-gaming-build-ingest";
const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

const harness = createTestHarness({
  workers: [
    {
      config: {
        name: "caller",
        main: path("caller.ts"),
        compatibility_date: "2026-12-08",
        durable_objects: {
          bindings: [
            { name: "RATE_LIMITS", class_name: "RateLimitCoordinator", script_name: INGEST },
          ],
        },
      },
    },
    {
      configPath: path("../wrangler.jsonc"),
      prebuiltWorkerDir: path("../.wrangler/dist"),
      secrets: { DATABASE_URL: "unused", STEAM_WEB_API_KEY: "unused", RIOT_API_KEY: "unused" },
    },
  ],
});
beforeAll(async () => {
  await harness.listen();
}, 30_000);
afterAll(() => harness.close());

async function send(call: CoordinatorCall, name: string) {
  const body = JSON.stringify({ name, call });
  const response = await harness.getWorker("caller").fetch("/", { method: "POST", body });
  return response.json();
}
const ask = (priority: "interactive" | "background", name = "shared:europe") =>
  send({ acquire: { method: "lol_match", priority } }, name);
const granted = { granted: true };
const refused = { granted: false };

test("an evicted object goes on counting where it was, and each key and host counts alone", async () => {
  const worker = harness.getWorker(INGEST);
  const evict = () => worker.evictDurableObject("RATE_LIMITS", { name: "shared:europe" });
  await send(
    {
      report: {
        method: "lol_match",
        appRateLimit: [{ count: 10, windowSeconds: 3600 }],
        methodRateLimit: [{ count: 100, windowSeconds: 3600 }],
      },
    },
    "shared:europe",
  );
  for (let call = 1; call <= 8; call += 1) expect(await ask("background")).toEqual(granted);
  expect(await ask("background")).toMatchObject(refused);
  expect(await ask("interactive")).toEqual(granted);

  await evict();
  expect(await ask("interactive")).toEqual(granted);
  expect(await ask("interactive")).toMatchObject(refused);
  await evict();
  expect(await ask("interactive")).toMatchObject(refused);
  for (const other of ["shared:euw1", "lol:europe", "tft:europe"]) {
    expect(await ask("background", other)).toEqual(granted);
  }

  const storage = await worker.getDurableObjectStorage("RATE_LIMITS", { name: "shared:europe" });
  expect(await storage.exec("select id from checkpoint")).toEqual([{ id: 1 }]);
});

test("the object sets no alarm and no timer, which would keep it awake and cost money", async () => {
  for (const file of ["coordinator", "limiter"]) {
    const source = await readFile(path(`../src/${file}.ts`), "utf8");
    expect(source, file).not.toMatch(/setAlarm|setTimeout|setInterval|\balarm\s*\(|waitUntil/);
  }
});
