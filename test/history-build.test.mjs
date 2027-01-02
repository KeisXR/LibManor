import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import test from "node:test";
import { matchesNsisExecutable } from "../scripts/local-history/verify-installer.mjs";
import { applyUpdater } from "../scripts/local-history/installer.mjs";
import { historyManifest } from "../scripts/local-history/manifest.mjs";
import { withHistoryStage } from "../scripts/local-history/stage.mjs";
import { previewConfig } from "../scripts/build-libmanor-preview.mjs";

const read = (path) => readFileSync(new URL("../" + path, import.meta.url), "utf8");

test("the public Cargo graph needs no private history repository, even for dependency resolution", () => {
  for (const file of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock"]) {
    assert.doesNotMatch(read(file), /libmanor-history|experimental-local-history|vrc-get-vpm/);
  }
});

test("the separate Windows history build pins the same engine in its manifest and lock", () => {
  const additions = read("scripts/local-history/history.toml");
  const lock = read("scripts/local-history/Cargo.lock");
  const rev = additions.match(/^rev = "([0-9a-f]{40})"\r?$/m)?.[1];
  assert.ok(rev);
  const url = "https://github.com/KeisXR/libmanor-history-engine";
  assert.ok(additions.includes('git = "' + url + '"'));
  assert.ok(lock.includes("git+" + url + "?rev=" + rev + "#" + rev + '"'));
  assert.doesNotMatch(additions, /test-hooks/);
  for (const path of ["THIRD_PARTY_NOTICES.md", "scripts/local-history/installer.mjs"]) {
    assert.ok(read(path).includes(url + "/tree/" + rev), path);
  }
});

test("the local history lock follows the desktop package version", () => {
  const appVersion = JSON.parse(read("package.json")).version;
  const history = read("scripts/local-history/Cargo.lock");
  assert.equal(history.match(/^name = "tauri-app"\r?\nversion = "([^"]+)"/m)?.[1], appVersion);
});

test("history builds preserve the optional Uno host and merge Cargo features once", () => {
  const base = read("src-tauri/Cargo.toml");
  const extra = read("scripts/local-history/history.toml");
  for (const newline of ["\r\n", "\n"]) {
    const manifest = historyManifest(base, extra.replace(/\r?\n/g, newline));
    const sections = manifest.split(/(?=^\[)/m).filter(s => s.startsWith("[features]"));
    assert.equal(sections.length, 1);
    assert.match(sections[0], /^uno-host = \["dep:libmanor-core", "libmanor-domain\/file-stamps", "dep:libmanor-host"\]/m);
    assert.match(manifest, /^libmanor-host = \{ path = "\.\.\/native\/host", optional = true \}/m);
    assert.match(manifest, /^libmanor-domain = \{ path = "\.\.\/native\/domain", features = \["unity-index"\] \}/m);
    assert.match(sections[0], /^experimental-local-history = \["dep:libmanor-history", "dep:vrc-get-vpm"\]/m);
    assert.ok(manifest.includes("[target.'cfg(windows)'.dependencies.libmanor-history]"));
  }
  const lock = read("scripts/local-history/Cargo.lock").split("[[package]]");
  assert.ok(lock.some(pkg => pkg.includes('name = "libmanor-core"')));
  assert.match(lock.find(pkg => pkg.includes('name = "tauri-app"')), /^ "libmanor-core",/m);
  assert.match(lock.find(pkg => pkg.includes('name = "tauri-app"')), /^ "libmanor-host",/m);
});

function stageFixture(t) {
  const folder = mkdtempSync(join(tmpdir(), "history-stage-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const root = join(folder, "checkout");
  const target = join(folder, "shared target");
  const put = path => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), path);
  };
  for (const path of ["src-tauri/src/lib.rs", "src-tauri/Cargo.toml", "src-tauri/Cargo.lock",
    "src-tauri/gen/generated", "src-tauri/target/debug/host", "src-tauri/.git/config"]) put(path);
  return { root, target, put };
}

