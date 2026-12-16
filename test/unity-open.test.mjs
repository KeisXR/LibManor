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
    const incomplete = { ...list(["A.unitypackage"]), truncated: true };
    const duplicate = list(["A.unitypackage", "A.unitypackage"]);
    for (const invalid of [incomplete, duplicate]) {
      assert.deepEqual(unity.unityOpenPlan(invalid, true), { kind: "none" });
      assert.deepEqual(unity.unityOpenPlan(invalid, false), { kind: "none" });
      assert.equal(unity.onlyEntry(invalid, "pack/A.unitypackage"), null);
    }
    const prefix = "衣装".repeat(250);
    const longNames = list([prefix + "A.unitypackage", prefix + "B.unitypackage"]);
    const full = longNames.packages[1].entry;
    assert.deepEqual(unity.unityOpenPlan(unity.onlyEntry(longNames, full), true), { kind: "direct", entries: [full] });
    assert.equal(unity.displayEntry("🧵".repeat(500)), "🧵".repeat(400) + "…");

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
    const combined = files.previewPrepareUnityPackages(textures, names, "1000002", "req-1");
    assert.ok(combined.operationId);
    assert.equal(combined.packages.length, 1);
    assert.equal(combined.packages[0].size, 4 * 1024 * 1024);
    assert.equal(combined.packages[0].action, "proceed");
    assert.equal("path" in combined.packages[0], false);
    const prepared = files.previewPrepareUnityPackages(zip, [zip.packages[1].entry], "1000001", "req-2");
    assert.equal(prepared.packages.length, 1);
    assert.equal(prepared.packages[0].action, "review");
    assert.equal(prepared.packages[0].findings.length, 1);
    assert.equal("path" in prepared.packages[0], false);
    assert.throws(() => files.previewUnityPackages("D:\\Else\\a.zip", "C:\\Assets", "", () => null), /ライブラリ/);
    assert.throws(() => files.previewUnityPackages("C:\\Assets\\a.txt", "C:\\Assets", "", () => null), /ZIP・7z・RAR/);
    const single = files.previewUnityPackages("C:\\Assets\\1000002\\Sample_Hair.unitypackage", "C:\\Assets", "", () => 5);
    assert.equal(single.kind, "package");
    const singlePrepared = files.previewPrepareUnityPackages(single, [], null, "req-3");
    assert.equal(singlePrepared.packages.length, 1);
    assert.equal(singlePrepared.packages[0].name, "Sample_Hair.unitypackage");
    assert.equal(singlePrepared.packages[0].action, "proceed");
    assert.equal("path" in singlePrepared.packages[0], false);
  } finally {
    await server.close();
  }
});

