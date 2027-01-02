// Local comparison only. These hashes detect mixed or damaged files, not
// the publisher's identity. Nothing in the candidate folder is executed.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const runtime = "LibManor.runtimeconfig.json";
const dependencies = "LibManor.deps.json";
const extension = "trial-extension/manifest.json";
const unity = "trial-unity/app.vrclibman.unity/package.json";
const required = [
  "LibManor.exe", "LibManor.dll", "LibManor.Host.exe", runtime, dependencies,
  "WINUI_NOTICES.txt", extension, unity,
];

function readRegular(output, name) {
  const parts = name.split("/");
  let path = output;
  for (const part of parts) {
    if (!lstatSync(path, { throwIfNoEntry: false })?.isDirectory())
      throw new Error(`試用版の通常のフォルダーを確認してください。 ${name}`);
    path = join(path, part);
  }
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || !stat.size) throw new Error(`試用版の同梱物を確認できません。 ${name}`);
  return readFileSync(path);
}

function classicNumber(value) {
  if ((typeof value !== "string" && typeof value !== "number") || !/^[1-9][0-9]{0,5}$/.test(String(value)))
    throw new Error("試用版の Classic 番号を確認できません。");
  return Number(value);
}

// Shared with the embedded WinUI resource. Unlisted builds, including
// older trials, keep the original record format without a notes field.
export function trialReleaseNotes(number, catalog) {
  const key = "Classic " + classicNumber(number);
  if (!Object.hasOwn(catalog, key)) return undefined;
  const notes = catalog[key];
  if (!Array.isArray(notes) || !notes.length || notes.length > 6 ||
      notes.some(line => typeof line !== "string" || !line.length || line.length > 180 ||
        line.trim() !== line || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(line)))
    throw new Error(key + " の更新内容を確認してください。各行 180 文字以内で 1～6 行を指定します。");
  return notes;
}

// Called only after check-release-version --uno-trial has verified the output.
export function writeTrialBuild(output, { version, classic, history, debug }) {
  if (debug || classic === undefined) return;
  const number = classicNumber(classic);
  if (debug !== false || typeof history !== "boolean" || typeof version !== "string" ||
      !/^(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*)){2}$/.test(version))
    throw new Error("試用版の発行条件を確認できません。");
  const sha256 = {};
  for (const name of history ? [...required, "git/manifest.json"] : required) {
    const bytes = readRegular(output, name);
    if (name === runtime) {
      const options = JSON.parse(bytes, (key, value, context) => {
        if (key === "LibManor.TrialClassic" && typeof value === "number" && context.source !== String(value))
          throw new Error("試用版の Classic 番号は整数で指定してください。");
        return value;
      }).runtimeOptions?.configProperties;
      if (options?.["LibManor.Trial"] !== true || classicNumber(options["LibManor.TrialClassic"]) !== number)
        throw new Error("試用版の設定または Classic 番号が発行時の指定と一致しません。");
    } else if (name === dependencies) {
      const deps = JSON.parse(bytes);
      const target = deps.runtimeTarget?.name;
      if (!target?.endsWith("/win-x64") || !deps.targets?.[target]?.["LibManor/" + version])
        throw new Error("試用版の版または対象が発行時の指定と一致しません。");
    } else if ((name === extension || name === unity) && JSON.parse(bytes).version !== version) {
      throw new Error(`同梱した拡張の版が発行時の指定と一致しません。 ${name}`);
    }
    sha256[name] = createHash("sha256").update(bytes).digest("hex");
  }
  const catalog = JSON.parse(readFileSync(new URL("./trial-notes.json", import.meta.url), "utf8"));
  const record = {
    schema: 1, product: "app.libmanor.uno.trial", target: "win-x64", version, classic: number, history, sha256,
    notes: trialReleaseNotes(number, catalog),
  };
  const json = JSON.stringify(record, null, 2) + "\n";
  if (Buffer.byteLength(json, "utf8") > 8192)
    throw new Error("試用版の記録が 8192 バイトを超えています。");
  writeFileSync(join(output, "trial-build.json"), json, { flag: "wx" });
}
