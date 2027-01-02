import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { checkHistoryHost, collectNotices, historyIdentity, stageTrialHistory, trialHistoryNotices } from "../scripts/uno/notices.mjs";
import { REQUIRED_FILES } from "../scripts/stage-local-history-git.mjs";
import { verifyTrial } from "../scripts/uno/verify-trial.mjs";
import { outputRoot } from "../scripts/uno/output-root.mjs";
import { stageUnity } from "../scripts/stage-unity.mjs";
import { stageTrialExtension, trialExtensionStamp, verifyTrialExtension } from "../scripts/uno/trial-extension.mjs";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const extensionStamp = trialExtensionStamp();
const target = ".NETCoreApp,Version=v10.0/win-x64";

test("the local output root redirects only WinUI outputs and fails closed for invalid locations", t => {
  const dir = mkdtempSync(join(tmpdir(), "libmanor-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(outputRoot(dir), dir);
  const config = join(dir, "winui-output.txt");
  for (const value of ["", "temp", "D:foo", "C:\\", "\\\\server\\share", "D:\\work\\..\\elsewhere",
    "D:\\bad:stream", "D:\\builds\nE:\\two"]) {
    writeFileSync(config, value);
    assert.throws(() => outputRoot(dir), /絶対パス/);
  }
  writeFileSync(config, "\ufeffD:/WinUI Builds/試験\r\n");
  assert.equal(outputRoot(dir), "D:\\WinUI Builds\\試験");
});

function packages(dir) {
  const root = join(dir, "nuget");
  const add = (id, license, docs) => {
    const folder = join(root, id.toLowerCase());
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "package.nuspec"), `<package><metadata>${license}</metadata></package>`);
    for (const [name, text] of Object.entries(docs)) writeFileSync(join(folder, name), text);
  };
  add("Microsoft.NETCore.App.Runtime.win-x64/10.0.0", '<license type="expression">MIT</license>',
    { "LICENSE.TXT": "runtime license", "THIRD-PARTY-NOTICES.TXT": "runtime notices" });
  add("Uno.WinUI/7.0.65", '<license type="expression">Apache-2.0</license><copyright>Uno holder</copyright>', {});
  const sdk = '<license type="file">license.txt</license>';
  add("Microsoft.WindowsAppSDK.WinUI/2.3.9", sdk, { "license.txt": "SDK license", "NOTICE.txt": "WinUI notice" });
  add("Microsoft.WindowsAppSDK.Runtime/2.5.1", sdk, { "license.txt": "SDK license" });
  return {
    packageFolders: { [root]: {} },
    targets: { "net10.0-windows10.0.26100/win-x64": { "Microsoft.WindowsAppSDK.Runtime/2.5.1": {} } },
  };
}

