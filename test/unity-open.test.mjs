import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createServer } from "vite";

// Dummy data only. No real product names, folders or thumbnails.
const list = (names) => ({
  path: "C:\\Lib\\1234567\\pack.zip",
  kind: "zip",
  truncated: false,
  packages: names.map((name) => ({ entry: `pack/${name}`, name, size: 10 })),
});

test("Unityで開く: plan, selection and paths", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const unity = await server.ssrLoadModule("/src/unityOpen.ts");
    assert.equal(unity.isUnityOpenableName("a.unitypackage"), true);
    for (const ext of ["ZIP", "7Z", "RaR", "OBJ", "exr", "HDR", "MP4"]) {
      assert.equal(unity.isUnityOpenableName("A." + ext), true);
      assert.equal(unity.isUnityOpenableName("A." + ext + ".exe"), false);
    }
    assert.equal(unity.isUnityOpenableName("a.txt"), false);

    assert.equal(unity.unityEditorReady(null), false);
    assert.equal(unity.unityEditorReady({ selectedPath: "", selectedMissing: false }), false);
    assert.equal(unity.unityEditorReady({ selectedPath: "C:\\U\\Unity.exe", selectedMissing: true }), false);
    assert.equal(unity.unityEditorReady({ selectedPath: "C:\\U\\Unity.exe", selectedMissing: false }), true);

    assert.deepEqual(unity.unityOpenPlan(list([]), true), { kind: "none" });
    assert.deepEqual(unity.unityOpenPlan(list(["A.unitypackage"]), true), { kind: "direct", entries: ["pack/A.unitypackage"] });
    assert.deepEqual(unity.unityOpenPlan(list(["A.unitypackage"]), false), { kind: "setup", entries: ["pack/A.unitypackage"] });
    assert.deepEqual(unity.unityOpenPlan(list(["A.unitypackage", "B.unitypackage"]), true), { kind: "choose" });

    // mp3・png などは Unity パッケージに包む。既定の Unity の有無にかかわらず、入る場所を見せてから渡す。
    assert.equal(unity.isUnityOpenableName("雨.mp3"), true);
    assert.equal(unity.isUnityLooseName("Body.FBX"), true);
    assert.equal(unity.isUnityLooseName(".mp3"), false);
    assert.equal(unity.isUnityLooseName("track.flac"), false);
    assert.equal(unity.isUnityLooseName("a.unitypackage"), false);
    const loose = { path: "C:/Lib/1234567/雨.mp3", kind: "loose", truncated: false, packages: [{ entry: "", name: "雨.mp3", size: 10 }] };
    assert.deepEqual(unity.unityOpenPlan(loose, true), { kind: "loose", entries: [""] });
    assert.deepEqual(unity.unityOpenPlan(loose, false), { kind: "loose", entries: [""] });
    assert.equal(unity.destinationFolder("Assets/VRCLibMan/環境音/雨.mp3"), "Assets/VRCLibMan/環境音/");

    const many = list(["A.unitypackage", "B.unitypackage", "C.unitypackage"]);
    assert.deepEqual(unity.selectedEntries(many, new Set(["pack/C.unitypackage", "pack/A.unitypackage"])), [
      "pack/A.unitypackage",
      "pack/C.unitypackage",
    ]);
    assert.deepEqual(unity.onlyEntry(many, "pack/B.unitypackage").packages.map((item) => item.name), ["B.unitypackage"]);
    assert.equal(unity.onlyEntry(many, "pack/Z.unitypackage"), null);

    assert.equal(unity.isInsideRoot("C:\\Lib\\1\\a.zip", "c:/lib"), true);
    assert.equal(unity.isInsideRoot("C:\\Library\\a.zip", "C:\\Lib"), false);
    assert.equal(unity.isInsideRoot("C:\\Lib", "C:\\Lib"), false);
    assert.equal(unity.isInsideRoot("\\\\nas\\share\\a.zip", "\\\\nas\\share"), true);
    assert.equal(unity.isInsideRoot("C:\\nas\\share\\a.zip", "\\\\nas\\share"), false);
    assert.equal(unity.isInsideRoot("C:\\Lib\\a.zip", ""), false);

    assert.equal(unity.boothIdFromPath("C:\\Lib\\1234567\\sub\\a.zip"), "1234567");
    assert.equal(unity.boothIdFromPath("C:\\Lib\\Shop\\a.zip"), null);
    assert.equal(unity.boothIdFromPath("C:\\Lib\\Shop\\123\\a.zip"), null);
    assert.match(unity.launchedMessage(2, "unity"), /Unity に 2 件/);
    assert.match(unity.launchedMessage(1, "system"), /関連付けで 1 件/);

    // Unity が 2 つ以上開いているときだけ、渡す先を選ばせる。
    assert.equal(unity.needsUnityTarget([]), false);
    assert.equal(unity.needsUnityTarget([{}]), false);
    assert.equal(unity.needsUnityTarget([{}, {}]), true);
    assert.equal(unity.unityInstanceDetail({ scene: "Main", version: "2022.3.22f1" }), "Main ・ Unity 2022.3.22f1");
    assert.equal(unity.unityInstanceDetail({ scene: "", version: "" }), "");
  } finally {
    await server.close();
  }
});

