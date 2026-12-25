// ビジュアル改変履歴の Unity 側自動撮影・同期コーディネータ。
// - 開いている保存済み・未変更（!isDirty）の Assets/*.unity シーンから Humanoid アバターを検出する。
//   Humanoid 配下へは潜らないため、Modular Avatar 等の衣装用 Animator を重複検出しない。
// - EditorSceneManager.sceneSaved / VisualHistoryAssetWatcher（単一アセット保存）および
//   RequestCaptureForPoint / TryCapturePointImmediate / RequestManualRecapture から撮影を受け付ける。
// - 自動トリガー（scene_saved / asset_saved / working_backup）はすべて統一された
//   debounceSeconds / minIntervalSeconds / フリーズ時バックオフに従う。
// - 再生中・コンパイル中・更新中・未保存変更あり時は安全に延期し、AssetDatabase.SaveAssets() は一切呼ばない。
// - 時点紐付け（pointId / contentId）は厳格なワークスペース変更世代・リロード世代・10 秒鮮度検査を通過した場合のみ送信し、
//   before_import の遅延紐付けや未保存オーバーレイ付き時点への紐付けは一切行わない。
// - 既存 Bridge（POST /unity/visual-config, POST /unity/visual-capture）のみを使用し、
//   captureDurationMs > maxFreezeMs のときはクールダウンを倍増（最大 5 分）して警告を出す。
#pragma warning disable CS0649
using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;
using UnityEngine.SceneManagement;

namespace VRCLibMan.Editor
{
    [Serializable]
    public sealed class VisualConfigRequest
    {
        public string project;
        public string[] avatarIds;
    }

    [Serializable]
    public sealed class VisualAvatarConfig
    {
        public string avatarId;
        public bool resetFraming;
        public bool recaptureRequested;
        public string requestedEvalMode;
        public CameraFramingAnchor anchor;
        public string lastSceneRevision;
    }

    [Serializable]
    public sealed class VisualConfigReply
    {
        public bool enabled = true;
        public bool captureInactiveAvatars;
        public float debounceSeconds;
        public float minIntervalSeconds;
        public int maxFreezeMs;
        public string evalMode;
        public string backgroundPreset;
        public VisualAvatarConfig[] avatars;
    }

    [Serializable]
    public sealed class VisualPluginVersionEntry
    {
        public string name;
        public string version;
    }

    [Serializable]
    public sealed class VisualCaptureUploadRequest
    {
        public string project;
        public string avatarId;
        public string avatarName;
        public string source;
        public string objectId;
        public string sceneRevision;
        public bool activeInScene;
        public string reason;
        public string pointId;
        public string contentId;
        public string opId;
        public string capturedAtUtc;
        public int captureSpecVersion;
        public int framingRevision;
        public CameraFramingAnchor anchor;
        public bool overflowDetected;
        public bool isManualRecapture;
        public bool framingResetApplied;
        public string evalMode;
        public int captureDurationMs;
        public string unityVersion;
        public string colorSpace;
        public string renderPipeline;
        public string backgroundPreset;
        public string lightingPreset;
        public string posePreset;
        public VisualPluginVersionEntry[] pluginVersions;
        public string fullBodyPngBase64;
        public string faceCloseupPngBase64;
        public AvatarMaterialSnapshot materialSnapshot;
    }

    [Serializable]
    public sealed class VisualCaptureUploadReply
    {
        public bool ok;
        public string visualId;
        public string error;
    }

    public sealed class VisualAvatarCandidate
    {
        public GameObject GameObject;
        public string AvatarId;
        public string AvatarName;
        public string Source;
        public string ObjectId;
        public string SceneRevision;
        public bool ActiveInScene;
    }

    internal sealed class VisualHistoryAssetWatcher : AssetPostprocessor
    {
        static readonly string[] WatchedAssetExtensions =
        {
            ".mat",
            ".png",
            ".jpg",
            ".jpeg",
            ".tga",
            ".psd",
            ".webp",
            ".prefab",
            ".shader",
            ".shadergraph",
            ".unity",
            ".asset",
        };

        static void OnPostprocessAllAssets(
            string[] importedAssets,
            string[] deletedAssets,
            string[] movedAssets,
            string[] movedFromAssetPaths)
        {
            if (HasWorkspacePath(importedAssets) ||
                HasWorkspacePath(deletedAssets) ||
                HasWorkspacePath(movedAssets) ||
                HasWorkspacePath(movedFromAssetPaths))
            {
                VisualHistorySync.NotifyWorkspaceMutated();
            }

            if (EditorApplication.isPlayingOrWillChangePlaymode) return;

            var matchedAny = false;
            var matchedNonUnity = false;
            InspectWatchedPaths(importedAssets, ref matchedAny, ref matchedNonUnity);
            InspectWatchedPaths(deletedAssets, ref matchedAny, ref matchedNonUnity);
            InspectWatchedPaths(movedAssets, ref matchedAny, ref matchedNonUnity);
            InspectWatchedPaths(movedFromAssetPaths, ref matchedAny, ref matchedNonUnity);

            if (matchedAny)
                VisualHistorySync.NotifyAssetSaved(matchedNonUnity);
        }

