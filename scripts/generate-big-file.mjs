// Generates storage/big-file.txt (~97 MB, 1,000,000 CSV lines) for the
// /api/exercise/file-io demo. The file is gitignored (too big for GitHub),
// so the Docker build runs this to bake it into the image.
// Usage: node scripts/generate-big-file.mjs [--force]
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import console from "node:console";
import { once } from "node:events";
import { fileURLToPath } from "node:url";

const LINES = 1_000_000;
const storageDir = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "storage",
);
const outputPath = path.join(storageDir, "big-file.txt");

if (fs.existsSync(outputPath) && !process.argv.includes("--force")) {
  console.log(
    `${outputPath} already exists, skipping (use --force to regenerate)`,
  );
  process.exit(0);
}

fs.mkdirSync(storageDir, { recursive: true });
const out = fs.createWriteStream(outputPath);

for (let i = 1; i <= LINES; i++) {
  const line = `${i},user-${i}@example.com,${new Date().toISOString()},some sample payload data for line ${i}\n`;
  // Respect backpressure so we don't buffer the whole file in memory.
  if (!out.write(line)) await once(out, "drain");
}

out.end();
await once(out, "finish");
console.log(`Wrote ${LINES} lines to ${outputPath}`);
