import { deepStrictEqual } from "node:assert/strict";
import { existsSync, globSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join, posix } from "node:path";

// `pnpm docs:check`: does a document send its reader to something that does not exist, or say
// something that the code contradicts? A smaller port of scripts/check-docs.ts in MyTuums. It
// needs only Node, and tests its own rules at every run.

/** Each document that must exist, and the start of the `##` headings it must have. */
const REQUIRED = {
  "README.md": ["Setup", "Run it locally", "Commands", "Deploy", "Documentation"],
  "AGENTS.md": ["Workflow", "Repository guardrails", "Tests", "Completion"],
  "CONTEXT.md": ["Where a change goes", "Cross-cutting invariants", "Generated files"],
  "TRD.md": [
    "Purpose & scope",
    "Stack",
    "Architecture",
    "API contract",
    "Data model",
    "Auth & security",
    "Infrastructure",
    "Non-functional reqs",
    "Testing & verification",
    "Decisions log",
    "Open questions",
  ],
  "TESTING_STRATEGY.md": ["Verification levels", "Layers", "Critical behaviors"],
  "SECURITY.md": ["Reporting", "Supported versions", "Scope"],
  "docs/architecture.md": ["Workspaces", "Topology", "Linking an account", "The Cron"],
  "docs/operations.md": ["Resources", "Configuration", "Set up", "Deploy", "Roll back", "Logs"],
  "docs/security.md": ["Trust boundaries", "Steam sign-in", "Access", "Database", "Secrets"],
  "docs/postgres-design.md": ["Connections", "Indexes", "Locks", "Migrations", "Phase 1B"],
  ".github/CONTEXT.md": ["Invariants"],
  "apps/gaming-api/CONTEXT.md": ["Invariants"],
  "apps/gaming-ingest/CONTEXT.md": ["Invariants"],
  "apps/stats-web/CONTEXT.md": ["Invariants"],
  "packages/contract/CONTEXT.md": ["Invariants"],
  "packages/db/CONTEXT.md": ["Invariants"],
  "packages/observability/CONTEXT.md": ["Invariants"],
  "packages/providers/CONTEXT.md": ["Invariants"],
};

/** Written by a command, so no document may tell anyone to edit one. */
const GENERATED = [
  "packages/contract/contract-hash.json",
  "packages/db/drizzle-pg",
  "apps/stats-web/src/paraglide",
  "pnpm-lock.yaml",
];

/** Paths a document may name although a fresh clone does not have them. */
const ELSEWHERE = new Set([
  ...GENERATED,
  "apps/gaming-api/.dev.vars",
  "apps/gaming-ingest/.dev.vars",
  // In the MyTuums repository.
  "apps/server",
  "apps/jobs",
  "packages/gaming-contract",
]);

const PNPM_COMMANDS = new Set(["add", "dlx", "exec", "install"]);
/** Every agent session loads AGENTS.md, so it stays short. */
const AGENTS_MAX_BYTES = 5000;

/** What the rules need to know about the files, so that a test can invent some. */
interface Repository {
  exists: (path: string) => boolean;
  read: (path: string) => string;
  /** The scripts of each package.json, by package name. The root's is "". */
  scripts: ReadonlyMap<string, readonly string[]>;
}

const FENCE = /^[ \t]*(`{3,}|~{3,})[^\n]*\n[\s\S]*?^[ \t]*\1[^\n]*$/gm;
const SPAN = /`([^`\n]+)`/g;
const LINK = /\[[^\]]*\]\(([^)\s]+)\)/g;
/** Keeps the line breaks, so that what follows stays on its own line. */
const blank = (text: string) => text.replace(/[^\n]/g, " ");

/** The anchors that GitHub gives to the headings of a document. */
function anchorsOf(body: string): Set<string> {
  const anchors = new Set<string>();
  for (const [, heading = ""] of body.replace(FENCE, blank).matchAll(/^#{1,6}[ \t]+(.+)$/gm)) {
    const slug = heading
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s_-]/gu, "")
      .replace(/\s/g, "-");
    // A heading that is used again gets -1, then -2.
    let anchor = slug;
    for (let again = 1; anchors.has(anchor); again += 1) anchor = `${slug}-${again}`;
    anchors.add(anchor);
  }
  return anchors;
}

/** The path that a code span names, up to its first `*`, or null when it names none. */
function pathIn(span: string, { exists }: Repository): string | null {
  if (!/^[\w.-]+(\/[\w.*-]+)+\/?$/.test(span)) return null;
  const parts = span.replace(/\/$/, "").split("/");
  const glob = parts.findIndex((part) => part.includes("*"));
  const known = glob === -1 ? parts : parts.slice(0, glob);
  if (known.length < 2) return null;
  // "and/or" is not a path: one starts with a folder of the repository, or ends in a file.
  const isPath = exists(known[0]) || /\.\w+$/.test(known[known.length - 1]);
  return isPath ? known.join("/") : null;
}

