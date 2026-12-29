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
if (!["test", "build", "run", "check", "metadata", "clippy", "installer", "standard", "msstore"].includes(command)) {
  throw new Error("Usage: node scripts/local-history/cargo.mjs <test|build|run|check|metadata|clippy|installer|standard|msstore> [args]");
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
  if (["standard", "msstore"].includes(command) && localCrate) throw new Error("Standard builds require the pinned engine");
  writeFileSync(join(stage, "Cargo.toml"), manifest + "\n" + additions);
  const lock = readFileSync(join(config, "Cargo.lock"), "utf8");
  writeFileSync(join(stage, "Cargo.lock"), lock);

  // Apply the retention change to a disposable copy. Never edit Cargo's checkout.
  let from = localCrate && resolve(localCrate);
  if (!from) {
    const metadata = JSON.parse(execFileSync("cargo", [
      "metadata", "--format-version=1", "--locked", "--features", "experimental-local-history",
      "--filter-platform", "x86_64-pc-windows-msvc",
    ], { cwd: stage, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
    const engine = metadata.packages.find(p => p.name === "libmanor-history");
    if (!engine?.source?.startsWith("git+https://github.com/KeisXR/libmanor-history-engine?rev="))
      throw new Error("Missing pinned history engine");
    from = resolve(engine.manifest_path, "..");
    // Only the engine moves from git to a path. Keep --locked for every dependency.
    writeFileSync(join(stage, "Cargo.lock"), lock.replace('source = "' + engine.source + '"', ""));
  }
  const dest = join(stage, "history-engine");
  for (const item of ["Cargo.toml", "src", "tests", "LICENSE"])
    cpSync(join(from, item), join(dest, item), { recursive: true });
  const lib = join(dest, "src/lib.rs");
  const code = readFileSync(lib, "utf8").replaceAll("\r\n", "\n");
  if (!localCrate || !code.includes("pub working_backup_limit:")) {
    writeFileSync(lib, code);
    execFileSync("git", ["apply", "--no-index", "--directory=" + relative(root, dest).replaceAll("\\", "/")],
      { cwd: root, input: readFileSync(join(config, "retention.patch"), "utf8").replaceAll("\r\n", "\n") });
  }
  writeFileSync(join(stage, "Cargo.toml"), manifest + "\n" +
    additions.replace(/git = .*[\r\n]+rev = .*/, 'path = "history-engine"'));
  const cargoArgs = command === "msstore"
    ? ["build", "--locked", "--release", "--bin", "tauri-app",
      "--features", "experimental-local-history,tauri/custom-protocol", "--message-format=json-render-diagnostics"]
    : localCrate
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
