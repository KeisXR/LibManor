// LibManor / VRCLibMan ローカル履歴（試験的）の Unity 側協調保存（CaptureCoordinator）。
// 既存の認証済みブリッジ（127.0.0.1:17321 /unity/history-*）を使い、新規ポートや別トークンは増やさない。
// - 通信失敗・トークン消失・再紐付け待ちを「明示オフ」と区別する（HistoryStatusKind.Unknown）。
// - 未保存シーンおよび未保存アセット（.mat / Prefab 等）を無断保存しない。
//   対応する .mat、シーン、Prefab は複製を履歴にだけ記録し、それ以外の手動記録では保存の可否を確認する。
//   自動の導入前保存（before_import）では未保存があると一切保存せず安全に停止する。
// - StartAssetEditing -> SessionState 世代記録 -> 非同期走査 -> StopAssetEditing 解除確認 ->
//   世代・コンパイル・再編集の厳格照合 -> 公開確認の順を徹底する。
// - R13 導入台帳（history-import-plan / history-import-mark）と連携する。
#pragma warning disable CS0649
using System;
using System.IO;
using System.Threading.Tasks;
using UnityEditor;
using UnityEditor.SceneManagement;
using UnityEngine;

namespace VRCLibMan.Editor
{
    internal enum HistoryStatusKind
    {
        Active,
        Inactive,
        Unknown,
    }

    internal sealed class HistoryStatusResult
    {
        public HistoryStatusKind Kind;
        public bool HistoryEnabled;
        public bool SupportsMaterialSnapshots;
        public bool SupportsWorkingBackups;
        public long BackupRevision;
        public string ProjectState;
        public string TrackingId;
        public string Message;
    }

    [InitializeOnLoad]
    internal static class HistoryCoordinator
    {
        const string ReloadGenKey = "VRCLibMan.History.ReloadGen";
        const string ActiveSessionKey = "VRCLibMan.History.ActiveSession";
        const double PollIntervalSeconds = 0.15;
        const double CaptureTimeoutSeconds = 120.0;

        [Serializable]
        class StatusRequest
        {
            public string project;
            public string editorSession;
            public string backupIssue = "";
            public string issueTrackingId = "";
            public long issueRevision;
        }

        [Serializable]
        class StatusReply
        {
            public bool supported;
            public bool materialSnapshots;
            public bool workingBackups;
            public long backupRevision;
            public bool enabled;
            public string projectState;
            public string trackingId;
            public string storePath;
        }

        [Serializable]
        class BeginRequest
        {
            public string editorSession;
            public string project;
            public string reason;
            public MaterialSnapshot[] materialSnapshots;
            public string snapshotTrackingId;
            public long generation;
        }

        [Serializable]
        class BeginReply
        {
            public int materialSnapshotCount;
            public string sessionId;
            public string state;
        }

        [Serializable]
        class PollRequest
        {
            public string sessionId;
        }

        [Serializable]
        class CaptureResultPayload
        {
            public string pointId;
            public string contentId;
            public string opId;
            public bool published;
            public bool reused;
            public string publishStatus;
            public string message;
        }

        [Serializable]
        class PollReply
        {
            public string state;
            public CaptureResultPayload result;
            public string error;
        }

        [Serializable]
        class EndRequest
        {
            public string sessionId;
            public long generation;
            public bool ok;
            public string reason;
        }

        [Serializable]
        class ImportPlanRequest
        {
            public string importId;
            public string project;
            public string beforePointId;
            public string trackingId;
            public string[] packageNames;
            public bool notSubmitted;
        }

        [Serializable]
        class PlanReply { public bool ok, permanent, paused; }

        internal enum PlanResult { Retry, Accepted, Rejected, Paused }

        [Serializable]
        class ImportMarkRequest
        {
            public string importId;
            public string phase;
        }

        sealed class ActiveCapture
        {
            public string Reason;
            public string EffectiveReason;
            public MaterialSnapshot[] Materials;
            public string EditKey;
            public bool IncludeEditing;
            public string TrackingId;
            public long StartGeneration;
            public int MutationGenAtEnd;
            public int MutationGenAtStart;
            public Action<string, string, string> BindPhoto;
            public long ReloadGenAtEnd;
            public string SessionId;
            public bool EditingHeld;
            public bool EndSent;
            public bool EndApproved;
            public double StartedAt;
            public double LastPollAt;
            public Task<string> InFlight;
            public string InFlightKind;
            public Action<bool, string, string> OnComplete;
        }

