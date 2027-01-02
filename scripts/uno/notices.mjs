// Read the exact installed packages for this Windows output. Never fetch license URLs.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { REQUIRED_FILES, stageMinimalGit, verifyMinimalGit } from "../stage-local-history-git.mjs";

const title = "LibManor Windows 試用版の追加ライセンスと通知";
const runtimeId = "Microsoft.NETCore.App.Runtime.win-x64";

// Detect truncated or edited notices even when checking on a machine without NuGet.
const checksum = text => createHash("sha256").update(text).digest("hex");

const root = fileURLToPath(new URL("../../", import.meta.url));
const historyConfig = join(root, "scripts/local-history");
const marker = "LibManor.Uno.History:";
const packagesWithGit = ["gettext-runtime", "libiconv", "libwinpthread", "pcre2", "zlib"];
const localOnly = "Local verification only. Do not redistribute this unsigned trial.";
const normalized = file => readFileSync(file, "utf8").replaceAll("\r\n", "\n");

// The same value is embedded by the feature-gated Rust host and checked in the
// published bytes. Ordinary hosts also contain read-only history IPC strings.
export function historyIdentity() {
  const toml = normalized(join(historyConfig, "history.toml"));
  const repo = "https://github.com/KeisXR/libmanor-history-engine";
  const revision = toml.match(/^rev = "([a-f0-9]{40})"$/m)?.[1];
  const source = `git+${repo}?rev=${revision}#${revision}`;
  const url = repo + "/tree/" + revision;
  const lock = normalized(join(historyConfig, "Cargo.lock")).split("[[package]]")
    .filter(block => /^name = "libmanor-history"$/m.test(block));
  const patch = normalized(join(historyConfig, "retention.patch"));
  if (!revision || !toml.includes(`git = "${repo}"`) || lock.length !== 1 ||
      !lock[0].includes(`source = "${source}"`) || !patch.includes("pub working_backup_limit:") ||
      !normalized(join(root, "THIRD_PARTY_NOTICES.md")).includes(url)) {
    throw new Error("履歴エンジンの固定版・ロック・変更差分・通知が一致しません。");
  }
  return { revision, source, url, patch, stamp: marker + revision + ":" + checksum(patch) };
}

export function checkHistoryHost(host, expected) {
  const bytes = readFileSync(host);
  const included = bytes.includes(marker);
  if (included !== expected || (included && !bytes.includes(historyIdentity().stamp))) {
    throw new Error("WinUI ホストの履歴エンジンの有無・固定版・保持設定が一致しません。");
  }
  if (included) return checksum(bytes);
}

function regular(path, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat || (directory ? !stat.isDirectory() : !stat.isFile() || !stat.size)) {
    throw new Error(`履歴の同梱物がありません。通常ファイルとフォルダーを確認してください。 ${path}`);
  }
}

// The caller explicitly opts into an installed Git for a local-only test.
// Otherwise only the prepared, source-matched runtime used by Windows releases is accepted.
export function historyRuntime(directory) {
  if (directory !== undefined && !directory.trim()) throw new Error("Git のフォルダーを指定してください。");
  const source = directory ? resolve(directory) : join(root, "dist-artifacts/history/runtime");
  regular(source, true);
  for (const name of REQUIRED_FILES) regular(join(source, "mingw64/bin", name));
  regular(join(source, "LICENSE.txt"));
  for (const pkg of packagesWithGit) regular(join(source, "mingw64/share/licenses", pkg), true);
  if (!directory) regular(join(root, "dist-artifacts/history/LibManor-git-sources.zip"));
  return source;
}

function licenseFiles(dir, relative = "") {
  regular(dir, true);
  const entries = [];
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, file.name);
    const name = relative + file.name;
    if (file.isDirectory()) entries.push(...licenseFiles(path, name + "/"));
    else {
      regular(path);
      if (!/^(?:copying|licen[cs]e|readme|notice)(?:[.\-_][a-z0-9.-]+)?$/i.test(file.name))
        throw new Error(`Git の通知に予期しないファイルがあります。 ${name}`);
      entries.push(name);
    }
  }
  if (!entries.length) throw new Error(`Git のライセンスが空です。 ${dir}`);
  return entries.sort();
}

