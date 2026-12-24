import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  deploy,
  DeployError,
  readOptions,
  resolveModes,
  smoke,
  type DeployOptions,
  type System,
} from "./deploy.js";

const MIGRATION_URL =
  "postgres://gaming_migrator.5cvdpl88im3b:hunter2@aws-eu-central-1-2.pg.psdb.cloud:5432/mytuums_gaming?sslmode=verify-full";
const SECRETS = ["DATABASE_URL", "STEAM_WEB_API_KEY", "IGDB_CLIENT_ID", "IGDB_CLIENT_SECRET"];
const NEVER_DEPLOYED = "✘ [ERROR] The Worker mytuums-gaming-preview-api has no deployments.";
const PREVIEW: DeployOptions = { target: "preview", "dry-run": false };

// The shapes wrangler 4.173.1 prints, with bindings the deploy must ignore.
const status = (...ids: string[]) =>
  JSON.stringify({ id: "d1", versions: ids.map((id) => ({ version_id: id, percentage: 50 })) });
const variable = (name: string, text: string) => ({ type: "plain_text", name, text });
const version = (...bindings: { type: string; name: string }[]) =>
  JSON.stringify({
    id: "v1",
    resources: { bindings: [{ type: "secret_text", name: "DATABASE_URL" }, ...bindings] },
  });
const running = (maintenance: string, ingest: string) =>
  version(variable("MAINTENANCE_MODE", maintenance), variable("INGEST_MODE", ingest));

/** What wrangler answers: a text, or an error with the same text. */
type Answer = string | Error;
interface World {
  tree: string;
  status: Answer;
  versions: Record<string, Answer>;
  secrets: Answer;
  audience: string;
  migrationUrl: string | undefined;
}

