// Run Cargo against a disposable sibling of src-tauri. Relative resource
// paths (../dist, ../extension, etc.) retain their usual meaning.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { installer } from "./installer.mjs";

const config = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(config, "../..");
const source = join(root, "src-tauri");
const [command, ...args] = process.argv.slice(2);
if (!["test", "build", "run", "check", "metadata", "clippy", "installer", "standard"].includes(command)) {
  throw new Error("Usage: node scripts/local-history/cargo.mjs <test|build|run|check|metadata|clippy|installer|standard> [args]");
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
  if (command === "standard" && localCrate) throw new Error("Standard builds require the pinned engine");
  const patchBlock = localCrate
    ? `\n[patch."https://github.com/KeisXR/libmanor-history-engine"]\nlibmanor-history = { path = ${JSON.stringify(resolve(localCrate).replace(/\\/g, "/"))} }\n`
    : "";
  writeFileSync(join(stage, "Cargo.toml"), manifest + "\n" + additions + patchBlock);
  cpSync(join(config, "Cargo.lock"), join(stage, "Cargo.lock"));
  const cargoArgs = localCrate
    ? [command, "--features", "experimental-local-history", ...args]
    : [command, "--locked", "--features", "experimental-local-history", ...args];
  if (command === "installer" && localCrate) {
    // Resolve the local patch in the disposable lock only. The bundler still uses --locked.
    execFileSync("cargo", ["tree", "--offline", "--depth", "0", "--features", "experimental-local-history"],
      { cwd: stage, stdio: "inherit" });
  }
  const run = command === "installer" || command === "standard"
    ? installer(stage, root, args, command === "standard")
    : { exe: "cargo", args: cargoArgs, env: process.env };
  const result = spawnSync(run.exe, run.args, {
    cwd: stage, stdio: "inherit",
    env: { ...run.env, CARGO_TARGET_DIR: target_directory },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(stage, { recursive: true, force: true });
}
