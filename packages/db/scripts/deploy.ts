import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { unstable_readConfig } from "wrangler";
import * as z from "zod";
import environments from "../pg-environments.json" with { type: "json" };
import { readDatabaseUrl } from "../src/database-url.js";
import { migrateDatabase, pendingMigrations } from "../src/migrate.js";

// `pnpm --filter @mytuums-gaming/db run deploy -- --target=preview|production`: checks
// everything, migrates, replaces gaming-api and stats-web, then waits until both run this
// commit. It keeps the live MAINTENANCE_MODE and INGEST_MODE, which a raw `wrangler deploy`
// would reset.

const root = fileURLToPath(new URL("../../../", import.meta.url));
const REPOSITORY = "ElCabrii/MyTuums-Gaming";
/** The jobs of .github/workflows/ci.yml. */
const CI_CHECKS = ["Verify", "Postgres suites"];
const SMOKE_TIMEOUT_MS = 120_000;

/** A refusal or failure whose message is safe to print. */
export class DeployError extends Error {}

const maintenanceSchema = z.enum(["off", "writes-blocked"], {
  error: "--maintenance must be off or writes-blocked.",
});
const ingestSchema = z.enum(["on", "paused"], { error: "--ingest must be on or paused." });
export interface Modes {
  maintenance: z.output<typeof maintenanceSchema>;
  ingest: z.output<typeof ingestSchema>;
}

const optionsSchema = z.object({
  target: z.enum(["preview", "production"], { error: "--target must be preview or production." }),
  "dry-run": z.boolean().default(false),
  maintenance: maintenanceSchema.optional(),
  ingest: ingestSchema.optional(),
});
export type DeployOptions = z.output<typeof optionsSchema>;
type Target = DeployOptions["target"];
type App = "gaming-api" | "stats-web";

export function readOptions(args: string[]): DeployOptions {
  const { values } = parseArgs({
    // pnpm passes on the `--` that separates its own options.
    args: args.filter((arg) => arg !== "--"),
    options: {
      target: { type: "string" },
      "dry-run": { type: "boolean" },
      maintenance: { type: "string" },
      ingest: { type: "string" },
    },
  });
  const options = optionsSchema.safeParse(values);
  if (options.success) return options.data;
  throw new DeployError(options.error.issues.map((issue) => issue.message).join("\n"));
}

/** Everything the deploy reads or changes outside this process, so a test can stand in for it. */
export interface System {
  /** The output of a command. A failure throws a `DeployError` with what the command said. */
  read: (command: string, args: string[]) => string;
  /** Runs pnpm and shows its output. */
  pnpm: (args: string[]) => void;
  readConfig: (
    app: App,
    target: Target,
  ) => Pick<ReturnType<typeof unstable_readConfig>, "vars" | "secrets" | "r2_buckets">;
  migrationUrl: string | undefined;
  pendingMigrations: typeof pendingMigrations;
  migrate: typeof migrateDatabase;
  fetch: typeof fetch;
}