test("the external Uno stage preserves relative inputs and removes only its own scratch directory", t => {
  const { root, target, put } = stageFixture(t);
  const files = ["src-tauri/src/lib.rs", "src/chromeWebStoreId.txt", "native/core/Cargo.toml",
    "native/core/src/lib.rs", "native/domain/Cargo.toml", "native/domain/src/lib.rs",
    "native/host/Cargo.toml", "native/host/src/lib.rs",
    "extension/auto-register.js", "extension/manifest.json",
    "extension/extract.js", "extension/purchase-extract.js", "LICENSE", "THIRD_PARTY_NOTICES.md",
    "dist-artifacts/bundled-extension/manifest.json", "dist-artifacts/libmanor-unity/package.json"];
  for (const path of [...files, "dist-artifacts/unrelated", "native/core/target/debug/host",
    "native/domain/target/debug/deps/domain", "native/host/target/debug/deps/host"]) put(path);
  mkdirSync(join(target, "release"), { recursive: true });
  for (const dist of [false, true]) {
    if (dist) put("dist/index.html");
    withHistoryStage(root, target, true, (stage, workRoot) => {
      assert.equal(dirname(workRoot), target);
      assert.equal(relative(workRoot, stage), "src-tauri");
      assert.ok(!readdirSync(root).some(name => name.startsWith(".history-build-")));
      for (const file of files) assert.equal(readFileSync(join(workRoot, file), "utf8"), file);
      for (const excluded of ["src-tauri/Cargo.toml", "src-tauri/Cargo.lock", "src-tauri/target",
        "src-tauri/gen", "src-tauri/.git", "native/core/target", "native/domain/target", "native/host/target", "dist-artifacts/unrelated"])
        assert.equal(existsSync(join(workRoot, excluded)), false, excluded);
      assert.equal(existsSync(join(workRoot, "dist/index.html")), dist);
      writeFileSync(join(stage, "Cargo.toml"), "patched");
    });
    assert.equal(readFileSync(join(root, "src-tauri/Cargo.toml"), "utf8"), "src-tauri/Cargo.toml");
    assert.deepEqual(readdirSync(target), ["release"]);
  }
  assert.throws(() => withHistoryStage(root, target, true, () => { throw Error("build failed"); }), /build failed/);
  assert.deepEqual(readdirSync(target), ["release"]);
});

test("an input copy failure leaves no external scratch files", t => {
  const { root, target } = stageFixture(t);
  assert.throws(() => withHistoryStage(root, target, true, () => assert.fail()), { code: "ENOENT" });
  assert.deepEqual(readdirSync(target), []);
});

test("ordinary history builds and in-tree Cargo targets retain the sibling layout", t => {
  const { root, target } = stageFixture(t);
  for (const [cache, uno] of [[target, false], [join(root, "src-tauri/target"), true]]) {
    let scratch;
    withHistoryStage(root, cache, uno, (stage, workRoot) => {
      scratch = stage;
      assert.equal(workRoot, root);
      assert.equal(dirname(stage), root);
      assert.equal(existsSync(join(stage, "src/lib.rs")), true);
      assert.equal(existsSync(join(stage, "target")), false);
    });
    assert.equal(existsSync(scratch), false);
  }
  assert.equal(existsSync(target), false);
});

test("signed Windows history keeps the standard identity, resources and updater channel", () => {
  const base = JSON.parse(read("src-tauri/tauri.conf.json"));
  const config = structuredClone(base);
  const profile = {
    productName: "LibManor",
    bundle: { createUpdaterArtifacts: true },
    plugins: { updater: { pubkey: "release-public-key" } },
  };
  applyUpdater(config, profile);
  assert.equal(config.productName, "LibManor");
  assert.equal(config.identifier, "app.libmanor.desktop");
  assert.equal(config.mainBinaryName, "LibManor");
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.equal(config.plugins.updater.pubkey, "release-public-key");
  assert.deepEqual(config.plugins.updater.endpoints, base.plugins.updater.endpoints);
  assert.deepEqual(config.plugins["deep-link"], base.plugins["deep-link"]);
  assert.equal(config.bundle.resources["../dist-artifacts/libmanor-unity/"], "unity-package/");
  assert.throws(() => applyUpdater(previewConfig(), profile));
  assert.throws(() => applyUpdater(config, { ...profile, productName: "VRCLibMan" }));
  assert.throws(() => applyUpdater(config, { ...profile, plugins: {} }));
});

