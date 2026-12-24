import { writeFileSync } from "node:fs";
import path from "node:path";
import { CONTRACT_VERSION } from "../src/index.js";
import { hashContract } from "./contract-hash.js";

const root = path.dirname(import.meta.dirname);
const record = { version: CONTRACT_VERSION, sha256: hashContract(path.join(root, "src")) };
writeFileSync(path.join(root, "contract-hash.json"), `${JSON.stringify(record, null, 2)}\n`);
console.log(`Contract ${record.version}: ${record.sha256}`);
