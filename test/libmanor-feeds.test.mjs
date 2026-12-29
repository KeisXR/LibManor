import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { releaseProfile, updaterConfig } from "../scripts/configure-updater.mjs";
import { updaterAssetNames } from "../scripts/create-updater-manifest.mjs";
import { generateLibManorFeeds, prepareInitialMigrationPin } from "../scripts/libmanor-feeds.mjs";
import { stageUpdaterArtifacts } from "../scripts/stage-updater-artifacts.mjs";

const bridge = "latest.json";
const migration = "migration-v1.json";
const current = "libmanor-latest.json";
const repo = "KeisXR/LibManor";
const oldRepo = "KeisXR/VRCLibMan";
const env = { LIBMANOR_CHANNEL: "libmanor", GITHUB_REPOSITORY: repo };
const text = (path) => readFileSync(path, "utf8");
const json = (path) => JSON.parse(text(path));
const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const windows = "windows-x86_64";
const mac = "darwin-aarch64";

// Structural tests only. Rust verifies actual signatures with the public test key.
const signature = Buffer.from(text("src-tauri/test-fixtures/updater/payload.txt.sig"), "base64").toString();
function feed(version, legacy = false) {
  const product = legacy ? "VRCLibMan" : "LibManor";
  const platforms = {};
  for (const [target, file] of Object.entries(updaterAssetNames(version, product))) {
    platforms[target] = {
      url: "https://github.com/" + (legacy ? oldRepo : repo) + "/releases/download/v" + version + "/" + file,
      signature: Buffer.from(signature.replace("version:99.0.0", "version:" + version)).toString("base64"),
    };
  }
  return { version, platforms };
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "libmanor-feeds-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const pinsDir = join(root, ".github", "libmanor-pins");
  mkdirSync(pinsDir, { recursive: true });
  const currentJsonPath = join(root, "current.json");
  const outputDir = join(root, "out");
  const b = join(pinsDir, bridge);
  const m = join(pinsDir, migration);
  writeFileSync(b, JSON.stringify(feed("1.9.0", true)) + "\n");
  writeFileSync(currentJsonPath, JSON.stringify(feed("1.10.0")));
  return { root, pinsDir, currentJsonPath, outputDir, b, m };
}

test("local builds default to LibManor and signing preserves each channel", () => {
  const keys = {
    TAURI_UPDATER_PUBLIC_KEY: text("src-tauri/test-fixtures/updater/public-key.txt").trim(),
    TAURI_SIGNING_PRIVATE_KEY: "not-a-key",
  };
  const base = json("src-tauri/tauri.conf.json");
  assert.equal(base.productName, "LibManor");
  assert.equal(base.identifier, "app.libmanor.desktop");
  assert.equal(base.mainBinaryName, base.productName);
  assert.equal(base.app.windows[0].title, base.productName);
  assert.equal(base.bundle.windows.nsis.installerHooks, "installer-hooks.nsh");
  const hook = text("src-tauri/installer-hooks.nsh");
  assert.match(hook, /NSIS_HOOK_PREINSTALL/);
  assert.match(hook, /FindPackagesByPackageFamily/);
  // NSIS can return an empty count register even when the API reports success.
  assert.doesNotMatch(hook, /\$0\s*(?:<>|!=)\s*0/);
  assert.match(hook, /\$2 != 0/);
  assert.match(hook, /\$2 == 122/);
  assert.match(hook, /\$UpdateMode <> 1/);
  const family = "KeisXR.LibManor_wynnhfzktajyy";
  for (const file of [hook, text("src-tauri/src/edition.rs"), text("src-tauri/unity-package/app.vrclibman.unity/Editor/Bridge.cs")]) {
    assert.ok(file.includes(family));
  }
  assert.equal(base.plugins.updater.requireSignedVersion, true);
  assert.match(base.plugins.updater.endpoints[0], /LibManor\/releases\/latest\/download\/libmanor-latest\.json$/);
  assert.deepEqual(releaseProfile(env), { productName: base.productName });

  const legacy = releaseProfile({ LIBMANOR_CHANNEL: "legacy", GITHUB_REPOSITORY: oldRepo });
  assert.equal(legacy.identifier, "app.vrclibman.desktop");
  assert.equal(legacy.productName, "VRCLibMan");
  assert.equal(legacy.bundle.windows.nsis.installerHooks, "windows/hooks.nsh");
  assert.match(legacy.plugins.updater.endpoints[0], /VRCLibMan\/releases\/latest\/download\/latest\.json$/);
  assert.deepEqual(legacy.plugins["deep-link"].desktop.schemes, ["vrclibman"]);
  assert.deepEqual(legacy.bundle.resources, {
    "../dist-artifacts/bundled-extension/": null, "../dist-artifacts/libmanor-unity/": null,
    "../extension/": "extension/", "unity-package/": "unity-package/",
  });
  const b = releaseProfile({ LIBMANOR_CHANNEL: "bridge", GITHUB_REPOSITORY: oldRepo });
  assert.deepEqual(b, { ...legacy, plugins: { ...legacy.plugins, "libmanor-bridge": true } });
  const n = updaterConfig({ ...keys, ...env });
  assert.equal(n.productName, base.productName);
  assert.equal(n.plugins.updater.pubkey, keys.TAURI_UPDATER_PUBLIC_KEY);
  assert.ok(!JSON.stringify(n).includes(keys.TAURI_SIGNING_PRIVATE_KEY));
  for (const channel of ["legacy", "bridge", "typo"])
    assert.throws(() => releaseProfile({ ...env, LIBMANOR_CHANNEL: channel }));
  assert.throws(() => releaseProfile({ ...env, GITHUB_REPOSITORY: oldRepo }));
  assert.throws(() => releaseProfile({ GITHUB_REPOSITORY: "keisxr/libmanor" }));
});