/** What is wrong in one document, each with its line. */
function problemsIn(doc: string, repository: Repository): string[] {
  const { exists, read, scripts } = repository;
  const body = read(doc);
  const text = body.replace(FENCE, blank);
  const prose = text.replace(SPAN, blank);
  // Commands are looked for in code only: prose says things like "pnpm 12 and Docker".
  const code = body.replace(/[^\n]/g, (char, at: number) => (prose[at] === char ? " " : char));
  const problems: string[] = [];
  const report = (at: number, problem: string) =>
    problems.push(`${doc}:${body.slice(0, at).split("\n").length} ${problem}`);

  for (const { 1: target, index } of text.matchAll(LINK)) {
    if (/^(https?|mailto):/.test(target)) continue;
    const [path, anchor] = target.split("#");
    const file = path ? posix.join(posix.dirname(doc), path) : doc;
    if (!exists(file)) report(index, `links to ${target}, which does not exist`);
    else if (anchor && file.endsWith(".md") && !anchorsOf(read(file)).has(anchor))
      report(index, `links to ${target}, but ${file} has no such heading`);
  }

  for (const { 1: span, index } of text.matchAll(SPAN)) {
    const path = pathIn(span, repository);
    if (path === null) continue;
    const near = posix.join(posix.dirname(doc), path);
    if (![path, near].some((file) => ELSEWHERE.has(file) || exists(file)))
      report(index, `names \`${span}\`, which does not exist`);
  }

  const COMMAND = /\bpnpm[ \t]+(?:--filter[ \t]+(\S+)[ \t]+)?(?:run[ \t]+)?([a-z][\w:-]*)/g;
  for (const { 1: name = "", 2: script, index } of code.matchAll(COMMAND)) {
    if (PNPM_COMMANDS.has(script) || scripts.get(name)?.includes(script)) continue;
    report(index, `runs \`pnpm ${script}\`, but ${name || "the root"} has no such script`);
  }

  let at = 0;
  for (const line of body.split("\n")) {
    const isAdvice = /\b(edit|modify|change|update)\b/i.test(line);
    const isWarning = /\b(never|not|no|instead of|rather than|without)\b|n't\b/i.test(line);
    const path = GENERATED.find((file) => line.includes(file));
    if (path && isAdvice && !isWarning) report(at, `says to edit ${path}, which is generated`);
    at += line.length + 1;
  }
  return problems;
}

/** The first column of the table that follows `<!-- docs:check=... -->`. */
function markedNames(body: string, marker: string): string[] {
  const [, table = ""] = body.split(`<!-- docs:check=${marker} -->`);
  const [rows = ""] = table.split(/^#/m);
  return [...rows.matchAll(/^\| `([^`]+)`/gm)].map(([, name]) => name).sort();
}

/** The variables and secrets of a wrangler file. Nothing else in one is written in capitals. */
function workerVariables(config: string): string[] {
  const [, secrets = ""] = /"required": \[([^\]]*)\]/.exec(config) ?? [];
  const names = [...config.matchAll(/^\s*"([A-Z][A-Z0-9_]+)":/gm)];
  return [...names, ...secrets.matchAll(/"([A-Z0-9_]+)"/g)].map(([, name]) => name);
}

/** One of each mistake, and next to it the same thing done right. */
function testRules(): void {
  const files = new Map([
    ["docs/a.md", "# A\n## Two words, `code`!\n## Again\n## Again\n```\n# no heading\n```\n"],
    ["src/b.ts", ""],
    [
      "docs/test.md",
      [
        "[ok](a.md) [ok](a.md#two-words-code) [ok](a.md#again-1) [ok](#here) [ok](https://a.b/#c)",
        "[no](missing.md) [no](a.md#again-2) [no](a.md#no-heading)",
        "`src/b.ts` `src/*.ts` `../src/b.ts` `and/or` `apps/server`",
        "`src/missing.ts` `missing/c.ts`",
        "`pnpm build` `pnpm exec x` `pnpm --filter @a/b run test` and pnpm nothing in prose",
        "   ```bash",
        "   pnpm missing",
        "   pnpm --filter @a/b build",
        "   ```",
        "Never edit pnpm-lock.yaml.",
        "Then edit pnpm-lock.yaml.",
        "## Here",
      ].join("\n"),
    ],
  ]);
  const problems = problemsIn("docs/test.md", {
    exists: (path) => files.has(path) || path === "src" || path === "docs",
    read: (path) => files.get(path) ?? "",
    scripts: new Map([
      ["", ["build"]],
      ["@a/b", ["test"]],
    ]),
  });
  deepStrictEqual(problems, [
    "docs/test.md:2 links to missing.md, which does not exist",
    "docs/test.md:2 links to a.md#again-2, but docs/a.md has no such heading",
    "docs/test.md:2 links to a.md#no-heading, but docs/a.md has no such heading",
    "docs/test.md:4 names `src/missing.ts`, which does not exist",
    "docs/test.md:4 names `missing/c.ts`, which does not exist",
    "docs/test.md:7 runs `pnpm missing`, but the root has no such script",
    "docs/test.md:8 runs `pnpm build`, but @a/b has no such script",
    "docs/test.md:11 says to edit pnpm-lock.yaml, which is generated",
  ]);
  const table = "| Name |\n| --- |\n| `B` |\n| `A` |\n\n## Next\n\n| `C` |\n";
  deepStrictEqual(markedNames(`<!-- docs:check=x -->\n\n${table}`, "x"), ["A", "B"]);
  const config =
    '{\n  "vars": {\n    // "NO": 1\n    "A_B": "C"\n  },\n  "required": ["D", "E"]\n}';
  deepStrictEqual(workerVariables(config), ["A_B", "D", "E"]);
}

