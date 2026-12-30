import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

// `pnpm check:bundles`: bundles every Worker as each hosted environment gets them, deploys
// nothing, and fails if one has outgrown its limit. Run `pnpm build` first: it writes the
// files stats-web serves.

/** In KiB, before compression: what Cloudflare parses at every cold start. */
const LIMITS = { "gaming-api": 400, "gaming-ingest": 400, "stats-web": 350 };

const root = join(import.meta.dirname, "..");
const run = promisify(execFile);

async function bundleSize(app: string, target: string, outdir: string): Promise<number> {
  const wrangler = ["--filter", `@mytuums-gaming/${app}`, "exec", "wrangler"];
  const deploy = [
    "deploy",
    "--dry-run",
    "--outdir",
    outdir,
    "--config",
    `wrangler.${target}.jsonc`,
  ];
  await run("pnpm", [...wrangler, ...deploy], { cwd: root });
  // Source maps and wrangler's README are not part of the Worker.
  const files = (await readdir(outdir)).filter((name) => !/\.(map|md)$/.test(name));
  const sizes = await Promise.all(files.map(async (name) => (await stat(join(outdir, name))).size));
  return sizes.reduce((total, size) => total + size, 0) / 1024;
}

const folder = await mkdtemp(join(tmpdir(), "mytuums-gaming-bundles-"));
try {
  await Promise.all(
    Object.entries(LIMITS).flatMap(([app, limit]) =>
      ["preview", "production"].map(async (target) => {
        const size = await bundleSize(app, target, join(folder, `${app}-${target}`));
        // `!(size > 0)`: an empty bundle means that wrangler has moved its output.
        const isBad = !(size > 0) || size > limit;
        if (isBad) process.exitCode = 1;
        const result = `${app} ${target}: ${size.toFixed(1)} KiB of ${limit}`;
        console.log(isBad ? `TOO BIG OR EMPTY  ${result}` : `ok  ${result}`);
      }),
    ),
  );
} finally {
  await rm(folder, { recursive: true });
}
