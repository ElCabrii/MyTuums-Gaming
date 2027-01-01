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
const PRODUCTION_MIGRATION_URL = MIGRATION_URL.replace("5cvdpl88im3b", "8turrfs1kds0");
const SECRETS = ["DATABASE_URL", "STEAM_WEB_API_KEY"];
/** What the wrangler files of gaming-ingest ask for. The keys of Riot come on top. */
const STEAM_CRON = [...SECRETS, "IGDB_CLIENT_ID", "IGDB_CLIENT_SECRET"];
const INGEST_SECRETS = [...STEAM_CRON, "RIOT_API_KEY"];
const RIOT_GAME_KEYS = ["RIOT_LOL_API_KEY", "RIOT_TFT_API_KEY"];
const RIOT_SIGN_IN = ["RSO_CLIENT_ID", "RSO_PRIVATE_KEY", "PRIVACY_HMAC_KEY"];
const FACEIT_SECRETS = [
  "FACEIT_CLIENT_ID",
  "FACEIT_CLIENT_SECRET",
  "FACEIT_OPT_OUT_CLIENT_ID",
  "FACEIT_OPT_OUT_CLIENT_SECRET",
  "PRIVACY_HMAC_KEY",
];
const listed = (names: string[]) =>
  JSON.stringify(names.map((name) => ({ name, type: "secret_text" })));
const NEVER_DEPLOYED = "✘ [ERROR] The Worker mytuums-gaming-preview-api has no deployments.";
const PREVIEW: DeployOptions = { target: "preview", "dry-run": false };
const PRODUCTION: DeployOptions = { target: "production", "dry-run": false };
/** What is deployed, and what ran before. */
const [COMMIT, OLD] = ["c0de".repeat(10), "01d0".repeat(10)];

// The shapes wrangler 4.173.1 prints, with bindings the deploy must ignore.
const status = (...ids: string[]) =>
  JSON.stringify({ id: "d1", versions: ids.map((id) => ({ version_id: id, percentage: 50 })) });
const variable = (name: string, text: string) => ({ type: "plain_text", name, text });
const version = (tag: string | undefined, ...bindings: { type: string; name: string }[]) =>
  JSON.stringify({
    id: "v1",
    annotations: { "workers/triggered_by": "upload", "workers/tag": tag },
    resources: { bindings: [{ type: "secret_text", name: "DATABASE_URL" }, ...bindings] },
  });
const running = (maintenance: string, ingest: string, tag = OLD) =>
  version(tag, variable("MAINTENANCE_MODE", maintenance), variable("INGEST_MODE", ingest));

// The shapes of GitHub's REST API.
const ref = (sha: string) => JSON.stringify({ ref: "refs/heads/main", object: { sha } });
const run = (name: string, conclusion: string | null, change = {}) => ({
  id: 1,
  name,
  head_sha: COMMIT,
  status: conclusion ? "completed" : "in_progress",
  conclusion,
  app: { slug: "github-actions" },
  ...change,
});
const checkRuns = (...runs: ReturnType<typeof run>[]) =>
  JSON.stringify({ total_count: runs.length, check_runs: runs });
const [VERIFY, SUITES] = [run("Verify", "success"), run("Postgres suites", "success")];

/** What `wrangler queues info` prints. */
const queueInfo = (name: string, jurisdiction = "Jurisdiction: eu\n") =>
  `Queue Name: ${name}\nQueue ID: q1\n${jurisdiction}Number of Producers: 0\n`;