        static ActiveCapture active;
        static Task<HistoryStatusResult> pendingManualStatus;

        // SessionState survives compilation, but never a new editor process.
        internal static readonly string EditorSession;

        static HistoryCoordinator()
        {
            const string key = "VRCLibMan.History.EditorSession";
            EditorSession = SessionState.GetString(key, "");
            if (string.IsNullOrEmpty(EditorSession))
            {
                EditorSession = Guid.NewGuid().ToString("N");
                SessionState.SetString(key, EditorSession);
                EditorApplication.delayCall += () =>
                {
                    if (Bridge.HasToken()) _ = QueryStatusAsync();
                };
            }
            var nextGen = SessionState.GetInt(ReloadGenKey, 0) + 1;
            SessionState.SetInt(ReloadGenKey, nextGen);

            AssemblyReloadEvents.beforeAssemblyReload += OnBeforeReload;
            EditorApplication.update += OnUpdate;

            // 応答を待っているセッションを中断する。既に公開されている場合の結果は未確定。
            var staleSession = SessionState.GetString(ActiveSessionKey, "");
            if (!string.IsNullOrEmpty(staleSession))
            {
                SessionState.EraseString(ActiveSessionKey);
                var payload = JsonUtility.ToJson(new EndRequest
                {
                    sessionId = staleSession,
                    generation = nextGen,
                    ok = false,
                    reason = "domain_reload",
                });
                EditorApplication.delayCall += () => Task.Run(() => Bridge.TryPostSilent("history-end", payload));
                Debug.LogWarning(Bridge.ProductName + ": ローカル履歴の保存中にスクリプト再読み込み（Domain Reload）が発生しました。改変履歴で記録結果を確認してください。");
            }
        }

        public static long ReloadGen => CurrentReloadGeneration();

        public static long CurrentReloadGeneration()
        {
            return SessionState.GetInt(ReloadGenKey, 1);
        }

        public static bool IsBusy => active != null || pendingManualStatus != null;

        internal static string ManualProgress => pendingManualStatus != null
            ? "このプロジェクトの履歴の状態を確認しています。"
            : active?.Reason == "manual"
                ? active.EndSent ? "履歴の記録結果を確認しています。" : "現在の状態を履歴に記録しています。"
                : "";

        public static string ProjectRoot()
        {
            return Directory.GetParent(Application.dataPath)?.FullName ?? "";
        }

        // Unity can leave the read-only compiled Shader dirty after SaveAssets.
        // Its .shader source is already on disk. Importers and materials remain editable.
        internal static bool IsCompiledShader(UnityEngine.Object obj, string path)
        {
            return obj is Shader && (obj.hideFlags & HideFlags.NotEditable) != 0 &&
                path.EndsWith(".shader", StringComparison.OrdinalIgnoreCase);
        }

        internal static bool IsHistoryAsset(string path)
        {
            if (string.IsNullOrEmpty(path)) return false;
            if (path.StartsWith("Assets/", StringComparison.OrdinalIgnoreCase) ||
                path.StartsWith("ProjectSettings/", StringComparison.OrdinalIgnoreCase)) return true;
            if (!path.StartsWith("Packages/", StringComparison.OrdinalIgnoreCase)) return false;
            // Only embedded packages are part of the project's Packages tree. A registry
            // cache or external local dependency must not prompt the user to save it.
            var package = UnityEditor.PackageManager.PackageInfo.FindForAssetPath(path);
            return package == null || package.source == UnityEditor.PackageManager.PackageSource.Embedded;
        }

        internal static bool DirtyPrefabStage()
        {
            var stage = PrefabStageUtility.GetCurrentPrefabStage();
            return stage != null && stage.scene.IsValid() && stage.scene.isDirty;
        }

        public static bool HasUnsavedChanges(out bool dirtyScenes, out bool dirtyAssets, bool ignoreMaterials = false)
        {
            // A Prefab Stage uses a preview scene that sceneCount may not enumerate.
            dirtyScenes = DirtyPrefabStage();
            dirtyAssets = false;
            var count = EditorSceneManager.sceneCount;
            for (var i = 0; i < count; i++)
            {
                var scene = EditorSceneManager.GetSceneAt(i);
                if (scene.IsValid() && scene.isDirty)
                {
                    dirtyScenes = true;
                    break;
                }
            }

            // シーン以外の未保存アセット（.mat / Prefab / AnimationClip / ScriptableObject 等）も検出する。
            var allObjects = Resources.FindObjectsOfTypeAll<UnityEngine.Object>();
            for (var i = 0; i < allObjects.Length; i++)
            {
                var obj = allObjects[i];
                if (obj == null || !EditorUtility.IsDirty(obj)) continue;
                if (!EditorUtility.IsPersistent(obj)) continue;
                var assetPath = AssetDatabase.GetAssetPath(obj);
                if (!IsHistoryAsset(assetPath)) continue;
                if (assetPath.EndsWith(".unity", StringComparison.OrdinalIgnoreCase)) continue;
                if (IsCompiledShader(obj, assetPath)) continue;
                if (ignoreMaterials && obj is Material) continue;
                dirtyAssets = true;
                break;
            }
            return dirtyScenes || dirtyAssets;
        }

