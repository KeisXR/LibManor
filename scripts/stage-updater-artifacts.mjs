import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { DEFAULT_PRODUCT_NAME, productArgs, validateProductName } from "./create-updater-manifest.mjs";

function matchesProductArtifact(target, fileName, productName) {
  if (target === "windows-x64") {
    return (
      fileName.startsWith(`${productName}_`) &&
      fileName.endsWith("-setup.exe") &&
      fileName.length > productName.length + 1 + "-setup.exe".length
    );
  }
  if (target === "macos-aarch64") {
    return (
      fileName === `${productName}.app.tar.gz` ||
      (fileName.startsWith(`${productName}_`) &&
        fileName.endsWith(".app.tar.gz") &&
        fileName.length > productName.length + 1 + ".app.tar.gz".length)
    );
  }
  return false;
}

export function stageUpdaterArtifacts({
  target,
  paths,
  destination,
  pubkey,
  productName = DEFAULT_PRODUCT_NAME,
}) {
  validateProductName(productName);
  const extension = new Map([
    ["windows-x64", "-setup.exe"],
    ["macos-aarch64", ".app.tar.gz"],
  ]).get(target);
  if (!extension) throw new Error("更新ファイルの対象が正しくありません");
  const packages = paths.filter((path) => path.endsWith(extension));
  if (packages.length !== 1)
    throw new Error(`${target} の更新ファイルを一つに特定できません`);
  const artifact = packages[0];
  const artifactName = basename(artifact);
  if (!matchesProductArtifact(target, artifactName, productName)) {
    throw new Error(
      `${target} の更新ファイル名が製品名 ${productName} と一致しません: ${artifactName}`,
    );
  }
  const signature = `${artifact}.sig`;
  if (!paths.includes(signature))
    throw new Error(`${target} の署名ファイルがありません`);
  if (!pubkey?.trim()) throw new Error("更新ファイルの公開鍵がありません");
  for (const path of [artifact, signature]) {
    const stat = statSync(path);
    if (!stat.isFile() || stat.size === 0)
      throw new Error(`更新ファイルが空です: ${basename(path)}`);
  }
  mkdirSync(destination, { recursive: true });
  for (const path of [artifact, signature])
    copyFileSync(path, resolve(destination, basename(path)));
  writeFileSync(
    resolve(destination, "updater-public-key.txt"),
    pubkey.trim() + "\n",
  );
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { productName, positionals } = productArgs(process.argv.slice(2), 3);
    const [target, destination, configPath] = positionals;
    stageUpdaterArtifacts({
      target,
      destination,
      productName,
      paths: JSON.parse(process.env.ARTIFACT_PATHS || "[]"),
      pubkey: JSON.parse(readFileSync(configPath, "utf8")).plugins?.updater
        ?.pubkey,
    });
    console.log(
      `${target} (${productName}): 更新ファイル・署名・公開鍵を検証用に保存しました`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
