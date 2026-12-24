import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { previewConfig } from "../scripts/build-libmanor-preview.mjs";
import { createReleaseNotes } from "../scripts/create-release-notes.mjs";
import { stageUnity } from "../scripts/stage-unity.mjs";

const read = path => readFileSync(path, "utf8");
const stable = JSON.parse(read("src-tauri/tauri.conf.json"));
const source = "src-tauri/unity-package/app.vrclibman.unity";

test("Unity menu labels follow the desktop channel without renaming stored project data", t => {
  const work = mkdtempSync(join(tmpdir(), "unity-branding-"));
  t.after(() => rmSync(work, { recursive: true, force: true }));
  const original = read(join(source, "Editor/Bridge.cs"));
  assert.match(original, /const string ProductName = "VRCLibMan";/);
  for (const [channel, config] of [["libmanor", stable], ["preview", previewConfig()]]) {
    const staged = stageUnity(channel, work);
    assert.equal(read(join(staged, "LICENSE")), read("LICENSE"));
    const manifest = JSON.parse(read(join(staged, "package.json")));
    assert.equal(manifest.name, "app.vrclibman.unity");
    assert.equal(manifest.displayName, "LibManor");
    assert.equal(manifest.author.url, "https://github.com/KeisXR/LibManor");
    assert.doesNotMatch(JSON.stringify(manifest), /VRCLibMan/);
    assert.equal(config.bundle.resources["unity-package/"], undefined);
    assert.equal(config.bundle.resources["../dist-artifacts/" + channel + "-unity/"], "unity-package/");
    const commands = channel === "libmanor"
      ? [JSON.parse(read("package.json")).scripts["stage:libmanor"]]
      : [config.build.beforeBuildCommand, config.build.beforeDevCommand];
    for (const cmd of commands) assert.ok(cmd.includes("node scripts/stage-unity.mjs " + channel));
    for (const file of readdirSync(source, { recursive: true })) {
      if (file === "package.json" || file === "Editor") continue;
      const expected = read(join(source, file));
      assert.equal(read(join(staged, file)), file.endsWith("Bridge.cs")
        ? expected.replace('ProductName = "VRCLibMan"', 'ProductName = "LibManor"')
        : expected, file);
    }
    assert.ok(read(join(staged, "Editor/LibraryWindow.cs")).includes('MenuItem("Tools/" + Bridge.ProductName)'));
    assert.ok(read(join(staged, "Editor/AvatarSetTransfer.cs")).includes('"GameObject/" + Bridge.ProductName'));
  }
  assert.equal(read(join(source, "Editor/Bridge.cs")), original);
  assert.throws(() => stageUnity("legacy", work));
});

test("VPM instructions and versioned documentation links follow each release channel", () => {
  const template = read(".github/release-notes.md");
  for (const productName of ["VRCLibMan", "LibManor"]) {
    const body = createReleaseNotes({
      appVersion: "9.9.9", extensionVersion: "9.9.9", template, changes: "test", productName,
    });
    const repo = "https://github.com/KeisXR/" + productName;
    assert.ok(body.includes(repo + "/releases/latest/download/vpm.json"));
    assert.ok(body.includes(repo + "/blob/v9.9.9/docs/linux.md"));
    assert.ok(body.includes("「" + productName + "」"));
  }
});