testRules();

const root = join(import.meta.dirname, "..");
const exists = (path: string) => existsSync(join(root, path));
const read = (path: string) => readFileSync(join(root, path), "utf8");
const find = (pattern: string) =>
  globSync(pattern, {
    cwd: root,
    exclude: [
      "**/{node_modules,dist,paraglide,project.inlang,.git,.turbo,.wrangler,.agent-browser}/**",
    ],
  }).sort();

const manifests = find("{package.json,e2e/package.json,{apps,packages}/*/package.json}").map(
  (path) => {
    // SAFETY: pnpm reads the same files, and refuses to run when one has another shape.
    const manifest = JSON.parse(read(path)) as { name: string; scripts?: Record<string, string> };
    const name = path === "package.json" ? "" : manifest.name;
    return [name, Object.keys(manifest.scripts ?? {})] as const;
  },
);
const repository: Repository = { exists, read, scripts: new Map(manifests) };

// CLAUDE.md is a link to AGENTS.md, so its mistakes would be listed twice.
const docs = find("{**,.github/**,.agents/skills}/*.md").filter(
  (path) => !lstatSync(join(root, path)).isSymbolicLink(),
);
const problems = docs.flatMap((doc) => problemsIn(doc, repository));

for (const [doc, headings] of Object.entries(REQUIRED)) {
  if (!exists(doc)) {
    problems.push(`${doc} is missing`);
    continue;
  }
  const present = [...read(doc).matchAll(/^## (.+)$/gm)].map(([, heading]) => heading);
  for (const heading of headings.filter((start) => !present.some((it) => it.startsWith(start))))
    problems.push(`${doc} has no "## ${heading}"`);
}

for (const section of read("docs/architecture.md").split(/^## /m).slice(1))
  if (!/^\*\*Source of truth:\*\*/m.test(section))
    problems.push(`docs/architecture.md: "${section.split("\n")[0]}" has no source of truth`);

const map = read("CONTEXT.md");
for (const doc of docs.filter((path) => path.endsWith("/CONTEXT.md")))
  if (!map.includes(`(${doc})`)) problems.push(`CONTEXT.md does not link to ${doc}`);

const claude = join(root, "CLAUDE.md");
if (
  !lstatSync(claude, { throwIfNoEntry: false })?.isSymbolicLink() ||
  readlinkSync(claude) !== "AGENTS.md"
)
  problems.push("CLAUDE.md is not a link to AGENTS.md");
const agentsBytes = Buffer.byteLength(read("AGENTS.md"));
if (agentsBytes > AGENTS_MAX_BYTES)
  problems.push(`AGENTS.md has ${agentsBytes} bytes, more than ${AGENTS_MAX_BYTES}`);

const documented = markedNames(read("docs/operations.md"), "worker-variables");
const configured = new Set(
  find("apps/*/wrangler.{preview,production}.jsonc").flatMap((path) => workerVariables(read(path))),
);
for (const name of configured)
  if (!documented.includes(name)) problems.push(`docs/operations.md does not list ${name}`);
for (const name of documented)
  if (!configured.has(name)) problems.push(`docs/operations.md lists ${name}, which no Worker has`);

for (const problem of problems) console.error(problem);
console.log(`docs:check: ${docs.length} documents, ${problems.length} problems`);
if (problems.length > 0) process.exitCode = 1;