test("M=N pins once, later N advances while both frozen feeds remain byte identical", (t) => {
  const f = fixture(t);
  prepareInitialMigrationPin(f);
  assert.throws(() => prepareInitialMigrationPin(f));
  generateLibManorFeeds(f);
  assert.equal(text(join(f.outputDir, current)), text(f.m));
  assert.throws(() => generateLibManorFeeds(f));
  writeFileSync(f.currentJsonPath, JSON.stringify(feed("2.0.0")));
  f.outputDir += "-next";
  generateLibManorFeeds(f);
  for (const name of [bridge, migration])
    assert.equal(hash(join(f.outputDir, name)), hash(join(f.pinsDir, name)));
  assert.equal(json(join(f.outputDir, current)).version, "2.0.0");
  assert.throws(() => generateLibManorFeeds({ ...f, outputDir: f.pinsDir }));
});

test("missing or modified pins fail before emitting any JSON", (t) => {
  const f = fixture(t);
  assert.throws(() => generateLibManorFeeds(f));
  prepareInitialMigrationPin(f);
  for (const file of [f.b, f.m, join(f.pinsDir, "pins.sha256")]) {
    const bytes = text(file);
    writeFileSync(file, bytes + "\n");
    assert.throws(() => generateLibManorFeeds(f), /SHA-256/);
    writeFileSync(file, bytes);
  }
  assert.deepEqual(readdirSync(f.root).sort(), [".github", "current.json"]);
});

test("no downgrade, preview, republished M, foreign host, mutable tag or incomplete platform", (t) => {
  const f = fixture(t);
  writeFileSync(f.currentJsonPath, JSON.stringify(feed("1.9.0")));
  assert.throws(() => prepareInitialMigrationPin(f));
  writeFileSync(f.currentJsonPath, JSON.stringify(feed("1.10.0")));
  prepareInitialMigrationPin(f);
  for (const version of ["1.9.9", "2.0.0-rc", "02.0.0", "v2.0.0"]) {
    writeFileSync(f.currentJsonPath, JSON.stringify(feed(version)));
    assert.throws(() => generateLibManorFeeds(f));
  }
  for (const target of [windows, mac]) {
    for (const edit of [
      (p) => delete p[target],
      (p) => { p.extra = p[target]; },
      (p) => { p[target].url = p[target].url.replace(repo, oldRepo); },
      (p) => { p[target].url = p[target].url.replace("github.com", "example.org"); },
      (p) => { p[target].url = p[target].url.replace("LibManor_", "VRCLibMan_"); },
      (p) => { p[target].url = p[target].url.replace("v1.10.0", "untagged-1234"); },
      (p) => { p[target].url = p[target].url.replace("download/v1.10.0", "latest/download"); },
      (p) => { p[target].signature = "not a signature"; },
      (p) => { p[target].signature = feed("2.0.0").platforms[target].signature; },
      (p) => {
        const signed = Buffer.from(p[target].signature, "base64").toString();
        p[target].signature = Buffer.from(signed.replace("timestamp:", "timestamp:1")).toString("base64");
      },
    ]) {
      const n = feed("1.10.0");
      edit(n.platforms);
      writeFileSync(f.currentJsonPath, JSON.stringify(n));
      assert.throws(() => generateLibManorFeeds(f), undefined, String(edit));
    }
  }
});

test("both draft jobs run the same gate with the tag's generator and no signing secret", (t) => {
  const f = fixture(t);
  prepareInitialMigrationPin(f);
  for (const channel of ["legacy", "bridge", "libmanor"]) {
    const next = channel === "libmanor";
    const n = feed("99.0.0", !next);
    const stage = join(f.root, channel);
    const signatures = join(stage, "signatures");
    mkdirSync(signatures, { recursive: true });
    const assets = [];
    for (const { url, signature } of Object.values(n.platforms)) {
      const name = url.split("/").pop();
      writeFileSync(join(signatures, name + ".sig"), signature);
      for (const suffix of ["", ".sig"]) assets.push({
        name: name + suffix, browser_download_url: url + suffix, state: "uploaded", size: 100,
      });
    }
    writeFileSync(join(stage, "notes.md"), "test");
    writeFileSync(join(stage, "assets.json"), JSON.stringify(assets));
    execFileSync(process.execPath, [resolve("scripts/release-feeds.mjs"),
      resolve("scripts/create-updater-manifest.mjs"), n.version, stage], {
      cwd: f.root, env: { LIBMANOR_CHANNEL: channel, GITHUB_REPOSITORY: next ? repo : oldRepo },
    });
    const output = join(stage, "feeds");
    assert.deepEqual(readdirSync(output).sort(), next ? [bridge, migration, current].sort() : [bridge]);
    assert.deepEqual(json(join(output, next ? current : bridge)).platforms, n.platforms);
    if (next) assert.equal(hash(join(output, bridge)), hash(f.b));
  }
});

test("dry-run staging refuses artifacts from the wrong product", (t) => {
  const f = fixture(t);
  for (const [target, name] of [["windows-x64", "LibManor_2.0.0_x64-setup.exe"], ["macos-aarch64", "LibManor.app.tar.gz"]]) {
    const paths = [name, name + ".sig"].map(n => join(f.root, n));
    for (const path of paths) writeFileSync(path, "fixture");
    const options = { paths, target, destination: f.outputDir, pubkey: "test" };
    assert.throws(() => stageUpdaterArtifacts(options));
    stageUpdaterArtifacts({ ...options, productName: "LibManor" });
  }
})
