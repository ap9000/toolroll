// Emits the flow file JSON Schema from the flow contract (src/contracts/flow.ts).
// Run: npx tsx scripts/flow-file-schema.ts [--stdout | --out <path>]
import { writeFileSync } from "node:fs";
import { flowFileJsonSchema } from "../src/contracts/flow.js";

const args = process.argv.slice(2);
const outIndex = args.indexOf("--out");
const outPath = outIndex !== -1 ? args[outIndex + 1] : undefined;
const json = `${JSON.stringify(flowFileJsonSchema(), null, 2)}\n`;
if (outPath !== undefined && !args.includes("--stdout")) {
  writeFileSync(outPath, json);
} else {
  process.stdout.write(json);
}