test("Unityで開く: preview mode lists and fakes extraction without leaving the library", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const files = await server.ssrLoadModule("/src/preview/files.ts");
    const zip = files.previewUnityPackages("C:\\Assets\\1000001\\Sample_Outfit_v1.2.zip", "C:\\Assets", "\\\\nas\\vrclibman", () => null);
    assert.equal(zip.kind, "zip");
    assert.equal(zip.packages.length, 2);
    for (const [archive, expected] of [["照明.7z", ["空/夜.hdr", "空/昼.exr"]], ["家具.rar", ["椅子.obj", "映像.mp4"]]]) {
      const list = files.previewUnityPackages("C:\\Assets\\Free\\" + archive, "C:\\Assets", "", () => null);
      assert.equal(list.kind, "looseZip");
      assert.deepEqual(list.packages.map((item) => item.entry), expected);
      assert.equal(list.destination, "Assets/VRCLibMan/その他/" + archive.split(".")[0] + "/");
    }
    const textures = files.previewUnityPackages("C:\\Assets\\1000002\\Sample_Hair_Textures.zip", "C:\\Assets", "", () => null, "1000002");
    const unity = await server.ssrLoadModule("/src/unityOpen.ts");
    const browser = await server.ssrLoadModule("/src/fileBrowser.ts");
    assert.equal(textures.kind, "looseZip");
    assert.match(textures.destination, /\/Sample_Hair_Textures\/$/);
    const names = browser.zipUnityPackages(files.previewListZip(textures.path).entries).map((entry) => entry.path);
    assert.deepEqual(names, ["hair_a.png", "hair_b.png"]);
    assert.deepEqual(unity.unityOpenPlan(textures, true), { kind: "choose" });
    assert.deepEqual(unity.unityOpenPlan(unity.onlyEntry(textures, names[1]), true), { kind: "choose" });
    const combined = files.previewPrepareUnityPackages(textures, names, "1000002");
    assert.equal(combined.length, 1);
    assert.equal(combined[0].size, 4 * 1024 * 1024);
    assert.match(combined[0].path, /\.unitypackage$/);
    const prepared = files.previewPrepareUnityPackages(zip, [zip.packages[1].entry], "1000001");
    assert.equal(prepared.length, 1);
    assert.match(prepared[0].path, /unity-import\\1000001\\/);
    assert.throws(() => files.previewUnityPackages("D:\\Else\\a.zip", "C:\\Assets", "", () => null), /ライブラリ/);
    assert.throws(() => files.previewUnityPackages("C:\\Assets\\a.txt", "C:\\Assets", "", () => null), /ZIP・7z・RAR/);
    const single = files.previewUnityPackages("C:\\Assets\\1000002\\Sample_Hair.unitypackage", "C:\\Assets", "", () => 5);
    assert.equal(single.kind, "package");
    assert.deepEqual(files.previewPrepareUnityPackages(single, [], null).map((item) => item.path), [single.path]);
  } finally {
    await server.close();
  }
});

test("Unityで開く: launching never goes through a shell or -importPackage", () => {
  const rust = readFileSync(new URL("../src-tauri/src/unity_import.rs", import.meta.url), "utf8");
  const code = rust.split("#[cfg(test)]")[0];
  assert.match(code, /"-openfile"/);
  assert.doesNotMatch(code, /"-importPackage"/);
  assert.doesNotMatch(code, /Command::new\("(cmd|sh|bash|powershell)/);
  assert.doesNotMatch(code, /log::|println!|eprintln!/);
  const tab = readFileSync(new URL("../src/fileBrowser.ts", import.meta.url), "utf8");
  assert.match(tab, /UNITY_OPEN_AVAILABLE = true/);
});