function trial(t) {
  const dir = mkdtempSync(join(tmpdir(), "LibManor-publish-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name, data) => writeFileSync(join(dir, name), data);
  const pe = Buffer.alloc(128);
  pe.write("MZ");
  pe.writeUInt32LE(64, 60);
  pe.write("PE", 64);
  pe.writeUInt16LE(0x8664, 68);
  write("LibManor.exe", pe);
  mkdirSync(join(dir, "agent-skill/vrclibman/references"), { recursive:true });
  for (const name of ["agent-skill/vrclibman/SKILL.md", "agent-skill/vrclibman/references/workflow.md"])
    copyFileSync(new URL("../src-tauri/" + name, import.meta.url), join(dir, name));
  write("LibManor.Host.exe", Buffer.concat([pe, Buffer.from(extensionStamp)]));
  mkdirSync(join(dir, "Assets"));
  for (const name of [
    "LibManor.dll", "LibManor.pri", "coreclr.dll", "hostfxr.dll", "hostpolicy.dll",
    "System.Private.CoreLib.dll", "Microsoft.WindowsAppRuntime.dll", "Microsoft.WinUI.dll",
    "Microsoft.ui.xaml.dll", "Assets/LibManor.png",
  ]) write(name, "fixture");
  for (const name of ["LICENSE", "THIRD_PARTY_NOTICES.md"]) {
    copyFileSync(new URL("../" + name, import.meta.url), join(dir, name));
  }
  const runtime = {
    configProperties: { "LibManor.Trial": true },
    includedFrameworks: [{ name: "Microsoft.NETCore.App", version: "10.0.0" }],
  };
  write("LibManor.runtimeconfig.json", JSON.stringify({ runtimeOptions: runtime }));
  const deps = {
    runtimeTarget: { name: target }, targets: { [target]: { ["LibManor/" + version]: {} } },
    libraries: { "Uno.WinUI/7.0.65": { type: "package" }, "Microsoft.WindowsAppSDK.WinUI/2.3.9": { type: "package" } },
  };
  write("LibManor.deps.json", JSON.stringify(deps));
  const assets = packages(dir);
  const notices = collectNotices(deps, runtime, assets);
  write("WINUI_NOTICES.txt", notices);
  const verify = () => verifyTrial(dir, version, name => name.endsWith(".Host.exe") ? version : version + ".0");
  stageUnity("trial", dir);
  stageTrialExtension(dir);
  return { dir, pe, runtime, verify, write, deps, assets, notices };
}

test("WinUI requires a new, source-matched manual browser extension and a host built for it", t => {
  const { dir, verify, write, pe } = trial(t);
  const root = join(dir, "trial-extension");
  const read = name => readFileSync(join(root, name));
  assert.match(extensionStamp, /^LibManor\.Uno\.Extension:[a-f0-9]{64}$/);
  assert.equal(verifyTrialExtension(dir, version), extensionStamp);
  assert.throws(() => verifyTrialExtension(dir, version + ".1"), /ブラウザ拡張/);
  assert.throws(() => stageTrialExtension(dir), /未使用/);
  verify();
  const manifest = JSON.parse(read("manifest.json"));
  assert.equal(manifest.name, "LibManor");
  assert.equal(manifest.version, version);
  assert.ok(manifest.key);
  const context = { chrome: { runtime: { getManifest: () => manifest } } };
  runInNewContext(read("shared.js").toString(), context);
  const shared = context.VrcLibManShared;
  assert.equal(shared.WAKE_URL, "libmanor-trial://import");
  assert.equal(shared.WAKE_WAIT_MS, 30000);
  assert.equal(shared.LOCAL_BASE, "http://127.0.0.1:17321");
  assert.equal(shared.PROOF_LABEL, "vrclibman-extension-server-proof-v1");
  assert.deepEqual(read("LICENSE"), readFileSync(join(dir, "LICENSE")));
  const { key, ...store } = manifest;
  for (const [name, changed] of [
    ["manifest.json", JSON.stringify(store)],
    ["shared.js", readFileSync(new URL("../extension/shared.js", import.meta.url))],
    ["shared.js", 'const url = "libmanor-preview://import"'],
    ["LICENSE", "wrong license"],
    ["icons/icon-32.png", "stale"],
  ]) {
    const original = read(name);
    write("trial-extension/" + name, changed);
    assert.throws(verify, /ブラウザ拡張/);
    write("trial-extension/" + name, original);
  }
  write("trial-extension/package.json", "{}");
  assert.throws(verify, /ファイル一覧/);
  rmSync(join(root, "package.json"));
  const background = read("background.js");
  rmSync(join(root, "background.js"));
  assert.throws(verify, /ファイル一覧/);
  write("trial-extension/background.js", background);
  write("LibManor.Host.exe", Buffer.concat([pe, Buffer.from("LibManor.Uno.Extension:" + "0".repeat(64))]));
  assert.throws(verify, /ホストがブラウザ拡張/);
});

test("WinUI trial rejects mismatched or ordinary Unity packages", t => {
  const { verify, write } = trial(t);
  const base = "trial-unity/app.vrclibman.unity/";
  write(base + "package.json", JSON.stringify({ name: "app.vrclibman.unity", version: "0.0.0" }));
  assert.throws(verify, /Unity 拡張/);
  write(base + "package.json", JSON.stringify({ name: "app.vrclibman.unity", version }));
  write(base + "Editor/Bridge.cs", "app.libmanor.desktop");
  assert.throws(verify, /Unity 拡張/);
});

test("WinUI trial checks both PE files, version and release resources without launching them", t => {
  const { dir, verify, pe, write } = trial(t);
  verify();
  assert.throws(() => verifyTrial(dir, version + ".1", () => version + ".1"), /依存関係/);
  assert.throws(() => verifyTrial(dir, version, name => name.endsWith(".Host.exe") ? version + ".1" : version), /Host.exe の版/);
  pe.writeUInt16LE(0xaa64, 68);
  write("LibManor.Host.exe", pe);
  assert.throws(verify, /Windows x64/);
  write("THIRD_PARTY_NOTICES.md", "stale");
  assert.throws(verify, /同梱文書/);
});

test("development profile and framework-dependent output cannot be released as a trial", t => {
  const { runtime, verify, write } = trial(t);
  for (const patch of [{ configProperties: {} }, { framework: runtime.includedFrameworks[0] }]) {
    write("LibManor.runtimeconfig.json", JSON.stringify({ runtimeOptions: { ...runtime, ...patch } }));
    assert.throws(verify, /試用版の設定/);
  }
  write("hostfxr.dll", "");
  assert.throws(verify, /hostfxr.dll/);
  write("LibManor.Host.exe", "");
  assert.throws(verify, /LibManor.Host.exe/);
});

test("trial notices include the actual runtime, Uno and MSBuild-only packages and reject stale documents", t => {
  const { deps, notices, verify, write } = trial(t);
  assert.match(notices, /Uno.WinUI\/7.0.65\nUno holder\nApache-2.0/);
  assert.match(notices, /Microsoft.WindowsAppSDK.Runtime\/2.5.1/);
  assert.match(notices, /runtime license/);
  assert.match(notices, /runtime notices/);
  assert.match(notices, /WinUI notice/);
  assert.equal(notices.match(/SDK license/g).length, 1);
  write("WINUI_NOTICES.txt", notices.replace("WinUI notice", ""));
  assert.throws(verify, /ライセンス文書が破損/);
  write("WINUI_NOTICES.txt", notices);
  deps.libraries["Uno.Foundation.Logging/7.0.65"] = { type: "package" };
  write("LibManor.deps.json", JSON.stringify(deps));
  assert.throws(verify, /ライセンス一覧/);
});

test("trial publication fails if NuGet's declared license file is missing", t => {
  const { deps, assets, runtime, write } = trial(t);
  write("nuget/microsoft.windowsappsdk.winui/2.3.9/package.nuspec", '<license type="file">missing.txt</license>');
  assert.throws(() => collectNotices(deps, runtime, assets), /missing.txt/);
});

function withHistory(t) {
  const product = trial(t);
  const { dir, pe, write, deps, assets, runtime } = product;
  const source = join(dir, "local-git");
  mkdirSync(join(source, "mingw64/bin"), { recursive:true });
  for (const file of REQUIRED_FILES) writeFileSync(join(source, "mingw64/bin", file), pe);
  writeFileSync(join(source, "LICENSE.txt"), "Git licensing");
  for (const pkg of ["gettext-runtime", "libiconv", "libwinpthread", "pcre2", "zlib"]) {
    const folder = join(source, "mingw64/share/licenses", pkg);
    mkdirSync(folder, { recursive:true });
    writeFileSync(join(folder, "COPYING"), pkg + " license");
  }
  const build = historyIdentity();
  const host = join(dir, "LibManor.Host.exe");
  const writeHost = stamp => write("LibManor.Host.exe", Buffer.concat([pe, Buffer.from(extensionStamp + stamp)]));
  writeHost(build.stamp);
  function stage() {
    stageTrialHistory(dir, source);
    const docs = trialHistoryNotices(dir);
    write("WINUI_NOTICES.txt", collectNotices(deps, runtime, assets, docs));
    return docs.join("\n");
  }
  return { ...product, source, host, writeHost, build, stage };
}

test("WinUI history trials bind the pinned engine, retention changes, Git, and local-only notices", t => {
  const { dir, build, verify, write, stage, host } = withHistory(t);
  assert.throws(verify, /履歴エンジン/);
  const docs = stage();
  assert.match(docs, /Do not redistribute/);
  assert.ok(docs.includes(build.url));
  assert.ok(docs.includes("git/licenses/Git-GPLv2.txt"));
  assert.ok(docs.includes("git/licenses/libwinpthread/COPYING"));
  checkHistoryHost(host, true);
  verify();
  const path = join(dir, "git/licenses/retention.patch");
  assert.equal(readFileSync(path, "utf8"), build.patch);
  write("git/licenses/retention.patch", "stale");
  assert.throws(verify, /変更差分/);
  write("git/licenses/retention.patch", build.patch);
  write("git/licenses/zlib/COPYING", "edited");
  assert.throws(verify, /ライセンス一覧/);
  write("git/licenses/zlib/COPYING", "zlib license");
  write("git/libpcre2-8-0.dll", "changed");
  assert.throws(verify, /SHA-256/);
});

test("the wrong host, engine revision, patch, and unexpected Git files cannot pass trial verification", t => {
  const { build, writeHost, verify, write, stage, host } = withHistory(t);
  stage();
  for (const stamp of ["", "LibManor.Uno.History:unverified", build.stamp.replace(build.revision, "0".repeat(40)),
    build.stamp.slice(0, -64) + "0".repeat(64)]) {
    writeHost(stamp);
    assert.throws(() => checkHistoryHost(host, true), /履歴エンジン/);
    assert.throws(verify, /履歴エンジン/);
  }
  writeHost(build.stamp + "other build");
  assert.throws(verify, /ライセンス一覧/);
  writeHost(build.stamp);
  write("git/helper.exe", "unexpected");
  assert.throws(verify, /構成/);
});

test("WinUI local history rejects incomplete Git distributions and a mismatched CPU", t => {
  const missing = withHistory(t);
  rmSync(join(missing.source, "mingw64/share/licenses/pcre2/COPYING"));
  assert.throws(missing.stage, /ライセンスが空/);
  const wrong = withHistory(t);
  wrong.pe.writeUInt16LE(0xaa64, 68);
  writeFileSync(join(wrong.source, "mingw64/bin/git.exe"), wrong.pe);
  assert.throws(wrong.stage, /Windows x64/);
});

test("a WinUI history build cannot silently substitute a prebuilt host or a local engine", () => {
  const run = (args, env = {}) => execFileSync(process.execPath, ["scripts/uno/publish.mjs", ...args], {
    cwd: new URL("../", import.meta.url), stdio: "pipe", env: { ...process.env, ...env },
  });
  assert.throws(() => run(["--history-git-dir", "unused"]), /--history-git-dir には --history/);
  assert.throws(() => run(["--history", "--debug-host", "--host", "unused.exe"]), /差し替え/);
  assert.throws(() => run(["--history"], { VRCLIBMAN_LOCAL_HISTORY_CRATE:"local-crate" }), /差し替え/);
  assert.throws(() => run(["--host", "unused.exe"]), /--debug-host と併用/);
});