/** What a command answers: a text, or an error with what it said. */
type Answer = string | Error;
interface World {
  head: string;
  tree: string;
  branch: string;
  main: Answer;
  checkRuns: Answer;
  /** The deployment of `gaming-api`, of `gaming-ingest` and of `stats-web`. */
  status: Answer;
  ingestStatus: Answer;
  statsStatus: Answer;
  versions: Record<string, Answer>;
  secrets: Answer;
  ingestSecrets: Answer;
  /** `RIOT_LINKING_STATUS` in the files of the two Workers that have it. */
  apiLinking: string;
  statsLinking: string;
  /** `FACEIT_LINKING_STATUS` in the files of all three. */
  faceitLinking: { api: string; ingest: string; stats: string };
  /** `DOTA2_STATUS` in the files of the two Workers that have it. */
  dota2: { api: string; ingest: string };
  bucket: Answer;
  /** Only those that do not answer as they should. */
  queues: Record<string, Answer>;
  audience: string;
  migrationUrl: string | undefined;
  pending: string[] | Error;
}

/** Riot's sign-in is open, with all that it needs. */
const OPEN = {
  apiLinking: "live",
  statsLinking: "live",
  secrets: listed([...SECRETS, ...RIOT_SIGN_IN]),
  ingestSecrets: listed([...STEAM_CRON, ...RIOT_GAME_KEYS]),
} satisfies Partial<World>;

/** So is FACEIT's. */
const OPEN_FACEIT = {
  faceitLinking: { api: "live", ingest: "live", stats: "live" },
  secrets: listed([...SECRETS, ...FACEIT_SECRETS]),
  ingestSecrets: listed([...INGEST_SECRETS, "FACEIT_API_KEY"]),
} satisfies Partial<World>;