        [MenuItem("Tools/" + Bridge.ProductName + "/今の状態を履歴に残す")]
        static void ManualCaptureMenu()
        {
            if (IsBusy)
            {
                EditorUtility.DisplayDialog(Bridge.ProductName, "別のローカル履歴操作が進行中です。終わってからもう一度お試しください。", "OK");
                return;
            }
            // 無断保存を避けるため、まずアプリ側の有効状態・このプロジェクトの追跡状態を確認してから案内する。
            pendingManualStatus = QueryStatusAsync();
        }

        static bool TryManualSnapshots(HistoryStatusResult status, bool dirtyScenes, out MaterialSnapshot[] snapshots)
        {
            snapshots = null;
            if (status?.Kind != HistoryStatusKind.Active || string.IsNullOrEmpty(status.TrackingId)) return false;
            if (!status.SupportsWorkingBackups && (!status.SupportsMaterialSnapshots || dirtyScenes)) return false;
            HasUnsavedChanges(out _, out var otherAssets, true);
            return !otherAssets && MaterialSnapshots.TryRead(out snapshots, status.SupportsWorkingBackups);
        }

        static void HandleManualStatusReady(HistoryStatusResult status)
        {
            if (status == null || status.Kind == HistoryStatusKind.Unknown)
            {
                var msg = status != null && !string.IsNullOrEmpty(status.Message)
                    ? status.Message
                    : Bridge.ProductName + " と通信できないため、ローカル履歴の状態を確認できませんでした。";
                EditorUtility.DisplayDialog(Bridge.ProductName, msg, "OK");
                return;
            }
            if (status.Kind != HistoryStatusKind.Active)
            {
                EditorUtility.DisplayDialog(
                    Bridge.ProductName,
                    string.IsNullOrEmpty(status.Message)
                        ? "このプロジェクトではローカル履歴が記録中になっていません。" + Bridge.ProductName + " のプロジェクト詳細から履歴を開始してください。"
                        : status.Message,
                    "OK");
                return;
            }

            if (HasUnsavedChanges(out var dirtyScenes, out var dirtyAssets) &&
                !TryManualSnapshots(status, dirtyScenes, out _))
            {
                if (DirtyPrefabStage())
                {
                    EditorUtility.DisplayDialog(Bridge.ProductName, "編集中の Prefab を複製できません。Prefab モードで保存してから、もう一度記録してください。", "OK");
                    return;
                }
                var detail = dirtyScenes && dirtyAssets
                    ? "未保存のシーンとアセット（.mat / Prefab 等）があります。"
                    : dirtyScenes
                        ? "未保存のシーンがあります。"
                        : "未保存のアセット（.mat / Prefab 等）があります。";
                var choice = EditorUtility.DisplayDialogComplex(
                    Bridge.ProductName + " — ローカル履歴の記録",
                    detail + "\n無断で上書き保存は行いません。どうしますか？",
                    "保存して記録",
                    "中止",
                    "後で記録");
                if (choice == 1) return;
                if (choice == 2)
                {
                    Debug.Log(Bridge.ProductName + ": 未保存の変更をそのまま残してローカル履歴の記録を見送りました。");
                    return;
                }
                // ユーザーが明示的に「保存して記録」を選んだ場合のみ保存を実行する。
                if (dirtyScenes && !EditorSceneManager.SaveOpenScenes())
                {
                    EditorUtility.DisplayDialog(Bridge.ProductName, "シーンの保存がキャンセルされたため、履歴の記録を中止しました。", "OK");
                    return;
                }
                try
                {
                    AssetDatabase.SaveAssets();
                }
                catch (Exception ex)
                {
                    EditorUtility.DisplayDialog(Bridge.ProductName, "アセットの保存に失敗したため、履歴の記録を中止しました: " + ex.Message, "OK");
                    return;
                }
                if (HasUnsavedChanges(out _, out _))
                {
                    EditorUtility.DisplayDialog(Bridge.ProductName, "未保存の変更が残っているため、履歴の記録を中止しました。", "OK");
                    return;
                }
            }

            TryStartCoordinatedCapture("manual", (ok, _, message) =>
            {
                if (ok)
                {
                    Debug.Log(Bridge.ProductName + ": " + message);
                }
                else
                {
                    Debug.LogWarning(Bridge.ProductName + ": " + message);
                    EditorUtility.DisplayDialog(Bridge.ProductName, message, "OK");
                }
            }, status);
        }

