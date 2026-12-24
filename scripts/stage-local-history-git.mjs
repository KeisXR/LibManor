// Opt-in staging & integrity check for T01 minimal bundled private Git (Windows x64).
// Stages ONLY the 6 required files (git.exe + 5 MinGW DLLs) with SHA-256 manifest,
// rejecting symlinks / missing DLLs. The installer adds the verified runtime to its temporary bundle config.
//
// Usage:
//   node scripts/stage-local-history-git.mjs --source <mingw64/bin> --dest <dir>
//   node scripts/stage-local-history-git.mjs --verify <dir>
import { createHash } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REQUIRED_FILES = Object.freeze([
  "git.exe",
  "libiconv-2.dll",
  "libpcre2-8-0.dll",
  "libintl-8.dll",
  "zlib1.dll",
  "libwinpthread-1.dll",
]);

function sha256File(path) {
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`通常ファイルではありません: ${path}`);
  }
  const bytes = readFileSync(path);
  return {
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
  };
}

export function stageMinimalGit({ sourceDir, destDir }) {
  if (!sourceDir || !destDir) throw new Error("sourceDir と destDir を指定してください");
  const src = resolve(sourceDir);
  const dst = resolve(destDir);
  mkdirSync(dst, { recursive: true });
  const dstStat = lstatSync(dst);
  if (!dstStat.isDirectory() || dstStat.isSymbolicLink()) {
    throw new Error(`安全な出力先ディレクトリではありません: ${dst}`);
  }
  const entries = [];
  let totalBytes = 0;
  for (const name of REQUIRED_FILES) {
    const from = join(src, name);
    const info = sha256File(from);
    const to = join(dst, name);
    copyFileSync(from, to);
    const copied = sha256File(to);
    if (copied.sha256 !== info.sha256) {
      throw new Error(`コピー後の SHA-256 が一致しません: ${name}`);
    }
    totalBytes += copied.bytes;
    entries.push({ name, bytes: copied.bytes, sha256: copied.sha256 });
  }
  const manifest = {
    schemaVersion: 1,
    platform: "windows-x64",
    licenseNotice:
      "git.exe is licensed under GPLv2; accompanying MinGW runtime DLLs are licensed under LGPL/BSD/zlib. Include GPLv2 source offer and third-party notices before shipping.",
    totalBytes,
    files: entries,
  };
  writeFileSync(join(dst, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
  return manifest;
}

export function verifyMinimalGit(bundleDir) {
  const dir = resolve(bundleDir);
  const manifestPath = join(dir, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  if (manifest.schemaVersion !== 1 || !Array.isArray(manifest.files)) {
    throw new Error("manifest.json の形式が不正です");
  }
  for (const name of REQUIRED_FILES) {
    const expected = manifest.files.find((f) => f.name === name);
    if (!expected) throw new Error(`manifest.json に必須ファイルがありません: ${name}`);
    const actual = sha256File(join(dir, name));
    if (actual.sha256 !== expected.sha256 || actual.bytes !== expected.bytes) {
      throw new Error(`SHA-256 またはサイズが一致しません: ${name}`);
    }
  }
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let sourceDir = "";
  let destDir = "";
  let verifyDir = "";
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--source") sourceDir = args[++i] ?? "";
    else if (args[i] === "--dest") destDir = args[++i] ?? "";
    else if (args[i] === "--verify") verifyDir = args[++i] ?? "";
    else {
      console.error(`unknown argument: ${args[i]}`);
      process.exit(2);
    }
  }
  if (verifyDir) {
    const m = verifyMinimalGit(verifyDir);
    console.log(`OK: verified ${m.files.length} files (${m.totalBytes} bytes)`);
  } else {
    const m = stageMinimalGit({ sourceDir, destDir });
    console.log(`OK: staged ${m.files.length} files (${m.totalBytes} bytes) to ${resolve(destDir)}`);
  }
}
