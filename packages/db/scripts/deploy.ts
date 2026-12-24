import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { unstable_readConfig } from "wrangler";
import { z } from "zod";
import environments from "../pg-environments.json" with { type: "json" };
import { readDatabaseUrl } from "../src/database-url.js";
import { migrateDatabase } from "../src/migrate.js";

// `pnpm --filter @mytuums-gaming/db run deploy -- --target=preview|production`: checks
// everything, migrates, then replaces gaming-api and stats-web. It keeps the live
// MAINTENANCE_MODE and INGEST_MODE, which a raw `wrangler deploy` would reset.

const root = fileURLToPath(new URL("../../../", import.meta.url));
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
    app: "gaming-api" | "stats-web",
    target: Target,
  ) => Pick<ReturnType<typeof unstable_readConfig>, "vars" | "secrets">;
  migrationUrl: string | undefined;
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
      throw new DeployError(said || `${command} failed without saying why.`);
    }
  },
  pnpm: (args) => void execFileSync("pnpm", args, { cwd: root, stdio: "inherit" }),
  readConfig: (app, target) =>
    unstable_readConfig({ config: `${root}apps/${app}/wrangler.${target}.jsonc` }),
  migrationUrl: process.env.MIGRATION_DATABASE_URL,
  migrate: migrateDatabase,
  fetch,
};

const wrangler = (app: "gaming-api" | "stats-web", target: Target, args: string[]) => [
  "--filter",
  `@mytuums-gaming/${app}`,
  "exec",
  "wrangler",
  ...args,
  "--config",
  `wrangler.${target}.jsonc`,
];

const apiWorker = (target: Target) => `mytuums-gaming-${target}-api`;

/** Skips any notice wrangler prints before the JSON. */
function parseJson<T>(output: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(output.slice(Math.max(output.search(/^[[{]/m), 0))));
}

const deploymentSchema = z.object({
  versions: z.array(z.object({ version_id: z.string() })).min(1),
});
const versionSchema = z.object({
  resources: z.object({ bindings: z.array(z.looseObject({ name: z.string() })) }),
});

/** Only wrangler's own words for it: any other failure may hide a freeze. */
const isNeverDeployed = (error: DeployError) =>
  /The Worker \S+ has no deployments\.|\[code: 10007\]/.test(error.message);

/** What the deployed Worker runs with now. A Worker never deployed has nothing to protect. */
export function readLiveModes(target: Target, system: Pick<System, "read">): Modes {
  const read = (...args: string[]) =>
    system.read("pnpm", wrangler("gaming-api", target, [...args, "--json"]));
  let status: string;
  try {
    status = read("deployments", "status");
  } catch (error) {
    if (error instanceof DeployError && isNeverDeployed(error)) {
      return { maintenance: "off", ingest: "on" };
    }
    throw error;
  }
  // Several versions serve at once during a gradual rollout: one that is closed is enough.
  const versions = parseJson(status, deploymentSchema).versions.map(({ version_id }) => {
    const { bindings } = parseJson(read("versions", "view", version_id), versionSchema).resources;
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
  return {
    maintenance: versions.some((live) => live.maintenance === "writes-blocked")
      ? "writes-blocked"
      : "off",
    ingest: versions.some((live) => live.ingest === "paused") ? "paused" : "on",
  };
}

/**
 * The flags win; without one the live mode stays, and frozen writes stop the deploy. The
 * live modes are read and printed even when both flags are given, to show what they end.
 */
export function resolveModes(
  { target, maintenance, ingest }: DeployOptions,
  system: Pick<System, "read">,
): Modes {
  const worker = apiWorker(target);
  let live: Modes;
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
  console.log(`live on ${worker}: maintenance ${live.maintenance}, ingest ${live.ingest}`);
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
    `${apiWorker(target)} has no ${missing.join(", ")}. Set each with: pnpm ` +
      wrangler("gaming-api", target, ["secret", "put", "<NAME>"]).join(" "),
  );
}

function checkAccess(target: Target, system: System): void {
  if (target === "production" || system.readConfig("stats-web", target).vars.ACCESS_AUDIENCE)
    return;
  throw new DeployError(
    `ACCESS_AUDIENCE is empty in apps/stats-web/wrangler.${target}.jsonc: every request would fail.`,
  );
}

const okSchema = z.object({ status: z.literal("ok") });

/** A Worker just deployed, or a new domain, can take a while to answer. */
async function waitForOk(url: string, system: System): Promise<void> {
  const deadline = Date.now() + SMOKE_TIMEOUT_MS;
  do {
    try {
      const response = await system.fetch(url, {
        redirect: "manual",
        signal: AbortSignal.timeout(10_000),
      });
      if (response.ok && okSchema.safeParse(await response.json()).success) return;
    } catch {
      // Tried again until the deadline.
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  } while (Date.now() < deadline);
  throw new DeployError(`Both Workers are deployed, but ${url} does not answer ok.`);
}

export async function smoke(target: Target, system: System): Promise<void> {
  const origin = z.string().parse(system.readConfig("stats-web", target).vars.STATS_ORIGIN);
  if (target === "preview") {
    console.log(`Not checked, because Access protects it: open ${origin}/health and expect ok.`);
    return;
  }
  for (const path of ["/live", "/health"]) {
    await waitForOk(`${origin}${path}`, system);
    console.log(`${origin}${path} answers ok.`);
  }
}

/**
 * Checks, then changes. A failed check stops a deploy before anything has changed; a dry
 * run makes every check, prints the changes and makes none.
 */
export async function deploy(options: DeployOptions, system: System = realSystem): Promise<void> {
  const { target } = options;
  const isDryRun = options["dry-run"];
  const { appRole } = environments[target];
  let modes: Modes | undefined;

  const checks: [string, () => void][] = [
    [
      "the git tree is clean",
      () => {
        if (system.read("git", ["status", "--porcelain"]).trim() === "") return;
        throw new DeployError("Commit or remove the local changes first.");
      },
    ],
    ["writes are open, or the flags decide", () => void (modes = resolveModes(options, system))],
    [
      `MIGRATION_DATABASE_URL is the direct ${target} migration login`,
      () => void readDatabaseUrl(system.migrationUrl, target, "direct"),
    ],
    [`${apiWorker(target)} has its secrets`, () => checkSecrets(target, system)],
    ["stats-web can verify Access, where it needs to", () => checkAccess(target, system)],
  ];
  let blocked = 0;
  for (const [name, check] of checks) {
    try {
      check();
      console.log(`ok: ${name}`);
    } catch (error) {
      if (!isDryRun) throw error;
      blocked += 1;
      console.log(`BLOCKED: ${name}. ${error instanceof Error ? error.message : ""}`);
    }
  }

  const deployApi = ({ maintenance, ingest }: Record<keyof Modes, string>) =>
    wrangler("gaming-api", target, [
      "deploy",
      "--var",
      `MAINTENANCE_MODE:${maintenance}`,
      "--var",
      `INGEST_MODE:${ingest}`,
    ]);
  const deployStats = wrangler("stats-web", target, ["deploy"]);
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
    [`check that stats-web answers on ${target}`, () => smoke(target, system)],
  ];
  if (isDryRun) {
    for (const [description] of changes) console.log(`would: ${description}`);
    if (blocked > 0) {
      throw new DeployError(`Nothing was changed. ${blocked} of ${checks.length} checks failed.`);
    }
    return;
  }
  for (const [description, change] of changes) {
    console.log(`now: ${description}`);
    await change();
  }
  console.log(
    `${target} is deployed with maintenance ${modes?.maintenance}, ingest ${modes?.ingest}.`,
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
