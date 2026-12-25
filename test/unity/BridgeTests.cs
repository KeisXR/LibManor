// scripts/check_unity_bridge.py で一時プロジェクトの同じアセンブリにだけ加える。
using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Security.Cryptography;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace VRCLibMan.Editor
{
    [InitializeOnLoad]
    public static class BridgeTests
    {
        const string QueueKey = "VRCLibMan.ImportQueue";
        const string DesktopKey = "VRCLibMan.ImportQueue.DesktopResult";
        const string CompletedKey = "VRCLibMan.ImportQueue.Completed";
        const string StoppedKey = "VRCLibMan.ImportQueue.Stopped";

        const string PhaseKey = "VRCLibMan.BridgeTests.Phase";
        const string ChecksKey = "VRCLibMan.BridgeTests.Checks";
        const string PreDomainKey = "VRCLibMan.BridgeTests.PreDomain";
        const string BeforeReloadKey = "VRCLibMan.BridgeTests.BeforeReload";
        const string ExpectedDesktopKey = "VRCLibMan.BridgeTests.ExpectedDesktop";
        const string DeadlineKey = "VRCLibMan.BridgeTests.DeadlineMs";
        const string BeforeReloadStateKey = "VRCLibMan.BridgeTests.BeforeReloadState";

        const string TextStamp = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        const string UnicodeTextStamp = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        const string Script1Stamp = "cccccccccccccccccccccccccccccccc";
        const string Script2Stamp = "dddddddddddddddddddddddddddddddd";
        const string Script3Stamp = "11111111111111111111111111111111";
        const string Script4Stamp = "22222222222222222222222222222222";
        const string AfterReloadStamp = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
        const string CorruptStamp = "ffffffffffffffffffffffffffffffff";

        const string PostReloadCallbackKey = "VRCLibMan.BridgeTests.PostReloadCallback";

        static readonly string CurrentDomainId = Guid.NewGuid().ToString("N");

        static BridgeTests()
        {
            // The disposable project has no live endpoint. Simulate an explicit disabled response.
            ImportQueue.HistoryConnected = () => true;
            ImportQueue.QueryHistory = () => System.Threading.Tasks.Task.FromResult(
                new HistoryStatusResult { Kind = HistoryStatusKind.Inactive, ProjectState = "disabled" });
            var phase = SessionState.GetString(PhaseKey, "");
            if (string.IsNullOrEmpty(phase)) return;
            if (!Application.isBatchMode || Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER") != "app.vrclibman.bridge.test")
                return;
            if (phase == "Phase6PreOpenReload")
            {
                ImportQueue.RetireUnopened = (tracking, id, point, names) =>
                {
                    Check(tracking == "test-project" && id == "old-id" && point == "old-point", "retire exact pre-reload plan");
                    Check(names.SequenceEqual(new[] { "TamperedAfterReload.unitypackage" }), "only current package retired");
                    SessionState.SetBool("BridgeTests.Retired", true);
                    return System.Threading.Tasks.Task.FromResult(HistoryCoordinator.PlanResult.Accepted);
                };
            }
            if (phase == "Phase3WaitReload")
            {
                AssetDatabase.importPackageCompleted += name =>
                {
                    if (ImportQueue.DesktopStamp(name) == Script1Stamp)
                        SessionState.SetString(PostReloadCallbackKey, name);
                };
            }
            EditorApplication.delayCall += ResumeAfterReload;
        }

        static int Checks
        {
            get => SessionState.GetInt(ChecksKey, 0);
            set => SessionState.SetInt(ChecksKey, value);
        }

        static void Check(bool ok, string test)
        {
            if (!ok) throw new Exception("Bridge test failed: " + test);
            Checks = Checks + 1;
        }

        static void Log(string message)
        {
            Debug.Log("[BridgeTests] " + message);
        }

        static void ClearTestState()
        {
            SessionState.EraseString(PhaseKey);
            SessionState.EraseInt(ChecksKey);
            SessionState.EraseString(PreDomainKey);
            SessionState.EraseString(BeforeReloadKey);
            SessionState.EraseString(ExpectedDesktopKey);
            SessionState.EraseString(DeadlineKey);
            SessionState.EraseString(BeforeReloadStateKey);
            SessionState.EraseString(PostReloadCallbackKey);
            SessionState.EraseString(QueueKey);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);
        }

        static void Fail(Exception error)
        {
            Debug.LogException(error);
            ClearTestState();
            EditorApplication.Exit(1);
        }

        static void Fail(string reason)
        {
            Fail(new Exception("Bridge test failed: " + reason));
        }

        static long NowMs()
        {
            return DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        }

        static void SetDeadlineSeconds(double seconds)
        {
            SessionState.SetString(DeadlineKey, (NowMs() + (long)(seconds * 1000)).ToString());
        }

        static bool PastDeadline()
        {
            var raw = SessionState.GetString(DeadlineKey, "0");
            return long.TryParse(raw, out var ms) && ms > 0 && NowMs() >= ms;
        }

        static string ProjectFile(string name)
        {
            return Path.GetFullPath(Path.Combine(Application.dataPath, "..", name));
        }

        static string Sha256File(string path)
        {
            using (var sha = SHA256.Create())
                return Bridge.ToHex(sha.ComputeHash(File.ReadAllBytes(path)));
        }

        static string BuildQueueJson(string[] paths, string[] names, string[] sha256s, int index = 0,
            bool opening = false, bool opened = false, bool completed = false, long ttlMs = 120000)
        {
            var expiresAtMs = NowMs() + ttlMs;
            var expiresAtTicks = System.Diagnostics.Stopwatch.GetTimestamp() +
                ttlMs * System.Diagnostics.Stopwatch.Frequency / 1000;
            var escapedPaths = string.Join(",", paths.Select(JsonEscape));
            var escapedNames = string.Join(",", names.Select(JsonEscape));
            var escapedShas = string.Join(",", sha256s.Select(JsonEscape));
            return "{\"historyState\":\"disabled\",\"paths\":[" + escapedPaths + "],\"names\":[" + escapedNames + "],\"sha256s\":[" + escapedShas +
                "],\"index\":" + index + ",\"expiresAtMs\":" + expiresAtMs + ",\"expiresAtTicks\":" + expiresAtTicks +
                ",\"opening\":" + (opening ? "true" : "false") +
                ",\"opened\":" + (opened ? "true" : "false") +
                ",\"completed\":" + (completed ? "true" : "false") + "}";
        }

        static string JsonEscape(string value)
        {
            return "\"" + (value ?? "").Replace("\\", "\\\\").Replace("\"", "\\\"") + "\"";
        }

        static string ReadStaticDesktopResult()
        {
            var field = typeof(ImportQueue).GetField("desktopResult", BindingFlags.Static | BindingFlags.NonPublic);
            Check(field != null, "ImportQueue.desktopResult field exists");
            return (string)field.GetValue(null);
        }

        static string BuildExpectedDesktopResultJson(string stamp, int pid, string outcome)
        {
            var type = typeof(ImportQueue).GetNestedType("DesktopResult", BindingFlags.NonPublic);
            Check(type != null, "ImportQueue.DesktopResult type exists");
            var instance = Activator.CreateInstance(type);
            type.GetField("stamp").SetValue(instance, stamp);
            type.GetField("pid").SetValue(instance, pid);
            type.GetField("outcome").SetValue(instance, outcome);
            return JsonUtility.ToJson(instance);
        }

        static bool HasMenu(Type type, string path)
        {
            return type.GetMethods(BindingFlags.Static | BindingFlags.Public | BindingFlags.NonPublic)
                .SelectMany(m => m.GetCustomAttributesData())
                .Any(a => a.AttributeType == typeof(MenuItem) && (string)a.ConstructorArguments[0].Value == path);
        }

        static void AssertDisposableTestProject(bool requireFixtureFile)
        {
            var root = Directory.GetParent(Application.dataPath);
            Check(Application.isBatchMode, "batchmode required for automatic import tests");
            Check(Environment.GetEnvironmentVariable("VRCLIBMAN_IDENTIFIER") == "app.vrclibman.bridge.test",
                "isolated test identifier");
            Check(!Bridge.HasToken(), "no token file in test identifier (never connect to real endpoint)");
            var product = Environment.GetEnvironmentVariable("BRIDGE_TEST_PRODUCT") ?? "VRCLibMan";
            Check(HasMenu(typeof(LibraryWindow), "Tools/" + product), "Tools menu: " + product);
            Check(HasMenu(typeof(AvatarSetTransfer), "GameObject/" + product + "/このアバターからマイセットを作る…"),
                "Hierarchy menu: " + product);
            Check(root != null && root.Name == "VRCLibManQueueCheck" &&
                root.Parent != null && root.Parent.Name.StartsWith("vrclibman-bridge-"),
                "disposable project path");
            if (requireFixtureFile)
            {
                Check(File.Exists("Assets/VRCLibManFixture.txt") &&
                    File.ReadAllText("Assets/VRCLibManFixture.txt") == "VRCLibMan import test",
                    "disposable fixture marker");
            }
        }

        // Optional manual smoke check in a fresh test project. Both items contain only text.
        public static void RunInteractive()
        {
            var root = Directory.GetParent(Application.dataPath);
            Check(root.Name == "VRCLibManQueueCheck" && root.Parent.Name.StartsWith("vrclibman-bridge-") &&
                File.ReadAllText("Assets/VRCLibManFixture.txt") == "VRCLibMan import test", "test project");
            Environment.SetEnvironmentVariable("VRCLIBMAN_IDENTIFIER", "app.vrclibman.bridge.test");
            var items = new PreparedItem[2];
            for (var i = 0; i < items.Length; i++)
            {
                var name = "QueueTest-" + (i + 1);
                var asset = "Assets/" + name + ".txt";
                var path = ProjectFile(name + ".unitypackage");
                Check(!File.Exists(asset), "new test asset");
                File.WriteAllText(asset, name);
                AssetDatabase.ImportAsset(asset, ImportAssetOptions.ForceSynchronousImport);
                AssetDatabase.ExportPackage(asset, path, ExportPackageOptions.Default);
                Check(File.Exists(path) && AssetDatabase.DeleteAsset(asset), "prepare " + name);
                items[i] = new PreparedItem { name = name, path = path, sha256 = Sha256File(path) };
            }
            int completed = 0;
            AssetDatabase.importPackageCompleted += name =>
            {
                if (name.Contains("QueueTest-" + (completed + 1))) completed++;
                Debug.Log("QueueTest observed completions: " + completed);
            };
            var deadline = EditorApplication.timeSinceStartup + 240;
            void CheckQueue()
            {
                if (EditorApplication.timeSinceStartup < deadline && ImportQueue.Active(out _, out _, out _)) return;
                EditorApplication.update -= CheckQueue;
                var passed = completed == 2 && ImportQueue.ConsumeCompleted() &&
                    File.Exists("Assets/QueueTest-1.txt") && File.Exists("Assets/QueueTest-2.txt");
                if (passed) Debug.Log("VRCLibMan bridge checks passed: interactive imports 1 and 2 (Unity " + Application.unityVersion + ")");
                else Debug.LogError("QueueTest failed: " + ImportQueue.ConsumeStopMessage());
                EditorApplication.Exit(passed ? 0 : 1);
            }
            Check(ImportQueue.Enqueue(items, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + 300000, "disabled", null), "enqueue pair");
            EditorApplication.update += CheckQueue;
        }

        // Pass 1 in scripts/check_unity_bridge.py: export authentic Unity .unitypackage fixtures.
        public static void ExportFixtures()
        {
            try
            {
                ClearTestState();
                AssertDisposableTestProject(true);
                var exports = new[]
                {
                    ("Assets/VRCLibManScriptFixture1.cs", "VRCLibMan-" + Script1Stamp + "-ScriptFixture.1.unitypackage"),
                    ("Assets/VRCLibManScriptFixture2.cs", "VRCLibMan-" + Script2Stamp + "-ScriptFixture.2.unitypackage"),
                    ("Assets/VRCLibManScriptFixture3.cs", "VRCLibMan-" + Script3Stamp + "-ScriptFixture.3.unitypackage"),
                    ("Assets/VRCLibManScriptFixture4.cs", "VRCLibMan-" + Script4Stamp + "-ScriptFixture.4.unitypackage"),
                    ("Assets/VRCLibManAfterReload.txt", "VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage"),
                };
                foreach (var (asset, fileName) in exports)
                {
                    var dest = ProjectFile(fileName);
                    Check(File.Exists(asset), "export source exists: " + asset);
                    AssetDatabase.ExportPackage(asset, dest, ExportPackageOptions.Default);
                    Check(File.Exists(dest), "exported fixture exists: " + fileName);
                    Check(AssetDatabase.DeleteAsset(asset), "delete exported source: " + asset);
                }
                AssetDatabase.SaveAssets();
                ClearTestState();
                Debug.Log("VRCLibMan bridge fixtures exported: " + exports.Length);
            }
            catch (Exception e)
            {
                Fail(e);
            }
        }

        static void CheckMigrationTokenPath()
        {
            var root = ProjectFile("MigrationData");
            var old = Path.Combine(root, "app.vrclibman.desktop");
            var next = Path.Combine(root, "app.libmanor.desktop");
            Directory.CreateDirectory(old);
            Directory.CreateDirectory(next);
            var legacy = Path.Combine(old, "unity-token");
            var current = Path.Combine(next, "unity-token");
            File.WriteAllText(legacy, "fixture");
            var preview = Directory.CreateDirectory(Path.Combine(root, "app.libmanor.preview")).FullName;
            File.WriteAllText(Path.Combine(preview, "library.sqlite"), "fixture");
            File.WriteAllText(Path.Combine(preview, "unity-token"), "preview");
            Check(Bridge.TokenPath(root, null) == legacy, "empty destination does not select LibManor");
            Check(Bridge.TokenPath(root, "app.libmanor.preview") == Path.Combine(preview, "unity-token"),
                "preview credentials require an explicit preview profile");
            File.WriteAllText(Path.Combine(next, "library.sqlite"), "fixture");
            Check(Bridge.TokenPath(root, null) == current && !File.Exists(current),
                "a disabled new integration cannot fall back to the old token");
            File.WriteAllText(current, "fixture");
            Check(Bridge.TokenPath(root, null) == current, "the migrated library wins");
            File.Delete(Path.Combine(next, "library.sqlite"));
            File.Delete(current);
            File.WriteAllText(Path.Combine(next, ".libmanor-import-v1"), "fixture");
            Check(Bridge.TokenPath(root, null) == current && !File.Exists(current),
                "a migration receipt alone prevents fallback to legacy credentials");
            Check(Bridge.TokenPath(root, "app.vrclibman.bridge.test") ==
                Path.Combine(root, "app.vrclibman.bridge.test", "unity-token"), "explicit profile stays isolated");
            Check(Bridge.TokenPath(root, "..") == null, "invalid profile cannot access a user token");
        }

        public static void Run()
        {
            try
            {
                ClearTestState();
                AssertDisposableTestProject(true);
                CheckMigrationTokenPath();
                RunUnitChecks();
                Log("Phase 0 unit checks passed: " + Checks);
                AvatarSetTests.Run(Check);
                Log("Avatar set checks passed: " + Checks);
                StartPhase1TextRoundTrip();
            }
            catch (Exception e)
            {
                Fail(e);
            }
        }

        static class SdkPanelFixture
        {
            public static UnityEngine.Object window;
        }

        // Exercise real editor update paths, with the bridge replies and clock injected.
        // The disposable project has no live token and must never contact a running app.
        static void CheckCaptureFailure(string kind, string response, bool expired)
        {
            var flags = BindingFlags.Static | BindingFlags.NonPublic;
            var coordinator = typeof(HistoryCoordinator);
            var active = coordinator.GetField("active", flags);
            Check(active.GetValue(null) == null, "no other save active");
            var capture = Activator.CreateInstance(active.FieldType, true);
            void Set(string name, object value) => active.FieldType.GetField(name).SetValue(capture, value);
            Set("StartedAt", EditorApplication.timeSinceStartup - (expired ? 121 : 0));
            Set("Reason", "manual");
            Set("InFlightKind", kind);
            Set("InFlight", System.Threading.Tasks.Task.FromResult(response));
            int notifications = 0;
            bool published = true;
            Set("OnComplete", new Action<bool, string, string>((ok, _, msg) => { notifications++; published = ok; }));
            active.SetValue(null, capture);
            var update = coordinator.GetMethod("OnUpdate", flags);
            Check(HistoryCoordinator.ManualProgress.Length > 0, "manual progress");
            update.Invoke(null, null);
            update.Invoke(null, null);
            Check(!HistoryCoordinator.IsBusy && notifications == 1 && !published, "save failed once " + kind);
        }

        static void CheckPhotoSnapshot(bool changed, bool missingContent)
        {
            const BindingFlags flags = BindingFlags.Static | BindingFlags.NonPublic;
            var coordinator = typeof(HistoryCoordinator);
            var active = coordinator.GetField("active", flags);
            var session = Activator.CreateInstance(active.FieldType, true);
            void Set(string name, object value) => active.FieldType.GetField(name).SetValue(session, value);
            var pending = (System.Collections.IList)typeof(VisualHistorySync)
                .GetField("PendingTriggers", flags).GetValue(null);
            var before = pending.Count;
            Set("StartedAt", EditorApplication.timeSinceStartup);
            Set("Reason", "working_backup");
            Set("EndApproved", true);
            Set("MutationGenAtEnd", VisualHistorySync.CurrentMutationGen());
            Set("ReloadGenAtEnd", HistoryCoordinator.ReloadGen);
            Set("InFlightKind", "poll");
            var result = "{\"state\":\"done\",\"result\":{\"published\":true,\"pointId\":\"p\",\"opId\":\"o\",\"contentId\":\"c\"}}";
            Set("InFlight", System.Threading.Tasks.Task.FromResult(missingContent ? result.Replace("\"c\"", "\"\"") : result));
            int bound = 0, finished = 0;
            Set("BindPhoto", new Action<string, string, string>((p, c, o) =>
            {
                if (p == "p" && c == "c" && o == "o") bound++;
            }));
            Set("OnComplete", new Action<bool, string, string>((ok, _, msg) => { if (ok) finished++; }));
            if (changed) VisualHistorySync.NotifyWorkspaceMutated();
            active.SetValue(null, session);
            coordinator.GetMethod("OnUpdate", flags).Invoke(null, null);
            Check(bound == (changed || missingContent ? 0 : 1), "only bind a matching snapshot");
            Check(finished == 1 && !HistoryCoordinator.IsBusy && pending.Count == before,
                "photo snapshot finishes once without scheduling another shoot");
        }

        static void CheckEmbeddedHistoryMaterial(Shader shader)
        {
            const string path = "Packages/app.vrclibman.unity/Editor/HistoryTest.mat";
            var mat = new Material(shader);
            AssetDatabase.CreateAsset(mat, path);
            try
            {
                AssetDatabase.SaveAssets();
                var before = Sha256File(path);
                Check(HistoryCoordinator.IsHistoryAsset(path), "embedded material in history scope");
                Check(UnityEditor.PackageManager.PackageInfo.FindForAssetPath(path)?.source ==
                    UnityEditor.PackageManager.PackageSource.Embedded, "actual embedded package");
                mat.renderQueue = 3103;
                EditorUtility.SetDirty(mat);
                Check(HistoryCoordinator.HasUnsavedChanges(out _, out var dirty) && dirty, "embedded material dirty");
                Check(MaterialSnapshots.TryRead(out var copies) && copies.Length == 1 &&
                    copies[0].path == path && copies[0].yaml.Contains("m_CustomRenderQueue: 3103") &&
                    copies[0].yaml.Contains("--- !u!21 &2100000"), "embedded material serialized with original id");
                Check(MaterialSnapshots.Matches(copies), "unchanged dirty edit matches");
                mat.renderQueue = 3104;
                Check(!MaterialSnapshots.Matches(copies), "second edit invalidates capture");
                Check(EditorUtility.IsDirty(mat) && Sha256File(path) == before, "unsaved embedded material not written");
            }
            finally { AssetDatabase.DeleteAsset(path); }
        }

        // Check before the next editor update, without changing the user's Auto Save setting.
        static void CheckPrefabHistory()
        {
            const string path = "Assets/HistoryStage.prefab";
            Check(!WorkingBackups.Ready(29, 0, -300) && WorkingBackups.Ready(30, 0, -300), "idle threshold");
            Check(!WorkingBackups.Ready(599, 500, 300) && WorkingBackups.Ready(600, 500, 300), "backup interval");
            const string source = "Assets/Working.unity";
            var scene = EditorSceneManager.NewScene(NewSceneSetup.EmptyScene, NewSceneMode.Single);
            var edited = new GameObject("Before");
            EditorSceneManager.MarkSceneDirty(scene);
            Check(!MaterialSnapshots.TryRead(out _, true, true), "never prompt to save untitled scene for a backup");
            Check(EditorSceneManager.SaveScene(scene, source), "create disposable scene");
            const string matPath = "Assets/Working.mat";
            var material = new Material(Shader.Find("Standard"));
            AssetDatabase.CreateAsset(material, matPath);
            AssetDatabase.SaveAssets();
            var materialBefore = Sha256File(matPath);
            var sceneBefore = Sha256File(source);
            edited.name = "After";
            EditorSceneManager.MarkSceneDirty(scene);
            var root = new GameObject("HistoryStage");
            new GameObject("Arm").transform.SetParent(root.transform);
            PrefabUtility.SaveAsPrefabAsset(root, path);
            UnityEngine.Object.DestroyImmediate(root);
            var before = Sha256File(path);
            var stage = PrefabStageUtility.OpenPrefab(path);
            Check(stage != null, "open real Prefab Stage");
            stage.prefabContentsRoot.transform.GetChild(0).localScale = new Vector3(2, 3, 4);
            EditorSceneManager.MarkSceneDirty(stage.scene);
            material.renderQueue = 3107;
            EditorUtility.SetDirty(material);
            Check(HistoryCoordinator.DirtyPrefabStage(), "dirty prefab stage");
            Check(HistoryCoordinator.HasUnsavedChanges(out var scenes, out _) && scenes, "dirty prefab detected");
            Check(MaterialSnapshots.TryRead(out var snapshots, true) &&
                snapshots.Any(x => x.path == source && x.yaml.Contains("m_Name: After")) &&
                snapshots.Any(x => x.path == path && x.yaml.Contains("m_LocalScale: {x: 2, y: 3, z: 4}")),
                "mixed scene and prefab edits");
            Check(snapshots.Any(x => x.path == matPath && x.yaml.Contains("m_CustomRenderQueue: 3107")),
                "mixed material included in working copy");
            var prefabCopy = snapshots.Single(x => x.path == path).yaml;
            string[] IdentityLines(string yaml) => yaml.Replace("\r\n", "\n").Split('\n')
                .Where(line => line.StartsWith("---") || line.Contains("fileID:")).ToArray();
            Check(IdentityLines(prefabCopy).SequenceEqual(IdentityLines(File.ReadAllText(path))), "prefab file IDs and internal references preserved");
            Check(MaterialSnapshots.Matches(snapshots, true), "repeat serialization matches");
            Check(EditorUtility.IsDirty(material) && Sha256File(matPath) == materialBefore,
                "scene copy must not flush material");
            Check(scene.path == source && scene.isDirty && Sha256File(source) == sceneBefore,
                "scene copy keeps original file, path and dirtiness");
            Check(stage.scene.isDirty && Sha256File(path) == before, "unsaved prefab not written");
            stage.prefabContentsRoot.transform.GetChild(0).localScale = Vector3.one;
            Check(!MaterialSnapshots.Matches(snapshots, true), "re-edited prefab not approved");
            new GameObject("Added").transform.SetParent(stage.prefabContentsRoot.transform);
            Check(!MaterialSnapshots.TryRead(out _, true, true), "reject changed prefab identity set");
            AssetDatabase.SaveAssets();
            Check(!EditorUtility.IsDirty(material) && Sha256File(matPath) != materialBefore,
                "ordinary asset saves still work after the copy");
        }

        static void RunUnitChecks()
        {
            Bridge.CheckImportProtocol(Bridge.ImportProtocol);
            foreach (var mismatch in new[] { Bridge.ImportProtocol - 1, Bridge.ImportProtocol + 1 })
            {
                try
                {
                    Bridge.CheckImportProtocol(mismatch);
                    Check(false, "mismatched hello accepted");
                }
                catch (BridgeException error)
                {
                    Check(error.Message.Contains(mismatch < Bridge.ImportProtocol ? "本体を更新" : "ALCOM"), "hello update guidance");
                }
            }
            CheckPhotoSnapshot(false, false);
            CheckPhotoSnapshot(true, false);
            CheckPhotoSnapshot(false, true);
            CheckCaptureFailure("begin", "{}", true);
            CheckCaptureFailure("begin", "{broken", false);
            CheckCaptureFailure("end", "{\"ok\":false}", false);
            CheckCaptureFailure("poll", "{\"state\":\"done\",\"result\":{\"published\":true,\"pointId\":\"p\"}}", false);
            var shaderPath = "Assets/HistoryProbe.shader";
            File.WriteAllText(shaderPath, "Shader \"Hidden/HistoryProbe\" { SubShader { Pass {} } }");
            AssetDatabase.ImportAsset(shaderPath, ImportAssetOptions.ForceSynchronousImport);
            var compiled = AssetDatabase.LoadAssetAtPath<Shader>(shaderPath);
            var probe = new Material(compiled);
            try
            {
                CheckEmbeddedHistoryMaterial(compiled);
                compiled.hideFlags |= HideFlags.NotEditable;
                Check(HistoryCoordinator.IsCompiledShader(compiled, shaderPath), "ignore read-only compiled shader");
                Check(!HistoryCoordinator.IsCompiledShader(compiled, "Assets/Test.asset"), "other assets stay protected");
                compiled.hideFlags &= ~HideFlags.NotEditable;
                Check(!HistoryCoordinator.IsCompiledShader(compiled, shaderPath), "editable shader stays protected");
                probe.hideFlags |= HideFlags.NotEditable;
                Check(!HistoryCoordinator.IsCompiledShader(probe, "Assets/Test.mat"), "material stays protected");
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(probe);
                AssetDatabase.DeleteAsset(shaderPath);
            }

            Check(!ProjectThumbnail.HasSdkWindow(typeof(SdkPanelFixture)), "Skip SDK lookup while the panel is closed");
            SdkPanelFixture.window = new GameObject("Panel lifetime");
            try
            {
                Check(ProjectThumbnail.HasSdkWindow(typeof(SdkPanelFixture)), "Allow SDK lookup with a live window");
            }
            finally
            {
                UnityEngine.Object.DestroyImmediate(SdkPanelFixture.window);
            }
            Check(!ProjectThumbnail.HasSdkWindow(typeof(SdkPanelFixture)), "Skip destroyed SDK windows before deferred hooks");
            SdkPanelFixture.window = null;

            var request = Guid.NewGuid().ToString("N");
            var operation = Guid.NewGuid().ToString("N");
            var inspect = new InspectReply
            {
                importProtocol = Bridge.ImportProtocol,
                requestId = request,
                operationId = operation,
                packages = new[] { new InspectPackage
                {
                    name = "a\"null.unitypackage", size = 12, action = "proceed", reason = "",
                    level = "info", coverage = "complete", avScan = "disabled",
                    findings = Array.Empty<InspectFinding>()
                } },
            };
            var loose = new PackageItem { loose = true, entry = "tex.png" };
            var pack = new PackageItem { entry = "a.unitypackage" };
            Check(LibraryWindow.ExpectedPackages(new[] { loose, loose }) == 1, "loose bundle");
            Check(LibraryWindow.ExpectedPackages(new[] { pack, pack }) == 2, "archive selection");
            Check(LibraryWindow.ExpectedPackages(new[] { new PackageItem { entry = "" } }) == 1, "single package");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 2), "missing package");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 0), "unexpected package");
            var json = JsonUtility.ToJson(inspect);
            Check(LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(json), request, 1), "inspect");
            var invalid = json.Replace("\"findings\":[]", "\"findings\":null");
            Check(!LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(invalid), request, 1), "null findings JSON");
            invalid = json.Replace("\"findings\":[]", "\"unused\":[]");
            Check(!LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(invalid), request, 1), "absent findings JSON");
            Check(!LibraryWindow.ValidateInspectReply(inspect, operation, 1), "request mismatch");
            inspect.importProtocol--;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "old protocol");
            inspect.importProtocol++;
            var item = inspect.packages[0];
            item.level = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown level");
            item.level = "high";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "high cannot proceed");
            item.level = "notice";
            item.coverage = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown coverage");
            item.coverage = "partial";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "partial cannot proceed");
            item.coverage = "complete";
            item.avScan = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown scan");
            foreach (var scan in new[] { "disabled", "unsupported", "noTargets", "clean", "notDetected" })
            {
                item.avScan = scan;
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), scan);
            }
            foreach (var scan in new[] { "partial", "unavailable", "review", "detected", "blocked" })
            {
                item.avScan = scan;
                item.action = "proceed";
                Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), scan + " cannot proceed");
                item.action = "review";
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1) == (scan != "detected" && scan != "blocked"), scan + " review");
                item.action = "stop";
                Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), scan + " stop");
            }
            item.avScan = "disabled";
            item.action = "unknown";
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "unknown action");
            item.action = "proceed";
            item.findings = null;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "missing findings");
            var finding = new InspectFinding { kind = "dll", label = "DLL", count = 1, paths = new[] { "A" }, review = true };
            item.findings = new[] { finding };
            item.action = "review";
            finding.kind = "editor_script";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "old app prompts");
            inspect.skipReview = true;
            Check(LibraryWindow.CanAutoPrepare(Bridge.ReadInspectReply(JsonUtility.ToJson(inspect))), "interactive skip");
            item.coverage = "partial";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "partial always prompts");
            item.coverage = "complete";
            item.level = "high";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "high always prompts");
            item.level = "notice";
            item.avScan = "unavailable";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "missing provider prompts");
            item.avScan = "disabled";
            item.action = "stop";
            Check(!LibraryWindow.CanAutoPrepare(inspect), "never skip stop");
            item.action = "proceed";
            inspect.skipReview = false;
            finding.kind = "dll";
            Check(!InspectView.EditorGroup(finding), "DLL initially visible");
            Check(InspectView.EditorGroup(new InspectFinding { review = true, kind = "build_callback" }), "build group");
            Check(!InspectView.EditorGroup(new InspectFinding { review = true, kind = "unknown" }), "unknown initially visible");
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "inconsistent finding");
            item.action = "review";
            Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), "review");
            Check(LibraryWindow.ValidateInspectReply(Bridge.ReadInspectReply(JsonUtility.ToJson(inspect)), request, 1), "review JSON");
            item.action = "stop";
            item.coverage = "partial";
            item.level = "high";
            Check(LibraryWindow.ValidateInspectReply(inspect, request, 1), "stop preserves findings");
            finding.paths = null;
            Check(!LibraryWindow.ValidateInspectReply(inspect, request, 1), "missing paths");
            var view = new InspectView(new[] {
                new InspectPackage { action = "proceed", level = "info", coverage = "complete" },
                new InspectPackage { action = "review", level = "notice", coverage = "complete" },
                new InspectPackage { action = "stop", level = "high", coverage = "partial" },
                new InspectPackage { action = "review", level = "high", coverage = "complete" },
                new InspectPackage { action = "review", level = "notice", coverage = "partial" },
            });
            Check(view.DisplayOrder.SequenceEqual(new[] { 2, 3, 4, 1, 0 }), "risk display order");
            Check(view.SelectedIndices().SequenceEqual(new[] { 0, 1, 4 }), "high and stop initially off");
            view.SetSelected(view.DisplayOrder[0], true);
            view.SetSelected(view.DisplayOrder[1], true);
            view.SetSelected(view.DisplayOrder[3], false);
            Check(view.SelectedIndices().SequenceEqual(new[] { 0, 3, 4 }), "original selection indices");
            var prepared = new PreparedItem { name = "a.unitypackage", path = "a.unitypackage", size = 12, sha256 = new string('a', 64) };
            var reply = new PrepareReply { importProtocol = Bridge.ImportProtocol, operationId = operation, packages = new[] { prepared } };
            var now = NowMs();
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing expiry");
            reply.expiresAtMs = now - 1;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "expired prepare");
            Check(!ImportQueue.Enqueue(reply.packages, reply.expiresAtMs, "disabled", null), "reject expired queue");
            reply.expiresAtMs = now + 16 * 60 * 1000;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "unbounded expiry");
            reply.expiresAtMs = now + 60 * 1000;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing history decision");
            reply.historyState = "disabled";
            Check(LibraryWindow.ValidatePrepareReply(reply, operation, 1), "normal build with history disabled");
            reply.importProtocol--;
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "old protocol even when history disabled");
            reply.importProtocol++;
            foreach (var blocked in new[] { "unknown", "initializing", "needs_relink" })
            {
                Check(!ImportQueue.Enqueue(reply.packages, reply.expiresAtMs, blocked, "project-A"), "blocked new queue " + blocked);
                Check(!ImportQueue.Active(out _, out _, out _), "no new queue on unsafe decision");
            }
            reply.historyState = "active";
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing tracking id");
            reply.historyTrackingId = "project-A";
            Check(LibraryWindow.ValidatePrepareReply(reply, operation, 1), "prepare");
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 2), "count mismatch");
            Check(!LibraryWindow.ValidatePrepareReply(reply, request, 1), "operation mismatch");
            prepared.sha256 = "";
            Check(!LibraryWindow.ValidatePrepareReply(reply, operation, 1), "missing hash");
            Check(!ImportQueue.Enqueue(reply.packages, reply.expiresAtMs, "disabled", null), "reject queue without hash");

            var saved = "{\"historyState\":\"disabled\",\"paths\":[\"abc\"],\"names\":[\"sample\"],\"sha256s\":[\"" + new string('a', 64) +
                "\"],\"index\":0,\"expiresAtMs\":" + reply.expiresAtMs + ",\"expiresAtTicks\":" +
                (System.Diagnostics.Stopwatch.GetTimestamp() + 60 * System.Diagnostics.Stopwatch.Frequency) + "}";
            SessionState.SetString(QueueKey, saved);
            Check(ImportQueue.Active(out _, out _, out _), "valid restored queue");
            SessionState.SetString(QueueKey, saved.Replace(reply.expiresAtMs.ToString(), (now - 1).ToString()));
            Check(!ImportQueue.Active(out _, out _, out _), "expired restored queue");
            SessionState.SetString(QueueKey, saved.Substring(0, saved.LastIndexOf(':') + 1) + "0}");
            Check(!ImportQueue.Active(out _, out _, out _), "expired monotonic deadline");
            var opened = saved.Replace("\"index\":0", "\"index\":0,\"opened\":true");
            SessionState.SetString(QueueKey, opened);
            ImportQueue.Finished("other", "completed");
            ImportQueue.Finished("other", "cancelled");
            Check(SessionState.GetString(QueueKey, "") == opened, "ignore other package callbacks");
            ImportQueue.Finished(@"C:\stage\abc.unitypackage", "completed");
            var marked = SessionState.GetString(QueueKey, "");
            Check(marked.Contains("\"completed\":true") && marked.Contains("\"index\":0"), "completion persisted before advancing");
            ImportQueue.Finished("abc", "failed");
            Check(SessionState.GetString(QueueKey, "") == marked, "first terminal result wins");
            foreach (var outcome in new[] { "failed", "cancelled" })
            {
                SessionState.SetString(QueueKey, opened);
                ImportQueue.Finished("abc", outcome);
                Check(!ImportQueue.Active(out _, out _, out _) && ImportQueue.ConsumeStopMessage() != null,
                    "stop on " + outcome);
            }
            double since = -1;
            Check(!ImportQueue.Settled(1, false, ref since), "do not open at completion callback");
            Check(!ImportQueue.Settled(4, true, ref since), "compilation resets quiet time");
            Check(!ImportQueue.Settled(5, false, ref since) && !ImportQueue.Settled(5.9, false, ref since) &&
                ImportQueue.Settled(6, false, ref since), "wait for consecutive idle time after compilation");
            Check(ImportQueue.DesktopStamp("unrelated.unitypackage") == null &&
                ImportQueue.DesktopStamp("VRCLibMan-" + new string('z', 32) + "-foo") == null, "reject unrelated names");
            SessionState.SetString(QueueKey, "{}");
            Check(!ImportQueue.Active(out _, out _, out _), "invalid queue");
            Check(SessionState.GetString(QueueKey, "") == "{}", "OnGUI read preserves state");
            SessionState.EraseString(QueueKey);

            // --- Expanded contract checks for continuous import, notifications, and edge cases ---

            // 1. DesktopStamp parsing edge cases.
            var validStamp = "0123456789abcdef0123456789abcdef";
            Check(ImportQueue.DesktopStamp(@"C:\stage\春服 (v2.1)-VRCLibMan-" + validStamp + ".unitypackage") == validStamp,
                "readable name precedes the stamp in new desktop handoffs");
            Check(ImportQueue.DesktopStamp("Ribbon-VRCLibMan-" + validStamp) == validStamp,
                "new receipt name without extension");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + validStamp + "-") == null &&
                ImportQueue.DesktopStamp("-VRCLibMan-" + validStamp) == null,
                "reject missing labels on either side of stamp");
            Check(ImportQueue.DesktopStamp("Ribbon-VRCLibMan-" + validStamp.ToUpperInvariant()) == null &&
                ImportQueue.DesktopStamp("VRCLibMan-" + validStamp.ToUpperInvariant() + "-Ribbon") == null,
                "accept only stamps in the format sent by the app");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + validStamp + "-Outfit.1.unitypackage") == validStamp,
                "stamp from filename with dot");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + validStamp + "-Outfit.1") == validStamp,
                "stamp from stem only");
            Check(ImportQueue.DesktopStamp(@"C:\Users\Test\Temp\VRCLibMan-" + validStamp + "-衣装 (v2).unitypackage") == validStamp,
                "stamp from Windows path with Unicode and spaces");
            Check(ImportQueue.DesktopStamp("/tmp/stage/VRCLibMan-" + validStamp + "-Item.UNITYPACKAGE") == validStamp,
                "stamp from Unix path with uppercase extension");
            Check(ImportQueue.DesktopStamp(null) == null && ImportQueue.DesktopStamp("") == null,
                "reject null and empty stamp");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + new string('a', 31) + "-short") == null,
                "reject 31-char stamp");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + new string('a', 33) + "-long") == null,
                "reject 33-char stamp");
            Check(ImportQueue.DesktopStamp("VRCLibMan-" + validStamp) == null,
                "reject missing dash after stamp");
            Check(ImportQueue.DesktopStamp("vrclibman-" + validStamp + "-lower") == null,
                "reject lowercase VRCLibMan prefix");
            Check(ImportQueue.DesktopStamp("copy-VRCLibMan-" + validStamp + "-mid") == null,
                "reject non-leading VRCLibMan prefix");

            // 2. DesktopResult payload schema matches Rust Receipt (#[serde(deny_unknown_fields)]).
            var desktopResultType = typeof(ImportQueue).GetNestedType("DesktopResult", BindingFlags.NonPublic);
            Check(desktopResultType != null, "DesktopResult nested type exists");
            var fieldNames = desktopResultType.GetFields(BindingFlags.Public | BindingFlags.Instance)
                .Select(f => f.Name).OrderBy(n => n).ToArray();
            Check(fieldNames.SequenceEqual(new[] { "outcome", "pid", "stamp" }),
                "DesktopResult has exact fields {stamp, pid, outcome}");
            int currentPid;
            using (var proc = System.Diagnostics.Process.GetCurrentProcess()) currentPid = proc.Id;
            foreach (var outcome in new[] { "completed", "cancelled", "failed" })
            {
                var payload = BuildExpectedDesktopResultJson(validStamp, currentPid, outcome);
                var expected = "{\"stamp\":\"" + validStamp + "\",\"pid\":" + currentPid + ",\"outcome\":\"" + outcome + "\"}";
                Check(payload == expected, "DesktopResult JSON shape for " + outcome);
            }

            // 3. Without token (Unity integration off), Finished never queues DesktopKey for HTTP post.
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            ImportQueue.Finished("VRCLibMan-" + validStamp + "-DesktopItem.unitypackage", "cancelled");
            Check(SessionState.GetString(DesktopKey, "") == "" && !ImportQueue.ConsumeCompleted(),
                "no DesktopKey or rescan on desktop cancel without token");
            ImportQueue.Finished("VRCLibMan-" + validStamp + "-DesktopItem.unitypackage", "failed");
            Check(SessionState.GetString(DesktopKey, "") == "" && !ImportQueue.ConsumeCompleted(),
                "no DesktopKey or rescan on desktop failure without token");
            ImportQueue.Finished("VRCLibMan-" + validStamp + "-DesktopItem.unitypackage", "completed");
            Check(SessionState.GetString(DesktopKey, "") == "" && ImportQueue.ConsumeCompleted(),
                "no DesktopKey without token, but completed requests rescan");

            // 4. Unrelated same-name notifications & multi-item queue boundaries.
            var dummySha = new string('a', 64);
            var twoItemOpened = BuildQueueJson(
                new[] { @"C:\stage\package-first111.unitypackage", @"C:\stage\package-second222.unitypackage" },
                new[] { "CommonName.unitypackage", "CommonName.unitypackage" },
                new[] { dummySha, dummySha },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.SetString(QueueKey, twoItemOpened);
            // Display name matches ("CommonName"), but staged filename stem differs ("package-first111").
            ImportQueue.Finished("CommonName", "completed");
            ImportQueue.Finished("CommonName", "cancelled");
            ImportQueue.Finished("CommonName", "failed");
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened,
                "ignore unrelated callback matching display name instead of staged stem");
            // Next queued item's stem arrives while index 0 is active.
            ImportQueue.Finished("package-second222", "completed");
            ImportQueue.Finished("package-second222", "cancelled");
            ImportQueue.Finished("package-second222", "failed");
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened,
                "ignore callback for next queued item while waiting for current");
            // Case mismatch rejected (Ordinal comparison).
            ImportQueue.Finished("PACKAGE-FIRST111", "completed");
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened,
                "case mismatch ignored on staged stem");
            foreach (var result in new[] { "completed", "cancelled", "failed" })
                ImportQueue.Finished(@"C:\other\package-first111", result);
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened,
                "same filename from another directory cannot advance or cancel an active import");
            ImportQueue.Finished("C:/stage/package-first111", "completed");
            Check(SessionState.GetString(QueueKey, "").Contains("\"completed\":true"),
                "full paths with Unity separators match Windows staged paths");
            SessionState.SetString(QueueKey, twoItemOpened);
            // Reject Enqueue while another queue is active.
            var validPrepared = new PreparedItem { name = "x", path = "x.unitypackage", size = 1, sha256 = dummySha };
            Check(!ImportQueue.Enqueue(new[] { validPrepared }, NowMs() + 60000, "disabled", null),
                "reject Enqueue while queue active");
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened,
                "rejected Enqueue preserves active queue");

            // Same stem BEFORE opened/opening (verifying phase) must be ignored.
            var preOpenState = BuildQueueJson(
                new[] { @"C:\stage\package-first111.unitypackage" },
                new[] { "Item1" },
                new[] { dummySha },
                index: 0, opening: false, opened: false, completed: false);
            SessionState.SetString(QueueKey, preOpenState);
            ImportQueue.Finished("package-first111", "completed");
            ImportQueue.Finished("package-first111", "cancelled");
            ImportQueue.Finished("package-first111", "failed");
            Check(SessionState.GetString(QueueKey, "") == preOpenState,
                "ignore same-stem callbacks before item is opened");
            Check(ImportQueue.Active(out var pos, out var total, out var cur, out var verifying) &&
                pos == 1 && total == 1 && cur == "Item1" && verifying,
                "Active reports verifying=true before opened");

            // Same stem AFTER completed must ignore late cancel/fail.
            SessionState.SetString(QueueKey, twoItemOpened);
            ImportQueue.Finished("package-first111", "completed");
            var completedState = SessionState.GetString(QueueKey, "");
            Check(completedState.Contains("\"completed\":true") && completedState.Contains("\"index\":0"),
                "multi-item completion persisted at index 0");
            ImportQueue.Finished("package-first111", "cancelled");
            ImportQueue.Finished("package-first111", "failed");
            Check(SessionState.GetString(QueueKey, "") == completedState && ImportQueue.ConsumeStopMessage() == null,
                "late cancel and fail after completion are ignored");

            // Cancel and fail on multi-item queue stop ALL remaining items and report Japanese reason.
            SessionState.SetString(QueueKey, twoItemOpened);
            ImportQueue.Finished("package-first111", "cancelled");
            var cancelMsg = ImportQueue.ConsumeStopMessage();
            Check(!ImportQueue.Active(out _, out _, out _) && !ImportQueue.ConsumeCompleted() &&
                cancelMsg != null && cancelMsg.Contains("CommonName.unitypackage") && cancelMsg.Contains("キャンセル"),
                "cancel stops multi-item queue with item name and Japanese reason");
            SessionState.SetString(QueueKey, twoItemOpened);
            ImportQueue.Finished("package-first111", "failed");
            var failMsg = ImportQueue.ConsumeStopMessage();
            Check(!ImportQueue.Active(out _, out _, out _) && !ImportQueue.ConsumeCompleted() &&
                failMsg != null && failMsg.Contains("CommonName.unitypackage") && failMsg.Contains("失敗"),
                "failure stops multi-item queue with item name and Japanese reason");

            // User manual stop (Clear) erases queue and requests project rescan without stop error.
            SessionState.SetString(QueueKey, twoItemOpened);
            ImportQueue.Clear();
            Check(!ImportQueue.Active(out _, out _, out _) && ImportQueue.ConsumeCompleted() &&
                ImportQueue.ConsumeStopMessage() == null,
                "Clear stops remaining queue and requests rescan");

            // opening=true without issuing (simulating crash/reload mid-ImportPackage) stops safely.
            var stuckOpening = BuildQueueJson(
                new[] { @"C:\stage\package-first111.unitypackage" },
                new[] { "Item1" },
                new[] { dummySha },
                index: 0, opening: true, opened: false, completed: false);
            SessionState.SetString(QueueKey, stuckOpening);
            Check(!ImportQueue.Active(out _, out _, out _), "opening=true without issuing not active");
            Check(SessionState.GetString(QueueKey, "") == stuckOpening, "Active read does not mutate opening=true");
            ImportQueue.Finished("other", "completed"); // triggers Load(stopOnInvalid: true)
            var openingStop = ImportQueue.ConsumeStopMessage();
            Check(SessionState.GetString(QueueKey, "") == "" && openingStop != null && openingStop.Contains("停止"),
                "opening=true without issuing stops queue safely");

            // NeedsManualAdvance and OpenNext guard.
            SessionState.SetString(QueueKey, twoItemOpened);
            Check(!ImportQueue.NeedsManualAdvance, "NeedsManualAdvance false before window wait");
            ImportQueue.OpenNext();
            Check(SessionState.GetString(QueueKey, "") == twoItemOpened, "OpenNext no-op when NeedsManualAdvance is false");
            Check(typeof(EditorWindow).Assembly.GetType("UnityEditor.PackageImport") != null,
                "UnityEditor.PackageImport type detected on Unity 2022.3");

            SessionState.EraseString(QueueKey);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);
        }

        // --- Phase 1: Real Unity text-only ExportPackage -> ImportPackage round-trip ---
        static void StartPhase1TextRoundTrip()
        {
            AssertDisposableTestProject(true);
            const string asset = "Assets/VRCLibManFixture.txt";
            var fixture = "VRCLibMan-" + TextStamp + "-Fixture.1.unitypackage";
            var path = ProjectFile(fixture);
            AssetDatabase.ExportPackage(asset, path, ExportPackageOptions.Default);
            Check(File.Exists(path) && AssetDatabase.DeleteAsset(asset), "prepare text round-trip");
            var queueJson = BuildQueueJson(
                new[] { path },
                new[] { "Fixture.1.unitypackage" },
                new[] { Sha256File(path) },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.SetString(QueueKey, queueJson);
            string reported = null;
            void OnCompleted(string name) { reported = name; }
            var deadline = EditorApplication.timeSinceStartup + 30;
            void Watch()
            {
                if (EditorApplication.timeSinceStartup < deadline &&
                    (reported == null || !File.Exists(asset) || ImportQueue.Active(out _, out _, out _)))
                    return;
                EditorApplication.update -= Watch;
                AssetDatabase.importPackageCompleted -= OnCompleted;
                try
                {
                    Check(reported != null, "Phase 1 text importPackageCompleted fired");
                    Check(ImportQueue.DesktopStamp(reported) == TextStamp,
                        "Unity callback preserves handoff stamp (" + reported + ")");
                    Check(File.Exists(asset), "fixture imported");
                    Check(ImportQueue.ConsumeCompleted(), "real Unity completion advanced queue");
                    Log("Phase 1 passed (text round-trip): reported=" + reported + ", checks=" + Checks);
                    StartPhase1bUnicodeFilenameRoundTrip();
                }
                catch (Exception e)
                {
                    Fail(e);
                }
            }
            AssetDatabase.importPackageCompleted += OnCompleted;
            EditorApplication.update += Watch;
            AssetDatabase.ImportPackage(path, false);
        }

        // --- Phase 1b: Real Unity importPackageCompleted with Japanese + spaces + parens filename ---
        static void StartPhase1bUnicodeFilenameRoundTrip()
        {
            AssertDisposableTestProject(true);
            const string asset = "Assets/VRCLibManFixture.txt";
            var fixture = "VRCLibMan-" + UnicodeTextStamp + "-衣装 テスト (v1.2).unitypackage";
            var path = ProjectFile(fixture);
            AssetDatabase.ExportPackage(asset, path, ExportPackageOptions.Default);
            Check(File.Exists(path) && AssetDatabase.DeleteAsset(asset), "prepare Unicode text round-trip");
            var queueJson = BuildQueueJson(
                new[] { path },
                new[] { "衣装 テスト (v1.2).unitypackage" },
                new[] { Sha256File(path) },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.SetString(QueueKey, queueJson);
            string reported = null;
            void OnCompleted(string name) { reported = name; }
            var deadline = EditorApplication.timeSinceStartup + 30;
            void Watch()
            {
                if (EditorApplication.timeSinceStartup < deadline &&
                    (reported == null || !File.Exists(asset) || ImportQueue.Active(out _, out _, out _)))
                    return;
                EditorApplication.update -= Watch;
                AssetDatabase.importPackageCompleted -= OnCompleted;
                try
                {
                    Check(reported != null, "Phase 1b Unicode importPackageCompleted fired");
                    Check(ImportQueue.DesktopStamp(reported) == UnicodeTextStamp,
                        "Unity callback preserves handoff stamp with Unicode/spaces filename (" + reported + ")");
                    Check(File.Exists(asset), "Unicode fixture imported");
                    Check(ImportQueue.ConsumeCompleted(), "Unicode real Unity completion advanced queue");
                    Log("Phase 1b passed (Unicode filename round-trip): reported=" + reported + ", checks=" + Checks);
                    StartPhase2CorruptFailure();
                }
                catch (Exception e)
                {
                    Fail(e);
                }
            }
            AssetDatabase.importPackageCompleted += OnCompleted;
            EditorApplication.update += Watch;
            AssetDatabase.ImportPackage(path, false);
        }

        // --- Phase 2: Real Unity importPackageFailed on corrupt .unitypackage ---
        static void StartPhase2CorruptFailure()
        {
            AssertDisposableTestProject(true);
            var corruptPath = ProjectFile("VRCLibMan-" + CorruptStamp + "-CorruptFixture.unitypackage");
            var secondPath = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
            Check(File.Exists(corruptPath) && File.Exists(secondPath), "Phase 2 fixtures exist");
            Check(!File.Exists("Assets/VRCLibManAfterReload.txt"), "AfterReload asset not yet imported");

            var queueJson = BuildQueueJson(
                new[] { corruptPath, secondPath },
                new[] { "CorruptFixture.unitypackage", "AfterReload.unitypackage" },
                new[] { Sha256File(corruptPath), Sha256File(secondPath) },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.SetString(QueueKey, queueJson);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);

            string failedName = null;
            string failedReason = null;
            void OnFailed(string name, string reason)
            {
                failedName = name;
                failedReason = reason;
            }
            var deadline = EditorApplication.timeSinceStartup + 20;
            void Watch()
            {
                if (EditorApplication.timeSinceStartup < deadline && failedName == null)
                    return;
                EditorApplication.update -= Watch;
                AssetDatabase.importPackageFailed -= OnFailed;
                try
                {
                    Log("Phase 2 importPackageFailed: name=" + (failedName ?? "<null>") +
                        ", reason=" + (failedReason ?? "<null>"));
                    Check(failedName != null, "real Unity importPackageFailed fired on corrupt archive");
                    Check(ImportQueue.DesktopStamp(failedName) == CorruptStamp,
                        "importPackageFailed callback preserves handoff stamp (" + failedName + ")");
                    Check(!ImportQueue.Active(out _, out _, out _),
                        "real importPackageFailed stops multi-item queue");
                    var stopMsg = ImportQueue.ConsumeStopMessage();
                    Check(stopMsg != null && stopMsg.Contains("CorruptFixture.unitypackage") && stopMsg.Contains("失敗"),
                        "real importPackageFailed records Japanese stop message (" + stopMsg + ")");
                    Check(!ImportQueue.ConsumeCompleted(),
                        "failed import does not mark queue completed");
                    Check(!File.Exists("Assets/VRCLibManAfterReload.txt"),
                        "second item was not imported after first item failed");
                    Log("Phase 2 passed (real importPackageFailed): checks=" + Checks);
                    StartPhase3ScriptCompileAndReload();
                }
                catch (Exception e)
                {
                    Fail(e);
                }
            }
            AssetDatabase.importPackageFailed += OnFailed;
            EditorApplication.update += Watch;
            AssetDatabase.ImportPackage(corruptPath, false);
        }

        // --- Phase 3: Real C# script import -> compilation + Domain Reload -> post-reload completion & Advance ---
        static void StartPhase3ScriptCompileAndReload()
        {
            AssertDisposableTestProject(true);
            var script1Path = ProjectFile("VRCLibMan-" + Script1Stamp + "-ScriptFixture.1.unitypackage");
            var afterPath = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
            Check(File.Exists(script1Path) && File.Exists(afterPath), "Phase 3 fixtures exist");
            Check(!File.Exists("Assets/VRCLibManScriptFixture1.cs"), "ScriptFixture1 not yet imported");
            Check(Type.GetType("VRCLibMan.BridgeTestFixture.ImportedScriptFixture1, Assembly-CSharp") == null,
                "ImportedScriptFixture1 not yet compiled");

            // Queue 2 items: [ScriptFixture.1 (opened=true), AfterReload (valid SHA-256)].
            var queueJson = BuildQueueJson(
                new[] { script1Path, afterPath },
                new[] { "ScriptFixture.1.unitypackage", "AfterReload.unitypackage" },
                new[] { Sha256File(script1Path), Sha256File(afterPath) },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.SetString(QueueKey, queueJson);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);
            SessionState.EraseString(PostReloadCallbackKey);

            SessionState.SetString(PreDomainKey, CurrentDomainId);
            SessionState.SetString(BeforeReloadKey, "");
            SessionState.SetString(PhaseKey, "Phase3WaitReload");
            SetDeadlineSeconds(60);

            AssemblyReloadEvents.beforeAssemblyReload += () =>
            {
                SessionState.SetString(BeforeReloadKey, "1");
                Log("Phase 3 beforeAssemblyReload fired; QueueKey=" + SessionState.GetString(QueueKey, ""));
            };

            EditorApplication.update += WatchPreReloadTimeout;
            AssetDatabase.ImportPackage(script1Path, false);
        }

        static void WatchPreReloadTimeout()
        {
            if (!PastDeadline()) return;
            EditorApplication.update -= WatchPreReloadTimeout;
            Fail("Timed out waiting for Domain Reload in phase " + SessionState.GetString(PhaseKey, "") +
                " (script1=" + File.Exists("Assets/VRCLibManScriptFixture1.cs") +
                ", script2=" + File.Exists("Assets/VRCLibManScriptFixture2.cs") +
                ", script3=" + File.Exists("Assets/VRCLibManScriptFixture3.cs") +
                ", script4=" + File.Exists("Assets/VRCLibManScriptFixture4.cs") +
                ", after=" + File.Exists("Assets/VRCLibManAfterReload.txt") +
                ", isCompiling=" + EditorApplication.isCompiling +
                ", isUpdating=" + EditorApplication.isUpdating +
                ", queue=" + SessionState.GetString(QueueKey, "") +
                ", desktop=" + SessionState.GetString(DesktopKey, "") +
                ", stop=" + SessionState.GetString(StoppedKey, "") + ")");
        }

        static void ResumeAfterReload()
        {
            var phase = SessionState.GetString(PhaseKey, "");
            try
            {
                AssertDisposableTestProject(true);
                var preDomain = SessionState.GetString(PreDomainKey, "");
                var beforeReload = SessionState.GetString(BeforeReloadKey, "");
                Log("Resumed after reload: phase=" + phase +
                    ", domainChanged=" + (CurrentDomainId != preDomain) +
                    ", beforeReload=" + beforeReload +
                    ", callback=" + SessionState.GetString(PostReloadCallbackKey, "") +
                    ", queue=" + SessionState.GetString(QueueKey, "") +
                    ", desktop=" + SessionState.GetString(DesktopKey, ""));

                if (phase == "Phase3WaitReload")
                {
                    Check(CurrentDomainId != preDomain && beforeReload == "1",
                        "Phase 3 real Domain Reload occurred");
                    Check(File.Exists("Assets/VRCLibManScriptFixture1.cs"),
                        "ScriptFixture1.cs extracted");
                    var compiledType = Type.GetType("VRCLibMan.BridgeTestFixture.ImportedScriptFixture1, Assembly-CSharp");
                    Check(compiledType != null && (int)compiledType.GetField("Version").GetValue(null) == 1,
                        "ScriptFixture1 compiled and loaded in new AppDomain");

                    var postCallback = SessionState.GetString(PostReloadCallbackKey, "");
                    if (!string.IsNullOrEmpty(postCallback))
                    {
                        Check(ImportQueue.DesktopStamp(postCallback) == Script1Stamp,
                            "post-reload importPackageCompleted preserved handoff stamp (" + postCallback + ")");
                    }
                    var persistedQueue = SessionState.GetString(QueueKey, "");
                    Check(persistedQueue.Contains("\"index\":0") && persistedQueue.Contains("\"completed\":true"),
                        "ImportQueue recorded completion across Domain Reload without premature advance");
                    Check(ImportQueue.Active(out var pos, out var total, out var cur) &&
                        pos == 1 && total == 2 && cur == "ScriptFixture.1.unitypackage",
                        "ImportQueue.Active reports item 1/2 immediately after reload");

                    // Late cancel/fail for item 0 right after reload must be ignored while settling.
                    ImportQueue.Finished("VRCLibMan-" + Script1Stamp + "-ScriptFixture.1", "cancelled");
                    ImportQueue.Finished("VRCLibMan-" + Script1Stamp + "-ScriptFixture.1", "failed");
                    Check(SessionState.GetString(QueueKey, "") == persistedQueue &&
                        ImportQueue.ConsumeStopMessage() == null,
                        "late cancel/fail after Domain Reload ignored while settling");

                    SessionState.SetString(PhaseKey, "Phase3WaitAdvance");
                    SetDeadlineSeconds(30);
                    EditorApplication.update += WatchPhase3Advance;
                    return;
                }

                if (phase == "Phase4DesktopReload")
                {
                    Check(CurrentDomainId != preDomain && beforeReload == "1",
                        "Phase 4 real Domain Reload occurred");
                    var compiledType = Type.GetType("VRCLibMan.BridgeTestFixture.ImportedScriptFixture2, Assembly-CSharp");
                    Check(compiledType != null && (int)compiledType.GetField("Version").GetValue(null) == 2,
                        "ScriptFixture2 compiled and loaded in new AppDomain");
                    var expectedDesktop = SessionState.GetString(ExpectedDesktopKey, "");
                    Check(SessionState.GetString(DesktopKey, "") == expectedDesktop,
                        "DesktopResult payload persisted in SessionState across Domain Reload");
                    Check(ReadStaticDesktopResult() == expectedDesktop,
                        "ImportQueue static constructor restored desktopResult across Domain Reload");
                    // Unrelated package callback must not clobber the pending DesktopResult.
                    ImportQueue.Finished("unrelated.unitypackage", "completed");
                    RecordTestReceipt(Script2Stamp, "cancelled");
                    RecordTestReceipt(Script2Stamp, "failed");
                    RecordTestReceipt(Script1Stamp, "completed");
                    Check(SessionState.GetString(DesktopKey, "") == expectedDesktop &&
                        ReadStaticDesktopResult() == expectedDesktop,
                        "late cancellations, failures and another stamp cannot replace the restored completion");
                    SessionState.SetString(PhaseKey, "Phase4WaitDesktopSettle");
                    SetDeadlineSeconds(15);
                    EditorApplication.update += WatchPhase4DesktopSettle;
                    return;
                }

                if (phase == "Phase5OpeningReload")
                {
                    Check(CurrentDomainId != preDomain && beforeReload == "1",
                        "Phase 5 real Domain Reload occurred");
                    var compiledType = Type.GetType("VRCLibMan.BridgeTestFixture.ImportedScriptFixture3, Assembly-CSharp");
                    Check(compiledType != null && (int)compiledType.GetField("Version").GetValue(null) == 3,
                        "ScriptFixture3 compiled and loaded in new AppDomain");
                    SessionState.SetString(PhaseKey, "Phase5WaitStop");
                    SetDeadlineSeconds(15);
                    EditorApplication.update += WatchPhase5OpeningStop;
                    return;
                }

                if (phase == "Phase6PreOpenReload")
                {
                    Check(CurrentDomainId != preDomain && beforeReload == "1",
                        "Phase 6 real Domain Reload occurred");
                    var compiledType = Type.GetType("VRCLibMan.BridgeTestFixture.ImportedScriptFixture4, Assembly-CSharp");
                    Check(compiledType != null && (int)compiledType.GetField("Version").GetValue(null) == 4,
                        "ScriptFixture4 compiled and loaded in new AppDomain");
                    SessionState.SetString(PhaseKey, "Phase6WaitMismatchStop");
                    SetDeadlineSeconds(20);
                    EditorApplication.update += WatchPhase6MismatchStop;
                    return;
                }

                Fail("Unexpected resume phase: " + phase);
            }
            catch (Exception e)
            {
                Fail(e);
            }
        }

        static bool phase3SawIndex1;

        static void WatchPhase3Advance()
        {
            try
            {
                var queue = SessionState.GetString(QueueKey, "");
                if (!phase3SawIndex1 && queue.Contains("\"index\":1"))
                {
                    phase3SawIndex1 = true;
                    Log("Phase 3 advanced to index 1 after post-reload settle; queue=" + queue);
                }

                var stopMsg = SessionState.GetString(StoppedKey, "");
                var active = ImportQueue.Active(out var pos, out var total, out var cur, out var verifying);
                var afterExists = File.Exists("Assets/VRCLibManAfterReload.txt");
                if (phase3SawIndex1 &&
                    ((!active && afterExists) || (active && pos == 2 && !verifying) || !string.IsNullOrEmpty(stopMsg)))
                {
                    EditorApplication.update -= WatchPhase3Advance;
                    Log("Phase 3 item 1 outcome: active=" + active + ", pos=" + pos + "/" + total +
                        ", verifying=" + verifying + ", afterExists=" + afterExists +
                        ", stopMsg=" + (stopMsg ?? "") + ", queue=" + queue);
                    Check(phase3SawIndex1, "ImportQueue advanced from index 0 to index 1 after post-reload settle");
                    Check(string.IsNullOrEmpty(stopMsg),
                        "item 1 SHA-256 verification and ImportPackage call did not fail (" + stopMsg + ")");

                    if (!active && afterExists)
                    {
                        Check(ImportQueue.ConsumeCompleted(),
                            "Phase 3 completed full 2-item queue across Domain Reload");
                        Log("Phase 3 passed (full 2-item auto-completion): checks=" + Checks);
                        StartPhase4DesktopResultAcrossReload();
                    }
                    else
                    {
                        Check(active && pos == 2 && total == 2 && !verifying &&
                            queue.Contains("\"index\":1") && queue.Contains("\"opened\":true"),
                            "Phase 3 verified item 1 SHA-256 and transitioned item 1 to opened=true");
                        Check(!ImportQueue.NeedsManualAdvance,
                            "NeedsManualAdvance stays false immediately after item 1 opened");
                        var afterPath = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
                        Log("Phase 3 item 1 reached opened=true; completing item 1 in batchmode.");
                        StartPhase3CompleteItem1(afterPath);
                    }
                    return;
                }

                if (PastDeadline())
                {
                    EditorApplication.update -= WatchPhase3Advance;
                    Fail("Phase 3 timed out waiting for advance: index1=" + phase3SawIndex1 +
                        ", active=" + active + ", pos=" + pos + ", verifying=" + verifying +
                        ", queue=" + queue + ", stop=" + stopMsg);
                }
            }
            catch (Exception e)
            {
                EditorApplication.update -= WatchPhase3Advance;
                Fail(e);
            }
        }

        static int PackageImportWindowCount()
        {
            var type = typeof(EditorWindow).Assembly.GetType("UnityEditor.PackageImport");
            return type == null ? 0 : Resources.FindObjectsOfTypeAll(type).Length;
        }

        static void ClosePackageImportWindows()
        {
            var type = typeof(EditorWindow).Assembly.GetType("UnityEditor.PackageImport");
            if (type == null) return;
            foreach (var obj in Resources.FindObjectsOfTypeAll(type))
            {
                if (obj is EditorWindow window) window.Close();
            }
        }

        static void StartPhase3CompleteItem1(string afterPath)
        {
            // ImportPackage(path, true) opens UnityEditor.PackageImport asynchronously after unpacking.
            // First confirm that ImportQueue.UpdateVerify() genuinely opened the dialog in Unity,
            // then close the headless dialog so batchmode ImportPackage can complete and settle item 1.
            var dialogDeadline = EditorApplication.timeSinceStartup + 15;
            void WaitForDialog()
            {
                var openDialogs = PackageImportWindowCount();
                if (openDialogs == 0 && EditorApplication.timeSinceStartup < dialogDeadline) return;
                EditorApplication.update -= WaitForDialog;
                try
                {
                    Log("Phase 3 item 1 PackageImport windows observed: " + openDialogs);
                    Check(openDialogs > 0, "ImportQueue.UpdateVerify() opened UnityEditor.PackageImport for item 1 after reload");
                    // Unrelated callback while PackageImport dialog is open must not affect item 1.
                    var queueBefore = SessionState.GetString(QueueKey, "");
                    ImportQueue.Finished("unrelated-package", "completed");
                    ImportQueue.Finished("unrelated-package", "cancelled");
                    Check(SessionState.GetString(QueueKey, "") == queueBefore &&
                        ImportQueue.Active(out var pos, out var total, out _, out var verifying) &&
                        pos == 2 && total == 2 && !verifying,
                        "unrelated callbacks ignored while item 1 PackageImport dialog is open");
                    ClosePackageImportWindows();
                    Check(PackageImportWindowCount() == 0, "headless PackageImport window closed");
                    // Closing the headless PackageImport window directly does not fire importPackageCancelled
                    // and must not mark item 1 completed on its own.
                    Check(ImportQueue.Active(out pos, out total, out _, out verifying) &&
                        pos == 2 && total == 2 && !verifying &&
                        SessionState.GetString(QueueKey, "") == queueBefore,
                        "closing dialog without callback does not falsely complete item 1");
                    CompleteItem1NonInteractive(afterPath);
                }
                catch (Exception e)
                {
                    Fail(e);
                }
            }
            EditorApplication.update += WaitForDialog;
        }

        static void CompleteItem1NonInteractive(string afterPath)
        {
            string reported = null;
            void OnCompleted(string name)
            {
                if (ImportQueue.DesktopStamp(name) == AfterReloadStamp) reported = name;
            }
            var deadline = EditorApplication.timeSinceStartup + 30;
            void Watch()
            {
                if (EditorApplication.timeSinceStartup < deadline &&
                    (reported == null || !File.Exists("Assets/VRCLibManAfterReload.txt") ||
                     ImportQueue.Active(out _, out _, out _)))
                {
                    return;
                }
                EditorApplication.update -= Watch;
                AssetDatabase.importPackageCompleted -= OnCompleted;
                try
                {
                    Log("Phase 3 item 1 watch done: reported=" + (reported ?? "<null>") +
                        ", file=" + File.Exists("Assets/VRCLibManAfterReload.txt") +
                        ", active=" + ImportQueue.Active(out _, out _, out _) +
                        ", dialogs=" + PackageImportWindowCount() +
                        ", queue=" + SessionState.GetString(QueueKey, "") +
                        ", stop=" + SessionState.GetString(StoppedKey, ""));
                    Check(reported != null && ImportQueue.DesktopStamp(reported) == AfterReloadStamp,
                        "Phase 3 item 1 importPackageCompleted preserved stamp");
                    Check(File.Exists("Assets/VRCLibManAfterReload.txt"),
                        "Phase 3 item 1 asset extracted after Domain Reload");
                    Check(!ImportQueue.Active(out _, out _, out _),
                        "Phase 3 2-item queue finished cleanly after Domain Reload");
                    Check(ImportQueue.ConsumeCompleted(),
                        "Phase 3 ConsumeCompleted true after full 2-item queue");
                    Check(ImportQueue.ConsumeStopMessage() == null,
                        "Phase 3 finished with no stop error");
                    Log("Phase 3 passed (full 2-item queue across compile + Domain Reload): checks=" + Checks);
                    StartPhase4DesktopResultAcrossReload();
                }
                catch (Exception e)
                {
                    Fail(e);
                }
            }
            AssetDatabase.importPackageCompleted += OnCompleted;
            EditorApplication.update += Watch;
            AssetDatabase.ImportPackage(afterPath, false);
        }

        // --- Phase 4: DesktopResult payload survives real Domain Reload and clears after post-reload settle ---
        static void StartPhase4DesktopResultAcrossReload()
        {
            AssertDisposableTestProject(true);
            var script2Path = ProjectFile("VRCLibMan-" + Script2Stamp + "-ScriptFixture.2.unitypackage");
            Check(File.Exists(script2Path), "Phase 4 ScriptFixture2 exists");
            Check(!File.Exists("Assets/VRCLibManScriptFixture2.cs"), "ScriptFixture2 not yet imported");
            Check(!Bridge.HasToken(), "Phase 4 verifies zero token file so TryPostSilent never connects to 127.0.0.1:17321");

            int currentPid;
            using (var proc = System.Diagnostics.Process.GetCurrentProcess()) currentPid = proc.Id;
            var expectedDesktop = BuildExpectedDesktopResultJson(Script2Stamp, currentPid, "completed");

            SessionState.EraseString(QueueKey);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);

            SessionState.SetString(PreDomainKey, CurrentDomainId);
            SessionState.SetString(BeforeReloadKey, "");
            SessionState.SetString(ExpectedDesktopKey, expectedDesktop);
            SessionState.SetString(PhaseKey, "Phase4DesktopReload");
            SetDeadlineSeconds(60);

            AssemblyReloadEvents.beforeAssemblyReload += () =>
            {
                SessionState.SetString(BeforeReloadKey, "1");
                var payload = SessionState.GetString(ExpectedDesktopKey, "");
                if (!string.IsNullOrEmpty(payload))
                {
                    SessionState.SetString(DesktopKey, payload);
                    Log("Phase 4 injected DesktopKey in beforeAssemblyReload: " + payload);
                }
            };

            EditorApplication.update += WatchPreReloadTimeout;
            AssetDatabase.ImportPackage(script2Path, false);
        }

        // Exercise the same persistence step used after checking the tag and token.
        // Never create credentials: the real Poll loop must have no endpoint to contact.
        static void RecordTestReceipt(string stamp, string outcome)
        {
            if (Bridge.HasToken() || !Application.isBatchMode)
                throw new InvalidOperationException("Desktop receipts require the isolated bridge test");
            var remember = typeof(ImportQueue).GetMethod("RememberDesktopResult", BindingFlags.Static | BindingFlags.NonPublic);
            remember.Invoke(null, new object[] { stamp, outcome });
        }

        static string pendingStop;

        static void WatchPhase4DesktopSettle()
        {
            try
            {
                var desktop = SessionState.GetString(DesktopKey, "");
                if (desktop == "")
                {
                    Check(ReadStaticDesktopResult() == "", "ImportQueue cleared static desktopResult after post-reload settle");
                    if (pendingStop == null)
                        Check(ImportQueue.ConsumeCompleted(), "desktop completion requests a rescan");
                    else
                        Check(!ImportQueue.ConsumeCompleted(), "desktop " + pendingStop + " must not request a rescan");

                    if (pendingStop != "failed")
                    {
                        pendingStop = pendingStop == null ? "cancelled" : "failed";
                        RecordTestReceipt(Script1Stamp, pendingStop);
                        RecordTestReceipt(Script1Stamp, "completed");
                        int pid;
                        using (var process = System.Diagnostics.Process.GetCurrentProcess()) pid = process.Id;
                        var expected = BuildExpectedDesktopResultJson(Script1Stamp, pid, pendingStop);
                        Check(SessionState.GetString(DesktopKey, "") == expected && ReadStaticDesktopResult() == expected,
                            "late completion cannot replace desktop " + pendingStop);
                        SetDeadlineSeconds(15);
                        return;
                    }
                    EditorApplication.update -= WatchPhase4DesktopSettle;
                    Log("Phase 4 passed (DesktopResult survival & post-reload settle): checks=" + Checks);
                    StartPhase5OpeningAcrossReload();
                    return;
                }
                if (PastDeadline())
                {
                    EditorApplication.update -= WatchPhase4DesktopSettle;
                    Fail("Phase 4 timed out waiting for DesktopKey settle: desktop=" + desktop);
                }
            }
            catch (Exception e)
            {
                EditorApplication.update -= WatchPhase4DesktopSettle;
                Fail(e);
            }
        }

        // --- Phase 5: opening=true persisted across real Domain Reload must stop queue safely ---
        static void StartPhase5OpeningAcrossReload()
        {
            AssertDisposableTestProject(true);
            var script3Path = ProjectFile("VRCLibMan-" + Script3Stamp + "-ScriptFixture.3.unitypackage");
            Check(File.Exists(script3Path), "Phase 5 ScriptFixture3 exists");
            Check(!File.Exists("Assets/VRCLibManScriptFixture3.cs"), "ScriptFixture3 not yet imported");

            var dummySha = new string('a', 64);
            var openingJson = BuildQueueJson(
                new[] { @"C:\stage\package-midopen.unitypackage" },
                new[] { "MidOpen.unitypackage" },
                new[] { dummySha },
                index: 0, opening: true, opened: false, completed: false);

            SessionState.EraseString(QueueKey);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);

            SessionState.SetString(PreDomainKey, CurrentDomainId);
            SessionState.SetString(BeforeReloadKey, "");
            SessionState.SetString(BeforeReloadStateKey, openingJson);
            SessionState.SetString(PhaseKey, "Phase5OpeningReload");
            SetDeadlineSeconds(60);

            AssemblyReloadEvents.beforeAssemblyReload += () =>
            {
                SessionState.SetString(BeforeReloadKey, "1");
                var stateToInject = SessionState.GetString(BeforeReloadStateKey, "");
                if (!string.IsNullOrEmpty(stateToInject))
                {
                    SessionState.SetString(QueueKey, stateToInject);
                    SessionState.EraseString(BeforeReloadStateKey);
                }
            };

            EditorApplication.update += WatchPreReloadTimeout;
            AssetDatabase.ImportPackage(script3Path, false);
        }

        static void WatchPhase5OpeningStop()
        {
            try
            {
                var stopMsg = ImportQueue.ConsumeStopMessage();
                if (stopMsg != null)
                {
                    EditorApplication.update -= WatchPhase5OpeningStop;
                    Log("Phase 5 stop message after reload: " + stopMsg);
                    Check(!ImportQueue.Active(out _, out _, out _), "Phase 5 queue stopped");
                    Check(SessionState.GetString(QueueKey, "") == "", "Phase 5 QueueKey erased");
                    Check(stopMsg.Contains("安全のため取り込みを停止しました"),
                        "Phase 5 stopped with safety message for opening=true across reload");
                    Check(!ImportQueue.ConsumeCompleted(), "Phase 5 did not mark Completed");
                    Log("Phase 5 passed (opening=true across reload safe-stop): checks=" + Checks);
                    StartPhase6PreOpenResumeAndMismatchStop();
                    return;
                }
                if (PastDeadline())
                {
                    EditorApplication.update -= WatchPhase5OpeningStop;
                    Fail("Phase 5 timed out waiting for opening=true stop: queue=" +
                        SessionState.GetString(QueueKey, ""));
                }
            }
            catch (Exception e)
            {
                EditorApplication.update -= WatchPhase5OpeningStop;
                Fail(e);
            }
        }

        // --- Phase 6: pre-open (opened=false) resumes BeginVerifyCurrent() after real Domain Reload
        // and stops safely when SHA-256 does not match ---
        static void StartPhase6PreOpenResumeAndMismatchStop()
        {
            AssertDisposableTestProject(true);
            var script4Path = ProjectFile("VRCLibMan-" + Script4Stamp + "-ScriptFixture.4.unitypackage");
            var afterPath = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
            Check(File.Exists(script4Path) && File.Exists(afterPath), "Phase 6 fixtures exist");
            Check(!File.Exists("Assets/VRCLibManScriptFixture4.cs"), "ScriptFixture4 not yet imported");

            var wrongSha = new string('0', 64);
            Check(Sha256File(afterPath) != wrongSha, "tampered SHA-256 differs from actual");
            var preOpenJson = BuildQueueJson(
                new[] { afterPath },
                new[] { "TamperedAfterReload.unitypackage" },
                new[] { wrongSha },
                index: 0, opening: false, opened: false, completed: false);

            SessionState.EraseString(QueueKey);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);

            SessionState.SetString(PreDomainKey, CurrentDomainId);
            SessionState.SetString(BeforeReloadKey, "");
            SessionState.EraseBool("BridgeTests.Retired");
            preOpenJson = preOpenJson.Replace("\"historyState\":\"disabled\"",
                "\"historyState\":\"active\",\"historyTrackingId\":\"test-project\",\"importId\":\"old-id\",\"beforePointId\":\"old-point\"");
            var originalRetire = ImportQueue.RetireUnopened;
            var originalStatus = ImportQueue.QueryHistory;
            var historyOn = true;
            var probes = 0;
            ImportQueue.QueryHistory = () =>
            {
                probes++;
                return System.Threading.Tasks.Task.FromResult(new HistoryStatusResult {
                    Kind = HistoryStatusKind.Inactive, HistoryEnabled = historyOn,
                    ProjectState = historyOn ? "untracked" : "disabled"
                });
            };
            var attempts = 0;
            ImportQueue.RetireUnopened = (tracking, id, point, names) =>
            {
                Check(id == "old-id" && tracking == "test-project" && point == "old-point", "retain stopped plan");
                return System.Threading.Tasks.Task.FromResult(++attempts == 1 ? HistoryCoordinator.PlanResult.Retry : HistoryCoordinator.PlanResult.Accepted);
            };
            for (var i = 0; i < 3; i++)
            {
                SessionState.SetString(QueueKey, preOpenJson);
                Check(ImportQueue.StopBeforeOpen(i == 0, () => i == 1, i == 2, "test"), "abort before ImportPackage");
                Check(SessionState.GetString(QueueKey, "") == "", "no queue to replay");
                ImportQueue.FlushUnopened(100 + i * 20);
                ImportQueue.ReloadPending();
                ImportQueue.FlushUnopened(111 + i * 20);
                Check(attempts == i + 2, "close once after retry");
            }
            foreach (var field in new[] { "opening", "opened" })
            {
                SessionState.SetString(QueueKey, preOpenJson.Replace("\"" + field + "\":false", "\"" + field + "\":true"));
                ImportQueue.StopBeforeOpen(true, () => false, false, "test");
                ImportQueue.FlushUnopened(200);
                Check(attempts == 4, "never retire " + field);
            }
            ImportQueue.RetireUnopened = (tracking, id, point, names) =>
            {
                attempts++;
                return System.Threading.Tasks.Task.FromResult(HistoryCoordinator.PlanResult.Rejected);
            };
            var pendingKey = ImportQueue.PendingKey;
            foreach (var invalid in new[] { "{\"items\":[", "{\"items\":[{},null]}" })
            {
                EditorPrefs.SetString(pendingKey, invalid);
                ImportQueue.ReloadPending();
                ImportQueue.FlushUnopened(220);
                Check(!EditorPrefs.HasKey(pendingKey) && attempts == 4, "corrupt pending data isolated");
            }
            SessionState.SetString(QueueKey, preOpenJson);
            ImportQueue.StopBeforeOpen(true, () => false, false, "test");
            ImportQueue.FlushUnopened(240);
            ImportQueue.ReloadPending();
            ImportQueue.FlushUnopened(280);
            Check(attempts == 5 && !EditorPrefs.HasKey(pendingKey), "permanent refusal stops retry");
            // A disconnected POST, global disable for 45 virtual seconds, then
            // re-enable while the project itself remains untracked.
            var closes = 0;
            ImportQueue.RetireUnopened = (tracking, id, point, names) =>
            {
                Check(id == "old-id" && point == "old-point" && tracking == "test-project", "same pending ID");
                closes++;
                return System.Threading.Tasks.Task.FromResult(closes == 1 ? HistoryCoordinator.PlanResult.Retry :
                    closes == 2 ? HistoryCoordinator.PlanResult.Paused : HistoryCoordinator.PlanResult.Accepted);
            };
            SessionState.SetString(QueueKey, preOpenJson);
            ImportQueue.StopBeforeOpen(true, () => false, false, "test");
            ImportQueue.FlushUnopened(300);
            historyOn = false;
            var before = probes;
            ImportQueue.ReloadPending();
            for (var second = 301; second <= 345; second++) ImportQueue.FlushUnopened(second);
            Check(closes == 1 && probes - before == 3 && EditorPrefs.HasKey(pendingKey), "disabled: status only, no POST");
            historyOn = true;
            ImportQueue.FlushUnopened(355);
            Check(closes == 2 && EditorPrefs.HasKey(pendingKey), "disable during POST preserves intent");
            ImportQueue.FlushUnopened(369);
            Check(closes == 2, "pause after disabled reply");
            ImportQueue.FlushUnopened(370);
            ImportQueue.ReloadPending();
            ImportQueue.FlushUnopened(400);
            Check(closes == 3 && !EditorPrefs.HasKey(pendingKey), "one successful close, retry stopped");
            Check(SessionState.GetString(QueueKey, "") == "", "no package replay on resume");
            ImportQueue.QueryHistory = originalStatus;
            ImportQueue.RetireUnopened = originalRetire;
            SessionState.EraseString(StoppedKey);
            SessionState.SetString(BeforeReloadStateKey, preOpenJson);
            SessionState.SetString(PhaseKey, "Phase6PreOpenReload");
            SetDeadlineSeconds(60);

            AssemblyReloadEvents.beforeAssemblyReload += () =>
            {
                SessionState.SetString(BeforeReloadKey, "1");
                var stateToInject = SessionState.GetString(BeforeReloadStateKey, "");
                if (!string.IsNullOrEmpty(stateToInject))
                {
                    SessionState.SetString(QueueKey, stateToInject);
                    SessionState.EraseString(BeforeReloadStateKey);
                }
            };

            EditorApplication.update += WatchPreReloadTimeout;
            AssetDatabase.ImportPackage(script4Path, false);
        }

        static void WatchPhase6MismatchStop()
        {
            try
            {
                var stopMsg = ImportQueue.ConsumeStopMessage();
                if (stopMsg != null)
                {
                    EditorApplication.update -= WatchPhase6MismatchStop;
                    Log("Phase 6 stop message after reload: " + stopMsg);
                    Check(!ImportQueue.Active(out _, out _, out _), "Phase 6 queue stopped on SHA-256 mismatch");
                    Check(SessionState.GetString(QueueKey, "") == "", "Phase 6 QueueKey erased");
                    Check(stopMsg.Contains("TamperedAfterReload.unitypackage") && stopMsg.Contains("一致しない"),
                        "Phase 6 resumed verification after reload and stopped on SHA-256 mismatch");
                    Check(SessionState.GetBool("BridgeTests.Retired", false), "unopened plan retired before fresh verification");
                    Check(!ImportQueue.ConsumeCompleted(), "Phase 6 did not mark Completed");
                    Log("Phase 6 passed (post-reload resume + SHA-256 mismatch stop): checks=" + Checks);
                    StartPhase7WindowWaitTimeoutStop();
                    return;
                }
                if (PastDeadline())
                {
                    EditorApplication.update -= WatchPhase6MismatchStop;
                    Fail("Phase 6 timed out waiting for SHA-256 mismatch stop: queue=" +
                        SessionState.GetString(QueueKey, ""));
                }
            }
            catch (Exception e)
            {
                EditorApplication.update -= WatchPhase6MismatchStop;
                Fail(e);
            }
        }

        // --- Phase 7: opened=true without PackageImport window stops safely after WindowWaitSeconds (15s) ---
        static void StartPhase7WindowWaitTimeoutStop()
        {
            AssertDisposableTestProject(true);
            var afterPath = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
            var queueJson = BuildQueueJson(
                new[] { afterPath },
                new[] { "UnseenDialog.unitypackage" },
                new[] { Sha256File(afterPath) },
                index: 0, opening: false, opened: true, completed: false);
            SessionState.EraseString(DesktopKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);
            SessionState.SetString(QueueKey, queueJson);
            SessionState.SetString(PhaseKey, "Phase7WindowWait");
            SetDeadlineSeconds(25);
            EditorApplication.update += WatchPhase7WindowWaitStop;
        }

        static void WatchPhase7WindowWaitStop()
        {
            try
            {
                var stopMsg = ImportQueue.ConsumeStopMessage();
                if (stopMsg != null)
                {
                    EditorApplication.update -= WatchPhase7WindowWaitStop;
                    Log("Phase 7 window-wait stop message: " + stopMsg);
                    Check(!ImportQueue.Active(out _, out _, out _), "Phase 7 queue stopped after WindowWaitSeconds");
                    Check(SessionState.GetString(QueueKey, "") == "", "Phase 7 QueueKey erased");
                    Check(stopMsg.Contains("Import 画面の表示や取り込みの終了を確認できません"),
                        "Phase 7 stopped with missing-dialog safety message");
                    Check(!ImportQueue.ConsumeCompleted(), "Phase 7 did not mark Completed");

                    CheckDisconnectedImport(0);
                    return;
                }
                if (PastDeadline())
                {
                    EditorApplication.update -= WatchPhase7WindowWaitStop;
                    Fail("Phase 7 timed out waiting for WindowWaitSeconds stop: queue=" +
                        SessionState.GetString(QueueKey, ""));
                }
            }
            catch (Exception e)
            {
                EditorApplication.update -= WatchPhase7WindowWaitStop;
                Fail(e);
            }
        }

        // Resume just after the ledger confirms a plan. The captured probe is
        // mocked, but the second file check and final status request are real queue steps.
        static void CheckLateHistoryChange(PreparedItem item)
        {
            var flags = BindingFlags.Static | BindingFlags.NonPublic;
            var queue = typeof(ImportQueue);
            var job = queue.GetNestedType("VerifyJob", BindingFlags.NonPublic);
            var pending = Activator.CreateInstance(job, true);
            job.GetField("Generation").SetValue(pending, queue.GetField("verifyGeneration", flags).GetValue(null));
            job.GetField("Path").SetValue(pending, item.path);
            job.GetField("Name").SetValue(pending, item.name);
            job.GetField("ExpectedSha256").SetValue(pending, item.sha256);
            queue.GetField("beforeImportPendingJob", flags).SetValue(null, pending);
            queue.GetField("beforeImportLedgerTask", flags).SetValue(null,
                System.Threading.Tasks.Task.FromResult(HistoryCoordinator.PlanResult.Accepted));
            var state = BuildQueueJson(new[] { item.path }, new[] { item.name }, new[] { item.sha256 })
                .Replace("\"historyState\":\"disabled\"",
                    "\"historyState\":\"active\",\"historyTrackingId\":\"project-A\",\"beforePointId\":\"saved\",\"importId\":\"late\"");
            SessionState.SetString(QueueKey, state);
            Check(ImportQueue.PreparationMessage.Contains("取り込み予定"), "ledger waiting message");
        }

        static void CheckDisconnectedImport(int step)
        {
            var path = ProjectFile("VRCLibMan-" + AfterReloadStamp + "-AfterReload.unitypackage");
            var item = new PreparedItem { name = "Guard.unitypackage", path = path, sha256 = Sha256File(path) };
            var connected = true;
            var queried = false;
            ImportQueue.HistoryConnected = () => connected;
            ImportQueue.QueryHistory = () =>
            {
                queried = true;
                if (step == 1) connected = false;
                return System.Threading.Tasks.Task.FromResult(new HistoryStatusResult {
                    Kind = HistoryStatusKind.Unknown, ProjectState = step == 2 ? "needs_relink" : "unknown"
                });
            };
            if (step == 4) CheckLateHistoryChange(item);
            else if (step == 3)
            {
                var pending = BuildQueueJson(new[] { path }, new[] { item.name }, new[] { item.sha256 },
                    index: 0, opening: false, opened: false, completed: false)
                    .Replace("\"historyState\":\"disabled\"",
                        "\"historyState\":\"active\",\"historyTrackingId\":\"project-A\",\"capturePending\":true");
                SessionState.SetString(QueueKey, pending);
            }
            else Check(ImportQueue.Enqueue(new[] { item }, NowMs() + 60000, "active", "project-A"), "first protected import");
            Check(SessionState.GetString(QueueKey, "").Contains("project-A"), "prepare tracking persisted");
            if (step == 0) connected = false;
            SetDeadlineSeconds(15);
            void WatchDisconnect()
            {
                try
                {
                    var message = ImportQueue.ConsumeStopMessage();
                    if (message == null && !PastDeadline()) return;
                    EditorApplication.update -= WatchDisconnect;
                    var expected = step == 3 ? "再読み込み" : step == 2 ? "再紐付け" : "再接続";
                    Check(message != null && message.Contains(expected), "unsafe import stopped " + step);
                    Check(queried == (step == 1 || step == 2 || step == 4), "disconnect at expected stage");
                    Check(!ImportQueue.Active(out _, out _, out _), "no queued import remains");
                    Check(!ImportQueue.ConsumeCompleted(), "no import completion");
                    if (step < 4) { CheckDisconnectedImport(step + 1); return; }
                    Check(EditorPrefs.GetString(ImportQueue.PendingKey, "").Contains("late"), "late disconnect preserves unsubmitted notice");
                    EditorPrefs.DeleteKey(ImportQueue.PendingKey);
                    ImportQueue.ReloadPending();
                    using (File.Open(item.path, FileMode.Open, FileAccess.ReadWrite, FileShare.None))
                        Check(true, "late disconnect released package guard");
                    CheckPrefabHistory();
                    var totalChecks = Checks;
                    ClearTestState();
                    Debug.Log("VRCLibMan bridge checks passed: " + totalChecks + " (Unity " + Application.unityVersion + ")");
                    EditorApplication.Exit(0);
                }
                catch (Exception e) { EditorApplication.update -= WatchDisconnect; Fail(e); }
            }
            EditorApplication.update += WatchDisconnect;
        }
    }
}