        static bool HasWorkspacePath(string[] paths)
        {
            if (paths == null) return false;
            for (var i = 0; i < paths.Length; i++)
            {
                var p = paths[i];
                if (string.IsNullOrEmpty(p)) continue;
                var normalized = p.Replace('\\', '/');
                if (normalized.StartsWith("Assets/", StringComparison.OrdinalIgnoreCase) ||
                    normalized.StartsWith("Packages/", StringComparison.OrdinalIgnoreCase) ||
                    normalized.StartsWith("ProjectSettings/", StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
            }
            return false;
        }

        static void InspectWatchedPaths(string[] paths, ref bool matchedAny, ref bool matchedNonUnity)
        {
            if (paths == null) return;
            for (var i = 0; i < paths.Length; i++)
            {
                var p = paths[i];
                if (string.IsNullOrEmpty(p)) continue;
                var normalized = p.Replace('\\', '/');
                if (!normalized.StartsWith("Assets/", StringComparison.OrdinalIgnoreCase)) continue;
                for (var e = 0; e < WatchedAssetExtensions.Length; e++)
                {
                    var ext = WatchedAssetExtensions[e];
                    if (normalized.EndsWith(ext, StringComparison.OrdinalIgnoreCase))
                    {
                        matchedAny = true;
                        if (!string.Equals(ext, ".unity", StringComparison.OrdinalIgnoreCase))
                            matchedNonUnity = true;
                        break;
                    }
                }
            }
        }
    }

    [InitializeOnLoad]
    public static class VisualHistorySync
    {
        public const string ConfigRoute = "visual-config";
        public const string CaptureRoute = "visual-capture";

        public const double DefaultDebounceSeconds = 3.0;
        public const double DefaultMinIntervalSeconds = 30.0;
        public const int DefaultMaxFreezeMs = 500;
        public const double MaxFreezeBackoffSeconds = 300.0;
        public const int MaxUploadJsonBytes = 16 * 1024 * 1024;

        const double FailureBackoffBaseSeconds = 15.0;
        const double FailureBackoffMaxSeconds = 180.0;
        const double PendingRequestExpirySeconds = 300.0;
        const double PointBoundExpirySeconds = 10.0;
        const double ConfigPollIntervalSeconds = 10.0;
        const double DisabledConfigPollIntervalSeconds = 60.0;
        const double IdlePollBackoffMaxSeconds = 300.0;
        const double MissingTokenCheckIntervalSeconds = 2.0;
        const double SafetyCheckThrottleSeconds = 0.5;
        const int MaxHierarchyDepth = 64;

        const string CooldownSessionKey = "VRCLibMan.VisualHistory.CooldownSeconds";
        const string LastCaptureTimeSessionKey = "VRCLibMan.VisualHistory.LastCaptureTime";
        const string SessionWarmedUpKey = "VRCLibMan.VisualHistory.SessionWarmedUp";
        const string ConsecutiveSlowSessionKey = "VRCLibMan.VisualHistory.ConsecutiveSlowCaptures";
        const int ConsecutiveSlowCapturesBeforeBackoff = 2;

        sealed class SyncTrigger
        {
            public string Reason;
            public string PointId;
            public string ContentId;
            public string OpId;
            public string TargetAvatarId;
            public string RequestedEvalMode;
            public bool IsManual;
            public bool IsPointBound;
            public bool ResetFraming;
            public bool SkipUnchangedCheck;
            public bool SnapshotRequested;
            public double EnqueuedAt;
            public int MutationGenAtQueue;
            public long ReloadGenAtQueue;
            public double QueuedAtRealtime;
        }

        sealed class ImmediateUploadResult
        {
            public string AvatarId;
            public string SceneRevision;
            public CameraFramingAnchor Anchor;
            public bool Ok;
        }

        sealed class ActiveJob
        {
            public string Project;
            public SyncTrigger Trigger;
            public List<VisualAvatarCandidate> DiscoveredAvatars;
            public VisualConfigReply Config;
            public Dictionary<string, VisualAvatarConfig> AvatarConfigs;
            public Queue<VisualAvatarCandidate> CaptureQueue;
            public Task<HistoryStatusResult> SnapshotStatus;
            public bool SavingSnapshot;
        }

        struct PostOutcome
        {
            public bool Ok;
            public string Body;
        }

        sealed class PreparedUpload
        {
            public string Project;
            public string AvatarId;
            public string AvatarName;
            public string Source;
            public string ObjectId;
            public string SceneRevision;
            public bool ActiveInScene;
            public string Reason;
            public string PointId;
            public string ContentId;
            public string OpId;
            public string CapturedAtUtc;
            public bool IsManualRecapture;
            public bool FramingResetApplied;
            public VisualCaptureResult Capture;
            public AvatarMaterialSnapshot MaterialSnapshot;
        }

        // ---- 状態（メインスレッド専用。s_WorkspaceMutationGen は Interlocked / Volatile で保護） ----

        private static int s_WorkspaceMutationGen;
        static bool s_InIsolatedCapture;

        static readonly List<SyncTrigger> PendingTriggers = new List<SyncTrigger>();
        static readonly Dictionary<string, string> LastCapturedRevisionByAvatar = new Dictionary<string, string>(StringComparer.Ordinal);
        static readonly Dictionary<string, CameraFramingAnchor> LocalAnchorCache = new Dictionary<string, CameraFramingAnchor>(StringComparer.Ordinal);

        static ActiveJob activeJob;
        static Task<PostOutcome> pendingConfigTask;
        static Task<PostOutcome> pendingIdlePollTask;
        static Task<bool> pendingUploadTask;
        static Task<List<ImmediateUploadResult>> pendingImmediateUploadTask;
        static VisualAvatarCandidate uploadingCandidate;
        static CameraFramingAnchor uploadingAnchor;

        static bool initialized = true;
        static bool hasLoadedConfigOnce;
        static bool activeEnabled = true;
        static bool activeCaptureInactiveAvatars;
        static bool captureStepScheduled;
        static double captureStepReadyAt;
        static bool pendingAutoCapture;
        static bool pendingAutoAssetChange;
        static string pendingAutoReason = "scene_saved";
        static double autoCaptureDeadline;
        static double lastWorkspaceMutationAt;
        static double nextIdlePollAt;
        static double nextRetryAfter;
        static int consecutiveFailures;
        static int consecutiveIdlePollFailures;
        static bool cachedHasToken;
        static double nextTokenCheckAt;
        static bool cachedEditorSafe;
        static double nextSafetyCheckAt;

        static double activeDebounceSeconds = DefaultDebounceSeconds;
        static double activeMinIntervalSeconds = DefaultMinIntervalSeconds;
        static int activeMaxFreezeMs = DefaultMaxFreezeMs;
        static string activeEvalMode = VisualHistoryCapture.EvalModeSavedAssets;
        static string activeBackgroundPreset = VisualHistoryCapture.BackgroundNeutralGray;

        public static bool IsBusy => activeJob != null || pendingConfigTask != null || pendingUploadTask != null;

        static VisualHistorySync()
        {
            initialized = true;
            nextIdlePollAt = 0.0;
            NotifyWorkspaceMutated();
            ObjectChangeEvents.changesPublished += OnObjectChanges;
            EditorSceneManager.sceneSaved += OnSceneSaved;
            EditorSceneManager.sceneOpened += OnSceneOpened;
            EditorSceneManager.sceneClosed += OnSceneClosed;
            EditorApplication.playModeStateChanged += OnPlayModeStateChanged;
            AssemblyReloadEvents.beforeAssemblyReload += OnBeforeAssemblyReload;
            EditorApplication.update += OnEditorUpdate;
        }

        /// ワークスペースの変更を通知し、保留中の時点紐付けを無効化する。
        public static void NotifyWorkspaceMutated()
        {
            Interlocked.Increment(ref s_WorkspaceMutationGen);
            lastWorkspaceMutationAt = EditorApplication.timeSinceStartup;
        }

        internal static int CurrentMutationGen()
        {
            return Volatile.Read(ref s_WorkspaceMutationGen);
        }

        internal static void NotifyAssetSaved(bool hasNonUnityAsset)
        {
            if (!initialized || EditorApplication.isPlayingOrWillChangePlaymode) return;
            var reason = hasNonUnityAsset ? "asset_saved" : "scene_saved";
            ScheduleAutoCapture(reason, EditorApplication.timeSinceStartup, hasNonUnityAsset);
        }

        /// 復元点または作業中バックアップへ紐付く撮影を要求する（HistoryCoordinator 連携入口）。
        public static void RequestCaptureForPoint(string pointId, string contentId, string opId, string reason)
        {
            RequestCaptureForPoint(pointId, contentId, opId, reason, false);
        }

        /// 復元点または作業中バックアップへ紐付く撮影を要求する（未保存オーバーレイ有無を指定）。
        public static void RequestCaptureForPoint(string pointId, string contentId, string opId, string reason, bool hasOverlays)
        {
            RequestCaptureForPoint(
                pointId,
                contentId,
                opId,
                reason,
                hasOverlays,
                CurrentMutationGen(),
                HistoryCoordinator.ReloadGen);
        }

        /// 復元点または作業中バックアップへ紐付く撮影を要求する（history-end 時点の世代と厳格照合）。
        public static void RequestCaptureForPoint(
            string pointId,
            string contentId,
            string opId,
            string reason,
            bool hasOverlays,
            int expectedMutationGen,
            long expectedReloadGen)
        {
            var normalizedReason = string.IsNullOrEmpty(reason) ? "point_capture" : reason;

            // 未保存オーバーレイを含む履歴時点（unsaved_material / 未保存編集付きバックアップ）には
            // 時点紐付けを付けない（隔離撮影は保存済みアセットを描画するためバイト一致を保証できない）。
            if (hasOverlays || string.Equals(normalizedReason, "unsaved_material", StringComparison.Ordinal))
                return;

            // contentId が空の時点へは決して pointId を紐付けない。
            if (string.IsNullOrEmpty(pointId) || string.IsNullOrEmpty(contentId))
                return;

            // history-end から poll:done までの間にワークスペース変更またはリロードが発生していた場合は時点紐付けを破棄する。
            if (CurrentMutationGen() != expectedMutationGen || HistoryCoordinator.ReloadGen != expectedReloadGen)
                return;

            // before_import は ImportPackage 開始前に即時同期撮影できた場合のみ紐付け、遅延キューへは決して入れない。
            if (string.Equals(normalizedReason, "before_import", StringComparison.Ordinal))
            {
                TryCapturePointImmediate(pointId, contentId, opId, normalizedReason);
                return;
            }

            nextTokenCheckAt = 0.0;
            var now = EditorApplication.timeSinceStartup;
            PendingTriggers.Add(new SyncTrigger
            {
                Reason = normalizedReason,
                PointId = pointId,
                ContentId = contentId,
                OpId = opId ?? "",
                TargetAvatarId = "",
                RequestedEvalMode = "",
                IsManual = false,
                IsPointBound = true,
                ResetFraming = false,
                SkipUnchangedCheck = true,
                EnqueuedAt = now,
                MutationGenAtQueue = expectedMutationGen,
                ReloadGenAtQueue = expectedReloadGen,
                QueuedAtRealtime = now,
            });
        }

        /// ImportPackage 開始直前のクリーンな状態でのみ即時同期撮影し、撮影済みデータを非同期送信する。
        /// 遅延キューへの退避は一切行わず、即時撮影できない場合は false を返して紐付けを諦める。
        public static bool TryCapturePointImmediate(string pointId, string contentId, string opId, string reason)
        {
            if (!initialized) return false;
            if (string.IsNullOrEmpty(pointId) || string.IsNullOrEmpty(contentId)) return false;
            if (!hasLoadedConfigOnce || !activeEnabled) return false;
            if (pendingImmediateUploadTask != null && !pendingImmediateUploadTask.IsCompleted) return false;

            if (EditorApplication.isPlayingOrWillChangePlaymode ||
                EditorApplication.isPlaying ||
                EditorApplication.isCompiling ||
                EditorApplication.isUpdating ||
                BuildPipeline.isBuildingPlayer)
            {
                return false;
            }

            if (HistoryCoordinator.IsBusy) return false;
            if (ImportQueue.IsImportingOrOpened()) return false;
            if (HistoryCoordinator.HasUnsavedChanges(out _, out _, false)) return false;
            if (!VisualHistoryCapture.HasGraphicsDevice() || !Bridge.HasToken()) return false;

            var project = HistoryCoordinator.ProjectRoot();
            if (string.IsNullOrEmpty(project)) return false;

            var discovered = DiscoverOpenSceneAvatars(activeCaptureInactiveAvatars);
            if (discovered.Count == 0) return false;

            var mutGenBefore = CurrentMutationGen();
            var reloadGenBefore = HistoryCoordinator.ReloadGen;
            var normalizedReason = string.IsNullOrEmpty(reason) ? "before_import" : reason;
            var uploads = new List<PreparedUpload>(discovered.Count);

            for (var i = 0; i < discovered.Count; i++)
            {
                var candidate = discovered[i];
                if (!ReverifyCandidate(candidate, activeCaptureInactiveAvatars)) continue;

                CameraFramingAnchor existingAnchor = null;
                if (LocalAnchorCache.TryGetValue(candidate.AvatarId, out var cachedAnchor) && cachedAnchor != null && cachedAnchor.IsValid())
                    existingAnchor = cachedAnchor.Clone();

                var captureOptions = new VisualCaptureOptions
                {
                    avatarId = candidate.AvatarId,
                    existingAnchor = existingAnchor,
                    resetFraming = false,
                    requestedEvalMode = VisualHistoryCapture.EvalModeSavedAssets,
                    backgroundPreset = activeBackgroundPreset,
                };

                var captureResult = CaptureIsolated(candidate.GameObject, captureOptions);
                RecordLastCaptureTime(EditorApplication.timeSinceStartup);
                ApplyFreezeBackoffIfNeeded(captureResult.captureDurationMs);

                // 撮影中にワークスペースが変化・リロード・未保存化・Import開始した場合は即座に紐付けを破棄する。
                if (CurrentMutationGen() != mutGenBefore ||
                    HistoryCoordinator.ReloadGen != reloadGenBefore ||
                    HistoryCoordinator.HasUnsavedChanges(out _, out _, false) ||
                    ImportQueue.IsImportingOrOpened())
                {
                    return false;
                }

                if (!captureResult.Succeeded) continue;

                var materialSnapshot = captureResult.materialSnapshot ?? VisualHistorySnapshot.Capture(candidate.GameObject, candidate.AvatarId);
                uploads.Add(new PreparedUpload
                {
                    Project = project,
                    AvatarId = candidate.AvatarId,
                    AvatarName = candidate.AvatarName,
                    Source = candidate.Source,
                    ObjectId = candidate.ObjectId,
                    SceneRevision = candidate.SceneRevision,
                    ActiveInScene = candidate.ActiveInScene,
                    Reason = normalizedReason,
                    PointId = pointId,
                    ContentId = contentId,
                    OpId = opId ?? "",
                    CapturedAtUtc = DateTime.UtcNow.ToString("O"),
                    IsManualRecapture = false,
                    FramingResetApplied = false,
                    Capture = captureResult,
                    MaterialSnapshot = materialSnapshot,
                });
            }

            if (uploads.Count == 0) return false;

            pendingImmediateUploadTask = UploadImmediateBatchAsync(uploads);
            return true;
        }

        /// 指定アバター（空文字なら開いている全対象アバター）の手動再撮影を要求する。
        public static void RequestManualRecapture(string avatarId)
        {
            RequestManualRecapture(avatarId, false, null);
        }

        /// 指定アバターの手動再撮影（必要なら基準構図の再調整も指定）を要求する。
        public static void RequestManualRecapture(string avatarId, bool resetFraming)
        {
            RequestManualRecapture(avatarId, resetFraming, null);
        }

        /// 指定アバターの手動再撮影（基準構図の再調整および評価モード明示指定対応）を要求する。
        public static void RequestManualRecapture(string avatarId, bool resetFraming, string evalMode)
        {
            nextTokenCheckAt = 0.0;
            var now = EditorApplication.timeSinceStartup;
            PendingTriggers.Add(new SyncTrigger
            {
                Reason = "manual_recapture",
                PointId = "",
                ContentId = "",
                OpId = "",
                TargetAvatarId = avatarId ?? "",
                RequestedEvalMode = evalMode ?? "",
                IsManual = true,
                IsPointBound = false,
                ResetFraming = resetFraming,
                SkipUnchangedCheck = true,
                EnqueuedAt = now,
                MutationGenAtQueue = CurrentMutationGen(),
                ReloadGenAtQueue = HistoryCoordinator.ReloadGen,
                QueuedAtRealtime = now,
            });
        }

        /// 開いている保存済み・未変更の Assets/*.unity シーンから Humanoid アバターを収集する。
        /// 既定（activeCaptureInactiveAvatars == false）では表示中（activeInHierarchy）のアバターのみを対象とする。
        public static List<VisualAvatarCandidate> DiscoverOpenSceneAvatars()
        {
            return DiscoverOpenSceneAvatars(activeCaptureInactiveAvatars);
        }

        /// 開いている保存済み・未変更の Assets/*.unity シーンから Humanoid アバターを収集する。
        public static List<VisualAvatarCandidate> DiscoverOpenSceneAvatars(bool includeInactive)
        {
            var result = new List<VisualAvatarCandidate>();
            var seenIds = new HashSet<string>(StringComparer.Ordinal);
            var count = SceneManager.sceneCount;

            for (var i = 0; i < count; i++)
            {
                var scene = SceneManager.GetSceneAt(i);
                if (!AvatarPortraitSync.IsEligibleScene(scene, out var source)) continue;

                var revision = AvatarPortraitSync.ComputeSceneRevision(source);
                if (string.IsNullOrEmpty(revision)) continue;

                var roots = scene.GetRootGameObjects();
                for (var r = 0; r < roots.Length; r++)
                {
                    CollectAvatarsRecursive(roots[r], source, revision, includeInactive, seenIds, result, 0);
                }
            }
            return result;
        }

        static void CollectAvatarsRecursive(
            GameObject go,
            string source,
            string revision,
            bool includeInactive,
            HashSet<string> seenIds,
            List<VisualAvatarCandidate> found,
            int depth)
        {
            if (!go || depth > MaxHierarchyDepth) return;
            if (!includeInactive && !go.activeInHierarchy) return;

            if (VisualHistoryCapture.IsHumanoidAvatar(go))
            {
                var objectId = AvatarPortraitSync.ComputeObjectId(go);
                if (!string.IsNullOrEmpty(objectId))
                {
                    var avatarId = FormatAvatarId(source, objectId);
                    if (seenIds.Add(avatarId))
                    {
                        found.Add(new VisualAvatarCandidate
                        {
                            GameObject = go,
                            AvatarId = avatarId,
                            AvatarName = go.name ?? "",
                            Source = source,
                            ObjectId = objectId,
                            SceneRevision = revision,
                            ActiveInScene = go.activeInHierarchy,
                        });
                    }
                }
                // Humanoid 配下へは降りず、Modular Avatar 等の衣装用 Animator の重複検出を防ぐ。
                return;
            }

            var transform = go.transform;
            var childCount = transform.childCount;
            for (var i = 0; i < childCount; i++)
            {
                CollectAvatarsRecursive(transform.GetChild(i).gameObject, source, revision, includeInactive, seenIds, found, depth + 1);
            }
        }

        internal static string FormatAvatarId(string normalizedScenePath, string objectId)
        {
            // local_history_visuals::is_valid_id（[A-Za-z0-9_-] / <= 128 文字）を満たす決定的な識別子を生成する。
            var key = (normalizedScenePath ?? "") + "#" + (objectId ?? "");
            using (var sha = SHA256.Create())
            {
                var digest = sha.ComputeHash(Encoding.UTF8.GetBytes(key));
                var sb = new StringBuilder(3 + 24);
                sb.Append("av_");
                for (var i = 0; i < 12; i++)
                    sb.Append(digest[i].ToString("x2", CultureInfo.InvariantCulture));
                return sb.ToString();
            }
        }

        static void OnObjectChanges(ref ObjectChangeEventStream changes)
        {
            if (s_InIsolatedCapture) return;
            if (changes.length > 0)
                NotifyWorkspaceMutated();
        }

        static void OnSceneSaved(Scene scene)
        {
            NotifyWorkspaceMutated();
            if (!AvatarPortraitSync.IsEligibleScene(scene, out _)) return;
            ScheduleAutoCapture("scene_saved", EditorApplication.timeSinceStartup, false);
        }

        static void ScheduleAutoCapture(string reason, double now, bool markAssetChange)
        {
            pendingAutoCapture = true;
            if (markAssetChange)
            {
                pendingAutoAssetChange = true;
                pendingAutoReason = "asset_saved";
            }
            else if (!pendingAutoAssetChange && !string.IsNullOrEmpty(reason))
            {
                pendingAutoReason = reason;
            }
            autoCaptureDeadline = now + activeDebounceSeconds;
        }

        static void ClearAutoCapture()
        {
            pendingAutoCapture = false;
            pendingAutoAssetChange = false;
            pendingAutoReason = "scene_saved";
        }

        static void OnSceneOpened(Scene scene, OpenSceneMode mode)
        {
            if (s_InIsolatedCapture || EditorSceneManager.IsPreviewScene(scene)) return;
            // 別シーンのアバターが以前の point_id に紐付くことを防ぐため、世代更新と全 point 紐付け破棄を行う。
            NotifyWorkspaceMutated();
            InvalidateAllPointBindings();
        }

        static void OnSceneClosed(Scene scene)
        {
            if (s_InIsolatedCapture || EditorSceneManager.IsPreviewScene(scene)) return;
            // シーン閉鎖時もワークスペース変更とみなし、既存の point 紐付けをすべて破棄する。
            NotifyWorkspaceMutated();
            InvalidateAllPointBindings();
        }

        static void InvalidateAllPointBindings()
        {
            for (var i = PendingTriggers.Count - 1; i >= 0; i--)
            {
                var item = PendingTriggers[i];
                if (item == null)
                {
                    PendingTriggers.RemoveAt(i);
                    continue;
                }
                if (item.IsPointBound)
                {
                    StripPointBinding(item);
                    if (!item.IsManual)
                        PendingTriggers.RemoveAt(i);
                }
            }
            if (activeJob != null && activeJob.Trigger != null && activeJob.Trigger.IsPointBound)
            {
                StripPointBinding(activeJob.Trigger);
            }
        }

        static void OnPlayModeStateChanged(PlayModeStateChange state)
        {
            if (state == PlayModeStateChange.ExitingEditMode || state == PlayModeStateChange.EnteredPlayMode)
            {
                AbortActiveJob();
            }
        }

        static void OnBeforeAssemblyReload()
        {
            NotifyWorkspaceMutated();
            AbortActiveJob();
            pendingIdlePollTask = null;
            pendingImmediateUploadTask = null;
        }

        static void AbortActiveJob()
        {
            activeJob = null;
            captureStepScheduled = false;
            captureStepReadyAt = 0.0;
            pendingConfigTask = null;
            pendingUploadTask = null;
            uploadingCandidate = null;
            uploadingAnchor = null;
        }

        static bool IsAutomaticTrigger(SyncTrigger trigger)
        {
            if (trigger == null || trigger.IsManual) return false;
            return string.Equals(trigger.Reason, "scene_saved", StringComparison.Ordinal) ||
                string.Equals(trigger.Reason, "asset_saved", StringComparison.Ordinal) ||
                string.Equals(trigger.Reason, "working_backup", StringComparison.Ordinal);
        }

        static bool IsPointBindingStillValid(SyncTrigger trigger, double now, bool checkUnsavedNow = true)
        {
            if (trigger == null || !trigger.IsPointBound) return false;
            if (string.IsNullOrEmpty(trigger.PointId) || string.IsNullOrEmpty(trigger.ContentId)) return false;
            if (string.Equals(trigger.Reason, "before_import", StringComparison.Ordinal)) return false;
            if (CurrentMutationGen() != trigger.MutationGenAtQueue) return false;
            if (HistoryCoordinator.ReloadGen != trigger.ReloadGenAtQueue) return false;
            if (checkUnsavedNow && HistoryCoordinator.HasUnsavedChanges(out _, out _, false)) return false;
            if (ImportQueue.Active(out _, out _, out _)) return false;
            if (now - trigger.QueuedAtRealtime > PointBoundExpirySeconds) return false;
            return true;
        }

        static void StripPointBinding(SyncTrigger trigger)
        {
            if (trigger == null || !trigger.IsPointBound) return;
            trigger.IsPointBound = false;
            trigger.PointId = "";
            trigger.ContentId = "";
            trigger.OpId = "";
            if (!trigger.IsManual)
                trigger.Reason = "scene_saved";
        }

        static bool IsWithinAutoThrottleGate(double now)
        {
            if (now < lastWorkspaceMutationAt + activeDebounceSeconds) return false;
            return (now - LastCaptureTime()) >= CurrentCooldownSeconds();
        }

        static bool HasTokenCached(double now)
        {
            if (now < nextTokenCheckAt)
                return cachedHasToken;
            cachedHasToken = Bridge.HasToken();
            nextTokenCheckAt = now + MissingTokenCheckIntervalSeconds;
            return cachedHasToken;
        }

        static bool IsEditorQuicklySafeForCapture()
        {
            if (EditorApplication.isPlayingOrWillChangePlaymode ||
                EditorApplication.isPlaying ||
                EditorApplication.isCompiling ||
                EditorApplication.isUpdating ||
                BuildPipeline.isBuildingPlayer)
            {
                return false;
            }

            if (HistoryCoordinator.IsBusy) return false;
            if (ImportQueue.Active(out _, out _, out _)) return false;
            return VisualHistoryCapture.HasGraphicsDevice();
        }

        static bool IsEditorSafeForCaptureCached(double now)
        {
            if (!IsEditorQuicklySafeForCapture())
            {
                cachedEditorSafe = false;
                return false;
            }
            if (now < nextSafetyCheckAt)
                return cachedEditorSafe;

            cachedEditorSafe = IsEditorSafeForCapture();
            nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
            return cachedEditorSafe;
        }

        static bool IsEditorSafeForCapture()
        {
            if (!IsEditorQuicklySafeForCapture())
                return false;

            // 未保存シーンまたは未保存アセットがある間は撮影を延期し、AssetDatabase.SaveAssets() は一切呼ばない。
            if (HistoryCoordinator.HasUnsavedChanges(out _, out _, false))
                return false;

            var hasToken = Bridge.HasToken();
            cachedHasToken = hasToken;
            nextTokenCheckAt = EditorApplication.timeSinceStartup + MissingTokenCheckIntervalSeconds;
            return hasToken;
        }

        static double CurrentIdlePollIntervalSeconds()
        {
            return (hasLoadedConfigOnce && !activeEnabled)
                ? DisabledConfigPollIntervalSeconds
                : ConfigPollIntervalSeconds;
        }

        static double CurrentCooldownSeconds()
        {
            var stored = SessionState.GetFloat(CooldownSessionKey, (float)activeMinIntervalSeconds);
            return Math.Max(activeMinIntervalSeconds, Math.Min(MaxFreezeBackoffSeconds, stored));
        }

        static void SetCooldownSeconds(double seconds)
        {
            var clamped = Math.Max(activeMinIntervalSeconds, Math.Min(MaxFreezeBackoffSeconds, seconds));
            SessionState.SetFloat(CooldownSessionKey, (float)clamped);
        }

        static double LastCaptureTime()
        {
            return SessionState.GetFloat(LastCaptureTimeSessionKey, -10000f);
        }

        static void RecordLastCaptureTime(double now)
        {
            SessionState.SetFloat(LastCaptureTimeSessionKey, (float)now);
        }

        static void OnEditorUpdate()
        {
            if (!initialized) return;

            var now = EditorApplication.timeSinceStartup;

            // 0. 即時撮影バッチの非同期アップロード完了を処理する。
            if (pendingImmediateUploadTask != null && pendingImmediateUploadTask.IsCompleted)
            {
                var results = !pendingImmediateUploadTask.IsFaulted && !pendingImmediateUploadTask.IsCanceled
                    ? pendingImmediateUploadTask.Result
                    : null;
                pendingImmediateUploadTask = null;
                if (results != null)
                {
                    for (var i = 0; i < results.Count; i++)
                    {
                        var item = results[i];
                        if (item == null || !item.Ok || string.IsNullOrEmpty(item.AvatarId)) continue;
                        if (!string.IsNullOrEmpty(item.SceneRevision))
                            LastCapturedRevisionByAvatar[item.AvatarId] = item.SceneRevision;
                        if (item.Anchor != null && item.Anchor.IsValid())
                            LocalAnchorCache[item.AvatarId] = item.Anchor;
                    }
                }
            }

            // 0.5. アイドル中の定期 visual-config ポーリング完了を処理する（デスクトップ UI の「今すぐ再撮影」検知用）。
            if (pendingIdlePollTask != null)
            {
                if (!pendingIdlePollTask.IsCompleted) return;
                var pollOutcome = pendingIdlePollTask.Result;
                pendingIdlePollTask = null;
                HandleIdlePollOutcome(pollOutcome, now);
            }

            // 1. 進行中の config 問い合わせ完了を処理する。
            if (pendingConfigTask != null)
            {
                if (!pendingConfigTask.IsCompleted) return;
                var outcome = pendingConfigTask.Result;
                pendingConfigTask = null;
                HandleConfigOutcome(outcome, now);
                return;
            }

            // 2. 進行中のアップロード完了を処理する。
            if (pendingUploadTask != null)
            {
                if (!pendingUploadTask.IsCompleted) return;
                var ok = pendingUploadTask.Result;
                pendingUploadTask = null;
                HandleUploadOutcome(ok, now);
                return;
            }

            // トークン不在時は最大 2 秒に 1 回だけ存在を確認し、毎フレームの安全確認やポーリングをスキップする。
            if (!HasTokenCached(now))
            {
                if (activeJob != null)
                    AbortActiveJob();
                return;
            }

            if (activeJob?.SnapshotStatus != null)
            {
                if (activeJob.SnapshotStatus.IsCompleted) StartSnapshot(activeJob, now);
                return;
            }
            if (activeJob?.SavingSnapshot == true) return;

            // 3. 撮影キューが残っていれば 1 ティック（非フォーカス時でも止まらない update ベース）につき最大 1 体ずつ撮影する（V09）。
            if (activeJob != null && activeJob.CaptureQueue != null && activeJob.CaptureQueue.Count > 0)
            {
                if (!captureStepScheduled)
                {
                    if (!IsEditorSafeForCaptureCached(now))
                    {
                        // 未保存・再生中・コンパイル中に入ったら撮影を中断して延期する。
                        RequeueTriggerIfNeeded(activeJob.Trigger, now);
                        AbortActiveJob();
                        return;
                    }
                    ScheduleNextCaptureStep();
                }
                else if (now >= captureStepReadyAt)
                {
                    // 撮影開始直前はスロットルなしの即時安全確認を行う。
                    if (!IsEditorSafeForCapture())
                    {
                        cachedEditorSafe = false;
                        nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
                        RequeueTriggerIfNeeded(activeJob.Trigger, now);
                        AbortActiveJob();
                        return;
                    }
                    cachedEditorSafe = true;
                    nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
                    captureStepScheduled = false;
                    ProcessNextCapture(now);
                }
                else if (!IsEditorQuicklySafeForCapture())
                {
                    cachedEditorSafe = false;
                    RequeueTriggerIfNeeded(activeJob.Trigger, now);
                    AbortActiveJob();
                }
                return;
            }

            if (activeJob != null)
            {
                FinishJobSuccess();
                return;
            }

            // 自動撮影オフかつ保留トリガー・進行中ジョブが無い場合は安全検査や自動撮影を省き、間引きポーリングのみ行う。
            if (hasLoadedConfigOnce && !activeEnabled && PendingTriggers.Count == 0 && activeJob == null)
            {
                TryStartIdleConfigPoll(now);
                return;
            }

            // 4. 待機中: 期限切れ・変更済み・不整合の保留要求を掃除する。
            PruneExpiredTriggers(now);

            // 5. 新しいジョブを起動できるか確認する。
            if (now < nextRetryAfter) return;

            SyncTrigger nextTrigger = TryDequeueReadyTrigger(now);
            if (nextTrigger == null && pendingAutoCapture && now >= autoCaptureDeadline)
            {
                if (IsWithinAutoThrottleGate(now) && IsEditorSafeForCaptureCached(now))
                {
                    if (!IsEditorSafeForCapture())
                    {
                        cachedEditorSafe = false;
                        nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
                    }
                    else
                    {
                        cachedEditorSafe = true;
                        nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
                        var autoReason = string.IsNullOrEmpty(pendingAutoReason) ? "scene_saved" : pendingAutoReason;
                        var skipUnchanged = pendingAutoAssetChange ||
                            string.Equals(autoReason, "asset_saved", StringComparison.Ordinal);
                        ClearAutoCapture();
                        nextTrigger = new SyncTrigger
                        {
                            Reason = autoReason,
                            PointId = "",
                            ContentId = "",
                            OpId = "",
                            TargetAvatarId = "",
                            RequestedEvalMode = VisualHistoryCapture.EvalModeSavedAssets,
                            IsManual = false,
                            IsPointBound = false,
                            ResetFraming = false,
                            SkipUnchangedCheck = skipUnchanged,
                            SnapshotRequested = true,
                            EnqueuedAt = now,
                            MutationGenAtQueue = CurrentMutationGen(),
                            ReloadGenAtQueue = HistoryCoordinator.ReloadGen,
                            QueuedAtRealtime = now,
                        };
                    }
                }
            }

            if (nextTrigger != null)
            {
                StartJob(nextTrigger, now);
                return;
            }

            // 6. アイドル時に定期ポーリングでデスクトップ UI からの再撮影要求・設定変更を取得する。
            TryStartIdleConfigPoll(now);
        }

        static SyncTrigger TryDequeueReadyTrigger(double now)
        {
            if (PendingTriggers.Count == 0) return null;
            if (!IsEditorSafeForCaptureCached(now)) return null;

            for (var i = 0; i < PendingTriggers.Count; i++)
            {
                var candidate = PendingTriggers[i];
                if (candidate == null)
                {
                    PendingTriggers.RemoveAt(i);
                    i--;
                    continue;
                }

                if (candidate.IsPointBound && !IsPointBindingStillValid(candidate, now, checkUnsavedNow: false))
                {
                    StripPointBinding(candidate);
                    PendingTriggers.RemoveAt(i);
                    i--;
                    ScheduleAutoCapture("scene_saved", now, false);
                    continue;
                }

                var isPointBoundWorkingBackup = candidate.IsPointBound &&
                    string.Equals(candidate.Reason, "working_backup", StringComparison.Ordinal);
                if (IsAutomaticTrigger(candidate))
                {
                    if (isPointBoundWorkingBackup)
                    {
                        // 有効な working_backup 時点紐付けは 10 秒の鮮度窓内に紐付けられるよう、
                        // 30 秒の scene_saved クールダウンを回避しつつデバウンスと安全条件は尊重する。
                        if (now < lastWorkspaceMutationAt + activeDebounceSeconds)
                            continue;
                    }
                    else if (!IsWithinAutoThrottleGate(now))
                    {
                        continue;
                    }
                }

                // 実際に撮影ジョブを開始する直前はスロットルなしの即時安全確認を行う。
                if (!IsEditorSafeForCapture())
                {
                    cachedEditorSafe = false;
                    nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;
                    return null;
                }
                cachedEditorSafe = true;
                nextSafetyCheckAt = now + SafetyCheckThrottleSeconds;

                if (candidate.IsPointBound && !IsPointBindingStillValid(candidate, now, checkUnsavedNow: true))
                {
                    StripPointBinding(candidate);
                    PendingTriggers.RemoveAt(i);
                    i--;
                    ScheduleAutoCapture("scene_saved", now, false);
                    continue;
                }

                PendingTriggers.RemoveAt(i);
                // 定期バックアップが先に同じ保存を記録した場合は、その撮影にまとめる。
                if (isPointBoundWorkingBackup) ClearAutoCapture();
                return candidate;
            }
            return null;
        }

        static void PruneExpiredTriggers(double now)
        {
            for (var i = PendingTriggers.Count - 1; i >= 0; i--)
            {
                var item = PendingTriggers[i];
                if (item == null)
                {
                    PendingTriggers.RemoveAt(i);
                    continue;
                }

                if (item.IsPointBound)
                {
                    if (!IsPointBindingStillValid(item, now, checkUnsavedNow: false))
                    {
                        var wasAutomatic = IsAutomaticTrigger(item);
                        StripPointBinding(item);
                        PendingTriggers.RemoveAt(i);
                        if (wasAutomatic)
                            ScheduleAutoCapture("scene_saved", now, false);
                    }
                    continue;
                }

                if (now - item.EnqueuedAt > PendingRequestExpirySeconds)
                    PendingTriggers.RemoveAt(i);
            }
        }

        static void RequeueTriggerIfNeeded(SyncTrigger trigger, double now)
        {
            if (trigger == null) return;
            if (trigger.IsManual)
            {
                if (now - trigger.EnqueuedAt <= PendingRequestExpirySeconds)
                    PendingTriggers.Add(trigger);
                return;
            }

            if (trigger.IsPointBound)
            {
                if (IsPointBindingStillValid(trigger, now))
                {
                    PendingTriggers.Add(trigger);
                }
                else
                {
                    StripPointBinding(trigger);
                    ScheduleAutoCapture("scene_saved", now, false);
                }
                return;
            }

            ScheduleAutoCapture(trigger.Reason, now, trigger.SkipUnchangedCheck);
        }

        static void TryStartIdleConfigPoll(double now)
        {
            if (pendingIdlePollTask != null || now < nextIdlePollAt) return;
            if (!Bridge.HasToken())
            {
                cachedHasToken = false;
                nextTokenCheckAt = now + MissingTokenCheckIntervalSeconds;
                return;
            }
            cachedHasToken = true;
            nextTokenCheckAt = now + MissingTokenCheckIntervalSeconds;

            if (EditorApplication.isPlayingOrWillChangePlaymode ||
                EditorApplication.isPlaying ||
                EditorApplication.isCompiling ||
                EditorApplication.isUpdating ||
                BuildPipeline.isBuildingPlayer)
            {
                return;
            }

            nextIdlePollAt = now + CurrentIdlePollIntervalSeconds();

            var project = HistoryCoordinator.ProjectRoot();
            if (string.IsNullOrEmpty(project)) return;

            // 設定変更（captureInactiveAvatars 切替）や明示再撮影要求を取りこぼさないよう、
            // config ポーリング時の ID 照会のみ非表示アバターも含めて列挙する。
            var discovered = DiscoverOpenSceneAvatars(true);
            if (discovered.Count == 0) return;

            var avatarIds = new string[discovered.Count];
            for (var i = 0; i < discovered.Count; i++)
                avatarIds[i] = discovered[i].AvatarId;

            var reqJson = JsonUtility.ToJson(new VisualConfigRequest
            {
                project = project,
                avatarIds = avatarIds,
            });
            pendingIdlePollTask = PostAsync(ConfigRoute, reqJson);
        }

        static void HandleIdlePollOutcome(PostOutcome outcome, double now)
        {
            if (!outcome.Ok || string.IsNullOrEmpty(outcome.Body))
            {
                ScheduleIdlePollFailureBackoff(now);
                return;
            }

            VisualConfigReply reply = null;
            try
            {
                reply = JsonUtility.FromJson<VisualConfigReply>(outcome.Body);
            }
            catch (ArgumentException)
            {
                reply = null;
            }
            if (reply == null)
            {
                ScheduleIdlePollFailureBackoff(now);
                return;
            }

            consecutiveIdlePollFailures = 0;
            ApplyConfig(reply);
            nextIdlePollAt = now + (reply.enabled ? ConfigPollIntervalSeconds : DisabledConfigPollIntervalSeconds);
            CacheAnchorsFromReply(reply, null);
            EnqueueRequestedRecaptures(reply, null, false);
        }

        static void ScheduleIdlePollFailureBackoff(double now)
        {
            consecutiveIdlePollFailures++;
            var shift = Math.Min(consecutiveIdlePollFailures - 1, 5);
            var delay = Math.Min(IdlePollBackoffMaxSeconds, ConfigPollIntervalSeconds * (1 << shift));
            nextIdlePollAt = now + delay;
        }

        static void StartJob(SyncTrigger trigger, double now)
        {
            if (trigger.IsPointBound && !IsPointBindingStillValid(trigger, now))
            {
                StripPointBinding(trigger);
                if (!trigger.IsManual)
                {
                    ScheduleAutoCapture("scene_saved", now, false);
                    return;
                }
            }

            var project = HistoryCoordinator.ProjectRoot();
            if (string.IsNullOrEmpty(project)) return;

            // 最新の captureInactiveAvatars 設定を /unity/visual-config から取得した直後にフィルタするため、
            // ここでは非表示アバターも含めて候補を収集する。
            var discovered = DiscoverOpenSceneAvatars(true);
            if (discovered.Count == 0) return;

            var avatarIds = new string[discovered.Count];
            for (var i = 0; i < discovered.Count; i++)
                avatarIds[i] = discovered[i].AvatarId;

            activeJob = new ActiveJob
            {
                Project = project,
                Trigger = trigger,
                DiscoveredAvatars = discovered,
                AvatarConfigs = new Dictionary<string, VisualAvatarConfig>(StringComparer.Ordinal),
                CaptureQueue = new Queue<VisualAvatarCandidate>(),
            };

            nextIdlePollAt = now + CurrentIdlePollIntervalSeconds();
            var reqJson = JsonUtility.ToJson(new VisualConfigRequest
            {
                project = project,
                avatarIds = avatarIds,
            });
            pendingConfigTask = PostAsync(ConfigRoute, reqJson);
        }

        static void HandleConfigOutcome(PostOutcome outcome, double now)
        {
            if (activeJob == null) return;
            if (!outcome.Ok)
            {
                FailJob(now);
                return;
            }

            VisualConfigReply reply = null;
            try
            {
                if (!string.IsNullOrEmpty(outcome.Body))
                    reply = JsonUtility.FromJson<VisualConfigReply>(outcome.Body);
            }
            catch (ArgumentException)
            {
                reply = null;
            }

            if (reply == null)
            {
                FailJob(now);
                return;
            }

            consecutiveIdlePollFailures = 0;
            ApplyConfig(reply);
            nextIdlePollAt = now + (reply.enabled ? ConfigPollIntervalSeconds : DisabledConfigPollIntervalSeconds);
            activeJob.Config = reply;
            CacheAnchorsFromReply(reply, activeJob.AvatarConfigs);

            var trigger = activeJob.Trigger;
            if (trigger.IsPointBound && !IsPointBindingStillValid(trigger, now))
                StripPointBinding(trigger);

            if (!reply.enabled && !trigger.IsManual)
            {
                // 自動撮影がオフでも、デスクトップ UI からの手動再撮影要求は取り込む。
                EnqueueRequestedRecaptures(reply, null, false);
                FinishJobSuccess();
                return;
            }

            EnqueueRequestedRecaptures(reply, trigger.TargetAvatarId, trigger.IsManual);

            var allowInactiveForTrigger = reply.captureInactiveAvatars ||
                (trigger.IsManual && !string.IsNullOrEmpty(trigger.TargetAvatarId));

            for (var i = 0; i < activeJob.DiscoveredAvatars.Count; i++)
            {
                var candidate = activeJob.DiscoveredAvatars[i];
                if (!allowInactiveForTrigger && !candidate.ActiveInScene) continue;
                if (!MatchesTargetAvatar(candidate, trigger.TargetAvatarId)) continue;

                activeJob.AvatarConfigs.TryGetValue(candidate.AvatarId, out var avatarCfg);
                if (!trigger.IsManual && !trigger.IsPointBound && !trigger.SkipUnchangedCheck)
                {
                    var wantsReset = avatarCfg != null && (avatarCfg.resetFraming || avatarCfg.recaptureRequested);
                    if (!wantsReset && IsUnchangedSinceLastCapture(candidate, avatarCfg))
                        continue;
                }

                activeJob.CaptureQueue.Enqueue(candidate);
            }

            if (activeJob.CaptureQueue.Count == 0)
                FinishJobSuccess();
            else if (trigger.SnapshotRequested)
                activeJob.SnapshotStatus = HistoryCoordinator.QueryStatusAsync();
        }

        // 保存後に撮影対象が確定した時だけ、全員分の復元点を一度に作る。
        static void StartSnapshot(ActiveJob job, double now)
        {
            var task = job.SnapshotStatus;
            job.SnapshotStatus = null;
            var trigger = job.Trigger;
            if (Superseded(trigger) || !IsEditorSafeForCapture())
            {
                RequeueTriggerIfNeeded(trigger, now);
                AbortActiveJob();
                return;
            }
            var status = task.Status == TaskStatus.RanToCompletion ? task.Result : null;
            if (status?.Kind != HistoryStatusKind.Active || !status.SupportsWorkingBackups)
                return; // 旧版では従来どおり写真のみ残す。

            job.SavingSnapshot = true;
            HistoryCoordinator.TryStartCoordinatedCapture("working_backup", (ok, _, message) =>
            {
                if (activeJob != job) return;
                job.SavingSnapshot = false;
                if (Superseded(trigger))
                {
                    RequeueTriggerIfNeeded(trigger, EditorApplication.timeSinceStartup);
                    AbortActiveJob();
                }
                else if (!ok)
                    Debug.LogWarning(Bridge.ProductName + ": 自動撮影の復元点を作成できませんでした。" + message);
            }, status, (point, content, operation) =>
            {
                if (activeJob != job || Superseded(trigger)) return;
                trigger.PointId = point;
                trigger.ContentId = content;
                trigger.OpId = operation ?? "";
                trigger.IsPointBound = true;
                trigger.QueuedAtRealtime = EditorApplication.timeSinceStartup;
            });
        }

        static bool Superseded(SyncTrigger trigger)
        {
            return pendingAutoCapture || trigger.MutationGenAtQueue != CurrentMutationGen() ||
                trigger.ReloadGenAtQueue != HistoryCoordinator.ReloadGen;
        }

        static void CacheAnchorsFromReply(VisualConfigReply reply, Dictionary<string, VisualAvatarConfig> targetMap)
        {
            if (reply == null || reply.avatars == null) return;
            for (var i = 0; i < reply.avatars.Length; i++)
            {
                var ac = reply.avatars[i];
                if (ac == null || string.IsNullOrEmpty(ac.avatarId)) continue;
                if (targetMap != null)
                    targetMap[ac.avatarId] = ac;
                if (ac.anchor != null && ac.anchor.IsValid() && !ac.resetFraming)
                {
                    var merged = ac.anchor.Clone();
                    MergeCachedBaselineIfMissing(ac.avatarId, merged);
                    LocalAnchorCache[ac.avatarId] = merged;
                }
            }
        }

        static void EnqueueRequestedRecaptures(VisualConfigReply reply, string activeManualAvatarId, bool activeIsManual)
        {
            if (reply == null || reply.avatars == null) return;
            for (var i = 0; i < reply.avatars.Length; i++)
            {
                var ac = reply.avatars[i];
                if (ac == null || string.IsNullOrEmpty(ac.avatarId) || !ac.recaptureRequested) continue;
                if (activeIsManual && (string.IsNullOrEmpty(activeManualAvatarId) ||
                    string.Equals(activeManualAvatarId, ac.avatarId, StringComparison.Ordinal)))
                {
                    continue;
                }
                if (HasPendingManualRecaptureFor(ac.avatarId)) continue;
                RequestManualRecapture(ac.avatarId, ac.resetFraming, ac.requestedEvalMode);
            }
        }

        static bool HasPendingManualRecaptureFor(string avatarId)
        {
            for (var i = 0; i < PendingTriggers.Count; i++)
            {
                var t = PendingTriggers[i];
                if (t == null || !t.IsManual) continue;
                if (string.IsNullOrEmpty(t.TargetAvatarId) ||
                    string.Equals(t.TargetAvatarId, avatarId, StringComparison.Ordinal))
                {
                    return true;
                }
            }
            return false;
        }

        static void ApplyConfig(VisualConfigReply reply)
        {
            hasLoadedConfigOnce = true;
            activeEnabled = reply.enabled;
            activeCaptureInactiveAvatars = reply.captureInactiveAvatars;
            activeDebounceSeconds = reply.debounceSeconds > 0f ? reply.debounceSeconds : DefaultDebounceSeconds;
            activeMinIntervalSeconds = reply.minIntervalSeconds > 0f ? reply.minIntervalSeconds : DefaultMinIntervalSeconds;
            activeMaxFreezeMs = reply.maxFreezeMs > 0 ? reply.maxFreezeMs : DefaultMaxFreezeMs;
            activeEvalMode = string.IsNullOrEmpty(reply.evalMode)
                ? VisualHistoryCapture.EvalModeSavedAssets
                : reply.evalMode;
            activeBackgroundPreset = string.IsNullOrEmpty(reply.backgroundPreset)
                ? VisualHistoryCapture.BackgroundNeutralGray
                : reply.backgroundPreset;

            if (CurrentCooldownSeconds() < activeMinIntervalSeconds)
                SetCooldownSeconds(activeMinIntervalSeconds);
        }

        static bool MatchesTargetAvatar(VisualAvatarCandidate candidate, string targetAvatarId)
        {
            if (string.IsNullOrEmpty(targetAvatarId)) return true;
            var legacyKey = (candidate.Source ?? "") + "#" + (candidate.ObjectId ?? "");
            return string.Equals(candidate.AvatarId, targetAvatarId, StringComparison.Ordinal) ||
                string.Equals(legacyKey, targetAvatarId, StringComparison.Ordinal) ||
                string.Equals(candidate.ObjectId, targetAvatarId, StringComparison.Ordinal) ||
                string.Equals(candidate.AvatarName, targetAvatarId, StringComparison.Ordinal);
        }

        static void MergeCachedBaselineIfMissing(string avatarId, CameraFramingAnchor target)
        {
            if (target == null || target.HasValidBaselineBounds() || string.IsNullOrEmpty(avatarId))
                return;
            if (LocalAnchorCache.TryGetValue(avatarId, out var cached) &&
                cached != null &&
                cached.IsValid() &&
                cached.framingRevision == target.framingRevision &&
                cached.HasValidBaselineBounds())
            {
                target.hasBaselineBounds = true;
                target.baselineMinX = cached.baselineMinX;
                target.baselineMaxX = cached.baselineMaxX;
                target.baselineMinY = cached.baselineMinY;
                target.baselineMaxY = cached.baselineMaxY;
            }
        }

        static string ResolveEvalModeForTrigger(SyncTrigger trigger, VisualAvatarConfig avatarCfg)
        {
            if (trigger == null)
                return VisualHistoryCapture.EvalModeSavedAssets;

            // 明示指定（例: RequestManualRecapture(..., evalMode: "post_build")）を最優先する。
            if (!string.IsNullOrEmpty(trigger.RequestedEvalMode))
                return NormalizeEvalMode(trigger.RequestedEvalMode);

            if (trigger.IsManual && avatarCfg != null && !string.IsNullOrEmpty(avatarCfg.requestedEvalMode))
                return NormalizeEvalMode(avatarCfg.requestedEvalMode);

            // Ctrl+S 自動保存（scene_saved）、単一アセット保存（asset_saved）、自動作業中バックアップ（working_backup）では
            // NDMF post_build のメインスレッド停止を避けるため常に saved_assets を使用する。
            if (!trigger.IsManual &&
                (!trigger.IsPointBound ||
                 string.Equals(trigger.Reason, "scene_saved", StringComparison.Ordinal) ||
                 string.Equals(trigger.Reason, "asset_saved", StringComparison.Ordinal) ||
                 string.Equals(trigger.Reason, "working_backup", StringComparison.Ordinal)))
            {
                return VisualHistoryCapture.EvalModeSavedAssets;
            }

            // 手動撮影・明示的復元点マイルストーン時のみ設定の post_build を許可する。
            return NormalizeEvalMode(activeEvalMode);
        }

        static string NormalizeEvalMode(string raw)
        {
            if (string.Equals(raw, VisualHistoryCapture.EvalModePostBuild, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(raw, "postBuild", StringComparison.OrdinalIgnoreCase))
            {
                return VisualHistoryCapture.EvalModePostBuild;
            }
            return VisualHistoryCapture.EvalModeSavedAssets;
        }

        static void ScheduleNextCaptureStep()
        {
            if (captureStepScheduled) return;
            captureStepScheduled = true;
            captureStepReadyAt = EditorApplication.timeSinceStartup + 0.05;
        }

        static bool IsUnchangedSinceLastCapture(VisualAvatarCandidate candidate, VisualAvatarConfig avatarCfg)
        {
            if (avatarCfg != null &&
                !string.IsNullOrEmpty(avatarCfg.lastSceneRevision) &&
                string.Equals(avatarCfg.lastSceneRevision, candidate.SceneRevision, StringComparison.Ordinal))
            {
                return true;
            }

            return LastCapturedRevisionByAvatar.TryGetValue(candidate.AvatarId, out var prevRev) &&
                string.Equals(prevRev, candidate.SceneRevision, StringComparison.Ordinal);
        }

        static VisualCaptureResult CaptureIsolated(GameObject target, VisualCaptureOptions options)
        {
            s_InIsolatedCapture = true;
            try
            {
                return VisualHistoryCapture.Capture(target, options);
            }
            finally
            {
                s_InIsolatedCapture = false;
            }
        }

        static void ProcessNextCapture(double now)
        {
            var allowInactive = activeCaptureInactiveAvatars ||
                (activeJob.Trigger.IsManual && !string.IsNullOrEmpty(activeJob.Trigger.TargetAvatarId));

            while (activeJob != null && activeJob.CaptureQueue.Count > 0)
            {
                var candidate = activeJob.CaptureQueue.Dequeue();
                if (!ReverifyCandidate(candidate, allowInactive)) continue;

                // 撮影実行直前の厳格鮮度・変更検査
                if (activeJob.Trigger.IsPointBound && !IsPointBindingStillValid(activeJob.Trigger, now))
                    StripPointBinding(activeJob.Trigger);

                activeJob.AvatarConfigs.TryGetValue(candidate.AvatarId, out var avatarCfg);
                CameraFramingAnchor existingAnchor = null;
                if (avatarCfg != null && avatarCfg.anchor != null && avatarCfg.anchor.IsValid())
                {
                    existingAnchor = avatarCfg.anchor.Clone();
                    MergeCachedBaselineIfMissing(candidate.AvatarId, existingAnchor);
                }
                else if (LocalAnchorCache.TryGetValue(candidate.AvatarId, out var cachedAnchor) && cachedAnchor.IsValid())
                {
                    existingAnchor = cachedAnchor.Clone();
                }

                var resetFraming = activeJob.Trigger.ResetFraming || (avatarCfg != null && avatarCfg.resetFraming);
                var evalModeForShot = ResolveEvalModeForTrigger(activeJob.Trigger, avatarCfg);
                var captureOptions = new VisualCaptureOptions
                {
                    avatarId = candidate.AvatarId,
                    existingAnchor = existingAnchor,
                    resetFraming = resetFraming,
                    requestedEvalMode = evalModeForShot,
                    backgroundPreset = activeBackgroundPreset,
                };

                var captureResult = CaptureIsolated(candidate.GameObject, captureOptions);
                RecordLastCaptureTime(now);
                ApplyFreezeBackoffIfNeeded(captureResult.captureDurationMs);

                if (!captureResult.Succeeded)
                {
                    // 1 フレームにつき最大 1 体の撮影制限を守るため、失敗時も残りは次フレームへ送る。
                    if (activeJob != null && activeJob.CaptureQueue.Count > 0)
                        ScheduleNextCaptureStep();
                    else
                        FinishJobSuccess();
                    return;
                }

                // アップロード直前の厳格鮮度・変更検査（撮影中や待機中に状態が変わった場合は時点紐付けを完全破棄する）
                if (activeJob.Trigger.IsPointBound && !IsPointBindingStillValid(activeJob.Trigger, EditorApplication.timeSinceStartup))
                    StripPointBinding(activeJob.Trigger);

                var uploadPointId = activeJob.Trigger.IsPointBound ? activeJob.Trigger.PointId : "";
                var uploadContentId = activeJob.Trigger.IsPointBound ? activeJob.Trigger.ContentId : "";
                var uploadOpId = activeJob.Trigger.IsPointBound ? activeJob.Trigger.OpId : "";
                if (string.IsNullOrEmpty(uploadPointId) || string.IsNullOrEmpty(uploadContentId))
                {
                    uploadPointId = "";
                    uploadContentId = "";
                    uploadOpId = "";
                }

                var materialSnapshot = captureResult.materialSnapshot ?? VisualHistorySnapshot.Capture(candidate.GameObject, candidate.AvatarId);
                var prepared = new PreparedUpload
                {
                    Project = activeJob.Project,
                    AvatarId = candidate.AvatarId,
                    AvatarName = candidate.AvatarName,
                    Source = candidate.Source,
                    ObjectId = candidate.ObjectId,
                    SceneRevision = candidate.SceneRevision,
                    ActiveInScene = candidate.ActiveInScene,
                    Reason = activeJob.Trigger.Reason,
                    PointId = uploadPointId,
                    ContentId = uploadContentId,
                    OpId = uploadOpId,
                    CapturedAtUtc = DateTime.UtcNow.ToString("O"),
                    IsManualRecapture = activeJob.Trigger.IsManual,
                    FramingResetApplied = resetFraming && captureResult.anchor != null && captureResult.anchor.IsValid(),
                    Capture = captureResult,
                    MaterialSnapshot = materialSnapshot,
                };

                uploadingCandidate = candidate;
                uploadingAnchor = captureResult.anchor != null ? captureResult.anchor.Clone() : null;
                pendingUploadTask = UploadAsync(prepared);
                return;
            }

            FinishJobSuccess();
        }

        internal static void ApplyFreezeBackoffIfNeeded(int captureDurationMs)
        {
            if (activeMaxFreezeMs <= 0) return;

            // エディタセッション初回の撮影はシェーダー初回ウォームアップ（~1 秒弱）を含むため、
            // 初回超過だけで定常撮影のクールダウンを倍増させない。
            if (!SessionState.GetBool(SessionWarmedUpKey, false))
            {
                SessionState.SetBool(SessionWarmedUpKey, true);
                SessionState.SetInt(ConsecutiveSlowSessionKey, 0);
                return;
            }

            var current = CurrentCooldownSeconds();
            if (captureDurationMs > activeMaxFreezeMs)
            {
                var slowCount = SessionState.GetInt(ConsecutiveSlowSessionKey, 0) + 1;
                SessionState.SetInt(ConsecutiveSlowSessionKey, slowCount);
                if (slowCount < ConsecutiveSlowCapturesBeforeBackoff)
                    return;

                var next = Math.Min(MaxFreezeBackoffSeconds, Math.Max(activeMinIntervalSeconds, current) * 2.0);
                SetCooldownSeconds(next);
                Debug.LogWarning(
                    Bridge.ProductName +
                    ": アバター自動撮影に " + captureDurationMs + " ms かかりました（上限目安 " + activeMaxFreezeMs +
                    " ms を連続 " + slowCount + " 回超過）。作業への影響を抑えるため、次回の自動撮影間隔を " +
                    (int)Math.Ceiling(next) + " 秒に延長します。");
            }
            else
            {
                SessionState.SetInt(ConsecutiveSlowSessionKey, 0);
                if (captureDurationMs <= activeMaxFreezeMs / 2 && current > activeMinIntervalSeconds)
                {
                    var recovered = Math.Max(activeMinIntervalSeconds, current * 0.5);
                    SetCooldownSeconds(recovered);
                }
            }
        }

        static bool ReverifyCandidate(VisualAvatarCandidate candidate, bool allowInactive)
        {
            if (candidate == null || candidate.GameObject == null) return false;
            var go = candidate.GameObject;
            candidate.ActiveInScene = go.activeInHierarchy;
            if (!allowInactive && !candidate.ActiveInScene) return false;
            if (!AvatarPortraitSync.IsEligibleScene(go.scene, out var source)) return false;
            if (!string.Equals(source, candidate.Source, StringComparison.Ordinal)) return false;
            if (!VisualHistoryCapture.IsHumanoidAvatar(go)) return false;
            var revision = AvatarPortraitSync.ComputeSceneRevision(source);
            if (!string.Equals(revision, candidate.SceneRevision, StringComparison.Ordinal)) return false;
            var objectId = AvatarPortraitSync.ComputeObjectId(go);
            return string.Equals(objectId, candidate.ObjectId, StringComparison.Ordinal);
        }

        static Task<bool> UploadAsync(PreparedUpload prepared)
        {
            return Task.Run(() => UploadSingle(prepared));
        }

        static Task<List<ImmediateUploadResult>> UploadImmediateBatchAsync(List<PreparedUpload> uploads)
        {
            return Task.Run(() =>
            {
                var results = new List<ImmediateUploadResult>(uploads.Count);
                for (var i = 0; i < uploads.Count; i++)
                {
                    var item = uploads[i];
                    var ok = UploadSingle(item);
                    results.Add(new ImmediateUploadResult
                    {
                        AvatarId = item.AvatarId,
                        SceneRevision = item.SceneRevision,
                        Anchor = item.Capture != null && item.Capture.anchor != null ? item.Capture.anchor.Clone() : null,
                        Ok = ok,
                    });
                }
                return results;
            });
        }

        static bool UploadSingle(PreparedUpload prepared)
        {
            try
            {
                var json = BuildUploadJson(prepared);
                if (string.IsNullOrEmpty(json) || Encoding.UTF8.GetByteCount(json) > MaxUploadJsonBytes)
                    return false;

                var body = Bridge.Post(CaptureRoute, json);
                if (string.IsNullOrEmpty(body)) return false;
                var reply = JsonUtility.FromJson<VisualCaptureUploadReply>(body);
                return reply != null && reply.ok;
            }
            catch (Exception)
            {
                return false;
            }
        }

        static string BuildUploadJson(PreparedUpload prepared)
        {
            var capture = prepared.Capture;
            var plugins = BuildPluginVersionArray(capture.pluginVersions);
            var pointId = prepared.PointId ?? "";
            var contentId = prepared.ContentId ?? "";
            var opId = prepared.OpId ?? "";
            var reason = prepared.Reason ?? "";
            // contentId が空の状態で pointId を送信しない多層防御。
            if (string.IsNullOrEmpty(pointId) || string.IsNullOrEmpty(contentId))
            {
                pointId = "";
                contentId = "";
                opId = "";
                if (string.Equals(reason, "before_import", StringComparison.Ordinal) ||
                    string.Equals(reason, "point_capture", StringComparison.Ordinal))
                {
                    reason = "scene_saved";
                }
            }
            var req = new VisualCaptureUploadRequest
            {
                project = prepared.Project,
                avatarId = prepared.AvatarId,
                avatarName = prepared.AvatarName,
                source = prepared.Source,
                objectId = prepared.ObjectId,
                sceneRevision = prepared.SceneRevision,
                activeInScene = prepared.ActiveInScene,
                reason = reason,
                pointId = pointId,
                contentId = contentId,
                opId = opId,
                capturedAtUtc = prepared.CapturedAtUtc,
                captureSpecVersion = capture.anchor != null ? capture.anchor.specVersion : VisualHistoryCapture.CurrentSpecVersion,
                framingRevision = capture.anchor != null ? capture.anchor.framingRevision : 1,
                anchor = capture.anchor,
                overflowDetected = capture.overflowDetected,
                isManualRecapture = prepared.IsManualRecapture,
                framingResetApplied = prepared.FramingResetApplied,
                evalMode = capture.evalMode,
                captureDurationMs = capture.captureDurationMs,
                unityVersion = capture.unityVersion,
                colorSpace = capture.colorSpace,
                renderPipeline = capture.renderPipeline,
                backgroundPreset = capture.backgroundPreset,
                lightingPreset = capture.lightingPreset,
                posePreset = capture.posePreset,
                pluginVersions = plugins,
                fullBodyPngBase64 = Convert.ToBase64String(capture.fullBodyPng),
                faceCloseupPngBase64 = Convert.ToBase64String(capture.faceCloseupPng),
                materialSnapshot = prepared.MaterialSnapshot,
            };
            return JsonUtility.ToJson(req);
        }

        static VisualPluginVersionEntry[] BuildPluginVersionArray(Dictionary<string, string> pluginVersions)
        {
            if (pluginVersions == null || pluginVersions.Count == 0)
                return new VisualPluginVersionEntry[0];

            var list = new List<VisualPluginVersionEntry>(pluginVersions.Count);
            foreach (var kv in pluginVersions)
            {
                list.Add(new VisualPluginVersionEntry
                {
                    name = kv.Key ?? "",
                    version = kv.Value ?? "",
                });
            }
            list.Sort((a, b) => string.CompareOrdinal(a.name, b.name));
            return list.ToArray();
        }

        static void HandleUploadOutcome(bool ok, double now)
        {
            var finishedCandidate = uploadingCandidate;
            var finishedAnchor = uploadingAnchor;
            uploadingCandidate = null;
            uploadingAnchor = null;

            if (!ok)
            {
                FailJob(now);
                return;
            }

            if (finishedCandidate != null)
            {
                LastCapturedRevisionByAvatar[finishedCandidate.AvatarId] = finishedCandidate.SceneRevision;
                if (finishedAnchor != null && finishedAnchor.IsValid())
                    LocalAnchorCache[finishedCandidate.AvatarId] = finishedAnchor;
            }

            if (activeJob == null || activeJob.CaptureQueue == null || activeJob.CaptureQueue.Count == 0)
                FinishJobSuccess();
            else
                ScheduleNextCaptureStep();
        }

        static void FinishJobSuccess()
        {
            AbortActiveJob();
            consecutiveFailures = 0;
            nextRetryAfter = 0.0;
        }

        static void FailJob(double now)
        {
            AbortActiveJob();
            consecutiveFailures++;
            var shift = Math.Min(consecutiveFailures - 1, 4);
            var backoff = Math.Min(FailureBackoffMaxSeconds, FailureBackoffBaseSeconds * (1 << shift));
            nextRetryAfter = now + backoff;
        }

        static Task<PostOutcome> PostAsync(string route, string json)
        {
            return Task.Run(() =>
            {
                try
                {
                    var body = Bridge.Post(route, json);
                    return new PostOutcome { Ok = true, Body = body };
                }
                catch (Exception)
                {
                    return new PostOutcome { Ok = false, Body = null };
                }
            });
        }
    }
}