        /// アプリ側のローカル履歴状態と「このプロジェクト」の追跡状態を確認する。
        /// 通信失敗・トークン消失・再紐付け待ちは明示オフ（Inactive）と区別して Unknown を返す。
        public static Task<HistoryStatusResult> QueryStatusAsync()
        {
            if (!Bridge.HasToken())
            {
                return Task.FromResult(new HistoryStatusResult
                {
                    Kind = HistoryStatusKind.Unknown,
                    ProjectState = "unknown",
                    Message = Bridge.ProductName + " の Unity 連携トークンが見つからないため、ローカル履歴の状態を確認できません。",
                });
            }
            var project = ProjectRoot();
            if (string.IsNullOrEmpty(project))
            {
                return Task.FromResult(new HistoryStatusResult
                {
                    Kind = HistoryStatusKind.Unknown,
                    ProjectState = "unknown",
                    Message = "Unity プロジェクトのフォルダを取得できませんでした。",
                });
            }
            var json = JsonUtility.ToJson(new StatusRequest { project = project, editorSession = EditorSession });
            return Task.Run(() =>
            {
                try
                {
                    var raw = Bridge.Post("history-status", json);
                    var reply = JsonUtility.FromJson<StatusReply>(raw);
                    if (reply == null)
                    {
                        return new HistoryStatusResult
                        {
                            Kind = HistoryStatusKind.Unknown,
                            ProjectState = "unknown",
                            Message = Bridge.ProductName + " からのローカル履歴状態の応答を読めませんでした。",
                        };
                    }
                    if (!reply.enabled && reply.projectState == "disabled")
                    {
                        return new HistoryStatusResult
                        {
                            Kind = HistoryStatusKind.Inactive,
                            ProjectState = "disabled",
                            Message = "ローカル履歴はオフです。",
                        };
                    }
                    if (reply.enabled && reply.supported && reply.projectState == "active" && !string.IsNullOrEmpty(reply.trackingId))
                    {
                        return new HistoryStatusResult
                        {
                            Kind = HistoryStatusKind.Active,
                            HistoryEnabled = true,
                            SupportsMaterialSnapshots = reply.materialSnapshots,
                            SupportsWorkingBackups = reply.workingBackups,
                            BackupRevision = reply.backupRevision,
                            ProjectState = "active",
                            TrackingId = reply.trackingId,
                            Message = "",
                        };
                    }
                    if (reply.enabled && reply.supported && (reply.projectState == "untracked" || reply.projectState == "paused"))
                    {
                        return new HistoryStatusResult
                        {
                            Kind = HistoryStatusKind.Inactive,
                            HistoryEnabled = true,
                            ProjectState = reply.projectState,
                            TrackingId = reply.trackingId,
                            Message = reply.projectState == "paused"
                                ? "このプロジェクトのローカル履歴は一時停止中です。"
                                : "このプロジェクトではローカル履歴がまだ開始されていません。",
                        };
                    }
                    // initializing / needs_relink / unknown は保護対象として安全側（Unknown）へ倒す。
                    return new HistoryStatusResult
                    {
                        Kind = HistoryStatusKind.Unknown,
                        HistoryEnabled = reply.enabled && reply.supported,
                        ProjectState = string.IsNullOrEmpty(reply.projectState) ? "unknown" : reply.projectState,
                        TrackingId = reply.trackingId,
                        Message = reply.projectState == "needs_relink"
                            ? "このプロジェクトは再紐付け待ちのため、自動記録を確認できません。" + Bridge.ProductName + " で確認してください。"
                            : "このプロジェクトのローカル履歴が準備中または状態不明です。" + Bridge.ProductName + " で確認してください。",
                    };
                }
                catch (Exception ex)
                {
                    return new HistoryStatusResult
                    {
                        Kind = HistoryStatusKind.Unknown,
                        ProjectState = "unknown",
                        Message = ex.Message,
                    };
                }
            });
        }