/** A world where a deploy succeeds, changed by `change`, and what was done to it. */
function pretend(change: Partial<World> = {}) {
  const world: World = {
    head: COMMIT,
    tree: "",
    branch: "main",
    main: ref(COMMIT),
    checkRuns: checkRuns(VERIFY, SUITES),
    status: status("v1"),
    ingestStatus: status("i1"),
    statsStatus: status("s1"),
    secrets: listed(SECRETS),
    ingestSecrets: listed(INGEST_SECRETS),
    apiLinking: "coming-soon",
    statsLinking: "coming-soon",
    faceitLinking: { api: "coming-soon", ingest: "coming-soon", stats: "coming-soon" },
    dota2: { api: "coming-soon", ingest: "coming-soon" },
    bucket: "",
    queues: {},
    audience: "a".repeat(64),
    migrationUrl: MIGRATION_URL,
    pending: [],
    ...change,
    versions: {
      v1: running("off", "on"),
      i1: running("off", "on"),
      s1: version(OLD),
      ...change.versions,
    },
  };
  const changes: string[] = [];
  const give = <T>(answer: T | Error | undefined): T => {
    if (answer === undefined) throw new Error("The test expects no such command.");
    if (answer instanceof Error) throw answer;
    return answer;
  };
  const system: System = {
    read: (command, args) => {
      const words = args.join(" ");
      if (words === "rev-parse HEAD") return `${world.head}\n`;
      if (words === "branch --show-current") return `${world.branch}\n`;
      if (command === "git") return world.tree;
      if (command === "gh") {
        return give(words.includes("/check-runs") ? world.checkRuns : world.main);
      }
      if (words.includes("deployments status --json")) {
        if (words.includes("/stats-web")) return give(world.statsStatus);
        return give(words.includes("/gaming-ingest") ? world.ingestStatus : world.status);
      }
      if (words.includes("secret list")) {
        return give(words.includes("/gaming-ingest") ? world.ingestSecrets : world.secrets);
      }
      if (words.includes("r2 bucket info")) return give(world.bucket);
      const queue = /queues info (\S+)/.exec(words)?.[1];
      if (queue) return give(world.queues[queue] ?? queueInfo(queue));
      return give(world.versions[/versions view (\S+) --json/.exec(words)?.[1] ?? ""]);
    },
    pnpm: (args) => {
      const words = args.join(" ");
      changes.push(words);
      // The version a deploy uploads replaces what was live, with the tag and modes it is given.
      const given = (name: RegExp) => name.exec(words)?.[1] ?? "";
      const tag = given(/--tag (\S+)/);
      const modes = [given(/MAINTENANCE_MODE:(\S+)/), given(/INGEST_MODE:(\S+)/)] as const;
      if (words.includes("/gaming-api exec wrangler deploy")) {
        world.status = status("v2");
        world.versions.v2 = running(...modes, tag);
      }
      if (words.includes("/gaming-ingest exec wrangler deploy")) {
        world.ingestStatus = status("i2");
        world.versions.i2 = running(...modes, tag);
      }
      if (words.includes("/stats-web exec wrangler deploy")) {
        world.statsStatus = status("s2");
        world.versions.s2 = version(tag);
      }
    },
    readConfig: (app, target): ReturnType<System["readConfig"]> => {
      const queue = (name: string) => `mytuums-gaming-${target}-${name}`;
      const interactive = { binding: "INTERACTIVE_QUEUE", queue: queue("interactive") };
      const bucket = (name: string) => ({
        binding: name,
        bucket_name: `mytuums-gaming-${target}-${name}`,
      });
      switch (app) {
        case "gaming-ingest":
          return {
            vars: {
              FACEIT_LINKING_STATUS: world.faceitLinking.ingest,
              DOTA2_STATUS: world.dota2.ingest,
            },
            secrets: { required: STEAM_CRON },
            r2_buckets: [],
            queues: {
              producers: [interactive],
              consumers: ["interactive", "background"].map((name) => ({
                queue: queue(name),
                dead_letter_queue: queue(`${name}-dlq`),
              })),
            },
          };
        case "gaming-api":
          return {
            vars: {
              RIOT_LINKING_STATUS: world.apiLinking,
              FACEIT_LINKING_STATUS: world.faceitLinking.api,
              DOTA2_STATUS: world.dota2.api,
            },
            secrets: { required: SECRETS },
            r2_buckets: [bucket("state")],
            queues: { producers: [interactive] },
          };
        case "stats-web":
          return {
            vars: {
              ACCESS_AUDIENCE: world.audience,
              STATS_ORIGIN: "https://stats.example.test",
              RIOT_LINKING_STATUS: world.statsLinking,
              FACEIT_LINKING_STATUS: world.faceitLinking.stats,
            },
            secrets: undefined,
            r2_buckets: [],
            queues: {},
          };
      }
    },
    migrationUrl: world.migrationUrl,
    pendingMigrations: () => new Promise((resolve) => resolve(give(world.pending))),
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

const writer = (app: string, maintenance: string, ingest: string) =>
  `--filter @mytuums-gaming/${app} exec wrangler deploy --no-x-provision --tag ${COMMIT} --var MAINTENANCE_MODE:${maintenance} --var INGEST_MODE:${ingest} --config wrangler.preview.jsonc`;
/** Everything a deploy to preview does. `api` is for a gaming-api that runs in other modes. */
const deployed = (maintenance: string, ingest: string, api = [maintenance, ingest] as const) => [
  "build",
  "migrate preview for gaming_app",
  writer("gaming-ingest", maintenance, ingest),
  writer("gaming-api", ...api),
  `--filter @mytuums-gaming/stats-web exec wrangler deploy --no-x-provision --tag ${COMMIT} --config wrangler.preview.jsonc`,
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

test("a deploy builds, migrates, then replaces gaming-ingest, gaming-api and stats-web", async () => {
  const { system, changes } = pretend();
  await deploy(PREVIEW, system);
  expect(changes).toEqual(deployed("off", "on"));
  expect(printed.join("\n")).not.toContain("hunter2");
});

describe("the commit", () => {
  test.each<[string, Partial<World>, RegExp]>([
    ["is on another branch", { branch: "feature" }, /from main, not from feature/],
    ["is not main on GitHub", { main: ref(OLD) }, /main on GitHub is 01d0/],
    ["cannot be compared", { main: new DeployError("run: gh auth login") }, /gh auth login/],
    [
      "has a failed check",
      { checkRuns: checkRuns(VERIFY, run("Postgres suites", "failure")) },
      /Not green: Postgres suites\./,
    ],
    // GitHub lets a skipped check through where one is required.
    [
      "has a skipped check",
      { checkRuns: checkRuns(run("Verify", "skipped"), SUITES) },
      /Not green: Verify\./,
    ],
    [
      "has a check that still runs",
      { checkRuns: checkRuns(run("Verify", null), SUITES) },
      /Not green: Verify\./,
    ],
    ["was never checked", { checkRuns: checkRuns() }, /Not green: Verify, Postgres suites\./],
    [
      "failed when it was checked again",
      { checkRuns: checkRuns(run("Verify", "failure", { id: 2 }), VERIFY, SUITES) },
      /Not green: Verify\./,
    ],
    [
      "has only the check of another commit",
      { checkRuns: checkRuns({ ...VERIFY, head_sha: OLD }, SUITES) },
      /Not green: Verify\./,
    ],
    [
      "has only the check of another app",
      { checkRuns: checkRuns({ ...VERIFY, app: { slug: "impostor" } }, SUITES) },
      /Not green: Verify\./,
    ],
    [
      "has more checks than one page holds",
      { checkRuns: JSON.stringify({ total_count: 101, check_runs: [VERIFY, SUITES] }) },
      /101 checks/,
    ],
  ])("is refused by production when it %s", async (_name, change, message) => {
    const { system, changes } = pretend(change);
    await expect(deploy(PRODUCTION, system)).rejects.toThrow(message);
    expect(changes).toEqual([]);
  });

  test("is taken by production when it is main and its last checks passed", async () => {
    const failedBefore = run("Verify", "failure", { id: 0 });
    const { system } = pretend({
      checkRuns: checkRuns(failedBefore, VERIFY, SUITES),
      migrationUrl: PRODUCTION_MIGRATION_URL,
    });
    await deploy({ ...PRODUCTION, "dry-run": true }, system);
    expect(printed).toContain("ok: the commit is main on GitHub");
    expect(printed).toContain("ok: CI has passed on the commit");
  });

  test.each<[string, Partial<World>, string]>([
    [
      "GitHub does not have it",
      { checkRuns: new DeployError("gh: No commit found for SHA: c0de (HTTP 422)") },
      "Push it first",
    ],
    ["CI has not passed", { checkRuns: checkRuns(run("Verify", null)) }, "Not green: Verify, Post"],
    ["GitHub cannot be asked", { checkRuns: new DeployError("gh auth login") }, "gh auth login"],
  ])("is taken by preview with a warning when %s", async (_name, change, warning) => {
    const { system, changes } = pretend({ branch: "feature", ...change });
    await deploy(PREVIEW, system);
    expect(changes).toEqual(deployed("off", "on"));
    const warnings = printed.filter((line) => line.startsWith("WARNING: "));
    expect(warnings).toEqual([expect.stringContaining(warning)]);
  });

  // wrangler bundles the files on disk, so its --tag would name a commit that is not deployed.
  test.each<[string, Partial<World>, RegExp]>([
    ["HEAD moves", { head: OLD }, /HEAD was c0de\w+ and is now 01d0/],
    ["a file changes", { tree: " M apps/gaming-api/src/index.ts\n" }, /local changes/],
  ])("goes no further once %s, whatever step is running", async (_name, change, message) => {
    // The build, the migration, gaming-ingest, gaming-api, stats-web.
    for (const step of [1, 2, 3, 4, 5]) {
      const { world, system, changes } = pretend();
      const { pnpm, migrate } = system;
      const meanwhile = () => {
        if (changes.length === step) Object.assign(world, change);
      };
      system.pnpm = (args) => {
        pnpm(args);
        meanwhile();
      };
      system.migrate = async (...args) => {
        await migrate(...args);
        meanwhile();
      };
      await expect(deploy(PREVIEW, system), `during step ${step}`).rejects.toThrow(message);
      expect(changes).toEqual(deployed("off", "on").slice(0, step));
    }
  });
});

describe("the live modes", () => {
  const both = (maintenance: string, ingest: string) => ({
    "gaming-ingest": { maintenance, ingest },
    "gaming-api": { maintenance, ingest },
  });

  test("paused ingestion survives a deploy, on each Worker as it is", async () => {
    for (const [ingest, api] of [
      ["paused", "paused"],
      ["on", "paused"],
      ["paused", "on"],
    ] as const) {
      const versions = { i1: running("off", ingest), v1: running("off", api) };
      const { system, changes } = pretend({ versions });
      await deploy(PREVIEW, system);
      expect(changes).toEqual(deployed("off", ingest, ["off", api]));
    }
  });

  test("a first gaming-ingest starts as gaming-api runs, so it cannot end a pause", async () => {
    const paused = { v1: running("off", "paused") };
    for (const world of [
      { ingestStatus: new DeployError(NEVER_DEPLOYED), versions: paused },
      // The empty Worker that `wrangler secret put` has made.
      { versions: { ...paused, i1: version(undefined) } },
    ]) {
      const { system, changes } = pretend(world);
      await deploy(PREVIEW, system);
      expect(changes).toEqual(deployed("off", "paused"));
    }
  });

  test.each(["i1", "v1"])("a freeze on one Worker alone (%s) stops a deploy", async (frozen) => {
    const { system, changes } = pretend({
      versions: { [frozen]: running("writes-blocked", "on") },
    });
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/Writes are frozen on mytuums-gaming-/);
    expect(changes).toEqual([]);
    // A flag decides for both.
    await deploy({ ...PREVIEW, maintenance: "writes-blocked" }, system);
    expect(changes).toEqual(deployed("writes-blocked", "on"));
  });

  test("frozen writes stop a deploy before anything changes, unless a flag decides", async () => {
    const frozen = running("writes-blocked", "paused");
    const { system, changes } = pretend({ versions: { v1: frozen, i1: frozen } });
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
    const modes = both("off", "on");
    const warnings = () => printed.filter((line) => line.startsWith("WARNING: "));

    const closed = running("writes-blocked", "paused");
    const frozen = pretend({ versions: { v1: closed, i1: closed } });
    expect(resolveModes(flags, frozen.system)).toEqual(modes);
    for (const name of ["ingest", "api"]) {
      expect(printed).toContain(
        `live on mytuums-gaming-preview-${name}: version ${OLD}, maintenance writes-blocked, ingest paused`,
      );
    }
    const ends = [
      ["ingest", "--maintenance=off ends the freeze"],
      ["ingest", "--ingest=on resumes it"],
      ["api", "--maintenance=off ends the freeze"],
      ["api", "--ingest=on resumes it"],
    ];
    const warned = warnings();
    expect(warned).toHaveLength(ends.length);
    for (const [index, [worker, end]] of ends.entries()) {
      expect(warned[index]).toMatch(new RegExp(`on mytuums-gaming-preview-${worker}, and ${end}`));
    }

    printed.length = 0;
    const none = new DeployError(NEVER_DEPLOYED);
    const neverDeployed = pretend({ status: none, ingestStatus: none });
    expect(resolveModes(flags, neverDeployed.system)).toEqual(modes);
    expect(warnings()).toEqual([]);
  });

  test("a freeze that starts during the migration still stops all the Workers", async () => {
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
      versions: { v1: running("off", "on"), v2: running("off", "paused") },
    });
    expect(resolveModes(PREVIEW, system)["gaming-api"]).toEqual({
      maintenance: "off",
      ingest: "paused",
    });
  });

  test.each<[string, Partial<World>]>([
    ["without a deployment", { status: new DeployError(NEVER_DEPLOYED) }],
    [
      "that does not exist",
      { status: new DeployError("This Worker does not exist on your account. [code: 10007]") },
    ],
    ["that only holds secrets", { versions: { v1: version(undefined) } }],
    ["behind a notice from wrangler", { status: `▲ [WARNING] Use cf\n${status("v1")}` }],
  ])("are open on a Worker %s", (_name, change) => {
    const { system } = pretend(change);
    expect(resolveModes(PREVIEW, system)).toEqual(both("off", "on"));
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
      { versions: { v1: version(OLD, { type: "secret_text", name: "MAINTENANCE_MODE" }) } },
    ],
  ])("stop a deploy when %s, unless both flags are given", async (_name, change) => {
    // What keeps wrangler from reading one Worker can keep it from reading the others.
    const { system, changes } = pretend({ statsStatus: change.status ?? "", ...change });
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/Cannot read the live modes/);
    await expect(deploy({ ...PREVIEW, maintenance: "off" }, system)).rejects.toThrow(/Pass both/);
    expect(changes).toEqual([]);
    printed.length = 0;
    await deploy({ ...PREVIEW, maintenance: "off", ingest: "paused" }, system);
    expect(changes).toEqual(deployed("off", "paused"));
    expect(printed.join("\n")).toContain("WARNING: Cannot read the live modes");
  });

  test("stop a deploy when only those of gaming-ingest cannot be read", async () => {
    const { system, changes } = pretend({ ingestStatus: new DeployError("fetch failed") });
    await expect(deploy(PREVIEW, system)).rejects.toThrow(/live modes of \S+-ingest/);
    expect(changes).toEqual([]);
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
    ["a missing secret", { secrets: listed(["DATABASE_URL"]) }, /-api has no STEAM_WEB_API_KEY\./],
    [
      "a gaming-ingest from before it read Steam",
      { ingestSecrets: listed(["DATABASE_URL", "RIOT_API_KEY"]) },
      /-ingest has no STEAM_WEB_API_KEY, IGDB_CLIENT_ID, IGDB_CLIENT_SECRET\. .*\/gaming-ingest exec wrangler secret put/,
    ],
    [
      "a Worker that does not exist yet",
      { secrets: new DeployError('Worker "mytuums-gaming-preview-api" not found.') },
      /has no DATABASE_URL, .*secret put/,
    ],
    [
      "a missing key of Riot",
      { ingestSecrets: listed(STEAM_CRON) },
      /-ingest has no RIOT_API_KEY\. .*\/gaming-ingest exec wrangler secret put/,
    ],
    [
      "a key of Riot for one game alone",
      { ingestSecrets: listed([...STEAM_CRON, "RIOT_LOL_API_KEY"]) },
      /-ingest has no RIOT_TFT_API_KEY\./,
    ],
    [
      "an open Riot sign-in on one key for both games",
      { ...OPEN, ingestSecrets: listed(INGEST_SECRETS) },
      /-ingest has no RIOT_LOL_API_KEY, RIOT_TFT_API_KEY\./,
    ],
    [
      "an open Riot sign-in where one game still uses the key for both",
      { ...OPEN, ingestSecrets: listed([...INGEST_SECRETS, "RIOT_TFT_API_KEY"]) },
      /-ingest has no RIOT_LOL_API_KEY\./,
    ],
    [
      "a gaming-ingest that does not exist yet",
      { ingestSecrets: new DeployError('Worker "mytuums-gaming-preview-ingest" not found.') },
      /-ingest has no DATABASE_URL, STEAM_WEB_API_KEY, .*, RIOT_API_KEY\./,
    ],
    [
      "a Riot sign-in that only gaming-api opens",
      { apiLinking: "live", secrets: listed([...SECRETS, ...RIOT_SIGN_IN]) },
      /RIOT_LINKING_STATUS is "live" in apps\/gaming-api and "coming-soon" in apps\/stats-web/,
    ],
    [
      "a Riot sign-in that only stats-web offers",
      { statsLinking: "live" },
      /"coming-soon" in apps/,
    ],
    [
      "an unknown RIOT_LINKING_STATUS",
      { apiLinking: "open", statsLinking: "open" },
      /Set all to coming-soon or all to live/,
    ],
    [
      "an open Riot sign-in without its secrets",
      { ...OPEN, secrets: listed([...SECRETS, "RSO_CLIENT_ID"]) },
      /-api has no RSO_PRIVATE_KEY, PRIVACY_HMAC_KEY\./,
    ],
    [
      "a FACEIT that gaming-ingest would never read",
      { ...OPEN_FACEIT, faceitLinking: { api: "live", ingest: "coming-soon", stats: "live" } },
      /FACEIT_LINKING_STATUS is "live" in \S+ and "coming-soon" in apps\/gaming-ingest and "live"/,
    ],
    [
      "a FACEIT that only stats-web closes",
      { ...OPEN_FACEIT, faceitLinking: { api: "live", ingest: "live", stats: "coming-soon" } },
      /FACEIT_LINKING_STATUS .*"coming-soon" in apps\/stats-web/,
    ],
    [
      "a Dota 2 that gaming-ingest would never read",
      { dota2: { api: "live", ingest: "coming-soon" } },
      /DOTA2_STATUS is "live" in apps\/gaming-api and "coming-soon" in apps\/gaming-ingest/,
    ],
    [
      "an open FACEIT sign-in without its secrets",
      { ...OPEN_FACEIT, secrets: listed([...SECRETS, "FACEIT_CLIENT_ID", "FACEIT_CLIENT_SECRET"]) },
      /-api has no FACEIT_OPT_OUT_CLIENT_ID, FACEIT_OPT_OUT_CLIENT_SECRET, PRIVACY_HMAC_KEY\./,
    ],
    [
      "an open FACEIT sign-in without the key of its Data API",
      { ...OPEN_FACEIT, ingestSecrets: listed(INGEST_SECRETS) },
      /-ingest has no FACEIT_API_KEY\./,
    ],
    [
      "missing queues, all of them at once",
      {
        queues: {
          "mytuums-gaming-preview-background": new DeployError(
            'Queue "mytuums-gaming-preview-background" does not exist. To create it, run: x',
          ),
          // As if Cloudflare had looked for a part of the name.
          "mytuums-gaming-preview-interactive": queueInfo("mytuums-gaming-preview-interactive-dlq"),
        },
      },
      /no queue \S+-interactive\. .*create \S+-interactive --jurisdiction eu .*\n.*create \S+-background --jurisdiction eu /,
    ],
    [
      "a dead letter queue outside the EU",
      {
        queues: {
          "mytuums-gaming-preview-background-dlq": queueInfo(
            "mytuums-gaming-preview-background-dlq",
            "",
          ),
        },
      },
      /background-dlq is not in the EU jurisdiction/,
    ],
    [
      "a queue that cannot be read",
      { queues: { "mytuums-gaming-preview-interactive": new DeployError("fetch failed") } },
      /fetch failed/,
    ],
    ["unreadable secrets", { secrets: new DeployError("fetch failed") }, /fetch failed/],
    ["a database that does not answer", { pending: new Error("timeout expired") }, /expired/],
    [
      "a missing bucket",
      { bucket: new DeployError("The specified bucket does not exist. [code: 10006]") },
      /no EU bucket mytuums-gaming-preview-state\. .*create \S+ --jurisdiction eu/,
    ],
    ["an unreadable bucket", { bucket: new DeployError("fetch failed") }, /fetch failed/],
    ["an empty Access audience", { audience: "" }, /ACCESS_AUDIENCE is empty/],
  ])("%s", async (_name, change, message) => {
    const { system, changes } = pretend(change);
    const refusal = await deploy(PREVIEW, system).catch((error: Error) => error.message);
    expect(refusal).toMatch(message);
    expect(refusal).not.toContain("hunter2");
    expect(changes).toEqual([]);
  });

  test("production, when given preview's database", async () => {
    const { system, changes } = pretend();
    await expect(deploy(PRODUCTION, system)).rejects.toThrow(/names another branch/);
    expect(changes).toEqual([]);
  });
});