/** A world where a preview deploy succeeds, changed by `change`, and what was done to it. */
function pretend(change: Partial<World> = {}) {
  const world: World = {
    tree: "",
    status: status("v1"),
    versions: { v1: running("off", "on") },
    secrets: JSON.stringify(SECRETS.map((name) => ({ name, type: "secret_text" }))),
    audience: "a".repeat(64),
    migrationUrl: MIGRATION_URL,
    ...change,
  };
  const changes: string[] = [];
  const give = (answer: Answer | undefined) => {
    if (answer === undefined) throw new Error("The test expects no such command.");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const system: System = {
    read: (command, args) => {
      if (command === "git") return world.tree;
      const words = args.join(" ");
      if (words.includes("deployments status --json")) return give(world.status);
      if (words.includes("secret list")) return give(world.secrets);
      return give(world.versions[/versions view (\S+) --json/.exec(words)?.[1] ?? ""]);
    },
    pnpm: (args) => void changes.push(args.join(" ")),
    readConfig: (app) => ({
      vars: { ACCESS_AUDIENCE: world.audience, STATS_ORIGIN: "https://stats.example.test" },
      secrets: app === "gaming-api" ? { required: SECRETS } : undefined,
    }),
    migrationUrl: world.migrationUrl,
    migrate: (_url, environment, appRole) => {
      changes.push(`migrate ${environment} for ${appRole}`);
      return Promise.resolve();
    },
    fetch: () => Promise.reject(new Error("The test expects no request.")),
  };
  return { world, system, changes };
}

const printed: string[] = [];
beforeEach(() => {
  printed.length = 0;
  vi.spyOn(console, "log").mockImplementation((line) => void printed.push(String(line)));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

const deployed = (maintenance: string, ingest: string) => [
  "build",
  "migrate preview for gaming_app",
  `--filter @mytuums-gaming/gaming-api exec wrangler deploy --var MAINTENANCE_MODE:${maintenance} --var INGEST_MODE:${ingest} --config wrangler.preview.jsonc`,
  "--filter @mytuums-gaming/stats-web exec wrangler deploy --config wrangler.preview.jsonc",
];

test("options need a known target and known modes", () => {
  expect(readOptions(["--", "--target=preview", "--ingest=paused"])).toEqual({
    target: "preview",
    "dry-run": false,
    ingest: "paused",
  });
  for (const args of [
    [],
    ["--target=staging"],
    ["--target=preview", "--maintenance=on"],
    ["--target=preview", "--ingest=off"],
    ["--target=preview", "--force"],
  ]) {
    expect(() => readOptions(args), args.join(" ")).toThrow();
  }
});

test("a deploy builds, migrates, then replaces gaming-api before stats-web", async () => {
  const { system, changes } = pretend();
  await deploy(PREVIEW, system);
  expect(changes).toEqual(deployed("off", "on"));
  expect(printed.join("\n")).not.toContain("hunter2");
});

describe("the live modes", () => {
  test("paused ingestion survives a deploy", async () => {
    const { system, changes } = pretend({ versions: { v1: running("off", "paused") } });
    await deploy(PREVIEW, system);
    expect(changes).toEqual(deployed("off", "paused"));
  });

  test("frozen writes stop a deploy before anything changes, unless a flag decides", async () => {
    const versions = { v1: running("writes-blocked", "paused") };
    const { system, changes } = pretend({ versions });
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/--maintenance=off to end it/);
    await expect(deploy({ ...PREVIEW, ingest: "on" }, system)).rejects.toThrow(/frozen/);
    expect(changes).toEqual([]);

    await deploy({ ...PREVIEW, maintenance: "writes-blocked" }, system);
    expect(changes.splice(0)).toEqual(deployed("writes-blocked", "paused"));
    await deploy({ ...PREVIEW, maintenance: "off" }, system);
    expect(changes).toEqual(deployed("off", "paused"));
  });

  test("both flags still show the live modes, and warn about what they end", () => {
    const flags = { ...PREVIEW, maintenance: "off", ingest: "on" } as const;
    const modes = { maintenance: "off", ingest: "on" };
    const warnings = () => printed.filter((line) => line.startsWith("WARNING: "));

    const frozen = pretend({ versions: { v1: running("writes-blocked", "paused") } });
    expect(resolveModes(flags, frozen.system)).toEqual(modes);
    expect(printed).toContain(
      "live on mytuums-gaming-preview-api: maintenance writes-blocked, ingest paused",
    );
    expect(warnings()).toEqual([
      expect.stringContaining("--maintenance=off ends the freeze"),
      expect.stringContaining("--ingest=on resumes it"),
    ]);

    printed.length = 0;
    const neverDeployed = pretend({ status: new DeployError(NEVER_DEPLOYED) });
    expect(resolveModes(flags, neverDeployed.system)).toEqual(modes);
    expect(warnings()).toEqual([]);
  });

  test("a freeze that starts during the migration still stops both Workers", async () => {
    const { world, system, changes } = pretend();
    system.migrate = () => {
      world.versions.v1 = running("writes-blocked", "on");
      return Promise.resolve();
    };
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/frozen/);
    expect(changes).toEqual(["build"]);
  });

  test("one closed version of a gradual rollout is enough", () => {
    const { system } = pretend({
      status: status("v1", "v2"),
      versions: { v1: running("off", "paused"), v2: running("off", "on") },
    });
    expect(resolveModes(PREVIEW, system)).toEqual({ maintenance: "off", ingest: "paused" });
  });

  test.each<[string, Partial<World>]>([
    ["without a deployment", { status: new DeployError(NEVER_DEPLOYED) }],
    [
      "that does not exist",
      { status: new DeployError("This Worker does not exist on your account. [code: 10007]") },
    ],
    ["that only holds secrets", { versions: { v1: version() } }],
    ["behind a notice from wrangler", { status: `▲ [WARNING] Use cf\n${status("v1")}` }],
  ])("are open on a Worker %s", (_name, change) => {
    const { system } = pretend(change);
    expect(resolveModes(PREVIEW, system)).toEqual({ maintenance: "off", ingest: "on" });
  });

  test.each<[string, Partial<World>]>([
    ["the login fails", { status: new DeployError("Authentication error [code: 10000]") }],
    ["the network fails", { status: new DeployError("fetch failed") }],
    ["wrangler prints no JSON", { status: "All good" }],
    ["the deployment lists no version", { status: status() }],
    ["a version cannot be read", { versions: { v1: new DeployError("fetch failed") } }],
    ["a version has another shape", { versions: { v1: "{}" } }],
    ["a mode has an unknown value", { versions: { v1: running("maybe", "on") } }],
    [
      "a mode is a secret",
      { versions: { v1: version({ type: "secret_text", name: "MAINTENANCE_MODE" }) } },
    ],
  ])("stop a deploy when %s, unless both flags are given", async (_name, change) => {
    const { system, changes } = pretend(change);
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/Cannot read the live modes/);
    await expect(deploy({ ...PREVIEW, maintenance: "off" }, system)).rejects.toThrow(/Pass both/);
    expect(changes).toEqual([]);
    printed.length = 0;
    await deploy({ ...PREVIEW, maintenance: "off", ingest: "paused" }, system);
    expect(changes).toEqual(deployed("off", "paused"));
    expect(printed.join("\n")).toContain("WARNING: Cannot read the live modes");
  });
});

