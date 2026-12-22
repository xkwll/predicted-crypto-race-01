// Sandbox entrypoint for make.fun predicted-crypto-race-01.
// The grader runs this file network-isolated, twice, and expects a
// byte-identical copy of PREDICTED.json in the output directory.
// The live trading bot lives in node/bot.mjs and runs on our own infra;
// nothing here trades, fetches, or transforms the bind receipt.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here: string = dirname(fileURLToPath(import.meta.url));

// Prefer the receipt shipped beside this file; fall back to the grader's
// mount point and then the working directory.
const candidates: string[] = [
  join(here, "PREDICTED.json"),
  "/bot/PREDICTED.json",
  join(process.cwd(), "PREDICTED.json"),
];

const source: string | undefined = candidates.find((p: string): boolean =>
  existsSync(p),
);
if (source === undefined) {
  console.error("PREDICTED.json not found beside main.ts or at /bot/");
  process.exit(1);
}

const outDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
mkdirSync(outDir, { recursive: true });

// Copy raw bytes: no JSON parse/re-stringify, so the output is identical
// to the committed receipt on every run.
const bytes: Buffer = readFileSync(source);
writeFileSync(join(outDir, "PREDICTED.json"), bytes);
console.log(`copied ${bytes.length} bytes to ${join(outDir, "PREDICTED.json")}`);