test.each<[string, Partial<World>]>([
  ["an open FACEIT sign-in, while Riot's is closed,", OPEN_FACEIT],
  ["an open Riot sign-in, with its three secrets and a key for each game,", OPEN],
  [
    "a closed one with a key for each game and none for both",
    { ingestSecrets: OPEN.ingestSecrets },
  ],
])("%s deploys", async (_name, change) => {
  const { system, changes } = pretend(change);
  await deploy(PREVIEW, system);
  expect(changes).toEqual(deployed("off", "on"));
});

test("a dry run makes every check, shows what is live and planned, and changes nothing", async () => {
  const dryRun: DeployOptions = { ...PREVIEW, "dry-run": true };
  const ready = pretend({ branch: "feature", pending: ["0004_next", "0005_last"] });
  await deploy(dryRun, ready.system);
  expect(printed).toEqual(
    expect.arrayContaining([
      `commit: ${COMMIT} on feature`,
      "CI: Verify success, Postgres suites success",
      `live on mytuums-gaming-preview-ingest: version ${OLD}, maintenance off, ingest on`,
      `live on mytuums-gaming-preview-api: version ${OLD}, maintenance off, ingest on`,
      `live on mytuums-gaming-preview-stats: version ${OLD}`,
      "migrations to run: 0004_next, 0005_last",
    ]),
  );
  expect(printed.filter((line) => line.startsWith("ok: "))).toHaveLength(13);
  expect(printed.filter((line) => line.startsWith("would: "))).toHaveLength(7);

  printed.length = 0;
  const unready = pretend({ audience: "", versions: { v1: running("writes-blocked", "on") } });
  await expect(deploy(dryRun, unready.system)).rejects.toThrow(/2 of 13 checks failed/);
  expect(printed.filter((line) => line.startsWith("BLOCKED: "))).toHaveLength(2);
  expect(printed.join("\n")).toContain("MAINTENANCE_MODE:<live>");
  expect([...ready.changes, ...unready.changes]).toEqual([]);
});

