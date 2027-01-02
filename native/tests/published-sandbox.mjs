// Windows only. Run: node native/tests/published-sandbox.mjs <published directory>
// --keep retains this sandbox after the test for diagnostics or Cua Driver.
// Close only that instance with wsb stop --id <printed ID>.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { verifyTrial } from "../../scripts/uno/verify-trial.mjs";

const { values, positionals } = parseArgs({ allowPositionals: true, options: { keep: { type: "boolean" } } });
if (process.platform !== "win32" || positionals.length !== 1)
  throw new Error("Windows で展開済みの発行フォルダーを 1 つ指定してください。");
const release = resolve(positionals[0]);
const version = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version;
function checkFolder(path) {
  if (!lstatSync(path).isDirectory()) throw new Error("通常のフォルダーを指定してください。");
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    if (entry.isDirectory()) checkFolder(join(path, entry.name));
    else if (!entry.isFile() || /^(?:\.env|.*\.(?:sqlite|db)(?:-|$))/i.test(entry.name))
      throw new Error("発行物以外のファイルを含むフォルダーは共有できません。");
  }
}
checkFolder(release);
verifyTrial(release, version);
const scratch = resolve(tmpdir());
const base = mkdtempSync(join(scratch, "LibManor-Published-"));
const kit = join(base, "Kit"), result = join(base, "Result");
mkdirSync(kit);
mkdirSync(result);
const fixture = JSON.parse(execFileSync(process.execPath,
  [fileURLToPath(new URL("first-library.mjs", import.meta.url)), "--review"], {
    encoding: "utf8", env: { ...process.env, TEMP: base, TMP: base, TMPDIR: base }
  }));
if (dirname(fixture.root) !== base) throw new Error("見本の保存先を確認してください。");
renameSync(fixture.root, join(kit, "Data"));
copyFileSync(process.execPath, join(kit, "node.exe"));
copyFileSync(new URL("published-trial.mjs", import.meta.url), join(kit, "published-trial.mjs"));
copyFileSync(new URL("first-library-flow.mjs", import.meta.url), join(kit, "first-library-flow.mjs"));
const map = (host, guest, readOnly = true) => "<MappedFolder><HostFolder>" +
  host.replaceAll("&", "&amp;") + "</HostFolder><SandboxFolder>C:\\" + guest +
  "</SandboxFolder><ReadOnly>" + readOnly + "</ReadOnly></MappedFolder>";
const config = "<Configuration><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection>" +
  "<AudioInput>Disable</AudioInput><PrinterRedirection>Disable</PrinterRedirection><MappedFolders>" +
  map(release, "LibManorRelease") + map(kit, "LibManorKit") + map(result, "TrialResult", false) +
  "</MappedFolders></Configuration>";
const id = randomUUID();
const wsb = (...args) => execFileSync("wsb.exe", [...args, "--raw"], { encoding: "utf8", windowsHide: true, stdio: "pipe" });
const guest = command => wsb("exec", "--id", id, "--run-as", "ExistingLogin", "--command", command);
if (JSON.parse(wsb("list")).WindowsSandboxEnvironments.length)
  throw new Error("既存の Windows Sandbox は操作しません。");
console.log("Windows Sandbox", id);
const started = JSON.parse(wsb("start", "--id", id, "--config", config));
if (started.Id !== id) throw new Error("Sandbox ID を確認してください。");
let connected = false;
try {
  // The remote desktop outlives the CLI and can inherit its output handles.
  // A synchronous pipe here would wait for the entire desktop to close.
  execFileSync("wsb.exe", ["connect", "--id", id, "--raw"], { stdio: "ignore", windowsHide: true });
  for (let attempt = 0; ; attempt++) {
    try {
      guest("whoami.exe");
      connected = true;
      if (values.keep) console.log("Close this test only with wsb stop --id " + id);
      break;
    } catch (error) {
      if (attempt >= 30 || ![0x80070520, 0x8007139f].includes(error.status >>> 0)) throw error;
      await delay(1000);
    }
  }
  const execution = JSON.parse(guest("C:\\LibManorKit\\node.exe C:\\LibManorKit\\published-trial.mjs"));
  const summary = JSON.parse(readFileSync(join(result, "acceptance.json"), "utf8"));
  console.log(JSON.stringify(summary));
  if (summary.step?.startsWith("application-control-3077 "))
    throw new Error("Windows のアプリケーション制御で LibManor.Host.exe がブロックされました。発行版の検証は未完了です。");
  if (execution.ExitCode !== 0 || summary.version !== version || summary.step !== "passed")
    throw new Error("発行版ホストでの新規利用経路を確認できませんでした。");
  if (values.keep) console.log("Guest ready for UI check.");
} finally {
  if (!connected || !values.keep) {
    if (JSON.parse(wsb("list")).WindowsSandboxEnvironments.some(s => s.Id === id))
      wsb("stop", "--id", id);
    if (dirname(base) === scratch && /^LibManor-Published-[A-Za-z0-9]{6}$/.test(basename(base)) &&
        lstatSync(base).isDirectory() && !JSON.parse(wsb("list")).WindowsSandboxEnvironments.some(s => s.Id === id))
      rmSync(base, { recursive: true, maxRetries: 3 });
  }
}
