import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { trialReleaseNotes, writeTrialBuild } from "../scripts/uno/trial-build.mjs";

const version = "9.1.27";
const runtime = "LibManor.runtimeconfig.json";
const target = ".NETCoreApp,Version=v10.0/win-x64";
const outputFiles = [
  "LibManor.exe", "LibManor.dll", "LibManor.Host.exe", runtime, "LibManor.deps.json", "WINUI_NOTICES.txt",
  "trial-extension/manifest.json", "trial-unity/app.vrclibman.unity/package.json",
];

function fixture(t, { history = false, number = 182 } = {}) {
  const output = mkdtempSync(join(tmpdir(), "libmanor-trial-build-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  function put(name, value) {
    const file = join(output, name);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === "string" ? value : JSON.stringify(value));
  }
  const options = { version, history, classic: "182", debug: false };
  const config = { "LibManor.Trial": true, "LibManor.TrialClassic": number };
  const update = properties => put(runtime, { runtimeOptions: { configProperties: { ...config, ...properties } } });
  for (const name of outputFiles) put(name, name.endsWith(".json") ? { version } : name + " 試験\r\n");
  put("LibManor.deps.json", { runtimeTarget: { name: target }, targets: { [target]: { ["LibManor/" + version]: {} } } });
  update();
  if (history) put("git/manifest.json", { files: [] });
  put("unused.json", { ignored: true });
  const write = overrides => writeTrialBuild(output, { ...options, ...overrides });
  return { output, file: join(output, "trial-build.json"), write, put, update };
}

for (const history of [false, true]) {
  test(`trial comparison record is exclusive, UTF-8, and limited to verified paths (history=${history})`, t => {
    const { output, file, write } = fixture(t, { history, number: history ? "182" : 182 });
    write();
    const bytes = readFileSync(file);
    assert.equal(bytes[0], 0x7b);
    const names = history ? [...outputFiles, "git/manifest.json"] : outputFiles;
    const sha256 = Object.fromEntries(names.map(name => [
      name, createHash("sha256").update(readFileSync(join(output, name))).digest("hex"),
    ]));
    assert.deepEqual(JSON.parse(bytes), {
      schema: 1, product: "app.libmanor.uno.trial", target: "win-x64", version, classic: 182, history, sha256,
    });
    assert.throws(() => write(), { code: "EEXIST" });
    assert.deepEqual(readFileSync(file), bytes);
  });
}

test("published notes match the exact Classic entry embedded in WinUI without shipping a separate catalog", t => {
  const { output, file, write } = fixture(t, { history: true, number: 185 });
  const catalog = JSON.parse(readFileSync(new URL("../scripts/uno/trial-notes.json", import.meta.url), "utf8"));
  for (const key of Object.keys(catalog)) {
    assert.match(key, /^Classic [1-9]\d{0,5}$/);
    const number = Number(key.slice(8));
    assert.ok(number >= 185);
    assert.deepEqual(trialReleaseNotes(number, catalog), catalog[key]);
  }
  write({ classic: "185" });
  const bytes = readFileSync(file);
  assert.ok(bytes.byteLength <= 8192);
  assert.deepEqual(JSON.parse(bytes).notes, catalog["Classic 185"]);
  assert.equal(catalog["Classic 185"].length, 4);
  assert.equal(trialReleaseNotes(185, { "Classic 1850": ["別の版"] }), undefined);
  assert.ok(!existsSync(join(output, "trial-notes.json")));
  const project = readFileSync(new URL("../native/LibManor/LibManor.csproj", import.meta.url), "utf8");
  const about = readFileSync(new URL("../native/LibManor/AboutSettings.cs", import.meta.url), "utf8");
  assert.match(project, /<EmbeddedResource Include="\.\.\/\.\.\/scripts\/uno\/trial-notes\.json" LogicalName="LibManor\.TrialNotes\.json" \/>/);
  assert.match(about, /GetManifestResourceStream\("LibManor\.TrialNotes\.json"\)[^]*?TryGetProperty\(build, out var notes\)\) return \[\];/);
  assert.match(about, /string current => EmbeddedTrialNotes\(current\),\s*_ => \[\]/);
});

test("each release note is a single line of visible text and has a bounded UTF-16 length", () => {
  const notes = lines => trialReleaseNotes(185, { "Classic 185": lines });
  const limit = Array(6).fill("日".repeat(178) + "🚀");
  assert.deepEqual(notes(limit), limit);
  for (const value of [null, 185, "本文", [], [null], [1], [""], [" "], [" 先頭"], ["末尾 "],
    ["日".repeat(181)], [...limit, "7件目"], ["a\nb"], ["a\u2028b"], ["a\u2029b"], ["a\u202eb"], ["a\ud800b"]])
    assert.throws(() => notes(value), /更新内容/);
});

test("an oversized comparison record fails before creating the output file", t => {
  const { file, put, write } = fixture(t, { number: 185 });
  const version = "1".repeat(8192) + ".0.0";
  put("LibManor.deps.json", { runtimeTarget: { name: target }, targets: { [target]: { ["LibManor/" + version]: {} } } });
  put("trial-extension/manifest.json", { version });
  put("trial-unity/app.vrclibman.unity/package.json", { version });
  assert.throws(() => write({ classic: 185, version }), /8192/);
  assert.ok(!existsSync(file));
});

test("debug and unnumbered builds leave no record, and the publisher verifies before recording", t => {
  const { file, write } = fixture(t);
  write({ debug: true });
  write({ classic: undefined });
  assert.ok(!existsSync(file));
  const publisher = readFileSync(new URL("../scripts/uno/publish.mjs", import.meta.url), "utf8");
  assert.match(publisher, /execFileSync\(process.execPath, \[check, "--uno-trial", output, [^\n]+\nwriteTrialBuild\(output, \{ version, classic, history, debug \}\);/);
});

test("the trial flag and decimal Classic must match the publish arguments exactly", t => {
  const { file, write, update, put } = fixture(t);
  for (const value of [undefined, 0, -1, 181, 183, 182.5, 1000000, true, [182], "0182", "182 ", "1.82e2"]) {
    update({ "LibManor.TrialClassic": value });
    assert.throws(() => write(), /Classic/);
  }
  for (const literal of ["1.82e2", "182.0"]) {
    put(runtime, '{"runtimeOptions":{"configProperties":{"LibManor.Trial":true,"LibManor.TrialClassic":' + literal + '}}}');
    assert.throws(() => write(), /Classic/);
  }
  update({ "LibManor.Trial": "true" });
  assert.throws(() => write(), /試用版/);
  update();
  for (const classic of ["0", "0182", "182.0", "1000000", [182]]) assert.throws(() => write({ classic }), /Classic/);
  assert.ok(!existsSync(file));
});

test("a mismatched version, missing Git manifest or empty binary leaves no partial record", t => {
  const { file, write, put } = fixture(t);
  assert.throws(() => write({ version: "9.2.1" }), /一致しません/);
  assert.throws(() => write({ history: true }), /git\/manifest/);
  put("trial-extension/manifest.json", { version: "8.0.0" });
  assert.throws(() => write(), /拡張の版/);
  put("LibManor.Host.exe", "");
  assert.throws(() => write(), /同梱物/);
  assert.ok(!existsSync(file));
});