        /// R13: 導入前保存の確定後に、導入予定 ID と復元先時点をアプリ側の永続台帳へ記録する。
        internal static Task<PlanResult> RecordImportPlanAsync(string trackingId, string importId, string beforePointId, string[] packageNames, bool notSubmitted = false)
        {
            var project = ProjectRoot();
            if (string.IsNullOrEmpty(importId) || string.IsNullOrEmpty(project) || string.IsNullOrEmpty(beforePointId))
                return Task.FromResult(PlanResult.Rejected);
            var payload = JsonUtility.ToJson(new ImportPlanRequest
            {
                importId = importId,
                project = project,
                beforePointId = beforePointId,
                trackingId = trackingId,
                packageNames = packageNames ?? new string[0],
                notSubmitted = notSubmitted,
            });
            return Task.Run(() =>
            {
                try
                {
                    var reply = JsonUtility.FromJson<PlanReply>(Bridge.Post("history-import-plan", payload));
                    if (reply != null && reply.ok) return PlanResult.Accepted;
                    if (reply != null && reply.paused) return PlanResult.Paused;
                    if (reply != null && reply.permanent) return PlanResult.Rejected;
                }
                catch (Exception) { }
                return PlanResult.Retry;
            });
        }

        /// R13: パッケージ導入の開始・完了・キャンセル・失敗を永続台帳へ通知する。
        public static void MarkImportPhaseSilent(string importId, string phase)
        {
            if (string.IsNullOrEmpty(importId) || string.IsNullOrEmpty(phase)) return;
            var payload = JsonUtility.ToJson(new ImportMarkRequest
            {
                importId = importId,
                phase = phase,
            });
            Task.Run(() => Bridge.TryPostSilent("history-import-mark", payload));
        }

        /// Unity 側の協調保存（未保存検査 -> StartAssetEditing -> 世代照合 -> StopAssetEditing 解除確認）を開始する。
        /// 無断で AssetDatabase.SaveAssets() は呼ばない。
        static void ReportSkipped(HistoryStatusResult status, string issue)
        {
            if (status?.Kind != HistoryStatusKind.Active || !status.SupportsWorkingBackups ||
                string.IsNullOrEmpty(status.TrackingId)) return;
            var payload = JsonUtility.ToJson(new StatusRequest
            {
                project = ProjectRoot(),
                editorSession = EditorSession,
                issueTrackingId = status.TrackingId,
                issueRevision = status.BackupRevision,
                backupIssue = issue,
            });
            Task.Run(() => Bridge.TryPostSilent("history-status", payload));
        }

        static string SkipReason(bool otherAssets)
        {
            for (var i = 0; i < EditorSceneManager.sceneCount; ++i)
            {
                var scene = EditorSceneManager.GetSceneAt(i);
                if (scene.isDirty && string.IsNullOrEmpty(scene.path)) return "untitled";
            }
            return otherAssets ? "asset" : "copy";
        }