export function stageTrialHistory(output, directory) {
  const source = historyRuntime(directory);
  const git = join(output, "git");
  mkdirSync(git);
  stageMinimalGit({ sourceDir: join(source, "mingw64/bin"), destDir: git });
  const docs = join(git, "licenses");
  mkdirSync(docs);
  copyFileSync(join(source, "LICENSE.txt"), join(docs, "Git-GPLv2.txt"));
  for (const pkg of packagesWithGit) {
    const dir = join(source, "mingw64/share/licenses", pkg);
    for (const name of licenseFiles(dir)) {
      const dest = join(docs, pkg, name);
      mkdirSync(dirname(dest), { recursive:true });
      copyFileSync(join(dir, name), dest);
    }
  }
  if (!directory) {
    execFileSync("python", [join(historyConfig, "sources.py"), "--verify", git], {
      cwd: root, stdio: "inherit", windowsHide: true,
    });
  }
  const { url, patch } = historyIdentity();
  writeFileSync(join(docs, "retention.patch"), patch, { flag: "wx" });
  writeFileSync(join(git, "NOTICE.txt"), [
    localOnly,
    "LibManor History Engine (MPL-2.0). Source and build instructions: " + url,
    "See ../LICENSE and ../THIRD_PARTY_NOTICES.md. Changes: licenses/retention.patch (MPL-2.0).",
    "Git (GPLv2): https://github.com/git-for-windows/git. See licenses/Git-GPLv2.txt.",
    "Runtime notices: " + packagesWithGit.map(pkg => "licenses/" + pkg).join(", "),
    directory ? "Locally supplied Git for Windows. Matching sources are not bundled." :
      "Verified against LibManor-git-sources.zip from the local release build.", "",
  ].join("\n"), { flag: "wx" });
}

export function trialHistoryNotices(output) {
  const git = join(output, "git");
  regular(git, true);
  regular(join(git, "manifest.json"));
  const files = readdirSync(git).sort();
  const required = [...REQUIRED_FILES, "manifest.json", "NOTICE.txt", "licenses"].sort();
  if (files.join("/") !== required.join("/")) throw new Error("Git のランタイム構成が一致しません。");
  const manifest = verifyMinimalGit(git);
  if (manifest.platform !== "windows-x64" || manifest.files.length !== REQUIRED_FILES.length)
    throw new Error("Git の対象環境が一致しません。");
  for (const name of REQUIRED_FILES) {
    const data = readFileSync(join(git, name));
    const pe = data.length >= 64 ? data.readUInt32LE(60) : 0;
    if (pe < 64 || pe + 6 > data.length || data.readUInt16LE() !== 0x5a4d ||
        data.readUInt32LE(pe) !== 0x4550 || data.readUInt16LE(pe + 4) !== 0x8664)
      throw new Error(`Git の Windows x64 ファイルを確認できません。 ${name}`);
  }
  const { stamp, url, patch } = historyIdentity();
  const docs = join(git, "licenses");
  regular(docs, true);
  const licenseRoots = [...packagesWithGit, "Git-GPLv2.txt", "retention.patch"].sort();
  if (readdirSync(docs).sort().join("/") !== licenseRoots.join("/"))
    throw new Error("Git のライセンス構成が一致しません。");
  const notices = ["NOTICE.txt", "manifest.json", "licenses/Git-GPLv2.txt", "licenses/retention.patch"];
  for (const pkg of packagesWithGit)
    for (const name of licenseFiles(join(docs, pkg))) notices.push("licenses/" + pkg + "/" + name);
  const hashes = notices.map(name => {
    const file = join(git, name);
    regular(file);
    return "git/" + name + " SHA-256 " + checksum(readFileSync(file));
  });
  const notice = normalized(join(git, "NOTICE.txt"));
  if (!notice.includes(localOnly) || !notice.includes(url) || normalized(join(docs, "retention.patch")) !== patch)
    throw new Error("履歴の変更差分または再配布に関する通知が一致しません。");
  return [stamp, "LibManor History Engine (MPL-2.0) " + url, localOnly,
    "LibManor.Host.exe SHA-256 " + checksum(readFileSync(join(output, "LibManor.Host.exe"))), ...hashes, ""];
}

function packages(deps, options) {
  const ids = Object.entries(deps.libraries)
    .filter(([, lib]) => lib.type === "package" || lib.type === "runtimepack")
    .map(([id]) => id.replace(/^runtimepack\./, ""));
  for (const framework of options.includedFrameworks ?? []) {
    ids.push(framework.name + ".Runtime.win-x64/" + framework.version);
  }
  return new Set(ids);
}

