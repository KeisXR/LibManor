// Run Cargo against a disposable copy of src-tauri.
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { installer } from "./installer.mjs";
import { historyManifest } from "./manifest.mjs";
import { withHistoryStage } from "./stage.mjs";

const config = fileURLToPath(new URL(".", import.meta.url));
const root = resolve(config, "../..");
const source = join(root, "src-tauri");
const [command, ...args] = process.argv.slice(2);
const uno = command === "uno-host";
if (!["test", "build", "run", "check", "metadata", "clippy", "installer", "standard", "uno-host"].includes(command)) {
  throw new Error("Usage: node scripts/local-history/cargo.mjs <test|build|run|check|metadata|clippy|installer|standard|uno-host> [args]");
}
const pin = uno ? (await import("../uno/notices.mjs")).historyIdentity() : undefined;
if (uno) {
  if (process.env.VRCLIBMAN_LOCAL_HISTORY_CRATE?.trim() || args.some(arg => arg !== "--release"))
    throw new Error("WinUI 履歴ホストは固定版のエンジンでのみビルドできます。");
  process.env.CARGO_NET_OFFLINE = "true";
  process.env.LIBMANOR_UNO_HISTORY_STAMP = pin.stamp;
}

// Read only committed engine files. Cargo's cached checkout may contain edits,
// untracked files, or a different checkout of the same crate.
function copyPinnedEngine(from, dest, revision) {
  const git = argv => execFileSync("git", ["--no-replace-objects", ...argv],
    { cwd: from, windowsHide:true, maxBuffer: 32 * 1024 * 1024 });
  const entries = git(["ls-tree", "-rz", revision, "--", "Cargo.toml", "LICENSE", "src", "tests"])
    .toString("utf8").split("\0").filter(Boolean);
  for (const line of entries) {
    const entry = line.match(/^100644 blob ([a-f0-9]{40})\t(Cargo\.toml|LICENSE|(?:src|tests)\/[\w/.-]+\.rs)$/);
    if (!entry || entry[2].split("/").includes("..")) throw new Error("履歴エンジンのソース構成を確認してください。");
    const file = join(dest, entry[2]);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, git(["cat-file", "blob", entry[1]]), { flag: "wx" });
  }
  const license = path => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
  if (license(join(dest, "LICENSE")) !== license(join(root, "LICENSE")))
    throw new Error("履歴エンジンのライセンスと同梱の MPL-2.0 が一致しません。");
}

// Resolve the normal cache location even on machines without a global target-dir.
const { target_directory } = JSON.parse(execFileSync("cargo", [
  "metadata", "--format-version=1", "--no-deps", "--locked", "--offline",
], { cwd: source, encoding: "utf8" }));
withHistoryStage(root, target_directory, uno, (stage, workRoot) => {
  // Resolve Cargo configuration in the checkout even when staging on a different drive.
  const cwd = workRoot === root ? stage : source;
  const manifestArgs = workRoot === root ? [] : ["--manifest-path", join(stage, "Cargo.toml")];
  const manifest = readFileSync(join(source, "Cargo.toml"), "utf8");
  const additions = readFileSync(join(config, "history.toml"), "utf8");
  const localCrate = process.env.VRCLIBMAN_LOCAL_HISTORY_CRATE?.trim();
  if (command === "standard" && localCrate) throw new Error("Standard builds require the pinned engine");
  const history = historyManifest(manifest, additions);
  writeFileSync(join(stage, "Cargo.toml"), history);
  const lock = readFileSync(join(config, "Cargo.lock"), "utf8");
  writeFileSync(join(stage, "Cargo.lock"), lock);

  // Apply the retention change to a disposable copy. Never edit Cargo's checkout.
  let from = localCrate && resolve(localCrate);
  if (!from) {
    const metadata = JSON.parse(execFileSync("cargo", [
      "metadata", "--format-version=1", "--locked", "--features", "experimental-local-history",
      "--filter-platform", "x86_64-pc-windows-msvc", ...manifestArgs,
    ], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
    const engine = metadata.packages.find(p => p.name === "libmanor-history");
    if (!engine?.source?.startsWith("git+https://github.com/KeisXR/libmanor-history-engine?rev=") ||
        (uno && (engine.source !== pin.source || engine.license !== "MPL-2.0")))
      throw new Error("Missing pinned history engine");
    from = resolve(engine.manifest_path, "..");
    // Only the engine moves from git to a path. Keep --locked for every dependency.
    writeFileSync(join(stage, "Cargo.lock"), lock.replace('source = "' + engine.source + '"', ""));
  }
  const dest = join(stage, "history-engine");
  if (uno) copyPinnedEngine(from, dest, pin.revision);
  else {
    for (const item of ["Cargo.toml", "src", "tests", "LICENSE"])
      cpSync(join(from, item), join(dest, item), { recursive: true });
  }
  const lib = join(dest, "src/lib.rs");
  const code = readFileSync(lib, "utf8").replaceAll("\r\n", "\n");
  if (!localCrate || !code.includes("pub working_backup_limit:")) {
    writeFileSync(lib, code);
    execFileSync("git", ["apply", "--no-index", "--directory=" + relative(workRoot, dest).replaceAll("\\", "/")],
      { cwd: workRoot, input: readFileSync(join(config, "retention.patch"), "utf8").replaceAll("\r\n", "\n") });
  }
  writeFileSync(join(stage, "Cargo.toml"), historyManifest(manifest,
    additions.replace(/git = .*[\r\n]+rev = .*/, 'path = "history-engine"')));
  const cargoArgs = uno
    ? ["build", "--locked", "--offline", "--features", "experimental-local-history,uno-host",
      "--bin", "libmanor-uno-host", "--message-format=json-render-diagnostics", ...manifestArgs, ...args]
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
    cwd, stdio: "inherit",
    env: { ...run.env, CARGO_TARGET_DIR: target_directory },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
});