        public static void TryStartCoordinatedCapture(string reason, Action<bool, string, string> onComplete, HistoryStatusResult status = null,
            Action<string, string, string> bindPhoto = null)
        {
            if (active != null)
            {
                onComplete?.Invoke(false, "", "別のローカル履歴保存が進行中です。終わってからもう一度お試しください。");
                return;
            }
            if (!Bridge.HasToken())
            {
                onComplete?.Invoke(false, "", Bridge.ProductName + " の「設定 → Unity」で「Unity の中から使う」をオンにしてください。");
                return;
            }
            if (EditorApplication.isCompiling || EditorApplication.isUpdating)
            {
                onComplete?.Invoke(false, "", "Unity のコンパイルまたは更新が進行中です。完了してからもう一度お試しください。");
                return;
            }
            // An import can overwrite unsaved edits, even if the backup succeeded.
            var automatic = reason == "working_backup";
            MaterialSnapshot[] materials = null;
            if (automatic)
            {
                HasUnsavedChanges(out _, out var otherAssets, true);
                if (status?.Kind != HistoryStatusKind.Active || !status.SupportsWorkingBackups ||
                    string.IsNullOrEmpty(status.TrackingId) || otherAssets ||
                    EditorApplication.isPlayingOrWillChangePlaymode ||
                    !MaterialSnapshots.TryRead(out materials, true, true))
                {
                    ReportSkipped(status, SkipReason(otherAssets));
                    onComplete?.Invoke(false, "", "未保存の変更を安全に複製できません。新規シーンや構成を変更した Prefab は先に保存してください。");
                    return;
                }
            }
            else if (HasUnsavedChanges(out var dirtyScenes, out var dirtyAssets) &&
                !(reason == "manual" && TryManualSnapshots(status, dirtyScenes, out materials)))
            {
                if (reason == "manual") ReportSkipped(status, SkipReason(dirtyAssets && !dirtyScenes));
                var detail = DirtyPrefabStage() ? "編集中の Prefab に未保存の変更"
                    : dirtyScenes && dirtyAssets
                    ? "未保存のシーンとアセット（.mat / Prefab 等）"
                    : dirtyScenes
                        ? "未保存のシーン"
                        : "未保存のアセット（.mat / Prefab 等）";
                onComplete?.Invoke(false, "", detail + "があるため、無断保存を避けて履歴の記録を中止しました。先に Unity で保存してからもう一度お試しください。");
                return;
            }

            var project = ProjectRoot();
            if (string.IsNullOrEmpty(project))
            {
                onComplete?.Invoke(false, "", "Unity プロジェクトのフォルダを取得できませんでした。");
                return;
            }

            var startGen = CurrentReloadGeneration();
            var normalizedReason = string.IsNullOrEmpty(reason) ? "manual" : reason;
            var includeEditing = materials != null && status.SupportsWorkingBackups;
            var effectiveReason = automatic || materials == null
                ? normalizedReason
                : includeEditing ? "saved_backup" : "unsaved_material";
            var session = new ActiveCapture
            {
                Reason = normalizedReason,
                EffectiveReason = effectiveReason,
                Materials = materials,
                EditKey = materials != null ? WorkingBackups.Fingerprint() : null,
                IncludeEditing = includeEditing,
                TrackingId = status?.TrackingId,
                StartGeneration = startGen,
                MutationGenAtStart = VisualHistorySync.CurrentMutationGen(),
                BindPhoto = bindPhoto,
                StartedAt = EditorApplication.timeSinceStartup,
                LastPollAt = EditorApplication.timeSinceStartup,
                OnComplete = onComplete,
            };

            var body = JsonUtility.ToJson(new BeginRequest
            {
                editorSession = status?.SupportsWorkingBackups == true ? EditorSession : "",
                project = project,
                reason = effectiveReason,
                materialSnapshots = materials,
                snapshotTrackingId = materials != null ? status.TrackingId : "",
                generation = startGen,
            });

            try
            {
                if (!automatic)
                {
                    AssetDatabase.StartAssetEditing();
                    session.EditingHeld = true;
                }
            }
            catch (Exception ex)
            {
                onComplete?.Invoke(false, "", "Unity のアセット更新一時停止に失敗しました: " + ex.Message);
                return;
            }

            if (automatic) WorkingBackups.Started();
            session.InFlightKind = "begin";
            session.InFlight = Task.Run(() => Bridge.Post("history-begin", body));
            active = session;
        }

        static bool ReleaseAssetEditing(ActiveCapture session)
        {
            if (session == null || !session.EditingHeld) return true;
            session.EditingHeld = false;
            try
            {
                AssetDatabase.StopAssetEditing();
                return true;
            }
            catch (Exception ex)
            {
                Debug.LogWarning(Bridge.ProductName + ": StopAssetEditing の解除時に例外が発生しました: " + ex.Message);
                return false;
            }
        }

        static void OnBeforeReload()
        {
            pendingManualStatus = null;
            if (active == null) return;
            ReleaseAssetEditing(active);
            active = null;
        }

        static void Finish(ActiveCapture session, bool ok, string pointId, string message)
        {
            try
            {
                if (!ok && !string.IsNullOrEmpty(session.SessionId) && !session.EndSent)
                {
                    var abortJson = JsonUtility.ToJson(new EndRequest
                    {
                        sessionId = session.SessionId,
                        generation = CurrentReloadGeneration(),
                        ok = false,
                        reason = "capture_interrupted",
                    });
                    Task.Run(() => Bridge.TryPostSilent("history-end", abortJson));
                }
                ReleaseAssetEditing(session);
                SessionState.EraseString(ActiveSessionKey);
            }
            finally
            {
                if (ReferenceEquals(active, session)) active = null;
            }
            session.OnComplete?.Invoke(ok, pointId ?? "", message);
        }

        static void OnUpdate()
        {
            try { UpdateSession(); }
            catch (Exception ex)
            {
                var session = active;
                if (session == null) throw;
                Finish(session, false, "", "履歴の記録結果を確認できません。改変履歴を確認してください。" + ex.Message);
            }
        }

