// Both draft workflows use this gate. Older tags have a standalone manifest
// generator with six positional arguments, so keep that invocation unchanged.
import { execFileSync } from "node:child_process";
import { mkdirSync, renameSync } from "node:fs";
import { join } from "node:path";
import { releaseProfile } from "./configure-updater.mjs";
import { generateLibManorFeeds } from "./libmanor-feeds.mjs";

const [generator, version, stage] = process.argv.slice(2);
const { productName } = releaseProfile(process.env);
const outputDir = join(stage, "feeds");
const currentJsonPath = join(stage, "current.json");
mkdirSync(outputDir); // refuse to upload leftovers from another run
execFileSync(process.execPath, [
  generator, version, process.env.GITHUB_REPOSITORY,
  join(stage, "assets.json"), join(stage, "signatures"), join(stage, "notes.md"),
  currentJsonPath, ...(productName === "LibManor" ? ["--product", productName] : []),
], { stdio: "inherit" });

if (productName === "LibManor") {
  generateLibManorFeeds({ pinsDir: ".github/libmanor-pins", currentJsonPath, outputDir });
} else {
  renameSync(currentJsonPath, join(outputDir, "latest.json"));
}