test("Unityで開く: Phase 2 inspection helpers stay fail-safe", async () => {
  const server = await createServer({ server: { middlewareMode: true, hmr: false }, appType: "custom" });
  try {
    const unity = await server.ssrLoadModule("/src/unityOpen.ts");
    assert.equal(unity.isUnityPackageName("Dress.unitypackage"), true);
    assert.equal(unity.isUnityPackageName("Dress.UNITYPACKAGE"), true);
    assert.equal(unity.isUnityPackageName("Dress.zip"), false);
    assert.equal(unity.isOutsideLibraryError("ライブラリ（またはリモートライブラリ）の中のファイルだけを Unity で開けます"), true);
    assert.equal(unity.isOutsideLibraryError("ファイルが見つかりません"), false);
    assert.match(unity.createUnityRequestId(), /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
    assert.equal(unity.sanitizeDisplayText("Assets/\u0007Bad\nName\u202E.cs"), "Assets/Bad Name.cs");
    assert.equal(unity.sanitizeDisplayText("a\u061C\u200E\u200F\u2028\u2029\uFEFFb"), "ab");

    // 欠落・空・不正な応答は null（中止）。
    assert.equal(unity.normalizePreparedPackages(null), null);
    assert.equal(unity.normalizePreparedPackages({ operationId: "", packages: [] }), null);
    assert.equal(unity.normalizePreparedPackages({ operationId: "op-1", packages: [] }), null);

    // 未知の action と不正な findings は stop に倒し、proceed でも review:true 所見があれば review へ引き上げる。
    const normalized = unity.normalizePreparedPackages({
      operationId: "op-1",
      packages: [
        { name: "Clean.unitypackage", size: 100, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        {
          name: "Upgraded.unitypackage",
          size: 200,
          action: "proceed", level: "info", coverage: "complete", avScan: "disabled",
          reason: "",
          findings: [{ kind: "dll", label: "DLL", count: 1, paths: ["Assets/A.dll"], review: true }],
        },
        { name: "Unknown.unitypackage", size: 300, action: "mystery", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] },
        { name: "BadFindings.unitypackage", size: 400, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: "bad" },
      ],
    });
    assert.ok(normalized);
    assert.equal(normalized.packages[0].action, "proceed");
    assert.equal(normalized.packages[1].action, "review");
    assert.equal(normalized.packages[2].action, "stop");
    assert.equal(normalized.packages[3].action, "stop");
    assert.equal(unity.canAutoLaunchPrepared(normalized), false);
    assert.deepEqual([...unity.initialInspectSelection(normalized.packages)], [0, 1]);
    assert.deepEqual(unity.selectedInspectIndices(normalized.packages, new Set([3, 1, 2, 0])), [0, 1]);
    assert.equal(unity.selectionNeedsConfirmation(normalized.packages, [0, 1]), true);
    assert.equal(unity.selectionNeedsConfirmation(normalized.packages, [0]), false);

    const editor = {
      ...normalized.packages[0], action: "review", level: "notice",
      findings: [{ kind: "editor_script", label: "Editor", count: 1, paths: [], review: true }],
    };
    const withSkip = (skipReview, patch = {}) => unity.normalizePreparedPackages({
      operationId: "op-skip", skipReview, packages: [normalized.packages[0], { ...editor, ...patch }],
    });
    assert.equal(unity.canAutoLaunchPrepared(withSkip(true)), true);
    assert.equal(unity.canAutoLaunchPrepared(withSkip(undefined)), false);
    assert.equal(withSkip("true"), null);
    for (const patch of [{ action: "stop" }, { level: "high" }, { coverage: "partial" },
      { avScan: "unavailable" }, { avScan: "review" }, { findings: [] }]) {
      assert.equal(unity.canAutoLaunchPrepared(withSkip(true, patch)), false);
    }
    // 省略指定がなければ proceed のみ自動起動可。
    const cleanOnly = unity.normalizePreparedPackages({
      operationId: "op-2",
      packages: [{ name: "Dress.unitypackage", size: 100, action: "proceed", level: "info", coverage: "complete", avScan: "disabled", reason: "", findings: [] }],
    });
    assert.equal(unity.canAutoLaunchPrepared(cleanOnly), true);

    // 3 軸・追加検査の未知値と、検出・ポリシーブロックを進行可能にする矛盾は拒否。
    const normalize = (patch) => unity.normalizePreparedPackages({
      operationId: "op-axis", packages: [{ ...cleanOnly.packages[0], ...patch }],
    });
    for (const patch of [
      { level: undefined }, { level: "critical" }, { coverage: "unknown" }, { avScan: "toString" },
      { avScan: "detected" }, { avScan: "blocked", action: "review" }, { size: -1 }, { reason: null },
    ]) assert.equal(normalize(patch), null);
    for (const avScan of ["clean", "notDetected", "unsupported", "noTargets"]) {
      assert.equal(unity.canAutoLaunchPrepared(normalize({ avScan })), true);
      assert.equal(normalize({ avScan, action: "review" }).packages[0].action, "review");
    }
    for (const patch of [
      { level: "high" }, { coverage: "partial" }, { avScan: "partial" },
      { avScan: "unavailable" }, { avScan: "review" },
    ]) {
      const result = normalize(patch);
      assert.equal(result.packages[0].action, "review");
      assert.equal(unity.canAutoLaunchPrepared(result), false);
    }
    assert.equal(unity.initialInspectSelection(normalize({ level: "high" }).packages).size, 0);
    for (const avScan of ["blocked", "detected"]) {
      assert.equal(normalize({ action: "stop", avScan, level: "high" }).packages[0].action, "stop");
    }
    for (const findings of [null, [{ kind: "", label: "例", count: 1, paths: [], review: false }]]) {
      assert.equal(normalize({ findings }).packages[0].action, "stop");
    }

    // launch 結果の検証。
    assert.deepEqual(unity.validateLaunchResult({ launched: 1, waiting: true }, 2), { launched: 1, waiting: true });
    assert.deepEqual(unity.validateLaunchResult({ launched: 0, waiting: true }, 2), { launched: 0, waiting: true });
    assert.equal(unity.validateLaunchResult({ launched: 1, waiting: false }, 2), null);
    assert.equal(unity.validateLaunchResult({ launched: 2, waiting: true }, 2), null);
    assert.equal(unity.validateLaunchResult({ launched: 0, waiting: false }, 2), null);
    assert.equal(unity.validateLaunchResult({ launched: 3, waiting: false }, 2), null);
    assert.equal(unity.validateLaunchResult(null, 1), null);
  } finally {
    await server.close();
  }
});

test("Unityで開く: launching never goes through a shell or -importPackage", () => {
  const rust = readFileSync(new URL("../src-tauri/src/unity_import.rs", import.meta.url), "utf8");
  // 個別のテスト用ヘルパーの後にある起動処理も含める。
  const code = rust.split(/#\[cfg\(test\)\]\s*mod tests\s*\{/)[0];
  assert.match(code, /"-openfile"/);
  assert.doesNotMatch(code, /"-importPackage"/);
  assert.doesNotMatch(code, /Command::new\("(cmd|sh|bash|powershell)/);
  assert.doesNotMatch(code, /log::|println!|eprintln!/);
  const tab = readFileSync(new URL("../src/fileBrowser.ts", import.meta.url), "utf8");
  assert.match(tab, /UNITY_OPEN_AVAILABLE = true/);
});