export function collectNotices(deps, options, assets, history = []) {
  const ids = packages(deps, options);
  // The Windows App SDK runtime is copied by MSBuild. Some of its subpackages
  // have only build assets, so they need not appear in LibManor.deps.json.
  const target = Object.keys(assets.targets).find(k => /^net[\d.]+-windows[\d.]+\/win-x64$/.test(k));
  if (!target) throw new Error("Windows x64 の復元情報を確認できません。");
  for (const id of Object.keys(assets.targets[target])) {
    if (id.startsWith("Microsoft.WindowsAppSDK.")) ids.add(id);
  }
  const lines = [title, "", "Apache-2.0 の本文は同梱の THIRD_PARTY_NOTICES.md を参照してください。",
    "MIT の本文は下記 .NET ランタイムの LICENSE.TXT にあります。", ""];
  lines.push(...history);
  const documents = new Map();
  for (const id of [...ids].sort()) {
    if (!/^[\w.-]+\/\d[\w.+-]*$/.test(id) || id.startsWith(".")) throw new Error("パッケージ名が不正です。");
    const dir = Object.keys(assets.packageFolders).map(root => join(root, id.toLowerCase())).find(existsSync);
    if (!dir) throw new Error(`復元済みのパッケージがありません。 ${id}`);
    const files = readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name);
    const spec = files.find(f => f.endsWith(".nuspec"));
    if (!spec) throw new Error(`NuGet メタデータがありません。 ${id}`);
    const xml = readFileSync(join(dir, spec), "utf8");
    const license = xml.match(/<license type="(expression|file)">([^<]+)<\/license>/);
    const url = xml.match(/<licenseUrl>([^<]+)<\/licenseUrl>/)?.[1];
    const holder = xml.match(/<copyright>([^<]+)<\/copyright>/)?.[1];
    lines.push(id);
    if (holder) lines.push(holder);
    if (license) lines.push(license[2]);
    if (url && license?.[1] !== "file") lines.push(url);
    if (!license) {
      const warning = `${id} のライセンス本文は未確認です。`;
      lines.push(warning);
      console.warn(warning);
    }
    const docs = files.filter(f => /^(?:licen[cs]e|notice|third[-_ ]?party[-_ ]?notices?)(?:\.txt|\.md)?$/i.test(f));
    if (license?.[1] === "file" && !docs.includes(license[2])) throw new Error(`${id} の ${license[2]} がありません。`);
    if (id.startsWith(runtimeId + "/") && !docs.some(f => /^license/i.test(f))) throw new Error(".NET のライセンスがありません。");
    for (const file of docs.sort()) {
      const body = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(join(dir, file)));
      if (!body.trim()) throw new Error(`空の通知文書です。 ${id}/${file}`);
      if (!documents.has(body)) documents.set(body, documents.size + 1);
      lines.push(`${file} → 文書 ${documents.get(body)}`);
    }
    lines.push("");
  }
  for (const [body, n] of documents) lines.push(`----- 文書 ${n} -----`, body, "");
  const text = lines.join("\n");
  return text + "SHA-256: " + checksum(text) + "\n";
}

// NuGet resolves relative intermediate paths from the project, not the process cwd.
export function projectAssetsPath(projectDir, env = process.env) {
  return resolve(projectDir, env.BaseIntermediateOutputPath || "obj", "project.assets.json");
}

export function writeNotices(output, history = false, projectDir = join(root, "native/LibManor")) {
  const read = file => JSON.parse(readFileSync(file, "utf8"));
  const notices = collectNotices(
    read(join(output, "LibManor.deps.json")),
    read(join(output, "LibManor.runtimeconfig.json")).runtimeOptions,
    read(projectAssetsPath(projectDir)),
    history ? trialHistoryNotices(output) : [],
  );
  writeFileSync(join(output, "WINUI_NOTICES.txt"), notices, { flag: "wx" });
}

export function checkNotices(output, deps, options) {
  const text = readFileSync(join(output, "WINUI_NOTICES.txt"), "utf8");
  const footer = text.match(/\nSHA-256: ([a-f\d]{64})\n$/);
  if (!footer || checksum(text.slice(0, footer.index + 1)) !== footer[1]) {
    throw new Error("試用版のライセンス文書が破損しています。");
  }
  const ids = packages(deps, options);
  const lines = new Set(text.split("\n"));
  const history = text.includes(marker) || existsSync(join(output, "git"));
  checkHistoryHost(join(output, "LibManor.Host.exe"), history);
  if (history && !text.includes(trialHistoryNotices(output).join("\n"))) {
    throw new Error("履歴ホストと Git のライセンス一覧が実際の同梱物と一致しません。");
  }
  if (!lines.has(title) || !lines.has("----- 文書 1 -----") || [...ids].some(id => !lines.has(id))) {
    throw new Error("試用版のライセンス一覧と実際のパッケージが一致しません。");
  }
}