test("Windows builds resolve the public engine without credentials and verify NSIS before upload", () => {
  const workflow = read(".github/workflows/release.yml").replaceAll("\r\n", "\n");
  assert.ok(workflow.includes("matrix.name == 'windows-x64' && vars.LIBMANOR_CHANNEL == 'libmanor'"));
  const steps = workflow.split(/^      - /m);
  const find = pattern => {
    const step = steps.find(part => part.includes(pattern));
    assert.ok(step, pattern);
    return step;
  };
  for (const path of [".github/workflows/release.yml", ".github/workflows/local-history.yml", "scripts/local-history/cargo.mjs"]) {
    assert.doesNotMatch(read(path), /HISTORY_ENGINE_READ_TOKEN|private-engine|insteadOf|KeisXR\/libmanor-history(?!-engine)/);
  }
  assert.match(read(".github/workflows/local-history.yml"), /cargo.mjs test --lib/);
  const build = find("cargo.mjs standard");
  const publish = find("attach verified installer");
  for (const step of [build, publish, find("name: windows-git-sources")]) {
    assert.match(step, /if: env.HISTORY_WINDOWS == 'true'/);
  }
  assert.match(build, /standard --updater-config/);
  assert.match(build, /verify-installer.mjs/);
  assert.ok(steps.indexOf(publish) > steps.indexOf(build));
  assert.match(publish, /env.IS_RELEASE == 'true'/);
  assert.match(publish, /draft.tag_name/);
  assert.match(publish, /LibManor-git-sources.zip/);
  for (const step of [find("Swatinem/rust-cache"), find("uses: tauri-apps/tauri-action")]) {
    assert.match(step, /if: env.HISTORY_WINDOWS != 'true'/);
  }
});

test("only main dry runs install the Windows artifact on a separate runner without signing secrets", () => {
  const workflow = read(".github/workflows/release.yml").replaceAll("\r\n", "\n");
  const job = workflow.split("\n  windows-install-check:\n")[1]?.split(/\n  [\w-]+:\n/)[0];
  assert.ok(job);
  const condition = job.match(/^    if:.*(?:\n      .*)*/m)?.[0].replace(/\s+/g, " ");
  assert.match(condition, /github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' && vars\.LIBMANOR_CHANNEL == 'libmanor'/);
  assert.match(condition, /!cancelled\(\) && needs\.verify\.result == 'success' && needs\.build\.result == 'success'/,
    "a skipped create-release must not prevent installation after a successful dry run");
  assert.match(job, /needs: \[verify, build\]/);
  assert.match(job, /name: updater-windows-x64/);
  assert.ok(job.includes("baseline: [clean, '2.2.0']"));
  const checksum = job.indexOf("Get-FileHash -LiteralPath $previous -Algorithm SHA256");
  const installOld = job.indexOf("Install-LibManorTestBundle $previous");
  assert.ok(checksum !== -1 && checksum < installOld && installOld < job.indexOf("Install-LibManorTestBundle $setup"));
  assert.match(job, /Start-Process .*\/S \/D=/);
  assert.match(job, /git\/git.exe" --version/);
  assert.doesNotMatch(job, /environment:|secrets\.|contents: write/);
});

test("installer verification accepts only the expected Tauri NSIS patch", () => {
  const before = Buffer.from("prefix__TAURI_BUNDLE_TYPE_VAR_UNKsuffix");
  const after = Buffer.from("prefix__TAURI_BUNDLE_TYPE_VAR_NSSsuffix");
  assert.equal(matchesNsisExecutable(before, after), true);
  assert.equal(matchesNsisExecutable(before, before), false);
  assert.equal(matchesNsisExecutable(before, after.subarray(0, -1)), false);
  assert.equal(matchesNsisExecutable(Buffer.concat([before, before]), Buffer.concat([after, before])), false);
  after[0] ^= 1;
  assert.equal(matchesNsisExecutable(before, after), false);
});