const realSystem: System = {
  read: (command, args) => {
    try {
      return execFileSync(command, args, {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      const output = z.object({ stdout: z.string(), stderr: z.string() }).safeParse(error).data;
      const said = `${output?.stderr ?? ""}\n${output?.stdout ?? ""}`.trim();
      throw new DeployError(said || `${command} failed without saying why. Is it installed?`);
    }
  },
  pnpm: (args) => void execFileSync("pnpm", args, { cwd: root, stdio: "inherit" }),
  readConfig: (app, target) =>
    unstable_readConfig({ config: `${root}apps/${app}/wrangler.${target}.jsonc` }),
  migrationUrl: process.env.MIGRATION_DATABASE_URL,
  pendingMigrations,
  migrate: migrateDatabase,
  fetch,
};

const wrangler = (app: App, target: Target, args: string[]) => [
  "--filter",
  `@mytuums-gaming/${app}`,
  "exec",
  "wrangler",
  ...args,
  "--config",
  `wrangler.${target}.jsonc`,
];

const workerName = (app: App, target: Target) =>
  `mytuums-gaming-${target}-${app === "gaming-api" ? "api" : "stats"}`;

/** Skips any notice wrangler prints before the JSON. */
function parseJson<T>(output: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(output.slice(Math.max(output.search(/^[[{]/m), 0))));
}

/** Asks with the owner's own `gh` login, so no token passes through here. */
const github = (path: string, system: Pick<System, "read">) =>
  system.read("gh", ["api", `repos/${REPOSITORY}/${path}`]);

/**
 * wrangler bundles the files on disk, whatever its --tag says, so they must be those of
 * `commit`. The tree is read first: a commit made between the two reads still moves HEAD.
 */
function checkTree(commit: string, system: Pick<System, "read">): void {
  if (system.read("git", ["status", "--porcelain"]).trim() !== "") {
    throw new DeployError(
      "There are local changes. Commit or remove them, then run the deploy again.",
    );
  }
  const head = system.read("git", ["rev-parse", "HEAD"]).trim();
  if (head === commit) return;
  throw new DeployError(`HEAD was ${commit} and is now ${head}. Run the deploy again.`);
}

function checkMain(commit: string, branch: string, system: Pick<System, "read">): void {
  if (branch !== "main") {
    throw new DeployError(`Production is deployed from main, not from ${branch || "no branch"}.`);
  }
  const answer = github("git/ref/heads/main", system);
  const main = parseJson(answer, z.object({ object: z.object({ sha: z.string() }) })).object.sha;
  if (main === commit) return;
  throw new DeployError(`main on GitHub is ${main}. Push or pull until both are the same commit.`);
}

const checkRunsSchema = z.object({
  total_count: z.int(),
  check_runs: z.array(
    z.object({
      id: z.int(),
      name: z.string(),
      head_sha: z.string(),
      status: z.string(),
      conclusion: z.string().nullable(),
      app: z.object({ slug: z.string() }).nullable(),
    }),
  ),
});

/** Every job of CI must have passed on exactly this commit. */
function checkCi(commit: string, system: Pick<System, "read">): void {
  let answer: string;
  try {
    answer = github(`commits/${commit}/check-runs?per_page=100`, system);
  } catch (error) {
    if (!(error instanceof DeployError) || !error.message.includes("(HTTP 422)")) throw error;
    throw new DeployError("GitHub does not have this commit. Push it first.");
  }
  const { total_count, check_runs } = parseJson(answer, checkRunsSchema);
  if (total_count > check_runs.length) {
    throw new DeployError(`GitHub lists ${total_count} checks, more than one page of them.`);
  }
  const results = CI_CHECKS.map((name) => {
    // A rerun has a higher ID, and another app may use the same name.
    const [latest] = check_runs
      .filter((run) => run.name === name && run.head_sha === commit)
      .filter((run) => run.app?.slug === "github-actions")
      .sort((a, b) => b.id - a.id);
    return { name, result: latest ? (latest.conclusion ?? latest.status) : "not run" };
  });
  console.log(`CI: ${results.map(({ name, result }) => `${name} ${result}`).join(", ")}`);
  const unproven = results.filter(({ result }) => result !== "success");
  if (unproven.length === 0) return;
  throw new DeployError(`Not green: ${unproven.map(({ name }) => name).join(", ")}.`);
}

const deploymentSchema = z.object({
  versions: z.array(z.object({ version_id: z.string() })).min(1),
});
const versionSchema = z.object({
  annotations: z.object({ "workers/tag": z.string().optional() }).nullish(),
  resources: z.object({ bindings: z.array(z.looseObject({ name: z.string() })) }),
});

/** Only wrangler's own words for it: any other failure may hide a freeze. */
const isNeverDeployed = (error: DeployError) =>
  /The Worker \S+ has no deployments\.|\[code: 10007\]/.test(error.message);

/** The versions that take requests now: several during a gradual rollout, none before a deploy. */
function readLiveVersions(app: App, target: Target, system: Pick<System, "read">) {
  const read = (...args: string[]) =>
    system.read("pnpm", wrangler(app, target, [...args, "--json"]));
  let status: string;
  try {
    status = read("deployments", "status");
  } catch (error) {
    if (error instanceof DeployError && isNeverDeployed(error)) return [];
    throw error;
  }
  return parseJson(status, deploymentSchema).versions.map(({ version_id }) => {
    const version = parseJson(read("versions", "view", version_id), versionSchema);
    // The deploy tags each version with its commit. Before that, only an ID names it.
    const name = version.annotations?.["workers/tag"] || version_id;
    return { name, bindings: version.resources.bindings };
  });
}

const describeLive = (app: App, target: Target, versions: { name: string }[]) =>
  `live on ${workerName(app, target)}: version ${versions.map(({ name }) => name).join(" and ") || "none"}`;

/** What the deployed Worker runs with now. A Worker never deployed has nothing to protect. */
function readLiveModes(target: Target, system: Pick<System, "read">) {
  const live = readLiveVersions("gaming-api", target, system);
  // One version that is closed is enough.
  const versions = live.map(({ bindings }) => {
    /** Absent only before the first deploy, on the empty Worker `wrangler secret put` creates. */
    const mode = <T>(name: string, schema: z.ZodType<T>): T | undefined => {
      const binding = bindings.find((item) => item.name === name);
      return (
        binding && z.object({ type: z.literal("plain_text"), text: schema }).parse(binding).text
      );
    };
    return {
      maintenance: mode("MAINTENANCE_MODE", maintenanceSchema),
      ingest: mode("INGEST_MODE", ingestSchema),
    };
  });
  const modes: Modes = {
    maintenance: versions.some((version) => version.maintenance === "writes-blocked")
      ? "writes-blocked"
      : "off",
    ingest: versions.some((version) => version.ingest === "paused") ? "paused" : "on",
  };
  return { ...modes, description: describeLive("gaming-api", target, live) };
}

/**
 * The flags win; without one the live mode stays, and frozen writes stop the deploy. The
 * live modes are read and printed even when both flags are given, to show what they end.
 */
export function resolveModes(
  { target, maintenance, ingest }: DeployOptions,
  system: Pick<System, "read">,
): Modes {
  const worker = workerName("gaming-api", target);
  let live: ReturnType<typeof readLiveModes>;
  try {
    live = readLiveModes(target, system);
  } catch (error) {
    const said = error instanceof DeployError ? error.message : "wrangler's answer has changed.";
    const problem = `Cannot read the live modes of ${worker}, so writes may be frozen.`;
    const detail = `Detail: ${said.slice(0, 500)}`;
    if (maintenance && ingest) {
      console.log(`WARNING: ${problem} The flags decide. ${detail}`);
      return { maintenance, ingest };
    }
    throw new DeployError(
      `${problem} Pass both --maintenance and --ingest to deploy anyway. ${detail}`,
    );
  }
  console.log(`${live.description}, maintenance ${live.maintenance}, ingest ${live.ingest}`);
  if (!maintenance && live.maintenance === "writes-blocked") {
    throw new DeployError(
      `Writes are frozen on ${worker}. Pass --maintenance=writes-blocked to deploy and ` +
        "keep the freeze, or --maintenance=off to end it on purpose.",
    );
  }
  if (live.maintenance === "writes-blocked" && maintenance === "off") {
    console.log(`WARNING: writes are frozen on ${worker}, and --maintenance=off ends the freeze.`);
  }
  if (live.ingest === "paused" && ingest === "on") {
    console.log(`WARNING: ingestion is paused on ${worker}, and --ingest=on resumes it.`);
  }
  return { maintenance: maintenance ?? live.maintenance, ingest: ingest ?? live.ingest };
}

function checkSecrets(target: Target, system: System): void {
  const required = system.readConfig("gaming-api", target).secrets?.required ?? [];
  let output: string;
  try {
    output = system.read("pnpm", wrangler("gaming-api", target, ["secret", "list"]));
  } catch (error) {
    // Before the first deploy there is no Worker, so no secret either.
    if (!(error instanceof DeployError) || !/Worker "\S+" not found/.test(error.message)) {
      throw error;
    }
    output = "[]";
  }
  const names = parseJson(output, z.array(z.object({ name: z.string() }))).map(({ name }) => name);
  const missing = required.filter((name) => !names.includes(name));
  if (missing.length === 0) return;
  throw new DeployError(
    `${workerName("gaming-api", target)} has no ${missing.join(", ")}. Set each with: pnpm ` +
      wrangler("gaming-api", target, ["secret", "put", "<NAME>"]).join(" "),
  );
}

/** A deploy never creates a bucket, so a missing one must stop it before the migrations. */
function checkBuckets(target: Target, system: System): void {
  for (const bucket of system.readConfig("gaming-api", target).r2_buckets) {
    const name = z.string().parse(bucket.bucket_name);
    const command = (verb: string) =>
      wrangler("gaming-api", target, ["r2", "bucket", verb, name, "--jurisdiction", "eu"]);
    try {
      system.read("pnpm", command("info"));
    } catch (error) {
      if (!(error instanceof DeployError) || !error.message.includes("[code: 10006]")) throw error;
      throw new DeployError(
        `There is no EU bucket ${name}. Create it with: pnpm ${command("create").join(" ")}`,
      );
    }
  }
}

function checkAccess(target: Target, system: System): void {
  if (target === "production" || system.readConfig("stats-web", target).vars.ACCESS_AUDIENCE)
    return;
  throw new DeployError(
    `ACCESS_AUDIENCE is empty in apps/stats-web/wrangler.${target}.jsonc: every request would fail.`,
  );
}

/** A Worker just deployed, or a new domain, can take a while to answer. */
async function waitUntil(
  statement: string,
  isTrue: () => boolean | Promise<boolean>,
): Promise<void> {
  const deadline = Date.now() + SMOKE_TIMEOUT_MS;
  do {
    try {
      if (await isTrue()) {
        console.log(`${statement}.`);
        return;
      }
    } catch {
      // Tried again until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  } while (Date.now() < deadline);
  throw new DeployError(
    `Both Workers are deployed, but two minutes later this is still not true: ${statement}. ` +
      "docs/operations.md says how to roll back.",
  );
}

/** Proves that `commit` is what answers now, and not a version that was already there. */
export async function smoke(target: Target, commit: string, system: System): Promise<void> {
  const origin = z.string().parse(system.readConfig("stats-web", target).vars.STATS_ORIGIN);
  const runsCommit = (app: App) =>
    waitUntil(`${workerName(app, target)} runs ${commit}`, () => {
      const live = readLiveVersions(app, target, system);
      return live.length > 0 && live.every(({ name }) => name === commit);
    });
  const answers = (statement: string, path: string, expected: z.ZodType) =>
    waitUntil(`${origin}${path} answers ${statement}`, async () => {
      const response = await system.fetch(`${origin}${path}`, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      return response.ok && expected.safeParse(await response.json()).success;
    });

  // No address reaches gaming-api, so Cloudflare has to say what it runs.
  await runsCommit("gaming-api");
  if (target === "preview") {
    await runsCommit("stats-web");
    console.log(`Access protects preview: open ${origin}/health yourself and expect ok.`);
    return;
  }
  const ok = z.literal("ok");
  await answers(`with ${commit}`, "/live", z.object({ status: ok, version: z.literal(commit) }));
  await answers("ok", "/health", z.object({ status: ok }));
}

/**
 * Checks, then changes. A failed check stops a deploy before anything has changed; a dry
 * run makes every check, prints the changes and makes none.
 */
export async function deploy(options: DeployOptions, system: System = realSystem): Promise<void> {
  const { target } = options;
  const isDryRun = options["dry-run"];
  const { appRole } = environments[target];
  const commit = system.read("git", ["rev-parse", "HEAD"]).trim();
  const branch = system.read("git", ["branch", "--show-current"]).trim();
  console.log(`commit: ${commit} on ${branch || "no branch"}`);
  let modes: Modes | undefined;

  const mainCheck: [string, () => void] = [
    "the commit is main on GitHub",
    () => checkMain(commit, branch, system),
  ];
  const checks: [name: string, check: () => void | Promise<void>, onlyWarns?: boolean][] = [
    ["the git tree is clean", () => checkTree(commit, system)],
    ...(target === "production" ? [mainCheck] : []),
    // Preview exists to try what is not proven yet.
    ["CI has passed on the commit", () => checkCi(commit, system), target === "preview"],
    ["writes are open, or the flags decide", () => void (modes = resolveModes(options, system))],
    [
      "wrangler can say what stats-web runs",
      () => {
        const live = readLiveVersions("stats-web", target, system);
        console.log(describeLive("stats-web", target, live));
      },
      true,
    ],
    [
      `MIGRATION_DATABASE_URL opens the ${target} database as its migration login, and no migration would be skipped`,
      async () => {
        readDatabaseUrl(system.migrationUrl, target, "direct");
        const pending = await system.pendingMigrations(system.migrationUrl, target);
        console.log(`migrations to run: ${pending.join(", ") || "none"}`);
      },
    ],
    [`${workerName("gaming-api", target)} has its secrets`, () => checkSecrets(target, system)],
    ["its EU bucket exists", () => checkBuckets(target, system)],
    ["stats-web can verify Access, where it needs to", () => checkAccess(target, system)],
  ];
  let blocked = 0;
  for (const [name, check, onlyWarns] of checks) {
    try {
      await check();
      console.log(`ok: ${name}`);
    } catch (error) {
      if (!isDryRun && !onlyWarns) throw error;
      if (!onlyWarns) blocked += 1;
      const said = error instanceof Error ? error.message : "";
      console.log(`${onlyWarns ? "WARNING" : "BLOCKED"}: ${said} Needed: ${name}.`);
    }
  }

  // Without the first flag, wrangler creates a bucket it does not find. The tag is what /live
  // answers with.
  const deployArgs = ["deploy", "--no-x-provision", "--tag", commit];
  const deployApi = ({ maintenance, ingest }: Record<keyof Modes, string>) =>
    wrangler("gaming-api", target, [
      ...deployArgs,
      "--var",
      `MAINTENANCE_MODE:${maintenance}`,
      "--var",
      `INGEST_MODE:${ingest}`,
    ]);
  const deployStats = wrangler("stats-web", target, deployArgs);
  const planned = modes ?? { maintenance: "<live>", ingest: "<live>" };

  const changes: [string, () => void | Promise<void>][] = [
    ["pnpm build", () => system.pnpm(["build"])],
    [
      `migrate the ${target} database and grant ${appRole} its rights`,
      () => system.migrate(system.migrationUrl, target, appRole),
    ],
    // The build and the migrations take a while. Stopping here is safe: a rerun finishes the job.
    ["read the live modes again", () => void (modes = resolveModes(options, system))],
    // stats-web binds to gaming-api, so gaming-api comes first.
    [
      `pnpm ${deployApi(planned).join(" ")}`,
      () => {
        if (!modes) throw new DeployError("The modes were not read.");
        system.pnpm(deployApi(modes));
      },
    ],
    [`pnpm ${deployStats.join(" ")}`, () => system.pnpm(deployStats)],
    [`wait until both Workers run ${commit}`, () => smoke(target, commit, system)],
  ];
  if (isDryRun) {
    for (const [description] of changes) console.log(`would: ${description}`);
    if (blocked > 0) {
      throw new DeployError(`Nothing was changed. ${blocked} of ${checks.length} checks failed.`);
    }
    return;
  }
  for (const [description, change] of changes) {
    // Again before each step: the build and the migrations take a while, and all of them read
    // the files on disk.
    checkTree(commit, system);
    console.log(`now: ${description}`);
    await change();
  }
  console.log(
    `${target} runs ${commit} with maintenance ${modes?.maintenance}, ingest ${modes?.ingest}.`,
  );
}

if (import.meta.main) {
  try {
    await deploy(readOptions(process.argv.slice(2)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : "The deploy failed.");
    if (error instanceof Error && error.cause instanceof Error) console.error(error.cause.message);
    process.exitCode = 1;
  }
}
