// Inspect the actual NSIS, without running it or touching an installed app.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, basename, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyMinimalGit } from "../stage-local-history-git.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const hash = path => createHash("sha256").update(readFileSync(path)).digest("hex");

function compareTree(expected, actual) {
  const entries = readdirSync(expected, { withFileTypes: true });
  for (const entry of entries) {
    const before = join(expected, entry.name);
    const after = join(actual, entry.name);
    if (entry.isDirectory()) compareTree(before, after);
    else if (!entry.isFile() || hash(before) !== hash(after)) throw new Error("Bundle mismatch: " + after);
  }
}

// Tauri sets this one fixed-width field while bundling and then restores the
// build output. Compare all bytes, including the expected NSIS discriminator.
export function matchesNsisExecutable(original, packaged) {
  const expected = Buffer.from(original);
  const marker = "__TAURI_BUNDLE_TYPE_VAR_UNK";
  const index = expected.indexOf(marker);
  if (index !== -1) {
    if (expected.lastIndexOf(marker) !== index) return false;
    expected.write("NSS", index + marker.length - 3, "ascii");
  } else if (!expected.includes("__TAURI_BUNDLE_TYPE_VAR_NSS")) {
    return false;
  }
  return expected.equals(packaged);
}

export function verifyInstaller(path) {
  const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
  if (basename(path) !== "LibManor_" + version + "_x64-setup.exe") {
    throw new Error("Expected LibManor Windows x64 installer for " + version);
  }
  const dir = mkdtempSync(join(tmpdir(), "libmanor-check-"));
  try {
    execFileSync("7z", ["x", "-y", "-o" + dir, resolve(path)], { stdio: "pipe" });
    const git = join(dir, "git");
    verifyMinimalGit(git);
    execFileSync("python", [join(root, "scripts/local-history/sources.py"), "--verify", git],
      { stdio: "inherit" });
    if (hash(join(git, "licenses/retention.patch")) !== hash(join(root, "scripts/local-history/retention.patch"))) {
      throw new Error("History engine patch mismatch");
    }
    const notice = readFileSync(join(git, "NOTICE.txt"), "utf8");
    if (!notice.includes("LibManor-git-sources.zip") || !notice.includes("releases/tag/v" + version)) {
      throw new Error("Missing source archive instructions");
    }
    for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
      if (hash(join(dir, name)) !== hash(join(root, name))) throw new Error("Notice mismatch: " + name);
    }
    const lock = readFileSync(join(root, "scripts/local-history/Cargo.lock"), "utf8");
    const revision = lock.match(/git\+https:\/\/github\.com\/KeisXR\/libmanor-history-engine\?rev=([0-9a-f]{40})#\1"/)?.[1];
    const source = "https://github.com/KeisXR/libmanor-history-engine/tree/" + revision;
    if (!revision || !notice.includes(source) || !readFileSync(join(dir, "THIRD_PARTY_NOTICES.md"), "utf8").includes(source)) {
      throw new Error("Missing pinned history engine source link");
    }
    const unity = join(dir, "unity-package");
    compareTree(join(root, "dist-artifacts/libmanor-unity"), unity);
    for (const script of ["HistoryCoordinator", "VisualHistoryCapture", "VisualHistorySnapshot", "VisualHistorySync"]) {
      const file = join(unity, "app.vrclibman.unity/Editor", script + ".cs");
      if (!statSync(file).size) throw new Error("Missing Unity history component: " + script);
    }
    compareTree(join(root, "dist-artifacts/bundled-extension"), join(dir, "extension"));
    const binary = join(dir, "LibManor.exe");
    const built = resolve(dirname(path), "../../LibManor.exe");
    const exe = readFileSync(binary);
    // The public development binary also has history IPC stubs. Check for
    // the catalog ref and migration code that only the feature build links.
    for (const marker of ["app.libmanor.desktop", "refs/libmanor/catalog", "unity-migration-pending.json"]) {
      if (!exe.includes(marker)) throw new Error("Missing Windows history marker: " + marker);
    }
    if (!matchesNsisExecutable(readFileSync(built), exe)) {
      throw new Error("Packaged executable does not match the Windows build");
    }
    console.log("Verified LibManor, Unity, extension, Git and sources. Installer SHA-256:", hash(path));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyInstaller(process.argv[2]);
}
