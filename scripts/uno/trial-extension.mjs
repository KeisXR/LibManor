import { createHash } from "node:crypto";
import { lstatSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { stageExtension } from "../stage-extension.mjs";

const source = fileURLToPath(new URL("../../extension", import.meta.url));
const folder = "trial-extension";

function files(root, prefix = "") {
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory())
    throw new Error("ブラウザ拡張の通常のフォルダーを確認してください。 " + root);
  const result = [];
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const item = lstatSync(path);
    if (item.isDirectory()) result.push(...files(path, prefix + name + "/"));
    else if (item.isFile()) result.push(prefix + name);
    else throw new Error("ブラウザ拡張にリンクや特殊ファイルは含められません。 " + path);
  }
  return result.sort();
}

// stageExtension replaces its destination. Only give it a private, new scratch
// directory, including when independently reconstructing a verification copy.
function withStaged(parent, use) {
  files(source);
  const scratch = mkdtempSync(join(parent, ".libmanor-extension-"));
  try {
    const dest = join(scratch, folder);
    const staged = stageExtension({ channel: "libmanor", source, dest });
    // The trial requests permission to listen on each launch. Only its
    // private package should wait for that prompt and wake the trial URL.
    const shared = join(dest, "shared.js");
    let js = readFileSync(shared, "utf8");
    for (const [before, after] of [
      ['const WAKE_URL = "vrclibman://import";', 'const WAKE_URL = "libmanor-trial://import";'],
      ["const WAKE_WAIT_MS = 8000;", "const WAKE_WAIT_MS = 30000;"],
    ]) {
      if (js.split(before).length !== 2) throw new Error("試用版のブラウザ拡張の起動設定を確認できません。");
      js = js.replace(before, after);
    }
    writeFileSync(shared, js);
    return use(dest, staged.files);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export function stageTrialExtension(output) {
  const root = resolve(output);
  const dest = join(root, folder);
  if (!lstatSync(root).isDirectory() || lstatSync(dest, { throwIfNoEntry: false }))
    throw new Error("ブラウザ拡張には未使用の出力先を指定してください。");
  withStaged(root, staged => renameSync(staged, dest));
  return dest;
}

// Keep the same framing as the host. stageExtension returns a sorted list of
// '/'-separated names. ASCII makes the order independent of the build locale.
function stampOf(root, names) {
  const hash = createHash("sha256");
  for (const name of names) {
    if (!/^[\x20-\x7e]+$/.test(name)) throw new Error("ブラウザ拡張のファイル名を確認してください。 " + name);
    hash.update(name).update("\0");
    hash.update(createHash("sha256").update(readFileSync(join(root, name))).digest());
  }
  return "LibManor.Uno.Extension:" + hash.digest("hex");
}

export function trialExtensionStamp() {
  return withStaged(tmpdir(), stampOf);
}

export function verifyTrialExtension(output, version) {
  const dest = resolve(output, folder);
  const actual = files(dest);
  const stamp = withStaged(tmpdir(), (expected, names) => {
    if (actual.length !== names.length || names.some((name, i) => name !== actual[i]))
      throw new Error("試用版のブラウザ拡張のファイル一覧が一致しません。");
    for (const name of names) {
      if (!readFileSync(join(dest, name)).equals(readFileSync(join(expected, name))))
        throw new Error("試用版のブラウザ拡張が同梱版と一致しません。 " + name);
    }
    return stampOf(expected, names);
  });
  const manifest = JSON.parse(readFileSync(join(dest, "manifest.json"), "utf8"));
  const id = createHash("sha256").update(Buffer.from(manifest.key ?? "", "base64"))
    .digest("hex").slice(0, 32).replace(/./g, digit => "abcdefghijklmnop"[parseInt(digit, 16)]);
  if (manifest.name !== "LibManor" || manifest.version !== version || id !== "ljogdbanapchdibbojckfaifjceffigj")
    throw new Error("試用版のブラウザ拡張の製品名・版・拡張機能 ID を確認してください。");
  return stamp;
}
