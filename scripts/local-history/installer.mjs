import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { previewConfig } from "../build-libmanor-preview.mjs";
import { stageMinimalGit, verifyMinimalGit } from "../stage-local-history-git.mjs";

function stageHistory(stage, root, input, standard) {
  const env = { ...process.env };
  delete env.TAURI_SIGNING_PRIVATE_KEY;
  delete env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD;
  const sourceScript = join(root, "scripts/local-history/sources.py");
  if (standard) {
    execFileSync("python", [sourceScript, "--engine", input], { stdio: "inherit", env });
  }
  const git = standard ? join(input, "target/msys-candidate") : input;
  const dest = join(stage, "history-git");
  mkdirSync(dest);
  stageMinimalGit({ sourceDir: join(git, "mingw64/bin"), destDir: dest });
  verifyMinimalGit(dest);
  const licenses = join(dest, "licenses");
  mkdirSync(licenses);
  cpSync(join(git, "LICENSE.txt"), join(licenses, "Git-GPLv2.txt"));
  for (const pkg of ["gettext-runtime", "libiconv", "libwinpthread", "pcre2", "zlib"]) {
    cpSync(join(git, "mingw64/share/licenses", pkg), join(licenses, pkg), { recursive: true });
  }
  if (standard) {
    execFileSync("python", [sourceScript, "--verify", dest], { stdio: "inherit", env });
  }
  const version = execFileSync(join(dest, "git.exe"), ["--version"], { encoding: "utf8", env }).trim();
  const notice = (standard ? [
    "LibManor (MPL-2.0). See LICENSE and THIRD_PARTY_NOTICES.md.",
    version + " (GPLv2). See licenses/Git-GPLv2.txt and licenses/ for runtime notices.",
    "Matching Git and runtime sources, patches and build instructions: LibManor-git-sources.zip",
    "https://github.com/KeisXR/LibManor/releases/tag/v" +
      JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version,
  ] : [
    "LibManor Preview (MPL-2.0). See LICENSE and THIRD_PARTY_NOTICES.md.",
    "Local preview only. Do not redistribute this installer.",
    version + " (GPLv2). See licenses/Git-GPLv2.txt and licenses/ for runtime notices.",
    "Upstream: https://github.com/git-for-windows/git",
    "Before distribution, provide matching sources and build instructions for Git and the runtimes.",
  ]).join("\r\n") + "\r\n";
  writeFileSync(join(dest, "NOTICE.txt"), notice);
  const licenseFile = standard ? "history-licenses.txt" : "preview-licenses.txt";
  writeFileSync(join(stage, licenseFile), [
    notice, readFileSync(join(root, "LICENSE"), "utf8"),
    readFileSync(join(licenses, "Git-GPLv2.txt"), "utf8"),
  ].join("\r\n"));
  return { licenseFile, resources: { "history-git/": "git/" } };
}

// Only the release workflow supplies a signing config. Merge just the updater
// fields, preserving LibManor's endpoints, product identity and bundled files.
export function applyUpdater(config, profile) {
  if (config.identifier !== "app.libmanor.desktop" || profile.productName !== "LibManor" ||
      profile.bundle?.createUpdaterArtifacts !== true || !profile.plugins?.updater?.pubkey?.trim()) {
    throw new Error("Expected the signed LibManor updater profile");
  }
  config.plugins.updater.pubkey = profile.plugins.updater.pubkey;
  config.bundle.createUpdaterArtifacts = true;
}

export function installer(stage, root, args, standard = false) {
  const signed = standard && args.length === 3 && args[1] === "--updater-config";
  if (signed && (process.env.LIBMANOR_CHANNEL !== "libmanor" || !process.env.TAURI_SIGNING_PRIVATE_KEY)) {
    throw new Error("Missing LibManor signing configuration");
  }
  if (process.platform !== "win32" || process.arch !== "x64" ||
      (!signed && args.length !== 1) || !args[0]) {
    throw new Error("Expected Windows x64 and one path: standard <engine checkout> or installer <Git root>");
  }
  const bundle = stageHistory(stage, root, resolve(args[0]), standard);
  const config = standard
    ? JSON.parse(readFileSync(join(stage, "tauri.conf.json"), "utf8"))
    : previewConfig();
  if (signed) applyUpdater(config, JSON.parse(readFileSync(args[2], "utf8")));
  Object.assign(config.bundle.resources, bundle.resources);
  config.bundle.licenseFile = bundle.licenseFile;
  config.build.beforeBuildCommand = { script: config.build.beforeBuildCommand, cwd: root };
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TAURI_SIGNING_|TAURI_UPDATER_|TAURI_CONFIG$|LIBMANOR_CHANNEL$)/i.test(key)) delete env[key];
  }
  if (signed) {
    env.TAURI_SIGNING_PRIVATE_KEY = process.env.TAURI_SIGNING_PRIVATE_KEY;
    env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? "";
    env.LIBMANOR_CHANNEL = "libmanor";
  }
  return {
    exe: process.execPath, env,
    args: [join(root, "node_modules/@tauri-apps/cli/tauri.js"), "build", "--ci",
      "--bundles", "nsis", "--features", "experimental-local-history",
      "--config", JSON.stringify(config), "--", "--locked"],
  };
}
