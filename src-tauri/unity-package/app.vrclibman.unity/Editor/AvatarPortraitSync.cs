// 開いている保存済み・未変更（!isDirty）の Assets/ シーンから Humanoid アバターを検出し、
// VRCLibMan 本体（/unity/avatar-portraits, /unity/avatar-portrait）と非同期に同期する。
// - 通信は既存 Bridge.HasToken() / Bridge.Post のみを使用し、トークンや経路をログへ出さない。
// - ポーリング時は開いているシーンの保存指紋（AssetDatabase.GetAssetDependencyHash）でキャッシュを判定し、
//   全アセット走査や不要な再走査を行わない。
// - 撮影前にシーン・オブジェクトの状態を再検証し、変更済み・再生中・コンパイル中は安全に回避する。
#pragma warning disable CS0649
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using Stopwatch = System.Diagnostics.Stopwatch;
using System.Security.Cryptography;
using System.Text;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace VRCLibMan.Editor
{
    [InitializeOnLoad]
    internal static class AvatarPortraitSync
    {
        internal const string ListRoute = "avatar-portraits";
        internal const string UploadRoute = "avatar-portrait";
        internal const int MaxAvatarsPerRequest = 128;
        internal const int MaxListRequestBytes = 256 * 1024;
        internal const double SaveDebounceSeconds = 0.8;
        internal const double FailureEventCooldownSeconds = 3.0;
        internal const double BasePollIntervalSeconds = 15.0;
        internal const double MaxBackoffSeconds = 120.0;
        // 本体のオンライン判定は 60 秒。通信と画像検査にも時間を残す。
        const double RenewAfterSeconds = 30;
        const int MaxHierarchyDepth = 64;
        const string ZeroHex32 = "00000000000000000000000000000000";

        [Serializable]
        internal sealed class AvatarPortraitsRequest
        {
            public string project;
            public AvatarPortraitEntry[] avatars;
        }

        [Serializable]
        internal sealed class AvatarPortraitEntry
        {
            public string source;
            public string objectId;
            public string revision;
        }

        [Serializable]
        internal sealed class AvatarPortraitsReply
        {
            public int[] capture;
        }

        [Serializable]
        internal sealed class AvatarPortraitUploadRequest
        {
            public string project;
            public string source;
            public string objectId;
            public string revision;
            public string png;
        }

        [Serializable]
        internal sealed class AvatarPortraitUploadReply
        {
            public bool ok;
        }

        internal sealed class AvatarCandidate
        {
            public GameObject GameObject;
            public string Source;
            public string ObjectId;
            public string Revision;
        }

        internal sealed class ListChunk
        {
            public string Json;
            public List<AvatarCandidate> Items;
            public Stopwatch Age;
        }

        sealed class CachedSceneAvatars
        {
            public string Source;
            public string Revision;
            public List<AvatarCandidate> Avatars;
        }

        struct PostOutcome
        {
            public bool Ok;
            public string Body;
        }

        // ---- 状態管理（メインスレッド専用） ----

        static readonly Dictionary<int, CachedSceneAvatars> SceneCache = new Dictionary<int, CachedSceneAvatars>();
        static readonly Queue<(AvatarCandidate Candidate, Stopwatch Age)> CaptureQueue = new Queue<(AvatarCandidate, Stopwatch)>();
        static List<ListChunk> pendingChunks;
        static int pendingChunkIndex;
        static string activeProject;
        static Task<PostOutcome> pendingListTask;
        static Task<bool> pendingUploadTask;

        static bool pendingSceneEvent;
        static double eventDeadline;
        static double nextPollTime;
        static int consecutiveFailures;
        static bool lastHadToken;
        static bool initialized;

        static AvatarPortraitSync()
        {
            EditorSceneManager.sceneOpened += OnSceneOpened;
            EditorSceneManager.sceneSaved += OnSceneSaved;
            EditorSceneManager.sceneClosed += OnSceneClosed;
            EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
            AssemblyReloadEvents.beforeAssemblyReload += OnBeforeAssemblyReload;
            EditorApplication.update += OnEditorUpdate;
            EditorApplication.delayCall += OnInitialDelayCall;
        }

        static void OnInitialDelayCall()
        {
            initialized = true;
            lastHadToken = Bridge.HasToken();
            if (lastHadToken)
            {
                ScheduleSceneEvent(EditorApplication.timeSinceStartup, SaveDebounceSeconds);
            }
            else
            {
                nextPollTime = EditorApplication.timeSinceStartup + BasePollIntervalSeconds;
            }
        }

        static void OnSceneOpened(Scene scene, OpenSceneMode mode)
        {
            SceneCache.Remove(scene.handle);
            ScheduleSceneEvent(EditorApplication.timeSinceStartup, SaveDebounceSeconds);
        }

        static void OnSceneSaved(Scene scene)
        {
            SceneCache.Remove(scene.handle);
            ScheduleSceneEvent(EditorApplication.timeSinceStartup, SaveDebounceSeconds);
        }

        static void OnSceneClosed(Scene scene)
        {
            SceneCache.Remove(scene.handle);
        }

        static void OnPlayModeStateChanged(PlayModeStateChange state)
        {
            if (state == PlayModeStateChange.ExitingEditMode || state == PlayModeStateChange.EnteredPlayMode)
            {
                AbortPipeline();
            }
            else if (state == PlayModeStateChange.EnteredEditMode)
            {
                SceneCache.Clear();
                ScheduleSceneEvent(EditorApplication.timeSinceStartup, SaveDebounceSeconds);
            }
        }

        static void OnBeforeAssemblyReload()
        {
            AbortPipeline();
            SceneCache.Clear();
        }

        static void ScheduleSceneEvent(double now, double debounce)
        {
            pendingSceneEvent = true;
            var delay = consecutiveFailures > 0 ? Math.Max(debounce, FailureEventCooldownSeconds) : debounce;
            eventDeadline = now + delay;
        }

        static void AbortPipeline()
        {
            pendingChunks = null;
            pendingChunkIndex = 0;
            activeProject = null;
            CaptureQueue.Clear();
            pendingListTask = null;
            pendingUploadTask = null;
        }

        static bool IsEditorSafe()
        {
            return !EditorApplication.isPlayingOrWillChangePlaymode &&
                !EditorApplication.isPlaying &&
                !EditorApplication.isCompiling &&
                !EditorApplication.isUpdating &&
                !BuildPipeline.isBuildingPlayer;
        }

        static string ProjectFolder()
        {
            try
            {
                return Directory.GetParent(Application.dataPath)?.FullName ?? "";
            }
            catch (Exception)
            {
                return "";
            }
        }

        internal static double ComputeBackoffSeconds(int failures)
        {
            if (failures <= 0) return BasePollIntervalSeconds;
            var shift = Math.Min(failures, 4);
            var seconds = BasePollIntervalSeconds * (1 << shift);
            return Math.Min(MaxBackoffSeconds, seconds);
        }

        static void OnEditorUpdate()
        {
            if (!initialized) return;

            var now = EditorApplication.timeSinceStartup;

            // 進行中の非同期タスクを処理する。
            if (pendingListTask != null)
            {
                if (!pendingListTask.IsCompleted) return;
                var outcome = pendingListTask.Result;
                pendingListTask = null;
                HandleListOutcome(outcome, now);
                return;
            }

            if (pendingUploadTask != null)
            {
                if (!pendingUploadTask.IsCompleted) return;
                var outcome = pendingUploadTask.Result;
                pendingUploadTask = null;
                HandleUploadOutcome(outcome, now);
                return;
            }

            // 撮影キューが残っていれば 1 件ずつ再検証・撮影・送信する。
            if (CaptureQueue.Count > 0)
            {
                if (!IsEditorSafe())
                {
                    AbortPipeline();
                    ScheduleSceneEvent(now, SaveDebounceSeconds);
                    return;
                }
                ProcessNextCapture(now);
                return;
            }

            // リスト問い合わせの残りチャンクがあれば続けて送る。
            if (pendingChunks != null && pendingChunkIndex < pendingChunks.Count)
            {
                StartNextListChunk(now);
                return;
            }

            // 待機中: 実行時期でなければ何もしない。
            var dueByEvent = pendingSceneEvent && now >= eventDeadline;
            var dueByPoll = now >= nextPollTime;
            if (!dueByEvent && !dueByPoll) return;

            if (!IsEditorSafe()) return;

            var hasToken = Bridge.HasToken();
            if (!hasToken)
            {
                lastHadToken = false;
                pendingSceneEvent = false;
                nextPollTime = now + BasePollIntervalSeconds;
                return;
            }

            if (!lastHadToken)
            {
                // 連携がオフ→オンに切り替わった直後はバックオフを解除して即同期する。
                lastHadToken = true;
                consecutiveFailures = 0;
            }

            pendingSceneEvent = false;
            StartSyncCycle(now);
        }

        static void StartSyncCycle(double now)
        {
            if (!AvatarPortraitCapture.HasGraphicsDevice())
            {
                nextPollTime = now + BasePollIntervalSeconds;
                return;
            }

            var project = ProjectFolder();
            if (string.IsNullOrEmpty(project))
            {
                nextPollTime = now + BasePollIntervalSeconds;
                return;
            }

            var candidates = CollectOpenSceneAvatars();
            if (candidates.Count == 0)
            {
                nextPollTime = now + BasePollIntervalSeconds;
                return;
            }

            var chunks = BuildListChunks(project, candidates);
            if (chunks.Count == 0)
            {
                nextPollTime = now + BasePollIntervalSeconds;
                return;
            }

            activeProject = project;
            pendingChunks = chunks;
            pendingChunkIndex = 0;
            CaptureQueue.Clear();
            StartNextListChunk(now);
        }

        static void StartNextListChunk(double now)
        {
            if (pendingChunks == null || pendingChunkIndex >= pendingChunks.Count)
            {
                FinishSyncSuccess(now);
                return;
            }

            var chunk = pendingChunks[pendingChunkIndex];
            chunk.Age = Stopwatch.StartNew();
            var json = chunk.Json;
            pendingListTask = PostAsync(ListRoute, json, Bridge.Post);
        }

        static void HandleListOutcome(PostOutcome outcome, double now)
        {
            if (!outcome.Ok || pendingChunks == null || pendingChunkIndex >= pendingChunks.Count)
            {
                FailSyncCycle(now);
                return;
            }

            var chunk = pendingChunks[pendingChunkIndex];
            var indices = ParseCaptureIndices(outcome.Body, chunk.Items.Count);
            if (indices == null)
            {
                FailSyncCycle(now);
                return;
            }

            for (var i = 0; i < indices.Count; i++)
                CaptureQueue.Enqueue((chunk.Items[indices[i]], chunk.Age));

            pendingChunkIndex++;
            if (pendingChunkIndex < pendingChunks.Count)
            {
                StartNextListChunk(now);
            }
            else if (CaptureQueue.Count == 0)
            {
                FinishSyncSuccess(now);
            }
            // CaptureQueue に項目があれば次の OnEditorUpdate から 1 件ずつ撮影する。
        }

        static void ProcessNextCapture(double now)
        {
            while (CaptureQueue.Count > 0)
            {
                var (candidate, age) = CaptureQueue.Dequeue();
                if (!ReverifyCandidate(candidate)) continue;

                var png = AvatarPortraitCapture.CaptureAvatarPng(candidate.GameObject);
                if (png == null || png.Length == 0 || png.Length > AvatarPortraitCapture.HardMaxPngBytes)
                    continue;

                // 1 体の描画中に期限を超える場合もある。古い依頼を再送する前に保存状態を確認する。
                if (age.Elapsed.TotalSeconds >= RenewAfterSeconds && !ReverifyCandidate(candidate)) continue;
                pendingUploadTask = UploadAsync(activeProject, candidate, png, () => age.Elapsed.TotalSeconds, Bridge.Post);
                return;
            }

            FinishSyncSuccess(now);
        }

        internal static Task<bool> UploadAsync(string project, AvatarCandidate candidate, byte[] png,
            Func<double> ageSeconds, Func<string, string, string> post)
        {
            // ワーカーには Unity オブジェクトを渡さず、撮影した個体と同じ保存状態だけを問い合わせる。
            var item = new AvatarCandidate { Source = candidate.Source, ObjectId = candidate.ObjectId, Revision = candidate.Revision };
            return Task.Run(() =>
            {
                try
                {
                    var json = BuildUploadJson(project, item, png);
                    if (ageSeconds() >= RenewAfterSeconds)
                    {
                        var chunks = BuildListChunks(project, new List<AvatarCandidate> { item });
                        if (chunks.Count != 1) return false;
                        var indices = ParseCaptureIndices(post(ListRoute, chunks[0].Json), 1);
                        if (indices == null) return false;
                        // 手動画像の設定などで不要になった場合も、後続の撮影を続ける。
                        if (indices.Count == 0) return true;
                    }
                    return ParseUploadOk(post(UploadRoute, json));
                }
                catch (Exception)
                {
                    return false;
                }
            });
        }

        static void HandleUploadOutcome(bool success, double now)
        {
            if (!success)
            {
                FailSyncCycle(now);
                return;
            }

            if (CaptureQueue.Count == 0)
                FinishSyncSuccess(now);
        }

        static void FinishSyncSuccess(double now)
        {
            AbortPipeline();
            consecutiveFailures = 0;
            nextPollTime = now + BasePollIntervalSeconds;
        }

        static void FailSyncCycle(double now)
        {
            AbortPipeline();
            consecutiveFailures++;
            nextPollTime = now + ComputeBackoffSeconds(consecutiveFailures);
        }

        static Task<PostOutcome> PostAsync(string route, string json, Func<string, string, string> post)
        {
            return Task.Run(() =>
            {
                try
                {
                    var body = post(route, json);
                    return new PostOutcome { Ok = true, Body = body };
                }
                catch (Exception)
                {
                    // アプリ未起動や通信断のたびに Console へ出力しない（トークンや経路の漏洩も防ぐ）。
                    return new PostOutcome { Ok = false, Body = null };
                }
            });
        }

        // ---- シーン・アバター収集とキャッシュ ----

        internal static bool IsEligibleScene(Scene scene, out string normalizedSource)
        {
            normalizedSource = null;
            if (!scene.IsValid() || !scene.isLoaded || scene.isDirty || scene.isSubScene)
                return false;
            if (EditorSceneManager.IsPreviewScene(scene))
                return false;
            var path = NormalizeAssetPath(scene.path);
            if (!IsValidSceneAssetPath(path))
                return false;
            normalizedSource = path;
            return true;
        }

        internal static string NormalizeAssetPath(string path)
        {
            if (string.IsNullOrEmpty(path)) return "";
            return path.Replace('\\', '/');
        }

        internal static bool IsValidSceneAssetPath(string normalizedPath)
        {
            if (string.IsNullOrEmpty(normalizedPath)) return false;
            if (!normalizedPath.StartsWith("Assets/", StringComparison.Ordinal)) return false;
            if (!normalizedPath.EndsWith(".unity", StringComparison.OrdinalIgnoreCase)) return false;
            if (normalizedPath.IndexOf("/../", StringComparison.Ordinal) >= 0 ||
                normalizedPath.EndsWith("/..", StringComparison.Ordinal))
                return false;
            return true;
        }

        internal static List<AvatarCandidate> CollectOpenSceneAvatars()
        {
            var result = new List<AvatarCandidate>();
            var openHandles = new HashSet<int>();
            var count = SceneManager.sceneCount;

            for (var i = 0; i < count; i++)
            {
                var scene = SceneManager.GetSceneAt(i);
                openHandles.Add(scene.handle);

                if (!IsEligibleScene(scene, out var source))
                {
                    SceneCache.Remove(scene.handle);
                    continue;
                }

                var revision = ComputeSceneRevision(source);
                if (string.IsNullOrEmpty(revision)) continue;

                if (TryGetCachedScene(scene.handle, source, revision, out var cached))
                {
                    result.AddRange(cached);
                    continue;
                }

                var discovered = DiscoverSceneAvatars(scene, source, revision);
                SceneCache[scene.handle] = new CachedSceneAvatars
                {
                    Source = source,
                    Revision = revision,
                    Avatars = discovered,
                };
                result.AddRange(discovered);
            }

            PruneClosedScenes(openHandles);
            return result;
        }

        static bool TryGetCachedScene(int handle, string source, string revision, out List<AvatarCandidate> avatars)
        {
            avatars = null;
            if (!SceneCache.TryGetValue(handle, out var entry)) return false;
            if (!string.Equals(entry.Source, source, StringComparison.Ordinal) ||
                !string.Equals(entry.Revision, revision, StringComparison.Ordinal))
                return false;
            for (var i = 0; i < entry.Avatars.Count; i++)
            {
                if (entry.Avatars[i].GameObject == null) return false;
            }
            avatars = entry.Avatars;
            return true;
        }

        static void PruneClosedScenes(HashSet<int> openHandles)
        {
            if (SceneCache.Count == 0) return;
            List<int> stale = null;
            foreach (var handle in SceneCache.Keys)
            {
                if (!openHandles.Contains(handle))
                {
                    if (stale == null) stale = new List<int>();
                    stale.Add(handle);
                }
            }
            if (stale == null) return;
            for (var i = 0; i < stale.Count; i++)
                SceneCache.Remove(stale[i]);
        }

        internal static void ClearSceneCache()
        {
            SceneCache.Clear();
        }

        internal static List<AvatarCandidate> DiscoverSceneAvatars(Scene scene, string source, string revision)
        {
            var found = new List<AvatarCandidate>();
            var seenIds = new HashSet<string>(StringComparer.Ordinal);
            var roots = scene.GetRootGameObjects();
            for (var i = 0; i < roots.Length; i++)
            {
                CollectAvatarsRecursive(roots[i], source, revision, seenIds, found, 0);
            }
            return found;
        }

        static void CollectAvatarsRecursive(
            GameObject go,
            string source,
            string revision,
            HashSet<string> seenIds,
            List<AvatarCandidate> found,
            int depth)
        {
            if (!go || depth > MaxHierarchyDepth) return;

            if (AvatarPortraitCapture.IsHumanoidAvatar(go))
            {
                var objectId = ComputeObjectId(go);
                if (!string.IsNullOrEmpty(objectId) && seenIds.Add(objectId))
                {
                    found.Add(new AvatarCandidate
                    {
                        GameObject = go,
                        Source = source,
                        ObjectId = objectId,
                        Revision = revision,
                    });
                }
                // Humanoid アバター配下の衣装用 Animator（Modular Avatar 等）を別個体として拾わない。
                return;
            }

            var transform = go.transform;
            var childCount = transform.childCount;
            for (var i = 0; i < childCount; i++)
            {
                CollectAvatarsRecursive(transform.GetChild(i).gameObject, source, revision, seenIds, found, depth + 1);
            }
        }

        internal static bool ReverifyCandidate(AvatarCandidate candidate)
        {
            if (candidate == null || candidate.GameObject == null) return false;
            var go = candidate.GameObject;
            if (!IsEligibleScene(go.scene, out var source)) return false;
            if (!string.Equals(source, candidate.Source, StringComparison.Ordinal)) return false;
            if (!AvatarPortraitCapture.IsHumanoidAvatar(go)) return false;
            var revision = ComputeSceneRevision(source);
            if (!string.Equals(revision, candidate.Revision, StringComparison.Ordinal)) return false;
            var objectId = ComputeObjectId(go);
            return string.Equals(objectId, candidate.ObjectId, StringComparison.Ordinal);
        }

        // ---- objectId・revision・JSON 契約 ----

        internal static string ComputeObjectId(GameObject go)
        {
            if (!go) return null;
            var gid = GlobalObjectId.GetGlobalObjectIdSlow(go);
            return FormatObjectId(gid.identifierType, gid.targetObjectId, gid.targetPrefabId);
        }

        internal static string FormatObjectId(int identifierType, ulong targetObjectId, ulong targetPrefabId)
        {
            // identifierType == 2 は Scene Object。未保存・アセット直参照等は除外する。
            if (identifierType != 2) return null;
            long id = targetPrefabId == 0
                ? unchecked((long)targetObjectId)
                : unchecked((long)((targetObjectId ^ targetPrefabId) & (ulong)long.MaxValue));
            if (id == 0) return null;
            return id.ToString(CultureInfo.InvariantCulture);
        }

        internal static string ComputeSceneRevision(string normalizedScenePath)
        {
            if (!IsValidSceneAssetPath(normalizedScenePath)) return null;
            var hash = AssetDatabase.GetAssetDependencyHash(normalizedScenePath);
            if (hash.isValid)
            {
                var text = hash.ToString().ToLowerInvariant();
                if (IsLowerHex32(text) && text != ZeroHex32) return text;
            }
            return HashSceneFileHex32(normalizedScenePath);
        }

        static string HashSceneFileHex32(string normalizedScenePath)
        {
            try
            {
                var rel = normalizedScenePath.Substring("Assets/".Length);
                var fullPath = Path.Combine(Application.dataPath, rel);
                if (!File.Exists(fullPath)) return null;
                using (var stream = File.OpenRead(fullPath))
                using (var sha = SHA256.Create())
                {
                    var digest = sha.ComputeHash(stream);
                    var sb = new StringBuilder(32);
                    for (var i = 0; i < 16; i++)
                        sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                    var hex = sb.ToString();
                    return hex == ZeroHex32 ? null : hex;
                }
            }
            catch (Exception)
            {
                return null;
            }
        }

        internal static bool IsLowerHex32(string text)
        {
            if (string.IsNullOrEmpty(text) || text.Length != 32) return false;
            for (var i = 0; i < 32; i++)
            {
                var c = text[i];
                if (!((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f'))) return false;
            }
            return true;
        }

        /// 1 リクエスト最大 128 体・256 KiB（UTF-8）に収まるようチャンク分割する。
        internal static List<ListChunk> BuildListChunks(string project, List<AvatarCandidate> candidates)
        {
            var chunks = new List<ListChunk>();
            if (string.IsNullOrEmpty(project) || candidates == null || candidates.Count == 0)
                return chunks;

            var offset = 0;
            while (offset < candidates.Count)
            {
                var count = Math.Min(MaxAvatarsPerRequest, candidates.Count - offset);
                string acceptedJson = null;
                while (count >= 1)
                {
                    var entries = new AvatarPortraitEntry[count];
                    for (var i = 0; i < count; i++)
                    {
                        var item = candidates[offset + i];
                        entries[i] = new AvatarPortraitEntry
                        {
                            source = item.Source,
                            objectId = item.ObjectId,
                            revision = item.Revision,
                        };
                    }
                    var json = JsonUtility.ToJson(new AvatarPortraitsRequest
                    {
                        project = project,
                        avatars = entries,
                    });
                    if (Encoding.UTF8.GetByteCount(json) <= MaxListRequestBytes)
                    {
                        acceptedJson = json;
                        break;
                    }
                    if (count == 1) break;
                    count /= 2;
                }

                if (acceptedJson != null)
                {
                    chunks.Add(new ListChunk
                    {
                        Json = acceptedJson,
                        Items = candidates.GetRange(offset, count),
                    });
                    offset += count;
                }
                else
                {
                    // 単体でも 256 KiB を超える異常なパスは飛ばして無限ループを防ぐ。
                    offset += 1;
                }
            }
            return chunks;
        }

        internal static List<int> ParseCaptureIndices(string json, int itemCount)
        {
            if (string.IsNullOrEmpty(json)) return null;
            AvatarPortraitsReply reply;
            try
            {
                reply = JsonUtility.FromJson<AvatarPortraitsReply>(json);
            }
            catch (ArgumentException)
            {
                return null;
            }
            if (reply == null || reply.capture == null) return null;

            var indices = new List<int>();

            var seen = new HashSet<int>();
            for (var i = 0; i < reply.capture.Length; i++)
            {
                var idx = reply.capture[i];
                if (idx < 0 || idx >= itemCount) continue;
                if (seen.Add(idx)) indices.Add(idx);
            }
            return indices;
        }

        internal static string BuildUploadJson(string project, AvatarCandidate candidate, byte[] png)
        {
            return JsonUtility.ToJson(new AvatarPortraitUploadRequest
            {
                project = project,
                source = candidate.Source,
                objectId = candidate.ObjectId,
                revision = candidate.Revision,
                png = Convert.ToBase64String(png),
            });
        }

        internal static bool ParseUploadOk(string json)
        {
            if (string.IsNullOrEmpty(json)) return false;
            try
            {
                var reply = JsonUtility.FromJson<AvatarPortraitUploadReply>(json);
                return reply != null && reply.ok;
            }
            catch (ArgumentException)
            {
                return false;
            }
        }
    }
}
