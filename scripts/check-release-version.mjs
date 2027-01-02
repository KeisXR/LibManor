// Checks that every place carrying the app version agrees, and (when given) that the
// release tag is "v" + that version. The Chrome extension ships with the same version
// number as the app (extension/manifest.json), so it is checked with the others.
//
// usage: node scripts/check-release-version.mjs [--tag vX.Y.Z] [--uno-trial DIR [--history]]
// Writes app_version / extension_version to $GITHUB_OUTPUT when it is set.
import { appendFileSync, readFileSync } from "node:fs";

const args = process.argv.slice(2);
let tag = "";
let trial;
let history = false;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--tag") tag = args[++i] ?? "";
  else if (args[i] === "--uno-trial" && args[i + 1]) trial = args[++i];
  else if (args[i] === "--history") history = true;
  else {
    console.error(`unknown argument ${args[i]}`);
    process.exit(2);
  }
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const cargoToml = readFileSync("src-tauri/Cargo.toml", "utf8");
const packageSection = cargoToml.split(/^\[/m).find((section) => section.startsWith("package]")) ?? "";
const crateName = packageSection.match(/^name\s*=\s*"([^"]+)"/m)?.[1];
const lockVersion = (path) => crateName
  ? readFileSync(path, "utf8")
      .split("[[package]]")
      .find((block) => block.match(/^name = "([^"]+)"/m)?.[1] === crateName)
      ?.match(/^version = "([^"]+)"/m)?.[1]
  : undefined;

const sources = {
  "package.json": readJson("package.json").version,
  "package-lock.json": readJson("package-lock.json").packages?.[""]?.version,
  "src-tauri/tauri.conf.json": readJson("src-tauri/tauri.conf.json").version,
  "src-tauri/Cargo.toml": packageSection.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
  "src-tauri/Cargo.lock": lockVersion("src-tauri/Cargo.lock"),
  "scripts/local-history/Cargo.lock": lockVersion("scripts/local-history/Cargo.lock"),
  "extension/manifest.json": readJson("extension/manifest.json").version,
  "src-tauri/unity-package/app.vrclibman.unity/package.json": readJson("src-tauri/unity-package/app.vrclibman.unity/package.json").version,
};
const extensionVersion = sources["extension/manifest.json"];

const errors = [];
if (history && !trial) errors.push("--history には --uno-trial の出力先が必要です。");
for (const [file, version] of Object.entries(sources)) {
  console.log(`${file}: ${version ?? "(not found)"}`);
  if (!version) errors.push(`${file} にアプリの版がありません`);
}

const appVersion = sources["package.json"];
const distinct = new Set(Object.values(sources).filter(Boolean));
if (distinct.size > 1) {
  errors.push(
    `アプリの版が揃っていません: ${Object.entries(sources)
      .map(([file, version]) => `${file}=${version}`)
      .join(", ")}`,
  );
}
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(appVersion ?? "")) {
  errors.push(`アプリの版 ${appVersion} は X.Y.Z 形式ではありません`);
}
if (!/^\d+(?:\.\d+){0,3}$/.test(extensionVersion ?? "")) {
  errors.push(`拡張の版 ${extensionVersion} は Chrome の版の形式（数字を . で 1〜4 個）ではありません。アプリの版に付ける -beta などは拡張では使えません`);
}
if (tag && tag !== `v${appVersion}`) {
  errors.push(`タグ ${tag} がアプリの版と一致しません。v${appVersion} を打つか、版を ${tag.replace(/^v/, "")} に上げてください`);
}

if (errors.length > 0) {
  for (const error of errors) console.error(`::error::${error}`);
  process.exit(1);
}

if (trial) {
  if (history) {
    const { checkHistoryHost } = await import("./uno/notices.mjs");
    const { join } = await import("node:path");
    checkHistoryHost(join(trial, "LibManor.Host.exe"), true);
  }
  const { verifyTrial } = await import("./uno/verify-trial.mjs");
  verifyTrial(trial, appVersion);
  console.log(`OK: Windows x64 試用版 ${appVersion} の版・同梱物`);
}

if (process.env.GITHUB_OUTPUT) {
  appendFileSync(process.env.GITHUB_OUTPUT, `app_version=${appVersion}\nextension_version=${extensionVersion}\n`);
}
console.log(tag ? `OK: ${tag} = アプリ ${appVersion}` : `OK: アプリ ${appVersion}（タグ照合なし）`);
