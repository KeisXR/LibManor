// Three feeds share a GitHub Latest release. Only the native LibManor feed advances.
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { updaterAssetNames, validateUpdaterSignature } from "./create-updater-manifest.mjs";

const BRIDGE = "latest.json";
const MIGRATION = "migration-v1.json";
const CURRENT = "libmanor-latest.json";
const PINS = "pins.sha256";
const digest = (data) => createHash("sha256").update(data).digest("hex");

function read(path) {
  if (!lstatSync(path).isFile()) throw new Error("更新情報には通常ファイルを指定してください");
  return readFileSync(path);
}

function parseFeed(bytes, name) {
  const { version, platforms } = JSON.parse(bytes.toString("utf8"));
  if (typeof version !== "string" || !/^(0|[1-9]\d*)(\.(0|[1-9]\d*)){2}$/.test(version))
    throw new Error(name + " が安定版の版番号ではありません");
  const bridge = name === BRIDGE;
  const assets = updaterAssetNames(version, bridge ? "VRCLibMan" : "LibManor");
  const repos = bridge ? ["KeisXR/VRCLibMan", "KeisXR/LibManor"] : ["KeisXR/LibManor"];
  if (!platforms || Object.keys(platforms).length !== Object.keys(assets).length ||
      !repos.some((repo) => Object.entries(assets).every(([target, asset]) =>
        platforms[target]?.url === "https://github.com/" + repo + "/releases/download/v" + version + "/" + asset)))
    throw new Error(name + " の配布元・タグ・両 OS のファイル名を確認してください");
  for (const { signature } of Object.values(platforms))
    validateUpdaterSignature(signature, { expectedVersion: version, label: name });
  return { version, platforms };
}

function compare(a, b) {
  const left = a.version.split(".").map(BigInt);
  const right = b.version.split(".").map(BigInt);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

function validate(bridge, migration, current) {
  const b = parseFeed(bridge, BRIDGE);
  const m = parseFeed(migration, MIGRATION);
  const n = parseFeed(current, CURRENT);
  if (compare(b, m) >= 0 || compare(m, n) > 0)
    throw new Error("中継版 < 移行版 <= 最新版 の順にしてください");
  if (m.version === n.version) {
    for (const [target, original] of Object.entries(m.platforms)) {
      const latest = n.platforms[target];
      if (original.url !== latest.url || original.signature !== latest.signature)
        throw new Error("移行版と同じ版の成果物や署名を変更できません");
    }
  }
}

function hashes(bridge, migration) {
  return digest(bridge) + "  " + BRIDGE + "\n" + digest(migration) + "  " + MIGRATION + "\n";
}

// Explicit, local preparation only. Review both pins independently before committing.
export function prepareInitialMigrationPin({ pinsDir, currentJsonPath }) {
  const bridge = read(join(pinsDir, BRIDGE));
  const current = read(currentJsonPath);
  validate(bridge, current, current);
  const hashPath = join(pinsDir, PINS);
  if (lstatSync(hashPath, { throwIfNoEntry: false })) throw new Error("固定済みのハッシュは変更できません");
  writeFileSync(join(pinsDir, MIGRATION), current, { flag: "wx" });
  writeFileSync(hashPath, hashes(bridge, current), { flag: "wx" });
}

export function generateLibManorFeeds({ pinsDir, currentJsonPath, outputDir }) {
  const bridge = read(join(pinsDir, BRIDGE));
  const migration = read(join(pinsDir, MIGRATION));
  const current = read(currentJsonPath);
  if (read(join(pinsDir, PINS)).toString("utf8") !== hashes(bridge, migration))
    throw new Error("中継版・移行版の SHA-256 が承認済みの値と一致しません");
  validate(bridge, migration, current);
  const files = [[BRIDGE, bridge], [MIGRATION, migration], [CURRENT, current]];
  mkdirSync(outputDir, { recursive: true });
  for (const [name] of files)
    if (lstatSync(join(outputDir, name), { throwIfNoEntry: false }))
      throw new Error("既存の更新情報は上書きできません");
  for (const [name, data] of files) writeFileSync(join(outputDir, name), data, { flag: "wx" });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    if (args.length !== 3) throw new Error("[--prepare-initial-pin] pins-dir current.json [output-dir]");
    if (args[0] === "--prepare-initial-pin")
      prepareInitialMigrationPin({ pinsDir: args[1], currentJsonPath: args[2] });
    else generateLibManorFeeds({ pinsDir: args[0], currentJsonPath: args[1], outputDir: args[2] });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