describe("before anything changes, a deploy refuses", () => {
  test.each<[string, Partial<World>, RegExp]>([
    ["local changes", { tree: "?? stray.ts\n" }, /local changes/],
    ["no migration URL", { migrationUrl: undefined }, /is not set/],
    [
      "MyTuums's database on the same branch",
      { migrationUrl: MIGRATION_URL.replace("/mytuums_gaming", "/postgres") },
      /must name mytuums_gaming/,
    ],
    [
      "the pooled port",
      { migrationUrl: MIGRATION_URL.replace(":5432", ":6432") },
      /direct port 5432/,
    ],
    [
      "the app login",
      { migrationUrl: MIGRATION_URL.replace("gaming_migrator", "gaming_app") },
      /must log in as gaming_migrator/,
    ],
    [
      "a missing secret",
      { secrets: '[{"name":"DATABASE_URL"},{"name":"IGDB_CLIENT_ID"}]' },
      /has no STEAM_WEB_API_KEY, IGDB_CLIENT_SECRET\./,
    ],
    [
      "a Worker that does not exist yet",
      { secrets: new DeployError('Worker "mytuums-gaming-preview-api" not found.') },
      /has no DATABASE_URL, .*secret put/,
    ],
    ["unreadable secrets", { secrets: new DeployError("fetch failed") }, /fetch failed/],
    ["an empty Access audience", { audience: "" }, /ACCESS_AUDIENCE is empty/],
  ])("%s", async (_name, change, message) => {
    const { system, changes } = pretend(change);
    const refusal = await deploy(PREVIEW, system).catch((error: Error) => error.message);
    expect(refusal).toMatch(message);
    expect(refusal).not.toContain("hunter2");
    expect(changes).toEqual([]);
  });

  test("production, while its database is only partly recorded", async () => {
    const { system, changes } = pretend();
    await expect(deploy({ ...PREVIEW, target: "production" }, system)).rejects.toThrow(
      /pg-environments\.json is filled in/,
    );
    expect(changes).toEqual([]);
  });
});

test("a dry run makes every check, prints the plan and changes nothing", async () => {
  const dryRun: DeployOptions = { ...PREVIEW, "dry-run": true };
  const ready = pretend();
  await deploy(dryRun, ready.system);
  expect(printed.filter((line) => line.startsWith("ok: "))).toHaveLength(5);
  expect(printed.filter((line) => line.startsWith("would: "))).toHaveLength(6);

  printed.length = 0;
  const unready = pretend({ audience: "", versions: { v1: running("writes-blocked", "on") } });
  await expect(deploy(dryRun, unready.system)).rejects.toThrow(/2 of 5 checks failed/);
  expect(printed.filter((line) => line.startsWith("BLOCKED: "))).toHaveLength(2);
  expect(printed.join("\n")).toContain("MAINTENANCE_MODE:<live>");
  expect([...ready.changes, ...unready.changes]).toEqual([]);
});

test("production must answer on /live and /health, with some patience", async () => {
  vi.useFakeTimers();
  const { system } = pretend();
  const asked: string[] = [];
  let isUp = false;
  system.fetch = (input) => {
    asked.push(input instanceof Request ? input.url : String(input));
    return Promise.resolve(Response.json({ status: isUp ? "ok" : "unavailable" }));
  };
  const done = smoke("production", system);
  await vi.advanceTimersByTimeAsync(1000);
  isUp = true;
  await vi.advanceTimersByTimeAsync(3000);
  await done;
  const [live, health] = ["https://stats.example.test/live", "https://stats.example.test/health"];
  expect(asked).toEqual([live, live, health]);

  isUp = false;
  const failed = expect(smoke("production", system)).rejects.toThrow(/live does not answer ok/);
  await vi.advanceTimersByTimeAsync(130_000);
  await failed;
});