describe("a deploy is done", () => {
  const [live, health] = ["https://stats.example.test/live", "https://stats.example.test/health"];
  /** All three Workers run COMMIT, as far as Cloudflare knows. */
  const current = running("off", "on", COMMIT);
  const replaced = { v1: current, i1: current, s1: version(COMMIT) };
  beforeEach(() => void vi.useFakeTimers());

  test("in production once /live names the new version and /health is ok", async () => {
    const { system } = pretend({ versions: replaced });
    const asked: string[] = [];
    let answering = OLD;
    system.fetch = (input) => {
      const url = input instanceof Request ? input.url : String(input);
      asked.push(url);
      return Promise.resolve(Response.json({ status: "ok", version: answering }));
    };
    const done = smoke("production", COMMIT, system);
    await vi.advanceTimersByTimeAsync(1000);
    answering = COMMIT;
    await vi.advanceTimersByTimeAsync(3000);
    await done;
    expect(asked).toEqual([live, live, health]);

    // The old version still answers "ok", which must not be enough.
    answering = OLD;
    const failed = expect(smoke("production", COMMIT, system)).rejects.toThrow(/live answers with/);
    await vi.advanceTimersByTimeAsync(130_000);
    await failed;
  });

  test.each<[string, "preview" | "production", Record<string, string>, RegExp]>([
    ["gaming-api", "production", { ...replaced, v0: running("off", "on") }, /-api runs c0de/],
    ["gaming-ingest", "production", { ...replaced, i1: running("off", "on") }, /-ingest runs c0de/],
    ["stats-web", "preview", { ...replaced, s1: version(OLD) }, /-stats runs c0de/],
  ])("not while Cloudflare still runs another %s", async (_app, target, versions, statement) => {
    const { system } = pretend({
      versions,
      status: versions.v0 ? status("v1", "v0") : status("v1"),
    });
    const failed = expect(smoke(target, COMMIT, system)).rejects.toThrow(statement);
    await vi.advanceTimersByTimeAsync(130_000);
    await failed;
  });
});
