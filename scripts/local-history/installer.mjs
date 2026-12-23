import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { previewConfig } from "../build-libmanor-preview.mjs";
import { stageMinimalGit, verifyMinimalGit } from "../stage-local-history-git.mjs";

export function installer(stage, root, args) {
  if (process.platform !== "win32" || process.arch !== "x64" ||
      args.length !== 1 || !args[0]) {
    throw new Error("Usage: node scripts/local-history/cargo.mjs installer <Git for Windows root> (Windows x64)");
  }
  const git = resolve(args[0]);
  const dest = join(stage, "history-git");
  mkdirSync(dest);
  stageMinimalGit({ sourceDir: join(git, "mingw64/bin"), destDir: dest });
  verifyMinimalGit(dest);
  const version = execFileSync(join(dest, "git.exe"), ["--version"], { encoding: "utf8" }).trim();
  const licenses = join(dest, "licenses");
  mkdirSync(licenses);
  cpSync(join(git, "LICENSE.txt"), join(licenses, "Git-GPLv2.txt"));
  for (const pkg of ["gettext-runtime", "libiconv", "libwinpthread", "pcre2", "zlib"]) {
    cpSync(join(git, "mingw64/share/licenses", pkg), join(licenses, pkg), { recursive: true });
  }
  const notice = [
    "LibManor Preview (MPL-2.0). See LICENSE and THIRD_PARTY_NOTICES.md.",
    "Local preview only. Do not redistribute this installer.",
    version + " (GPLv2). See licenses/Git-GPLv2.txt and licenses/ for runtime notices.",
    "Upstream: https://github.com/git-for-windows/git",
    "Before distribution, provide matching sources and build instructions for Git and the runtimes.",
  ].join("\r\n") + "\r\n";
  writeFileSync(join(dest, "NOTICE.txt"), notice);
  writeFileSync(join(stage, "preview-licenses.txt"), [
    notice, readFileSync(join(root, "LICENSE"), "utf8"),
    readFileSync(join(licenses, "Git-GPLv2.txt"), "utf8"),
  ].join("\r\n"));
  const config = previewConfig();
  config.bundle.resources["history-git/"] = "git/";
  config.build.beforeBuildCommand = { script: config.build.beforeBuildCommand, cwd: root };
  config.bundle.licenseFile = "preview-licenses.txt";
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^(TAURI_SIGNING_|TAURI_UPDATER_|TAURI_CONFIG$|LIBMANOR_CHANNEL$)/i.test(key)) delete env[key];
  }
  return {
    exe: process.execPath, env,
    args: [join(root, "node_modules/@tauri-apps/cli/tauri.js"), "build", "--ci",
      "--bundles", "nsis", "--features", "experimental-local-history",
      "--config", JSON.stringify(config), "--", "--locked"],
  };
}
