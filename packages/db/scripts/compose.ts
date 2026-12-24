import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const file = fileURLToPath(new URL("../compose.dev.yml", import.meta.url));

export function compose(...args: string[]): void {
  execFileSync("docker", ["compose", "-f", file, ...args], { stdio: "inherit" });
}
