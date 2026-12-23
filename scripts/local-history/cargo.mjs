// Run Cargo against a disposable sibling of src-tauri. Relative resource
// paths (../dist, ../extension, etc.) retain their usual meaning.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const config = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(config, "../..");
const source = join(root, "src-tauri");
const [command, ...args] = process.argv.slice(2);
if (!["test", "build", "run", "check", "metadata", "clippy"].includes(command)) {
  throw new Error("Usage: node scripts/local-history/cargo.mjs <test|build|run|check|metadata|clippy> [args]");
}

// Resolve the normal cache location even on machines without a global target-dir.
const { target_directory } = JSON.parse(execFileSync("cargo", [
  "metadata", "--format-version=1", "--no-deps", "--locked", "--offline",
], { cwd: source, encoding: "utf8" }));
const stage = mkdtempSync(join(root, ".history-build-"));
try {
  const ignored = new Set(["target", "gen", "Cargo.toml", "Cargo.lock", ".git"]);
  cpSync(source, stage, {
    recursive: true,
    filter: (path) => !ignored.has(relative(source, path)),
  });
  const manifest = readFileSync(join(source, "Cargo.toml"), "utf8");
  const additions = readFileSync(join(config, "history.toml"), "utf8");
  const localCrate = process.env.VRCLIBMAN_LOCAL_HISTORY_CRATE?.trim();
  const patchBlock = localCrate
    ? `\n[patch."https://github.com/KeisXR/libmanor-history"]\nlibmanor-history = { path = ${JSON.stringify(resolve(localCrate).replace(/\\/g, "/"))} }\n`
    : "";
  writeFileSync(join(stage, "Cargo.toml"), manifest + "\n" + additions + patchBlock);
  cpSync(join(config, "Cargo.lock"), join(stage, "Cargo.lock"));
  const cargoArgs = localCrate
    ? [command, "--features", "experimental-local-history", ...args]
    : [command, "--locked", "--features", "experimental-local-history", ...args];
  const result = spawnSync("cargo", cargoArgs, {
    cwd: stage, stdio: "inherit",
    env: { ...process.env, CARGO_TARGET_DIR: target_directory },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
