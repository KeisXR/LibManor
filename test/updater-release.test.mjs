import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { updaterConfig } from "../scripts/configure-updater.mjs";
import { createUpdaterManifest } from "../scripts/create-updater-manifest.mjs";
import { stageUpdaterArtifacts } from "../scripts/stage-updater-artifacts.mjs";
import { createReleaseNotes } from "../scripts/create-release-notes.mjs";
import { spawnSync } from "node:child_process";

const pubkey = readFileSync(
  new URL("../src-tauri/test-fixtures/updater/public-key.txt", import.meta.url),
  "utf8",
).trim();
const signature = readFileSync(
  new URL(
    "../src-tauri/test-fixtures/updater/payload.txt.sig",
    import.meta.url,
  ),
  "utf8",
);
const names = [
  "VRCLibMan_99.0.0_x64-setup.exe",
  "VRCLibMan_99.0.0_aarch64.app.tar.gz",
];
const assets = names
  .flatMap((name) => [name, `${name}.sig`])
  .map((name) => ({
    name,
    state: "uploaded",
    size: 100,
    browser_download_url: `https://github.com/KeisXR/VRCLibMan/releases/download/v99.0.0/${name}`,
  }));
const input = {
  version: "99.0.0",
  repository: "KeisXR/VRCLibMan",
  assets,
  signature: () => signature,
  notes: "変更点\nテスト",
  now: new Date("2026-10-25T00:00:00Z"),
};