        static void UpdateSession()
        {
            if (pendingManualStatus != null && pendingManualStatus.IsCompleted)
            {
                var t = pendingManualStatus;
                pendingManualStatus = null;
                var status = (!t.IsFaulted && !t.IsCanceled)
                    ? t.Result
                    : new HistoryStatusResult
                    {
                        Kind = HistoryStatusKind.Unknown,
                        ProjectState = "unknown",
                        Message = t.Exception?.GetBaseException()?.Message ?? "状態確認に失敗しました。",
                    };
                HandleManualStatusReady(status);
            }

            var session = active;
            if (session == null)
            {
                if (pendingManualStatus == null && !VisualHistorySync.IsBusy) WorkingBackups.Tick();
                return;
            }

            var now = EditorApplication.timeSinceStartup;
            if (now - session.StartedAt > CaptureTimeoutSeconds)
            {
                Finish(session, false, "", "履歴の記録が120秒以内に確認できませんでした。改変履歴で結果を確認してください。");
                return;
            }

            if (session.InFlight != null)
            {
                if (!session.InFlight.IsCompleted) return;
                var task = session.InFlight;
                var kind = session.InFlightKind;
                session.InFlight = null;
                session.InFlightKind = null;

                if (task.IsFaulted || task.IsCanceled)
                {
                    var err = task.Exception?.GetBaseException()?.Message ?? "通信が中断されました";
                    Finish(session, false, "", err);
                    return;
                }

                var raw = task.Result ?? "";
                if (kind == "begin")
                {
                    var reply = JsonUtility.FromJson<BeginReply>(raw);
                    if (reply == null || string.IsNullOrEmpty(reply.sessionId))
                    {
                        Finish(session, false, "", "協調保存のセッションを開始できませんでした。");
                        return;
                    }
                    session.SessionId = reply.sessionId;
                    if (reply.materialSnapshotCount != (session.Materials?.Length ?? 0))
                    {
                        Finish(session, false, "", "未保存のマテリアルの受信を確認できませんでした。");
                        return;
                    }
                    SessionState.SetString(ActiveSessionKey, reply.sessionId);
                    session.LastPollAt = 0;
                    return;
                }

                if (kind == "poll")
                {
                    var reply = JsonUtility.FromJson<PollReply>(raw);
                    if (reply == null || string.IsNullOrEmpty(reply.state))
                    {
                        Finish(session, false, "", "協調保存の状態を取得できませんでした。");
                        return;
                    }
                    if (reply.state == "awaiting_end" && !session.EndSent)
                    {
                        session.EndSent = true;
                        // StopAssetEditing 解除と history-end 送信時点の世代を記録し、
                        // poll:done 到達までの間に編集やリロードが入ったら時点紐付けを破棄できるようにする。
                        var mutationGenAtEnd = VisualHistorySync.CurrentMutationGen();
                        // 先に StopAssetEditing を確実に解除し、解除失敗・再コンパイル・再編集・世代ずれのいずれでも ok=false とする。
                        var releasedOk = ReleaseAssetEditing(session);
                        var endGen = CurrentReloadGeneration();
                        var dirty = HasUnsavedChanges(out var dirtyScenes, out var otherAssets, session.Materials != null);
                        var reedited = session.Materials == null ? dirty :
                            EditorApplication.isPlayingOrWillChangePlaymode || otherAssets ||
                            (!session.IncludeEditing && dirtyScenes) ||
                            !MaterialSnapshots.Matches(session.Materials, session.IncludeEditing);
                        // 保存中に再保存されると dirty が消えるので、変更世代も確認する。
                        if (session.BindPhoto != null && mutationGenAtEnd != session.MutationGenAtStart)
                            reedited = true;
                        var stillClean = releasedOk
                            && !EditorApplication.isCompiling
                            && !EditorApplication.isUpdating
                            && !reedited
                            && endGen == session.StartGeneration;
                        var failReason = !releasedOk
                            ? "stop_asset_editing_failed"
                            : endGen != session.StartGeneration
                                ? "domain_reload"
                                : reedited
                                    ? "reedited_during_capture"
                                    : (EditorApplication.isCompiling || EditorApplication.isUpdating)
                                        ? "compiling_or_updating"
                                        : "";
                        var endJson = JsonUtility.ToJson(new EndRequest
                        {
                            sessionId = session.SessionId,
                            generation = endGen,
                            ok = stillClean,
                            reason = failReason,
                        });
                        session.EndApproved = stillClean;
                        session.MutationGenAtEnd = mutationGenAtEnd;
                        session.ReloadGenAtEnd = endGen;
                        session.InFlightKind = "end";
                        session.InFlight = Task.Run(() => Bridge.Post("history-end", endJson));
                        return;
                    }
                    if (reply.state == "done")
                    {
                        var res = reply.result;
                        if (session.EndApproved && res != null && res.published && !string.IsNullOrEmpty(res.pointId))
                        {
                            var pid = res.pointId ?? "";
                            var contentId = string.IsNullOrEmpty(res.contentId) ? null : res.contentId;
                            var opId = string.IsNullOrEmpty(res.opId) ? null : res.opId;
                            var captureReason = string.IsNullOrEmpty(session.EffectiveReason) ? session.Reason : session.EffectiveReason;
                            var shortId = pid.Length >= 8 ? pid.Substring(0, 8) : pid;
                            if (session.Materials != null)
                                WorkingBackups.Remember(session.EditKey, session.TrackingId);
                            var detail = session.Reason == "working_backup"
                                ? res.reused ? "前回のバックアップから変更はありません" : "作業中のバックアップを作成しました"
                                : session.Materials == null ? "ローカル履歴へ保存しました"
                                : "未保存の変更 " + session.Materials.Length + " 件を元のファイルに書き込まず履歴に記録しました";
                            var hasOverlays = (session.Materials != null && session.Materials.Length > 0) ||
                                string.Equals(captureReason, "unsaved_material", StringComparison.Ordinal);
                            // 撮影待ちのジョブに直接返し、同じ時点の撮影を再予約しない。
                            if (session.BindPhoto != null)
                            {
                                if (!hasOverlays && !string.IsNullOrEmpty(contentId) &&
                                    VisualHistorySync.CurrentMutationGen() == session.MutationGenAtEnd &&
                                    CurrentReloadGeneration() == session.ReloadGenAtEnd)
                                    session.BindPhoto(pid, contentId, opId);
                                Finish(session, true, pid, detail);
                                return;
                            }
                            Finish(session, true, pid, detail + "（時点 " + shortId + "）。");
                            try
                            {
                                if (string.Equals(captureReason, "before_import", StringComparison.Ordinal))
                                {
                                    if (!hasOverlays &&
                                        !string.IsNullOrEmpty(contentId) &&
                                        VisualHistorySync.CurrentMutationGen() == session.MutationGenAtEnd &&
                                        CurrentReloadGeneration() == session.ReloadGenAtEnd)
                                    {
                                        VisualHistorySync.TryCapturePointImmediate(pid, contentId, opId, captureReason);
                                    }
                                }
                                else
                                {
                                    VisualHistorySync.RequestCaptureForPoint(
                                        pid,
                                        contentId,
                                        opId,
                                        captureReason,
                                        hasOverlays,
                                        session.MutationGenAtEnd,
                                        session.ReloadGenAtEnd);
                                }
                            }
                            catch (Exception)
                            {
                                // ビジュアル撮影要求の失敗で HistoryCoordinator や ImportQueue の結果を阻害しない。
                            }
                        }
                        else
                        {
                            var msg = res != null && !string.IsNullOrEmpty(res.message)
                                ? res.message
                                : "ローカル履歴の保存結果が確定しませんでした。";
                            Finish(session, false, "", msg);
                        }
                        return;
                    }
                    if (reply.state == "error")
                    {
                        Finish(session, false, "", string.IsNullOrEmpty(reply.error) ? "ローカル履歴の保存に失敗しました。" : reply.error);
                        return;
                    }
                    return;
                }

                if (kind == "end")
                {
                    if (JsonUtility.FromJson<PlanReply>(raw)?.ok != true || !session.EndApproved)
                    {
                        Finish(session, false, "", "保存中に Unity の状態が変わったか、記録を確定できませんでした。改変履歴を確認してください。");
                        return;
                    }
                    session.LastPollAt = 0;
                    return;
                }
            }

            if (string.IsNullOrEmpty(session.SessionId)) return;
            if (now - session.LastPollAt < PollIntervalSeconds) return;
            session.LastPollAt = now;
            var pollJson = JsonUtility.ToJson(new PollRequest { sessionId = session.SessionId });
            session.InFlightKind = "poll";
            session.InFlight = Task.Run(() => Bridge.Post("history-poll", pollJson));
        }
    }
}
