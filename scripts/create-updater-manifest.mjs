import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SUPPORTED_PRODUCT_NAMES = Object.freeze(["VRCLibMan", "LibManor"]);
export const DEFAULT_PRODUCT_NAME = "VRCLibMan";

export function validateProductName(productName) {
  if (
    typeof productName !== "string" ||
    !SUPPORTED_PRODUCT_NAMES.includes(productName)
  ) {
    throw new Error(
      `製品名が正しくありません: ${String(productName)}（${SUPPORTED_PRODUCT_NAMES.join(" または ")} を指定してください）`,
    );
  }
  return productName;
}

export function updaterAssetNames(version, productName = DEFAULT_PRODUCT_NAME) {
  validateProductName(productName);
  return {
    "windows-x86_64": `${productName}_${version}_x64-setup.exe`,
    "darwin-aarch64": `${productName}_${version}_aarch64.app.tar.gz`,
  };
}

function isStrictBase64(value) {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]+={0,2}$/.test(value)
  ) {
    return false;
  }
  return Buffer.from(value, "base64").toString("base64") === value;
}

export function validateUpdaterSignature(
  rawSignature,
  { expectedVersion, label = "更新ファイル", allowSurroundingWhitespace = false } = {},
) {
  if (typeof rawSignature !== "string") {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  const signed = allowSurroundingWhitespace ? rawSignature.trim() : rawSignature;
  if (!allowSurroundingWhitespace && signed !== rawSignature.trim()) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  if (!isStrictBase64(signed)) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  const decoded = Buffer.from(signed, "base64")
    .toString("utf8")
    .replace(/\r\n/g, "\n")
    .replace(/\n$/, "");
  const lines = decoded.split("\n");
  if (lines.length !== 4) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  const [untrustedLine, sigLine, trustedLine, globalSigLine] = lines;
  if (
    !untrustedLine.startsWith("untrusted comment:") ||
    untrustedLine.slice("untrusted comment:".length).trim().length === 0
  ) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  if (!isStrictBase64(sigLine)) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  const sigBytes = Buffer.from(sigLine, "base64");
  const alg = sigBytes.subarray(0, 2).toString("ascii");
  if (sigBytes.length !== 74 || (alg !== "ED" && alg !== "Ed")) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  if (!trustedLine.startsWith("trusted comment:")) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  if (!isStrictBase64(globalSigLine)) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }
  if (Buffer.from(globalSigLine, "base64").length !== 64) {
    throw new Error(`${label} の署名の形式が正しくありません`);
  }

  const trustedBody = trustedLine.slice("trusted comment:".length).trim();
  const tokens = trustedBody.length > 0 ? trustedBody.split(/[\t ]+/) : [];
  const versionTokens = tokens.filter((token) => token.startsWith("version:"));
  if (versionTokens.length === 0) {
    throw new Error(
      `${label} の署名の trusted comment に version が含まれていません`,
    );
  }
  if (versionTokens.length > 1) {
    throw new Error(
      `${label} の署名の trusted comment に version が重複しています`,
    );
  }
  const signedVersion = versionTokens[0].slice("version:".length);
  if (!signedVersion) {
    throw new Error(
      `${label} の署名の trusted comment に version が含まれていません`,
    );
  }
  if (expectedVersion !== undefined && signedVersion !== expectedVersion) {
    throw new Error(
      `${label} の署名の trusted comment の version (${signedVersion}) が版 (${expectedVersion}) と一致しません`,
    );
  }
  return { signature: signed, signedVersion };
}

export function productArgs(args, count) {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true, options: { product: { type: "string", multiple: true } },
  });
  if (positionals.length !== count || values.product?.length > 1)
    throw new Error("引数の数または --product の指定が不正です");
  const productName = validateProductName(values.product?.[0] ?? DEFAULT_PRODUCT_NAME);
  return { productName, positionals };
}

// Run once after all platform builds finish; parallel builds never overwrite latest.json.
export function createUpdaterManifest({
  version,
  repository,
  assets,
  signature,
  notes,
  now = new Date(),
  productName = DEFAULT_PRODUCT_NAME,
}) {
  validateProductName(productName);
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error("アプリの版が正しくありません");
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error("リポジトリ名が正しくありません");
  const names = updaterAssetNames(version, productName);
  const platforms = {};
  for (const [target, name] of Object.entries(names)) {
    const artifact = assets.find(
      (asset) =>
        asset.name === name && asset.state === "uploaded" && asset.size > 0,
    );
    const sigAsset = assets.find(
      (asset) =>
        asset.name === `${name}.sig` &&
        asset.state === "uploaded" &&
        asset.size > 0,
    );
    if (!artifact || !sigAsset)
      throw new Error(`${target} の更新ファイルまたは署名がありません`);
    const expectedUrl = `https://github.com/${repository}/releases/download/v${version}/${name}`;
    // GitHub uses an untagged-* download path while a release is still a draft.
    // Publish changes it to the version tag; clients must receive that final URL.
    const draftPrefix = `https://github.com/${repository}/releases/download/`;
    const draftPath = artifact.browser_download_url?.startsWith(draftPrefix)
      ? artifact.browser_download_url.slice(draftPrefix.length).split("/")
      : [];
    const validDraftUrl =
      draftPath.length === 2 &&
      /^untagged-[a-f0-9]+$/i.test(draftPath[0]) &&
      draftPath[1] === name;
    if (artifact.browser_download_url !== expectedUrl && !validDraftUrl)
      throw new Error(`${target} の更新先 URL が一致しません`);
    const { signature: signed } = validateUpdaterSignature(
      signature(`${name}.sig`),
      {
        expectedVersion: version,
        label: target,
        allowSurroundingWhitespace: true,
      },
    );
    platforms[target] = {
      signature: signed,
      url: expectedUrl,
    };
  }
  return { version, notes, pub_date: now.toISOString(), platforms };
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  try {
    const { productName, positionals } = productArgs(process.argv.slice(2), 6);
    const [version, repository, assetsPath, signaturesPath, notesPath, output] = positionals;
    const manifest = createUpdaterManifest({
      version,
      repository,
      productName,
      assets: JSON.parse(readFileSync(assetsPath, "utf8")),
      signature: (name) => readFileSync(resolve(signaturesPath, name), "utf8"),
      notes: readFileSync(notesPath, "utf8"),
    });
    writeFileSync(output, JSON.stringify(manifest, null, 2) + "\n");
    console.log(
      `更新情報 (${productName}) v${version}: ${Object.keys(manifest.platforms).join(", ")}`,
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
