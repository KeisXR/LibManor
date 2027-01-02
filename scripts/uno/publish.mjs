// Local, unsigned Windows x64 trial. No updater, protocol or installation changes.
// node scripts/uno/publish.mjs [--output NEW_DIR] [--classic N] [--debug-host [--host PATH]] [--history [--history-git-dir DIR]]
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { checkHistoryHost, historyRuntime, stageTrialHistory, writeNotices } from "./notices.mjs";
import { stageUnity } from "../stage-unity.mjs";
import { stageTrialExtension, trialExtensionStamp } from "./trial-extension.mjs";
import { outputRoot } from "./output-root.mjs";
import { writeTrialBuild } from "./trial-build.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const project = "native/LibManor/LibManor.csproj";
const { values } = parseArgs({ options: {
  output: { type: "string" },
  classic: { type: "string" },
  "debug-host": { type: "boolean", default: false },
  host: { type: "string" },
  history: { type: "boolean", default: false },
  "history-git-dir": { type: "string" },
} });
const debug = values["debug-host"];
const classic = values.classic;
if (classic !== undefined && !/^[1-9][0-9]{0,5}$/.test(classic))
  throw new Error("--classic には 1 から 999999 までの試用版番号を指定してください。");
const history = values.history;
const gitDir = values["history-git-dir"];
if (values.host && !debug) throw new Error("--host は --debug-host と併用してください。");
if (gitDir !== undefined && !history) throw new Error("--history-git-dir には --history が必要です。");
if (history && (values.host !== undefined || process.env.VRCLIBMAN_LOCAL_HISTORY_CRATE?.trim()))
  throw new Error("--history では --host と VRCLIBMAN_LOCAL_HISTORY_CRATE による差し替えはできません。");
if (process.platform !== "win32" || process.arch !== "x64") {
  throw new Error("Windows x64 で実行してください。");
}
const options = { cwd: root, stdio: "inherit", windowsHide: true };
if (history) historyRuntime(gitDir);
const check = "scripts/check-release-version.mjs";
execFileSync(process.execPath, [check], options);
const version = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).version;
const artifacts = join(root, "dist-artifacts");
const sdk = join(artifacts, "uno-tools", "dotnet");
const local = existsSync(join(sdk, "dotnet.exe"));
const dotnet = local ? join(sdk, "dotnet.exe") : "dotnet.exe";
if (local) {
  process.env.DOTNET_ROOT = sdk;
  process.env.DOTNET_CLI_HOME = dirname(sdk);
  process.env.PATH = sdk + ";" + process.env.PATH;
}

function buildHost() {
  // Cargo's target directory can be outside the checkout.
  const messages = execFileSync(history ? process.execPath : "cargo.exe", history
    ? ["scripts/local-history/cargo.mjs", "uno-host", ...(debug ? [] : ["--release"])] : [
    "build", "--locked", "--manifest-path", "src-tauri/Cargo.toml",
    "--features", "uno-host", "--bin", "libmanor-uno-host",
    "--message-format=json-render-diagnostics", ...(debug ? [] : ["--release"]),
  ], { ...options, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
  for (const line of messages.trim().split(/\r?\n/)) {
    const message = JSON.parse(line);
    if (message.reason === "compiler-artifact" && message.target.name === "libmanor-uno-host" &&
        message.executable && (!history || ["experimental-local-history", "uno-host"].every(f => message.features.includes(f))))
      return message.executable;
  }
  throw new Error("Rust ホストのビルド結果を確認できません。");
}

const parent = values.output ? dirname(resolve(values.output)) : outputRoot(artifacts);
if (values.output && existsSync(values.output)) throw new Error("未使用の出力先を指定してください。");
process.env.LIBMANOR_UNO_EXTENSION_STAMP = trialExtensionStamp();
const host = values.host ? resolve(values.host) : buildHost();
if (!statSync(host).isFile() || !host.toLowerCase().endsWith(".exe")) throw new Error("ホストのパスを確認してください。");
const hostHash = checkHistoryHost(host, history);
// Never mix a new trial with a development build or a previous publish.
mkdirSync(parent, { recursive: true });
const output = values.output ? resolve(values.output) :
  mkdtempSync(join(parent, `LibManor-${version}-trial-${history ? "history-" : ""}${debug ? "debug-" : ""}win-x64-`));
if (values.output) mkdirSync(output);
execFileSync(dotnet, [
  "publish", project, "-f", "net10.0-windows10.0.26100", "-r", "win-x64",
  ...(history ? ["--no-restore"] : []),
  "-c", "Release", "--self-contained", "true", "-o", output,
  "-p:Platform=x64", "-p:PublishProfile=", "-p:WindowsPackageType=None", "-p:WindowsAppSDKSelfContained=true",
  "-p:PublishTrimmed=false", "-p:PublishReadyToRun=false", "-p:LibManorTrial=true",
  ...(classic ? ["-p:LibManorTrialClassic=" + classic] : []),
  `-p:Version=${version}`, `-p:LibManorHostPath=${host}`,
], options);
if (history) {
  if (checkHistoryHost(join(output, "LibManor.Host.exe"), true) !== hostHash)
    throw new Error("同梱された履歴ホストが今回のビルドと一致しません。");
  stageTrialHistory(output, gitDir);
}
writeNotices(output, history, dirname(resolve(root, project)));
stageUnity("trial", output);
stageTrialExtension(output);
execFileSync(process.execPath, [check, "--uno-trial", output, ...(history ? ["--history"] : [])], options);
writeTrialBuild(output, { version, classic, history, debug });
if (history) console.log("改変履歴付きのローカル検証用です。再配布しないでください。");
console.log(debug ? "Debug ホスト付きのローカル検証用です。" : "署名・公開は行っていません。");
console.log(output);