test("release notes use only the selected version's changes", () => {
  const template = readFileSync(new URL("../.github/release-notes.md", import.meta.url), "utf8");
  const notes = createReleaseNotes({
    appVersion: "99.0.0",
    extensionVersion: "2.0.1",
    template,
    changes: "- この版だけの変更\n",
  });
  assert.match(notes, /## v99\.0\.0 の変更/);
  assert.match(notes, /vrclibman-booth-export-2\.0\.1\.zip/);
  assert.match(notes, /この版だけの変更/);
  assert.match(notes, /再分類のおすすめ/);
  assert.match(notes, /分類ルールの変更はありません/);
  assert.ok(!notes.includes("{{"));
  assert.ok(!notes.includes("v0.1.8 の変更"));
  assert.throws(() => createReleaseNotes({ appVersion: "99.0.0", extensionVersion: "1", template, changes: "  " }), /変更内容/);
});

test("2.2.0 release notes distinguish the standard installers from history Preview", () => {
  const notes = createReleaseNotes({
    appVersion: "2.2.0",
    extensionVersion: "2.2.0",
    productName: "LibManor",
    template: readFileSync(new URL("../.github/release-notes.md", import.meta.url), "utf8"),
    changes: readFileSync(new URL("../.github/release-notes/2.2.0.md", import.meta.url), "utf8"),
  });
  assert.match(notes, /通常版では、Unity プロジェクトの改変履歴と作業中の自動バックアップは利用できません/);
  assert.match(notes, /このリリースに Preview は含まれていません/);
  assert.doesNotMatch(notes, /「改変履歴」で記録を開始|「今の状態を履歴に残す」/);
});

test("2.2.1 describes opt-in Windows history and the matching source downloads", () => {
  const notes = createReleaseNotes({
    appVersion: "2.2.1",
    extensionVersion: "2.2.1",
    productName: "LibManor",
    template: readFileSync(new URL("../.github/release-notes.md", import.meta.url), "utf8"),
    changes: readFileSync(new URL("../.github/release-notes/2.2.1.md", import.meta.url), "utf8"),
  });
  assert.match(notes, /Windows x64 通常版の試験機能.*初期状態ではオフ.*Mac 版では利用できません/);
  assert.match(notes, /ローカル履歴（試験的）/);
  assert.match(notes, /記録したいプロジェクト.*記録を開始/);
  assert.match(notes, /Unity 拡張.*2\.2\.1/);
  assert.match(notes, /LibManor-git-sources\.zip/);
  assert.ok(notes.includes("KeisXR/libmanor-history-engine/tree/c70ee0ba28dec967f3944568915287fba960e4ef"));
});

test("a release without its own notes cannot reuse an older version's changes", () => {
  const directory = mkdtempSync(join(tmpdir(), "vrclibman-release-notes-"));
  try {
    const destination = join(directory, "notes.md");
    const result = spawnSync(process.execPath, ["scripts/create-release-notes.mjs", "99.0.0", "1.0", destination], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /99\.0\.0\.md/);
    assert.deepEqual(readdirSync(directory), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dry-run artifacts preserve package, signature and public key for both release targets", () => {
  const directory = mkdtempSync(join(tmpdir(), "vrclibman-updater-stage-"));
  try {
    for (const [target, name] of [
      ["windows-x64", names[0]],
      ["macos-aarch64", "VRCLibMan.app.tar.gz"],
    ]) {
      const artifact = join(directory, name);
      writeFileSync(artifact, "test updater bytes");
      writeFileSync(`${artifact}.sig`, signature);
      const destination = join(directory, target);
      stageUpdaterArtifacts({
        target,
        paths: [artifact, `${artifact}.sig`, "unrelated.dmg"],
        destination,
        pubkey,
      });
      assert.deepEqual(
        readdirSync(destination).sort(),
        [name, `${name}.sig`, "updater-public-key.txt"].sort(),
      );
      assert.equal(
        readFileSync(join(destination, name), "utf8"),
        "test updater bytes",
      );
      assert.equal(
        readFileSync(join(destination, `${name}.sig`), "utf8"),
        signature,
      );
      assert.equal(
        readFileSync(
          join(destination, "updater-public-key.txt"),
          "utf8",
        ).trim(),
        pubkey,
      );
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dry-run artifacts reject missing signatures, keys, and empty packages", () => {
  const directory = mkdtempSync(join(tmpdir(), "vrclibman-updater-stage-"));
  try {
    const artifact = join(directory, names[0]);
    writeFileSync(artifact, "");
    writeFileSync(`${artifact}.sig`, signature);
    const input = {
      target: "windows-x64",
      paths: [artifact, `${artifact}.sig`],
      destination: join(directory, "out"),
      pubkey,
    };
    assert.throws(
      () => stageUpdaterArtifacts({ ...input, paths: [artifact] }),
      /署名/,
    );
    assert.throws(() => stageUpdaterArtifacts({ ...input, paths: [] }), /特定/);
    assert.throws(
      () => stageUpdaterArtifacts({ ...input, pubkey: "" }),
      /公開鍵/,
    );
    assert.throws(() => stageUpdaterArtifacts(input), /空/);
    assert.throws(
      () => stageUpdaterArtifacts({ ...input, target: "unsupported" }),
      /対象/,
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("release builds require a signing key and embed only the public key", () => {
  assert.throws(() => updaterConfig({}), /登録/);
  assert.throws(
    () => updaterConfig({ TAURI_UPDATER_PUBLIC_KEY: pubkey }),
    /登録/,
  );
  assert.throws(
    () =>
      updaterConfig({
        TAURI_SIGNING_PRIVATE_KEY: "secret",
        TAURI_UPDATER_PUBLIC_KEY: "bad key",
      }),
    /公開鍵/,
  );
  const config = updaterConfig({
    TAURI_SIGNING_PRIVATE_KEY: "never-embed-this-secret",
    TAURI_UPDATER_PUBLIC_KEY: pubkey,
  });
  assert.equal(config.plugins.updater.pubkey, pubkey);
  assert.equal(config.bundle.createUpdaterArtifacts, true);
  assert.ok(!JSON.stringify(config).includes("never-embed-this-secret"));
});

test("complete manifest uses public asset URLs and both exact target keys", () => {
  const manifest = createUpdaterManifest(input);
  assert.deepEqual(Object.keys(manifest.platforms), [
    "windows-x86_64",
    "darwin-aarch64",
  ]);
  assert.equal(manifest.version, "99.0.0");
  assert.equal(manifest.notes, "変更点\nテスト");
  assert.equal(manifest.pub_date, "2026-10-25T00:00:00.000Z");
  assert.equal(
    manifest.platforms["windows-x86_64"].url,
    assets[0].browser_download_url,
  );
  assert.equal(
    manifest.platforms["darwin-aarch64"].signature,
    signature.trim(),
  );
});

test("draft assets produce their final published tag URLs", () => {
  const draftAssets = assets.map((asset) => ({
    ...asset,
    browser_download_url: asset.browser_download_url.replace(
      "/download/v99.0.0/",
      "/download/untagged-5efe83da0d55e6f01fb3/",
    ),
  }));
  const manifest = createUpdaterManifest({ ...input, assets: draftAssets });
  assert.equal(
    manifest.platforms["windows-x86_64"].url,
    assets[0].browser_download_url,
  );
  assert.equal(
    manifest.platforms["darwin-aarch64"].url,
    assets[2].browser_download_url,
  );
  assert.ok(!JSON.stringify(manifest).includes("untagged-"));
  for (const invalid of [
    "/download/untagged-not-an-id/",
    "/download/untagged-1234/../",
    "/download/v98.0.0/",
  ]) {
    assert.throws(
      () =>
        createUpdaterManifest({
          ...input,
          assets: draftAssets.map((asset) => ({
            ...asset,
            browser_download_url: asset.browser_download_url.replace(
              "/download/untagged-5efe83da0d55e6f01fb3/",
              invalid,
            ),
          })),
        }),
      /URL/,
    );
  }
});

test("partial or mixed releases never produce a manifest", () => {
  for (const asset of assets) {
    assert.throws(
      () =>
        createUpdaterManifest({
          ...input,
          assets: assets.filter((item) => item !== asset),
        }),
      /ありません/,
    );
  }
  assert.throws(
    () => createUpdaterManifest({ ...input, version: "99.0.1" }),
    /ありません/,
  );
  assert.throws(
    () =>
      createUpdaterManifest({
        ...input,
        assets: assets.map((asset) => ({ ...asset, size: 0 })),
      }),
    /ありません/,
  );
  assert.throws(
    () => createUpdaterManifest({ ...input, signature: () => "" }),
    /署名/,
  );
  assert.throws(
    () =>
      createUpdaterManifest({
        ...input,
        assets: assets.map((asset) => ({
          ...asset,
          browser_download_url: "https://example.invalid/other.exe",
        })),
      }),
    /URL/,
  );
});

// Release jobs hold the updater signing key or release write access. Every action, including
// actions maintained by GitHub, must use immutable code and checkout must not retain a token.
test("release workflows pin every action and drop checkout credentials", () => {
  for (const name of ["release.yml", "finalize-updater.yml", "chrome-web-store.yml", "msstore-status.yml"]) {
    const workflow = readFileSync(
      new URL(`../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
    const used = [...workflow.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)].map(
      (match) => match[1],
    );
    assert.ok(used.length > 0, name);
    for (const ref of used) {
      assert.match(ref, /^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/, `${name}: ${ref}`);
    }
    const checkoutUses = [
      ...workflow.matchAll(/^(\s*)-\s*uses:\s*(actions\/checkout@\S+)/gm),
    ];
    assert.equal(
      checkoutUses.length,
      used.filter((ref) => ref.startsWith("actions/checkout@")).length,
      name,
    );
    for (const match of checkoutUses) {
      const stepTail = workflow.slice(match.index + match[0].length);
      const nextStep = stepTail.search(new RegExp(`^${match[1]}-\\s`, "m"));
      const step = stepTail.slice(0, nextStep === -1 ? stepTail.length : nextStep);
      assert.match(
        step,
        new RegExp(
          `^${match[1]}  with:\\s*$[\\s\\S]*^${match[1]}    persist-credentials:\\s*false\\s*$`,
          "m",
        ),
        `${name}: ${match[2]}`,
      );
    }
    // A pinned rust-toolchain commit is on master, which has no default toolchain.
    for (const step of workflow.matchAll(
      /uses:\s*dtolnay\/rust-toolchain@\S+[^\n]*\n((?:\s+\S[^\n]*\n)*?)\n/g,
    )) {
      assert.match(step[1], /^\s+toolchain: stable$/m, name);
    }
  }
});

test("only opted-in release tags can submit MSIX and status checks never submit", () => {
  const readWorkflow = (name) => readFileSync(
    new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8",
  ).replaceAll("\r\n", "\n");
  const release = readWorkflow("release");
  const build = release.split("\n  msstore:\n")[1].split("\n  msstore-submit:\n")[0];
  assert.match(build, /scripts\.msstore_submit check/);
  assert.doesNotMatch(build, /secrets\.|msstore_submit submit/);
  const submit = release.split("\n  msstore-submit:\n")[1].split(/\n  [\w-]+:\n/)[0];
  assert.match(submit, /needs: \[verify, msstore, updater-manifest\]/);
  assert.match(submit, /github\.event_name == 'push' && startsWith\(github\.ref, 'refs\/tags\/v'\)/);
  assert.match(submit, /vars\.MSSTORE_AUTO_SUBMIT == 'true'/);
  assert.match(submit, /environment: microsoft-store/);
  assert.match(submit, /needs\.msstore\.outputs\.msix_sha256/);
  assert.match(submit, /scripts\.msstore_submit submit/);
  assert.equal(release.match(/scripts\.msstore_submit submit/g)?.length, 1);
  const status = readWorkflow("msstore-status");
  assert.match(status, /github\.ref == 'refs\/heads\/main'/);
  assert.match(status, /scripts\.msstore_submit status/);
  assert.doesNotMatch(status, /msstore_submit submit/);
});

test("manual release dry-runs gate signing jobs to main", () => {
  const workflow = readFileSync(
    new URL("../.github/workflows/release.yml", import.meta.url),
    "utf8",
  ).replaceAll("\r\n", "\n");
  for (const name of ["verify", "build"]) {
    const header = `\n  ${name}:\n`;
    const start = workflow.indexOf(header);
    assert.notEqual(start, -1, name);
    const rest = workflow.slice(start + header.length);
    const next = rest.search(/\n  [A-Za-z][\w-]*:\n/);
    const job = rest.slice(0, next === -1 ? undefined : next);
    const environment = job.indexOf("\n    environment: release-signing");
    assert.notEqual(environment, -1, `${name}: release-signing`);
    const condition = job
      .slice(0, environment)
      .match(/^    if:[^\n]*(?:\n      .*\n?)*/m)?.[0];
    assert.ok(condition, `${name}: job-level condition`);
    assert.match(
      condition,
      /github\.event_name != 'workflow_dispatch' \|\| github\.ref == 'refs\/heads\/main'/,
      `${name}: trusted manual ref guard must precede secret access`,
    );
  }
});
