// 使い捨て Unity プロジェクトでのみ実行する AvatarPortrait 自動検証。
// 実トークン・既存プロジェクト・外部通信・本番サーバーには一切触れない。
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;
using Object = UnityEngine.Object;

namespace VRCLibMan.Editor
{
    public static class AvatarPortraitTests
    {
        const string FixtureDir = "Assets/PortraitTest";
        const string ScenePath = FixtureDir + "/TestAvatars.unity";

        static int passed;

        static void Check(bool condition, string message)
        {
            if (!condition) throw new Exception("AvatarPortrait test failed: " + message);
            passed++;
        }

        public static void Run()
        {
            passed = 0;
            try
            {
                if (!Application.isBatchMode || Bridge.HasToken() ||
                    Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER") != "app.vrclibman.bridge.test")
                {
                    throw new InvalidOperationException("Disposable test project without real token required.");
                }

                TestObjectIdFormatting();
                TestFramingMath();
                TestChunkingParsingAndBackoff();
                TestSceneDiscoveryCaptureAndSync();

                Debug.Log($"VRCLibMan avatar portrait checks passed ({passed} checks, graphics={AvatarPortraitCapture.HasGraphicsDevice()})");
                EditorApplication.Exit(0);
            }
            catch (Exception ex)
            {
                Debug.LogException(ex);
                EditorApplication.Exit(1);
            }
        }

        /// テスト専用: 実トークンを使わずモック通信と撮影関数で一連の同期契約（問い合わせ→再検証→撮影→送信）を実行する。
        static bool RunSyncOnceForTest(
            string project,
            Func<string, string, string> post,
            Func<GameObject, byte[]> capturePng,
            out int uploadedCount)
        {
            uploadedCount = 0;
            if (string.IsNullOrEmpty(project) || post == null || capturePng == null) return false;
            var candidates = AvatarPortraitSync.CollectOpenSceneAvatars();
            if (candidates.Count == 0) return true;

            var chunks = AvatarPortraitSync.BuildListChunks(project, candidates);
            var toCapture = new List<AvatarPortraitSync.AvatarCandidate>();
            for (var i = 0; i < chunks.Count; i++)
            {
                string body;
                try { body = post(AvatarPortraitSync.ListRoute, chunks[i].Json); }
                catch (Exception) { return false; }

                var indices = AvatarPortraitSync.ParseCaptureIndices(body, chunks[i].Items.Count);
                if (indices == null) return false;
                for (var k = 0; k < indices.Count; k++)
                    toCapture.Add(chunks[i].Items[indices[k]]);
            }

            for (var i = 0; i < toCapture.Count; i++)
            {
                var item = toCapture[i];
                if (!AvatarPortraitSync.ReverifyCandidate(item)) continue;
                var png = capturePng(item.GameObject);
                if (png == null || png.Length == 0 || png.Length > AvatarPortraitCapture.HardMaxPngBytes)
                    continue;
                string reply;
                try { reply = post(AvatarPortraitSync.UploadRoute, AvatarPortraitSync.BuildUploadJson(project, item, png)); }
                catch (Exception) { return false; }
                if (!AvatarPortraitSync.ParseUploadOk(reply)) return false;
                uploadedCount++;
            }
            return true;
        }

        static void TestObjectIdFormatting()
        {
            // Plain scene object (targetPrefabId == 0): signed long decimal
            Check(AvatarPortraitSync.FormatObjectId(2, 123456UL, 0UL) == "123456", "plain positive objectId");
            Check(AvatarPortraitSync.FormatObjectId(2, unchecked((ulong)-42L), 0UL) == "-42", "plain negative signed long objectId");
            Check(AvatarPortraitSync.FormatObjectId(2, 0x8000000000000000UL, 0UL) == long.MinValue.ToString(), "plain long.MinValue objectId");
            Check(AvatarPortraitSync.FormatObjectId(2, 0UL, 0UL) == null, "zero plain objectId excluded");

            // PrefabInstance (targetPrefabId != 0): (targetObjectId ^ targetPrefabId) & long.MaxValue
            Check(AvatarPortraitSync.FormatObjectId(2, 100UL, 25UL) == ((100L ^ 25L) & long.MaxValue).ToString(), "prefab XOR objectId");
            Check(AvatarPortraitSync.FormatObjectId(2, 0x8000000000000005UL, 0x0000000000000003UL) == "6", "prefab XOR masks sign bit");
            Check(AvatarPortraitSync.FormatObjectId(2, 777UL, 777UL) == null, "zero XOR prefab objectId excluded");
            Check(AvatarPortraitSync.FormatObjectId(2, 0UL, 0x8000000000000000UL) == null, "sign-only XOR zero excluded");

            // Non-scene identifierType excluded
            Check(AvatarPortraitSync.FormatObjectId(0, 100UL, 0UL) == null, "null identifierType excluded");
            Check(AvatarPortraitSync.FormatObjectId(1, 100UL, 0UL) == null, "imported asset identifierType excluded");
            Check(AvatarPortraitSync.FormatObjectId(3, 100UL, 0UL) == null, "source asset identifierType excluded");
        }

        static void TestFramingMath()
        {
            var bounds = new Bounds(new Vector3(0, 0.8f, 0), new Vector3(0.5f, 1.6f, 0.5f));
            var leftEye = new Vector3(-0.04f, 1.45f, 0.08f);
            var rightEye = new Vector3(0.04f, 1.45f, 0.08f);
            var head = new Vector3(0f, 1.40f, 0f);
            var hips = new Vector3(0f, 0.85f, 0f);
            // Facing +Z: right arm at +X, left arm at -X -> Cross(right - left, up) = +Z
            var leftArm = new Vector3(-0.20f, 1.25f, 0f);
            var rightArm = new Vector3(0.20f, 1.25f, 0f);

            var f = AvatarPortraitCapture.ComputeFraming(leftEye, rightEye, head, hips, leftArm, rightArm, Vector3.back, bounds);
            Check(Mathf.Abs(f.Unit - 0.55f) < 1e-4f, "unit equals head-hips distance");
            Check(Vector3.Dot(f.Forward, Vector3.forward) > 0.999f, "forward Cross(right-left, up) faces +Z");
            var expectedEye = new Vector3(0f, 1.45f, 0.08f);
            var expectedTarget = expectedEye - Vector3.up * (0.176f * 0.55f);
            Check(Vector3.Distance(f.TargetPosition, expectedTarget) < 1e-4f, "target = eye midpoint - 0.176 * unit * up");
            var expectedDist = (1.74f * 0.55f) / (2f * Mathf.Tan(8f * Mathf.Deg2Rad));
            Check(Mathf.Abs(f.Distance - expectedDist) < 1e-3f, "distance fits 1.74 * unit at 16 deg vertical FOV");

            var toCam = (f.CameraPosition - f.TargetPosition).normalized;
            var pitchDeg = Mathf.Asin(Mathf.Clamp(toCam.y, -1f, 1f)) * Mathf.Rad2Deg;
            Check(Mathf.Abs(pitchDeg - 3f) < 0.05f, "camera elevated by 3 degrees");
            var flatCam = new Vector3(toCam.x, 0f, toCam.z).normalized;
            var yawDeg = Vector3.Angle(f.Forward, flatCam);
            Check(Mathf.Abs(yawDeg - 10f) < 0.05f, "camera yawed by 10 degrees");

            // Facing -Z (rotated 180°): right arm at -X, left arm at +X -> forward = -Z
            var fBack = AvatarPortraitCapture.ComputeFraming(null, null, head, hips, new Vector3(0.2f, 1.25f, 0f), new Vector3(-0.2f, 1.25f, 0f), Vector3.forward, bounds);
            Check(Vector3.Dot(fBack.Forward, Vector3.back) > 0.999f, "forward faces -Z when arms flipped");
            Check(Vector3.Distance(fBack.TargetPosition, head - Vector3.up * (0.176f * 0.55f)) < 1e-4f, "falls back to head when eyes missing");

            // Facing +X: right arm at -Z, left arm at +Z -> Cross((0,0,-1), (0,1,0)) = +X
            var fEast = AvatarPortraitCapture.ComputeFraming(null, null, head, hips, new Vector3(0f, 1.25f, 0.2f), new Vector3(0f, 1.25f, -0.2f), Vector3.forward, bounds);
            Check(Vector3.Dot(fEast.Forward, Vector3.right) > 0.999f, "forward faces +X");
        }

        static void TestChunkingParsingAndBackoff()
        {
            // 300 avatars -> 128 + 128 + 44
            var many = new List<AvatarPortraitSync.AvatarCandidate>();
            var rev = "0123456789abcdef0123456789abcdef";
            for (var i = 0; i < 300; i++)
            {
                many.Add(new AvatarPortraitSync.AvatarCandidate
                {
                    Source = "Assets/Scenes/Main.unity",
                    ObjectId = (i + 1).ToString(),
                    Revision = rev,
                });
            }
            var chunks = AvatarPortraitSync.BuildListChunks("C:/TestProject", many);
            Check(chunks.Count == 3, "300 avatars split into 3 chunks");
            Check(chunks[0].Items.Count == 128 && chunks[1].Items.Count == 128 && chunks[2].Items.Count == 44, "chunk sizes 128/128/44");
            Check(chunks.All(c => Encoding.UTF8.GetByteCount(c.Json) <= AvatarPortraitSync.MaxListRequestBytes), "each chunk <= 256 KiB");

            // Large multibyte Japanese paths force byte-limit splitting below 128 items
            var longPath = "Assets/" + new string('あ', 1200) + ".unity"; // ~3600 UTF-8 bytes each
            var heavy = new List<AvatarPortraitSync.AvatarCandidate>();
            for (var i = 0; i < 100; i++)
            {
                heavy.Add(new AvatarPortraitSync.AvatarCandidate
                {
                    Source = longPath,
                    ObjectId = (i + 1).ToString(),
                    Revision = rev,
                });
            }
            var heavyChunks = AvatarPortraitSync.BuildListChunks("C:/テスト", heavy);
            Check(heavyChunks.Count > 1, "oversized 100-item batch splits to fit 256 KiB");
            Check(heavyChunks.All(c => Encoding.UTF8.GetByteCount(c.Json) <= AvatarPortraitSync.MaxListRequestBytes), "all heavy chunks <= 256 KiB");
            Check(heavyChunks.Sum(c => c.Items.Count) == 100, "all heavy items preserved across chunks");

            // ParseCaptureIndices
            var idx = AvatarPortraitSync.ParseCaptureIndices("{\"capture\":[2,0,2,-1,5,1]}", 3);
            Check(idx != null && idx.SequenceEqual(new[] { 2, 0, 1 }), "deduplicates and clamps capture indices");
            var empty = AvatarPortraitSync.ParseCaptureIndices("{\"capture\":[]}", 3);
            Check(empty != null && empty.Count == 0, "empty capture array allowed");
            Check(AvatarPortraitSync.ParseCaptureIndices("{}", 3) == null, "missing capture field rejected");
            Check(AvatarPortraitSync.ParseCaptureIndices("not json", 3) == null, "invalid json rejected");

            // ParseUploadOk
            Check(AvatarPortraitSync.ParseUploadOk("{\"ok\":true}"), "upload ok true");
            Check(!AvatarPortraitSync.ParseUploadOk("{\"ok\":false}"), "upload ok false");
            Check(!AvatarPortraitSync.ParseUploadOk("invalid"), "upload invalid json false");

            // Backoff progression
            Check(Math.Abs(AvatarPortraitSync.ComputeBackoffSeconds(0) - 15.0) < 1e-6, "backoff 0 -> 15s");
            Check(Math.Abs(AvatarPortraitSync.ComputeBackoffSeconds(1) - 30.0) < 1e-6, "backoff 1 -> 30s");
            Check(Math.Abs(AvatarPortraitSync.ComputeBackoffSeconds(2) - 60.0) < 1e-6, "backoff 2 -> 60s");
            Check(Math.Abs(AvatarPortraitSync.ComputeBackoffSeconds(3) - 120.0) < 1e-6, "backoff 3 -> 120s");
            Check(Math.Abs(AvatarPortraitSync.ComputeBackoffSeconds(10) - 120.0) < 1e-6, "backoff capped at 120s");

            // Scene path validation
            Check(AvatarPortraitSync.IsValidSceneAssetPath("Assets/Main.unity"), "valid scene path");
            Check(!AvatarPortraitSync.IsValidSceneAssetPath("Packages/Foo/Main.unity"), "Packages scene rejected");
            Check(!AvatarPortraitSync.IsValidSceneAssetPath("Assets/../Outside.unity"), "parent traversal rejected");
            Check(!AvatarPortraitSync.IsValidSceneAssetPath("Assets/Main.prefab"), "non-unity rejected");
        }

        static void TestSceneDiscoveryCaptureAndSync()
        {
            if (!AssetDatabase.IsValidFolder(FixtureDir))
                AssetDatabase.CreateFolder("Assets", "PortraitTest");

            var cubeMesh = CreateCubeMeshAsset(FixtureDir + "/UnitCube.asset");
            var redMat = CreateColorMaterial(FixtureDir + "/Red.mat", new Color(0.92f, 0.12f, 0.12f, 1f));
            var blueMat = CreateColorMaterial(FixtureDir + "/Blue.mat", new Color(0.12f, 0.30f, 0.95f, 1f));
            var greenMat = CreateColorMaterial(FixtureDir + "/Green.mat", new Color(0.10f, 0.95f, 0.10f, 1f));
            var yellowMat = CreateColorMaterial(FixtureDir + "/Yellow.mat", new Color(0.98f, 0.92f, 0.10f, 1f));
            var cyanMat = CreateColorMaterial(FixtureDir + "/Cyan.mat", new Color(0.10f, 0.85f, 0.88f, 1f));

            // Create clean scene
            var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            RenderSettings.fog = true;
            RenderSettings.fogMode = FogMode.Linear;
            RenderSettings.fogColor = new Color(1f, 0f, 1f, 1f);
            RenderSettings.fogStartDistance = 0.01f;
            RenderSettings.fogEndDistance = 0.5f;
            RenderSettings.ambientLight = Color.black;

            // 1. Active root Humanoid "Manuka" (plain scene object) with saved pose, hidden green child, nested outfit animator, ExecuteAlways probes
            var activeManuka = BuildHumanoidAvatar("Manuka", includeEyes: true, cubeMesh, redMat, FixtureDir + "/ActiveHumanoid.asset", out var headBone);
            var savedPoseRot = Quaternion.Euler(8f, 15f, -5f);
            headBone.localRotation = savedPoseRot;

            // Hidden green giant cube right on the face — MUST stay hidden in capture
            var hiddenChild = CreateVisualBox("HiddenMask", activeManuka.transform, new Vector3(0f, 1.35f, 0.2f), new Vector3(0.8f, 0.8f, 0.1f), cubeMesh, greenMat);
            hiddenChild.SetActive(false);

            // Nested outfit Animator inside Manuka — MUST NOT be discovered as a separate avatar
            var nestedOutfit = BuildHumanoidAvatar("Outfit_MA", includeEyes: false, cubeMesh, redMat, FixtureDir + "/OutfitHumanoid.asset", out _);
            nestedOutfit.transform.SetParent(activeManuka.transform, false);

            // Attach ExecuteAlways probes (if available in Assets/PortraitFixtures)
            var dependentProbeType = FindType("VRCLibMan.PortraitTestFixture.PortraitDependentProbe");
            var baseProbeType = FindType("VRCLibMan.PortraitTestFixture.PortraitRequiredBaseProbe");
            if (dependentProbeType != null)
                activeManuka.AddComponent(dependentProbeType);

            // 2. Inactive PrefabInstance ALSO named "Manuka" (blue) — tests same-name independence, inactive root, PrefabInstance objectId
            var prefabSource = BuildHumanoidAvatar("Manuka", includeEyes: true, cubeMesh, blueMat, FixtureDir + "/PrefabHumanoid.asset", out _);
            var prefabAsset = PrefabUtility.SaveAsPrefabAsset(prefabSource, FixtureDir + "/Manuka.prefab");
            Object.DestroyImmediate(prefabSource);
            var inactiveManuka = (GameObject)PrefabUtility.InstantiatePrefab(prefabAsset, scene);
            inactiveManuka.name = "Manuka";
            inactiveManuka.transform.position = new Vector3(50f, 0f, -30f);
            inactiveManuka.transform.rotation = Quaternion.Euler(0f, 180f, 0f);
            inactiveManuka.SetActive(false);

            // 3. Folder-grouped Humanoid without eyes (tests organizer folder + Head fallback)
            var folder = new GameObject("AvatarsFolder");
            var subAvatar = BuildHumanoidAvatar("SubAvatar", includeEyes: false, cubeMesh, cyanMat, FixtureDir + "/SubHumanoid.asset", out _);
            subAvatar.transform.SetParent(folder.transform, false);
            subAvatar.transform.position = new Vector3(-5f, 0f, 2f);

            // 4. Scene distractors: giant yellow wall right in front of activeManuka + scene camera + bright green light
            CreateVisualBox("YellowWall", null, new Vector3(0f, 1.3f, 0.6f), new Vector3(4f, 4f, 0.1f), cubeMesh, yellowMat);
            var sceneCamGo = new GameObject("SceneCam");
            sceneCamGo.AddComponent<Camera>();
            var sceneLightGo = new GameObject("SceneGreenLight");
            var sceneLight = sceneLightGo.AddComponent<Light>();
            sceneLight.type = LightType.Directional;
            sceneLight.color = Color.green;
            sceneLight.intensity = 10f;

            // Unsaved scene must be excluded
            AvatarPortraitSync.ClearSceneCache();
            Check(AvatarPortraitSync.CollectOpenSceneAvatars().Count == 0, "unsaved scene excluded");

            // Save scene -> clean
            Check(EditorSceneManager.SaveScene(scene, ScenePath), "save test scene");
            AssetDatabase.SaveAssets();
            Check(!scene.isDirty, "saved scene is clean");

            AvatarPortraitSync.ClearSceneCache();
            var candidates = AvatarPortraitSync.CollectOpenSceneAvatars();
            Check(candidates.Count == 3, "discovers 3 avatars (active Manuka, inactive prefab Manuka, folder SubAvatar; excludes nested Outfit_MA)");
            Check(candidates.All(c => c.Source == ScenePath), "all sources match normalized Assets/*.unity");
            Check(candidates.All(c => AvatarPortraitSync.IsLowerHex32(c.Revision)), "all revisions are 32-char lowercase hex");
            Check(candidates.Select(c => c.ObjectId).Distinct().Count() == 3, "all objectIds are distinct (same-name Manuka independent)");

            var activeCand = candidates.Single(c => c.GameObject == activeManuka);
            var inactiveCand = candidates.Single(c => c.GameObject == inactiveManuka);
            var subCand = candidates.Single(c => c.GameObject == subAvatar);

            // Verify GlobalObjectId formula matches actual saved scene objects
            var activeGid = GlobalObjectId.GetGlobalObjectIdSlow(activeManuka);
            Check(activeGid.identifierType == 2 && activeGid.targetPrefabId == 0, "plain scene object has targetPrefabId == 0");
            Check(activeCand.ObjectId == unchecked((long)activeGid.targetObjectId).ToString(), "plain objectId matches signed long");

            var prefabGid = GlobalObjectId.GetGlobalObjectIdSlow(inactiveManuka);
            Check(prefabGid.identifierType == 2 && prefabGid.targetPrefabId != 0, "prefab instance has targetPrefabId != 0");
            var expectedPrefabId = unchecked((long)((prefabGid.targetObjectId ^ prefabGid.targetPrefabId) & (ulong)long.MaxValue)).ToString();
            Check(inactiveCand.ObjectId == expectedPrefabId, "prefab objectId matches XOR & long.MaxValue");

            // Cross-check plain GameObject fileID directly against saved .unity YAML
            var sceneFullPath = Path.Combine(Application.dataPath, ScenePath.Substring("Assets/".Length));
            if (File.Exists(sceneFullPath))
            {
                var yaml = File.ReadAllText(sceneFullPath);
                if (yaml.StartsWith("%YAML", StringComparison.Ordinal))
                {
                    Check(yaml.Contains("--- !u!1 &" + activeCand.ObjectId), "plain objectId matches saved .unity YAML GameObject fileID");
                    Check(yaml.Contains("--- !u!1001 &" + unchecked((long)prefabGid.targetPrefabId)), "prefab targetPrefabId matches saved .unity YAML PrefabInstance fileID");
                }
            }

            // Verify cache reuse on unchanged poll
            var cachedAgain = AvatarPortraitSync.CollectOpenSceneAvatars();
            Check(cachedAgain.Count == 3 && ReferenceEquals(cachedAgain[0], candidates[0]), "unchanged poll reuses cached scene avatars");

            // Verify dirty scene is excluded and reverify rejects it
            var revBeforeEdit = activeCand.Revision;
            EditorSceneManager.MarkSceneDirty(scene);
            Check(scene.isDirty, "scene marked dirty");
            Check(AvatarPortraitSync.CollectOpenSceneAvatars().Count == 0, "dirty scene excluded from discovery");
            Check(!AvatarPortraitSync.ReverifyCandidate(activeCand), "reverify rejects dirty scene");

            // Modify scene content and save again -> clean and revision changes
            folder.transform.position = new Vector3(-4.5f, 0f, 2f);
            Check(EditorSceneManager.SaveScene(scene, ScenePath), "resave clean scene");
            Check(!scene.isDirty, "resaved scene clean");
            AvatarPortraitSync.ClearSceneCache();
            candidates = AvatarPortraitSync.CollectOpenSceneAvatars();
            activeCand = candidates.Single(c => c.GameObject == activeManuka);
            inactiveCand = candidates.Single(c => c.GameObject == inactiveManuka);
            subCand = candidates.Single(c => c.GameObject == subAvatar);
            Check(AvatarPortraitSync.IsLowerHex32(activeCand.Revision) && activeCand.Revision != revBeforeEdit,
                "scene revision changes after saved edit");
            Check(AvatarPortraitSync.ReverifyCandidate(activeCand), "reverify succeeds on clean scene");

            // Real rendering checks (when GPU is available)
            if (AvatarPortraitCapture.HasGraphicsDevice())
            {
                ResetProbeCount(baseProbeType);
                ResetProbeCount(dependentProbeType);

                var rootCountBefore = scene.rootCount;
                var camCountBefore = Resources.FindObjectsOfTypeAll<Camera>().Length;
                var fogBefore = RenderSettings.fog;

                var redPng = AvatarPortraitCapture.CaptureAvatarPng(activeManuka);
                var bluePng = AvatarPortraitCapture.CaptureAvatarPng(inactiveManuka);
                var cyanPng = AvatarPortraitCapture.CaptureAvatarPng(subAvatar);

                Check(redPng != null && redPng.Length > 100 && redPng.Length <= AvatarPortraitCapture.HardMaxPngBytes, "active Manuka PNG captured within size limit");
                Check(bluePng != null && bluePng.Length > 100 && bluePng.Length <= AvatarPortraitCapture.HardMaxPngBytes, "inactive prefab Manuka PNG captured within size limit");
                Check(cyanPng != null && cyanPng.Length > 100 && cyanPng.Length <= AvatarPortraitCapture.HardMaxPngBytes, "eye-less SubAvatar PNG captured within size limit");

                // ExecuteAlways probes must never run during capture
                Check(ReadProbeCount(baseProbeType) == 0 && ReadProbeCount(dependentProbeType) == 0, "ExecuteAlways MonoBehaviours never triggered during capture");

                // User scene & objects completely untouched
                Check(!scene.isDirty, "user scene remains clean after captures");
                Check(scene.rootCount == rootCountBefore, "user scene root count unchanged");
                Check(!inactiveManuka.activeSelf, "inactive avatar remains inactive in user scene");
                Check(!hiddenChild.activeSelf, "hidden child remains inactive in user scene");
                Check(Quaternion.Angle(headBone.localRotation, savedPoseRot) < 1e-4f, "saved bone pose preserved on original");
                Check(RenderSettings.fog == fogBefore, "RenderSettings.fog restored without dirtying scene");
                Check(Resources.FindObjectsOfTypeAll<Camera>().Length <= camCountBefore, "no leaked preview cameras");

                // Decode PNGs and inspect pixels
                VerifyPortraitPixels(redPng, expectRed: true, expectBlue: false, expectCyan: false, "active red Manuka");
                VerifyPortraitPixels(bluePng, expectRed: false, expectBlue: true, expectCyan: false, "inactive blue Manuka");
                VerifyPortraitPixels(cyanPng, expectRed: false, expectBlue: false, expectCyan: true, "eye-less cyan SubAvatar");
                Check(!redPng.SequenceEqual(bluePng), "two same-named Manuka portraits have distinct images");

                // Also verify Linear color space (standard for VRChat projects)
                var prevColorSpace = PlayerSettings.colorSpace;
                try
                {
                    if (prevColorSpace != ColorSpace.Linear)
                        PlayerSettings.colorSpace = ColorSpace.Linear;
                    var linearRedPng = AvatarPortraitCapture.CaptureAvatarPng(activeManuka);
                    Check(linearRedPng != null && linearRedPng.Length > 100 && linearRedPng.Length <= AvatarPortraitCapture.HardMaxPngBytes,
                        "linear color space PNG captured within size limit");
                    VerifyPortraitPixels(linearRedPng, expectRed: true, expectBlue: false, expectCyan: false, "linear active red Manuka");
                    Check(!scene.isDirty, "user scene remains clean after linear capture");
                }
                finally
                {
                    if (PlayerSettings.colorSpace != prevColorSpace)
                        PlayerSettings.colorSpace = prevColorSpace;
                }
            }

            // Protocol sync test with mock post (no real token, no network)
            var projectPath = Directory.GetParent(Application.dataPath).FullName;
            var routes = new List<string>();
            var uploadedJson = "";
            var ok = RunSyncOnceForTest(projectPath, (route, json) =>
            {
                routes.Add(route);
                if (route == AvatarPortraitSync.ListRoute)
                {
                    var req = JsonUtility.FromJson<AvatarPortraitSync.AvatarPortraitsRequest>(json);
                    Check(req != null && req.project == projectPath && req.avatars != null && req.avatars.Length == 3, "avatar-portraits payload contract");
                    // Request capture of ONLY index 1 (inactiveManuka)
                    var targetIdx = Array.FindIndex(req.avatars, a => a.objectId == inactiveCand.ObjectId);
                    Check(targetIdx >= 0, "inactive prefab objectId present in list request");
                    return "{\"capture\":[" + targetIdx + "]}";
                }
                if (route == AvatarPortraitSync.UploadRoute)
                {
                    uploadedJson = json;
                    return "{\"ok\":true}";
                }
                throw new Exception("unexpected route: " + route);
            }, go =>
            {
                Check(go == inactiveManuka, "only requested index is captured");
                return AvatarPortraitCapture.HasGraphicsDevice()
                    ? AvatarPortraitCapture.CaptureAvatarPng(go)
                    : new byte[] { 0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 1, 2, 3, 4 };
            }, out var uploadedCount);

            Check(ok && uploadedCount == 1, "sync uploads exactly 1 requested portrait");
            Check(routes.SequenceEqual(new[] { "avatar-portraits", "avatar-portrait" }), "exact route sequence");
            var uploadReq = JsonUtility.FromJson<AvatarPortraitSync.AvatarPortraitUploadRequest>(uploadedJson);
            Check(uploadReq != null && uploadReq.project == projectPath && uploadReq.source == ScenePath &&
                uploadReq.objectId == inactiveCand.ObjectId && uploadReq.revision == inactiveCand.Revision &&
                !string.IsNullOrEmpty(uploadReq.png), "avatar-portrait upload JSON contract");
            var decodedPng = Convert.FromBase64String(uploadReq.png);
            Check(decodedPng.Length >= 8 && decodedPng[0] == 0x89 && decodedPng[1] == 0x50 && decodedPng[2] == 0x4E && decodedPng[3] == 0x47,
                "uploaded base64 decodes to PNG header");

            // The production worker's clock includes earlier captures and the render itself.
            var renewalCalls = new List<string>();
            var refreshed = "";
            var renewalReply = "{\"capture\":[0]}";
            bool Upload(double elapsed) => AvatarPortraitSync.UploadAsync(projectPath, inactiveCand, decodedPng,
                () => elapsed, (route, json) =>
                {
                    renewalCalls.Add(route);
                    if (route == AvatarPortraitSync.ListRoute)
                    {
                        refreshed = json;
                        return renewalReply;
                    }
                    uploadedJson = json;
                    return "{\"ok\":true}";
                }).GetAwaiter().GetResult();
            Check(Upload(29) && Upload(30) && Upload(95), "quick, queued and slow portraits all delivered");
            Check(renewalCalls.SequenceEqual(new[] { "avatar-portrait", "avatar-portraits", "avatar-portrait",
                "avatar-portraits", "avatar-portrait" }), "only aging captures refresh before upload");
            var renewal = JsonUtility.FromJson<AvatarPortraitSync.AvatarPortraitsRequest>(refreshed);
            Check(renewal.project == projectPath && renewal.avatars.Length == 1 &&
                renewal.avatars[0].objectId == inactiveCand.ObjectId && renewal.avatars[0].revision == inactiveCand.Revision &&
                renewal.avatars[0].source == ScenePath, "renewal targets the rendered revision only");
            Check(uploadedJson == AvatarPortraitSync.BuildUploadJson(projectPath, inactiveCand, decodedPng),
                "renewal reuses the original PNG");
            renewalCalls.Clear();
            renewalReply = "{\"capture\":[]}";
            Check(Upload(70) && Upload(2) && renewalCalls.SequenceEqual(new[] { "avatar-portraits", "avatar-portrait" }),
                "a withdrawn request is skipped and the next avatar can upload");
            renewalCalls.Clear();
            renewalReply = "{}";
            Check(!Upload(90) && renewalCalls.SequenceEqual(new[] { "avatar-portraits" }), "invalid renewal fails closed");

            // Dirtying scene between avatar-portraits and capture must skip capture via re-verification
            var skippedUploads = 0;
            var okAfterDirty = RunSyncOnceForTest(projectPath, (route, json) =>
            {
                if (route == AvatarPortraitSync.ListRoute)
                {
                    EditorSceneManager.MarkSceneDirty(scene);
                    return "{\"capture\":[0]}";
                }
                skippedUploads++;
                return "{\"ok\":true}";
            }, go => new byte[] { 0x89, 0x50, 0x4E, 0x47 }, out var countAfterDirty);
            Check(okAfterDirty && countAfterDirty == 0 && skippedUploads == 0, "re-verification skips capture when scene becomes dirty");
        }

        static void VerifyPortraitPixels(byte[] png, bool expectRed, bool expectBlue, bool expectCyan, string label)
        {
            Check(png.Length > 24 && png[0] == 0x89 && png[1] == 0x50 && png[2] == 0x4E && png[3] == 0x47, label + ": valid PNG header");
            var tex = new Texture2D(2, 2, TextureFormat.RGBA32, false);
            try
            {
                Check(tex.LoadImage(png, false), label + ": decodes as PNG");
                Check(tex.width == AvatarPortraitCapture.PrimaryWidth && tex.height == AvatarPortraitCapture.PrimaryHeight,
                    label + ": dimensions 960x720 (got " + tex.width + "x" + tex.height + ")");

                // Corner pixel should be muted gray-blue background (blue > red, no bright yellow distractor, no magenta fog)
                var corner = tex.GetPixel(8, 8);
                Check(corner.b > corner.r && corner.r > 0.05f && corner.r < 0.65f && corner.b < 0.75f,
                    label + ": corner is gray-blue background (got " + corner + ")");

                var center = tex.GetPixel(tex.width / 2, tex.height / 2);
                var pixels = tex.GetPixels32();
                int redHits = 0, blueHits = 0, cyanHits = 0, greenHits = 0, yellowHits = 0, nonBg = 0;
                var corner32 = (Color32)corner;
                for (var i = 0; i < pixels.Length; i += 4)
                {
                    var p = pixels[i];
                    if (Math.Abs(p.r - corner32.r) > 6 || Math.Abs(p.g - corner32.g) > 6 || Math.Abs(p.b - corner32.b) > 6) nonBg++;
                    if (p.r > 130 && p.r - p.g > 70 && p.r - p.b > 70) redHits++;
                    if (p.b > 130 && p.b - p.r > 60 && p.b - p.g > 25) blueHits++;
                    if (p.g > 120 && p.b > 120 && p.g - p.r > 50 && p.b - p.r > 50) cyanHits++;
                    if (p.g > 140 && p.g - p.r > 70 && p.g - p.b > 70) greenHits++;
                    if (p.r > 180 && p.g > 170 && p.r - p.b > 90) yellowHits++;
                }

                Check(greenHits == 0, label + ": hidden green child never rendered (hits=" + greenHits + ")");
                Check(yellowHits == 0, label + ": other scene root yellow wall never rendered (hits=" + yellowHits + ")");
                if (expectRed) Check(redHits > 500, label + ": red avatar rendered (hits=" + redHits + ", nonBg=" + nonBg + ", corner=" + corner + ", center=" + center + ")");
                if (expectBlue) Check(blueHits > 500, label + ": blue avatar rendered (hits=" + blueHits + ", nonBg=" + nonBg + ", corner=" + corner + ", center=" + center + ")");
                if (expectCyan) Check(cyanHits > 500, label + ": cyan avatar rendered (hits=" + cyanHits + ", nonBg=" + nonBg + ", corner=" + corner + ", center=" + center + ")");
            }
            finally
            {
                Object.DestroyImmediate(tex);
            }
        }

        static GameObject BuildHumanoidAvatar(string name, bool includeEyes, Mesh cubeMesh, Material mat, string avatarAssetPath, out Transform headTransform)
        {
            var root = new GameObject(name);

            Transform Bone(string boneName, Transform parent, Vector3 localPos)
            {
                var go = new GameObject(boneName);
                go.transform.SetParent(parent, false);
                go.transform.localPosition = localPos;
                return go.transform;
            }

            var hips = Bone("Hips", root.transform, new Vector3(0f, 0.85f, 0f));
            var spine = Bone("Spine", hips, new Vector3(0f, 0.25f, 0f));
            var head = Bone("Head", spine, new Vector3(0f, 0.30f, 0f));
            headTransform = head;

            Transform leftEye = null, rightEye = null;
            if (includeEyes)
            {
                leftEye = Bone("LeftEye", head, new Vector3(-0.04f, 0.05f, 0.08f));
                rightEye = Bone("RightEye", head, new Vector3(0.04f, 0.05f, 0.08f));
            }

            var lUpperArm = Bone("LeftUpperArm", spine, new Vector3(-0.18f, 0.20f, 0f));
            var lLowerArm = Bone("LeftLowerArm", lUpperArm, new Vector3(-0.22f, 0f, 0f));
            var lHand = Bone("LeftHand", lLowerArm, new Vector3(-0.20f, 0f, 0f));

            var rUpperArm = Bone("RightUpperArm", spine, new Vector3(0.18f, 0.20f, 0f));
            var rLowerArm = Bone("RightLowerArm", rUpperArm, new Vector3(0.22f, 0f, 0f));
            var rHand = Bone("RightHand", rLowerArm, new Vector3(0.20f, 0f, 0f));

            var lUpperLeg = Bone("LeftUpperLeg", hips, new Vector3(-0.10f, -0.05f, 0f));
            var lLowerLeg = Bone("LeftLowerLeg", lUpperLeg, new Vector3(0f, -0.40f, 0f));
            var lFoot = Bone("LeftFoot", lLowerLeg, new Vector3(0f, -0.40f, 0f));

            var rUpperLeg = Bone("RightUpperLeg", hips, new Vector3(0.10f, -0.05f, 0f));
            var rLowerLeg = Bone("RightLowerLeg", rUpperLeg, new Vector3(0f, -0.40f, 0f));
            var rFoot = Bone("RightFoot", rLowerLeg, new Vector3(0f, -0.40f, 0f));

            // Add visible head & torso boxes
            CreateVisualBox("HeadVisual", head, Vector3.zero, new Vector3(0.22f, 0.24f, 0.22f), cubeMesh, mat);
            CreateVisualBox("TorsoVisual", spine, new Vector3(0f, 0.08f, 0f), new Vector3(0.32f, 0.36f, 0.18f), cubeMesh, mat);

            var bonePairs = new List<(string human, Transform tr)>
            {
                ("Hips", hips),
                ("Spine", spine),
                ("Head", head),
                ("LeftUpperArm", lUpperArm),
                ("LeftLowerArm", lLowerArm),
                ("LeftHand", lHand),
                ("RightUpperArm", rUpperArm),
                ("RightLowerArm", rLowerArm),
                ("RightHand", rHand),
                ("LeftUpperLeg", lUpperLeg),
                ("LeftLowerLeg", lLowerLeg),
                ("LeftFoot", lFoot),
                ("RightUpperLeg", rUpperLeg),
                ("RightLowerLeg", rLowerLeg),
                ("RightFoot", rFoot),
            };
            if (includeEyes)
            {
                bonePairs.Add(("LeftEye", leftEye));
                bonePairs.Add(("RightEye", rightEye));
            }

            var skeleton = new List<SkeletonBone>
            {
                new SkeletonBone
                {
                    name = root.name,
                    position = root.transform.localPosition,
                    rotation = root.transform.localRotation,
                    scale = root.transform.localScale,
                }
            };
            foreach (var pair in bonePairs)
            {
                skeleton.Add(new SkeletonBone
                {
                    name = pair.tr.name,
                    position = pair.tr.localPosition,
                    rotation = pair.tr.localRotation,
                    scale = pair.tr.localScale,
                });
            }

            var humanBones = bonePairs.Select(p => new HumanBone
            {
                humanName = p.human,
                boneName = p.tr.name,
                limit = new HumanLimit { useDefaultValues = true },
            }).ToArray();

            var desc = new HumanDescription
            {
                human = humanBones,
                skeleton = skeleton.ToArray(),
                upperArmTwist = 0.5f,
                lowerArmTwist = 0.5f,
                upperLegTwist = 0.5f,
                lowerLegTwist = 0.5f,
                armStretch = 0.05f,
                legStretch = 0.05f,
                feetSpacing = 0f,
                hasTranslationDoF = false,
            };

            var avatar = AvatarBuilder.BuildHumanAvatar(root, desc);
            avatar.name = name + "_Avatar";
            Check(avatar != null && avatar.isValid && avatar.isHuman, "built valid humanoid avatar for " + name);
            AssetDatabase.CreateAsset(avatar, avatarAssetPath);

            var animator = root.AddComponent<Animator>();
            animator.avatar = avatar;
            return root;
        }

        static GameObject CreateVisualBox(string name, Transform parent, Vector3 localPos, Vector3 scale, Mesh mesh, Material mat)
        {
            var go = new GameObject(name);
            if (parent != null) go.transform.SetParent(parent, false);
            go.transform.localPosition = localPos;
            go.transform.localScale = scale;
            go.AddComponent<MeshFilter>().sharedMesh = mesh;
            go.AddComponent<MeshRenderer>().sharedMaterial = mat;
            return go;
        }

        static Mesh CreateCubeMeshAsset(string assetPath)
        {
            var mesh = new Mesh { name = "PortraitTestCube" };
            var v = new[]
            {
                // Front (+Z)
                new Vector3(-0.5f,-0.5f, 0.5f), new Vector3( 0.5f,-0.5f, 0.5f), new Vector3( 0.5f, 0.5f, 0.5f), new Vector3(-0.5f, 0.5f, 0.5f),
                // Back (-Z)
                new Vector3( 0.5f,-0.5f,-0.5f), new Vector3(-0.5f,-0.5f,-0.5f), new Vector3(-0.5f, 0.5f,-0.5f), new Vector3( 0.5f, 0.5f,-0.5f),
                // Left (-X)
                new Vector3(-0.5f,-0.5f,-0.5f), new Vector3(-0.5f,-0.5f, 0.5f), new Vector3(-0.5f, 0.5f, 0.5f), new Vector3(-0.5f, 0.5f,-0.5f),
                // Right (+X)
                new Vector3( 0.5f,-0.5f, 0.5f), new Vector3( 0.5f,-0.5f,-0.5f), new Vector3( 0.5f, 0.5f,-0.5f), new Vector3( 0.5f, 0.5f, 0.5f),
                // Top (+Y)
                new Vector3(-0.5f, 0.5f, 0.5f), new Vector3( 0.5f, 0.5f, 0.5f), new Vector3( 0.5f, 0.5f,-0.5f), new Vector3(-0.5f, 0.5f,-0.5f),
                // Bottom (-Y)
                new Vector3(-0.5f,-0.5f,-0.5f), new Vector3( 0.5f,-0.5f,-0.5f), new Vector3( 0.5f,-0.5f, 0.5f), new Vector3(-0.5f,-0.5f, 0.5f),
            };
            var tris = new[]
            {
                0,1,2, 0,2,3,
                4,5,6, 4,6,7,
                8,9,10, 8,10,11,
                12,13,14, 12,14,15,
                16,17,18, 16,18,19,
                20,21,22, 20,22,23,
            };
            mesh.vertices = v;
            mesh.triangles = tris;
            mesh.RecalculateNormals();
            mesh.RecalculateBounds();
            AssetDatabase.CreateAsset(mesh, assetPath);
            return mesh;
        }

        static Material CreateColorMaterial(string assetPath, Color color)
        {
            var shader = Shader.Find("Standard") ?? Shader.Find("Universal Render Pipeline/Lit") ?? Shader.Find("Unlit/Color");
            Check(shader != null, "found shader for test material");
            var mat = new Material(shader);
            mat.color = color;
            AssetDatabase.CreateAsset(mat, assetPath);
            return mat;
        }

        static Type FindType(string fullName)
        {
            foreach (var asm in AppDomain.CurrentDomain.GetAssemblies())
            {
                var t = asm.GetType(fullName, false);
                if (t != null) return t;
            }
            return null;
        }

        static void ResetProbeCount(Type probeType)
        {
            var field = probeType?.GetField("TriggerCount", BindingFlags.Public | BindingFlags.Static);
            field?.SetValue(null, 0);
        }

        static int ReadProbeCount(Type probeType)
        {
            var field = probeType?.GetField("TriggerCount", BindingFlags.Public | BindingFlags.Static);
            return field != null ? (int)field.GetValue(null) : 0;
        }
    }
}
