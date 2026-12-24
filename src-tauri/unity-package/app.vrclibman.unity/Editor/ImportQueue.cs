// 選んだパッケージの Import 画面を 1 件ずつ開く。
// Unity の Import 画面は 1 枚だけなので、続けて ImportPackage を呼ぶと最後のものしか残らない。
// 完了通知を受けて更新・コンパイルが落ち着いてから次へ進む。キャンセル・失敗時は以降を停止。
// スクリプトを取り込むと Unity はスクリプトを読み直し、static の値が消えるので、順番と SHA-256 は SessionState に置く
// （エディタを閉じると消える）。各件を開く直前に別スレッドで SHA-256 を照合し、不一致や旧形式のキューは停止する。
using System;
using System.IO;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Stopwatch = System.Diagnostics.Stopwatch;
using UnityEditor;
using PlanResult = VRCLibMan.Editor.HistoryCoordinator.PlanResult;
using UnityEngine;

namespace VRCLibMan.Editor
{
    [InitializeOnLoad]
    internal static class ImportQueue
    {
        const string StateKey = "VRCLibMan.ImportQueue";
        const string DesktopKey = "VRCLibMan.ImportQueue.DesktopResult";
        const string CompletedKey = "VRCLibMan.ImportQueue.Completed";
        const string StoppedKey = "VRCLibMan.ImportQueue.Stopped";
        // 表示と終了のどちらも確認できなければ、次を開かず停止する。
        const double WindowWaitSeconds = 15.0;
        const double PollSeconds = 0.5;
        const string Expired = "検査結果の有効期限が切れました。残りのパッケージをもう一度選んで検査してください。";
        const string OldQueueStoppedMessage = "以前の形式または不正な取り込み待ちが見つかったため、安全のため取り込みを停止しました。もう一度取り込み直してください。";

        /// キュー終了後の再検査を知らせる（スクリプト再読み込みをまたぐ場合は ConsumeCompleted で拾う）。
        public static event Action AllCompleted;

        /// 整合性の不一致や旧形式キューで停止したときに発火する（再読み込みをまたぐ場合は ConsumeStopMessage で拾う）。
        public static event Action<string> Stopped;

        [Serializable]
        class State
        {
            public string[] paths = new string[0];
            public string[] names = new string[0];
            public string[] sha256s = new string[0];
            // いま開いている（開く）もの。
            public int index;
            public long expiresAtMs;
            public long expiresAtTicks;
            // 呼び出しの途中でドメインが変わった場合、取り込み開始の成否が分からない。
            public bool opening;
            // index の Import 画面を開いたか。
            public bool opened;
            public bool completed;
            // T03 / R13: 導入前保存が必須だったか・導入台帳 ID・導入前時点 ID（再読み込み後も保持）。
            public string historyState;
            public string historyTrackingId;
            public string importId;
            public string beforePointId;
            public bool capturePending;
        }

        enum VerifyOutcome
        {
            Ok,
            Mismatch,
            Missing,
            Unreadable,
            Cancelled,
        }

        sealed class VerifyJob
        {
            public int Generation;
            public int Index;
            public string Path;
            public string Name;
            public string ExpectedSha256;
            public CancellationTokenSource Cancel;
            public Task<VerifyOutcome> Task;
        }

        /// Import 画面が残っている間は次を開かない。画面の消失だけでは完了扱いにしない。
        static readonly Type PackageImportWindow = typeof(EditorWindow).Assembly.GetType("UnityEditor.PackageImport");

        static string desktopResult;
        static double quietSince = -1;
        static double openedAt;
        static bool issuing;
        static bool windowSeen;
        static double lastPoll;
        static int verifyGeneration;
        static VerifyJob verifyJob;
        static Task<HistoryStatusResult> beforeImportCheckTask;
        static Task<PlanResult> beforeImportLedgerTask;
        static VerifyJob beforeImportPendingJob;
        static VerifyJob postCaptureReverifyJob;
        static bool beforeImportRunning;
        static Task<PlanResult> retirePlan;
        internal static Func<string, string, string, string[], Task<PlanResult>> RetireUnopened =
            (tracking, id, point, names) => HistoryCoordinator.RecordImportPlanAsync(tracking, id, point, names, true);
        // Keep the rechecked file stable while the last status request is pending.
        static FileStream checkedPackage;

        internal static string PreparationMessage
        {
            get
            {
                if (beforeImportRunning) return "導入前の履歴を記録しています";
                if (beforeImportLedgerTask != null) return "導入前の記録を確認し、取り込み予定を登録しています";
                if (postCaptureReverifyJob != null) return "導入前の記録が完了しました。ファイルを再照合しています";
                if (beforeImportCheckTask != null) return "このプロジェクトの履歴の状態を確認しています";
                if (retirePlan != null) return "再読み込み前の取り込み予定を確認しています";
                return "取り込み前の整合性を確認しています";
            }
        }

        static ImportQueue()
        {
            AssemblyReloadEvents.beforeAssemblyReload += CancelVerifyJob;
            desktopResult = SessionState.GetString(DesktopKey, "");
            AssetDatabase.importPackageCompleted += name => Finished(name, "completed");
            AssetDatabase.importPackageCancelled += name => Finished(name, "cancelled");
            AssetDatabase.importPackageFailed += (name, _) => Finished(name, "failed");
            EditorApplication.update += OnEditorUpdate;
            // スクリプトの読み直しのあと。開く前に読み直しが入ったものは、ここで照合から再開する。
            EditorApplication.delayCall += () =>
            {
                var state = Load(out _);
                if (state != null && !state.opened && !state.opening) BeginVerifyCurrent();
            };
        }

        internal static bool ValidExpiry(long expiresAtMs)
        {
            var now = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            return expiresAtMs > now && expiresAtMs <= now + 15 * 60 * 1000;
        }

        static bool StillValid(State state)
        {
            return ValidExpiry(state.expiresAtMs) && Stopwatch.GetTimestamp() < state.expiresAtTicks;
        }

        internal static Func<bool> HistoryConnected = Bridge.HasToken;
        internal static Func<Task<HistoryStatusResult>> QueryHistory = HistoryCoordinator.QueryStatusAsync;

        internal static bool ValidHistory(string state, string trackingId)
        {
            return state == "disabled" || state == "untracked" || state == "paused" ||
                (state == "active" && !string.IsNullOrEmpty(trackingId));
        }

        /// 有効期限の違う別操作を待機列に混ぜない。再読み込みや時計の巻き戻しで延長しない。
        public static bool Enqueue(PreparedItem[] items, long expiresAtMs, string historyState, string trackingId)
        {
            if (!ValidHistory(historyState, trackingId) || items == null || items.Length == 0 || !ValidExpiry(expiresAtMs)) return false;
            if (Load(out var stoppedInvalid) != null || stoppedInvalid) return false;
            var ticks = Stopwatch.GetTimestamp();
            var remainingMs = expiresAtMs - DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var state = new State
            {
                paths = new string[items.Length],
                names = new string[items.Length],
                sha256s = new string[items.Length],
                expiresAtMs = expiresAtMs,
                expiresAtTicks = ticks + remainingMs * Stopwatch.Frequency / 1000,
                historyState = historyState,
                historyTrackingId = trackingId,
                importId = Guid.NewGuid().ToString("N"),
                beforePointId = "",
            };
            for (var i = 0; i < items.Length; i++)
            {
                if (items[i] == null || string.IsNullOrEmpty(items[i].path) || !Bridge.IsLowerSha256Hex(items[i].sha256))
                    return false;
                state.paths[i] = items[i].path;
                state.names[i] = string.IsNullOrEmpty(items[i].name) ? Path.GetFileName(items[i].path) : items[i].name;
                state.sha256s[i] = items[i].sha256;
            }
            if (!StillValid(state)) return false;
            SessionState.EraseBool(CompletedKey);
            SessionState.EraseString(StoppedKey);
            Save(state);
            VisualHistorySync.NotifyWorkspaceMutated();
            BeginVerifyCurrent();
            return true;
        }

        /// 待っている件数と、いま開いているもの（無ければ null）。
        public static bool Active(out int position, out int total, out string current)
        {
            return Active(out position, out total, out current, out _);
        }

        /// 待っている件数と、いま開いているもの、および SHA-256 照合中か。
        public static bool Active(out int position, out int total, out string current, out bool verifying)
        {
            // Layout / Repaint の途中に状態や表示を変えない。破損時の停止は Update が担当。
            var state = Load(out _, false);
            position = 0;
            total = 0;
            current = null;
            verifying = false;
            if (state == null) return false;
            position = state.index + 1;
            total = state.paths.Length;
            current = state.names[state.index];
            verifying = !state.opened;
            return true;
        }

        /// ImportPackage が既に開始・展開中または完了済みか。
        internal static bool IsImportingOrOpened()
        {
            if (issuing) return true;
            var state = Load(out _, false);
            return state != null && (state.opening || state.opened || state.completed);
        }

        /// Import 画面が開いているか。確かめられない版の Unity では false。
        static bool ImportWindowOpen()
        {
            return PackageImportWindow != null && Resources.FindObjectsOfTypeAll(PackageImportWindow).Length > 0;
        }

        public static bool NeedsManualAdvance
        {
            get
            {
                var state = Load(out _, false);
                return state != null && state.opened && !state.completed && !issuing &&
                    (windowSeen || PackageImportWindow == null) && openedAt > 0 &&
                    EditorApplication.timeSinceStartup - openedAt >= WindowWaitSeconds;
            }
        }

        // A missing callback never counts as a success. The user can explicitly confirm
        // completion on Editors where the notification is unavailable.
        public static void OpenNext()
        {
            if (!NeedsManualAdvance || EditorApplication.isCompiling || EditorApplication.isUpdating ||
                ImportWindowOpen() || verifyJob != null) return;
            var state = Load(out _);
            if (state == null || !state.opened || state.completed) return;
            state.completed = true;
            Save(state);
            quietSince = -1;
        }

        // Keep only the ledger identity, never a package path or a command to open it.
        [Serializable]
        sealed class PendingClose
        {
            public string tracking, id, point, name;
        }
        [Serializable]
        sealed class PendingCloses
        {
            public List<PendingClose> items = new List<PendingClose>();
        }
        internal static string PendingKey => StateKey + ".NotSubmitted." + Hash128.Compute(Application.dataPath);
        static PendingCloses pending;
        static Task<PlanResult> closing;
        static Task<HistoryStatusResult> pendingStatus;
        const double DisabledCheckSeconds = 15;
        static double nextRetry;

        static void RememberUnopened()
        {
            var json = SessionState.GetString(StateKey, "");
            if (string.IsNullOrEmpty(json)) return;
            State state;
            try { state = JsonUtility.FromJson<State>(json); }
            catch (ArgumentException) { return; }
            if (!IsValidState(state) || state.opening || state.opened || state.completed ||
                string.IsNullOrEmpty(state.beforePointId) || string.IsNullOrEmpty(state.importId) ||
                string.IsNullOrEmpty(state.historyTrackingId)) return;
            LoadPending();
            if (pending.items.Exists(p => p.id == state.importId)) return;
            pending.items.Add(new PendingClose { tracking = state.historyTrackingId, id = state.importId,
                point = state.beforePointId, name = state.names[state.index] });
            SavePending();
        }

        static void LoadPending()
        {
            if (pending == null) ReloadPending();
        }

        internal static void ReloadPending()
        {
            pending = new PendingCloses();
            var json = EditorPrefs.GetString(PendingKey, "");
            if (string.IsNullOrEmpty(json)) return;
            try
            {
                var saved = JsonUtility.FromJson<PendingCloses>(json);
                if (saved?.items != null)
                {
                    foreach (var item in saved.items)
                    {
                        if (item == null || string.IsNullOrWhiteSpace(item.id) || string.IsNullOrWhiteSpace(item.point) ||
                            string.IsNullOrWhiteSpace(item.tracking) || string.IsNullOrWhiteSpace(item.name)) continue;
                        pending.items.Add(item);
                    }
                    if (pending.items.Count == saved.items.Count) return;
                }
            }
            catch (Exception) { /* Keep damaged preferences separate from the import queue. */ }
            EditorPrefs.SetString(PendingKey + ".damaged." + Guid.NewGuid().ToString("N"), json);
            SavePending();
            Debug.LogWarning(Bridge.ProductName + " の未投入通知を一部読み込めないため退避しました。改変履歴で未確認の導入予定を確認してください。");
        }

        static void SavePending()
        {
            if (pending.items.Count == 0) EditorPrefs.DeleteKey(PendingKey);
            else EditorPrefs.SetString(PendingKey, JsonUtility.ToJson(pending));
        }

        internal static void FlushUnopened(double now)
        {
            LoadPending();
            if (pending.items.Count == 0 || now < nextRetry) return;
            var item = pending.items[0];
            if (closing == null)
            {
                // The Unity bridge can remain connected while history is disabled.
                // Only probe status while paused, even after an editor restart.
                if (pendingStatus == null)
                {
                    if (!HistoryConnected()) { nextRetry = now + 5; return; }
                    pendingStatus = QueryHistory();
                }
                if (!pendingStatus.IsCompleted) return;
                var status = pendingStatus;
                pendingStatus = null;
                if (status.IsCanceled || status.IsFaulted || status.Result == null || !HistoryConnected())
                {
                    nextRetry = now + 10;
                    return;
                }
                if (!status.Result.HistoryEnabled)
                {
                    nextRetry = now + (status.Result.ProjectState == "disabled" ? DisabledCheckSeconds : 10);
                    return;
                }
                closing = RetireUnopened(item.tracking, item.id, item.point, new[] { item.name });
            }
            if (!closing.IsCompleted) return;
            if (!closing.IsCanceled && !closing.IsFaulted && closing.Result == PlanResult.Paused)
            {
                // The switch changed between history-status and the ledger request.
                closing = null;
                nextRetry = now + DisabledCheckSeconds;
                return;
            }
            pending.items.RemoveAt(0);
            if (closing.IsCanceled || closing.IsFaulted || closing.Result == PlanResult.Retry)
            {
                pending.items.Add(item);
                nextRetry = now + 10;
            }
            else if (closing.Result == PlanResult.Rejected)
            {
                Debug.LogWarning(Bridge.ProductName + " の導入予定と未投入通知が一致しません。再送を停止しました。改変履歴で確認してください。");
            }
            closing = null;
            SavePending();
        }

        /// 残りを開かない（いま開いている Import 画面はそのまま）。
        public static void Clear()
        {
            VisualHistorySync.NotifyWorkspaceMutated();
            RememberUnopened();
            CancelVerifyJob();
            SessionState.EraseString(StateKey);
            RequestScan();
        }

        static void StopQueue(string message, bool remember = true)
        {
            VisualHistorySync.NotifyWorkspaceMutated();
            if (remember) RememberUnopened();
            CancelVerifyJob();
            SessionState.EraseString(StateKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.SetString(StoppedKey, message);
            Debug.LogWarning(Bridge.ProductName + ": パッケージの取り込みを停止しました。詳細は " + Bridge.ProductName + " の画面で確認してください。");
            Stopped?.Invoke(message);
        }

        static void RequestScan()
        {
            SessionState.SetBool(CompletedKey, true);
            AllCompleted?.Invoke();
        }

        /// キューの全件が閉じた印を 1 回だけ消費する（ドメインリロード後も拾える）。
        public static bool ConsumeCompleted()
        {
            if (!SessionState.GetBool(CompletedKey, false)) return false;
            SessionState.EraseBool(CompletedKey);
            return true;
        }

        /// 停止した理由を 1 回だけ消費する（ドメインリロード後も拾える）。
        public static string ConsumeStopMessage()
        {
            var message = SessionState.GetString(StoppedKey, "");
            if (string.IsNullOrEmpty(message)) return null;
            SessionState.EraseString(StoppedKey);
            return message;
        }

        // Unity versions can report the stem, a filename, or a full path.
        static string PackageStem(string value, bool includeDirectory = false)
        {
            if (string.IsNullOrEmpty(value)) return "";
            var path = value.Replace('\\', '/');
            var leaf = includeDirectory ? path : path.Substring(path.LastIndexOf('/') + 1);
            const string ext = ".unitypackage";
            return leaf.EndsWith(ext, StringComparison.OrdinalIgnoreCase) ? leaf.Substring(0, leaf.Length - ext.Length) : leaf;
        }

        static bool MatchesPackage(string callback, string expected)
        {
            // Older editors may give just a stem. When both paths are available a
            // matching leaf in a different directory must not advance this queue.
            bool HasDirectory(string path) => !string.IsNullOrEmpty(path) && (path.Contains("/") || path.Contains("\\"));
            bool includeDirectory = HasDirectory(callback) && HasDirectory(expected);
            return !string.IsNullOrEmpty(callback) && string.Equals(PackageStem(callback, includeDirectory),
                PackageStem(expected, includeDirectory), StringComparison.Ordinal);
        }

        internal static string DesktopStamp(string name)
        {
            const string prefix = "VRCLibMan-";
            var stem = PackageStem(name);
            // Unity truncates the right side of the package title. Keep the chosen name first.
            const string marker = "-" + prefix;
            int offset = stem.LastIndexOf(marker, StringComparison.Ordinal);
            string stamp;
            if (offset > 0 && stem.Length == offset + marker.Length + 32)
                stamp = stem.Substring(offset + marker.Length);
            else if (stem.StartsWith(prefix, StringComparison.Ordinal) && stem.Length > prefix.Length + 33 &&
                stem[prefix.Length + 32] == '-')
                stamp = stem.Substring(prefix.Length, 32); // Previously staged files.
            else return null;
            return Guid.TryParseExact(stamp, "N", out var id) && id.ToString("N") == stamp ? stamp : null;
        }

        [Serializable]
        class DesktopResult
        {
            public string stamp;
            public int pid;
            public string outcome;
        }

        static void RememberDesktopResult(string stamp, string outcome)
        {
            // A single desktop handoff waits for a receipt before sending the next
            // package. Keep the first terminal event across duplicate events/reloads.
            if (!string.IsNullOrEmpty(desktopResult)) return;
            using (var process = System.Diagnostics.Process.GetCurrentProcess())
                desktopResult = JsonUtility.ToJson(new DesktopResult { stamp = stamp, pid = process.Id, outcome = outcome });
            SessionState.SetString(DesktopKey, desktopResult);
            quietSince = -1;
        }

        internal static void Finished(string packageName, string outcome)
        {
            VisualHistorySync.NotifyWorkspaceMutated();
            // Only tagged app handoffs are acknowledged. Never send an arbitrary package name or path.
            var stamp = DesktopStamp(packageName);
            if (stamp != null && Bridge.HasToken()) RememberDesktopResult(stamp, outcome);
            var state = Load(out var invalid);
            if (state == null)
            {
                if (!invalid && outcome == "completed" && string.IsNullOrEmpty(desktopResult)) RequestScan();
                return;
            }
            // ImportPackage can call back before returning. The event must survive that return
            // and any script reload. A closed dialog or another package is never a completion.
            if ((!state.opened && !state.opening) || state.completed ||
                !MatchesPackage(packageName, state.paths[state.index])) return;
            if (outcome != "completed")
            {
                if (!string.IsNullOrEmpty(state.importId) && !string.IsNullOrEmpty(state.beforePointId))
                    HistoryCoordinator.MarkImportPhaseSilent(state.importId, outcome);
                StopQueue("「" + state.names[state.index] + "」の取り込み" +
                    (outcome == "cancelled" ? "をキャンセルした" : "に失敗した") + "ため、残りの取り込みを停止しました。");
                return;
            }
            if (!string.IsNullOrEmpty(state.importId) && !string.IsNullOrEmpty(state.beforePointId))
            {
                HistoryCoordinator.MarkImportPhaseSilent(state.importId, "completed");
            }
            state.completed = true;
            state.opened = true;
            state.opening = false;
            Save(state);
            quietSince = -1;
        }

        // The editor can enter refresh/compilation *after* importPackageCompleted. Require a
        // continuous idle period after the actual callback, and start over after every reload.
        internal static bool Settled(double now, bool busy, ref double since)
        {
            if (busy || since < 0 || now < since)
            {
                since = busy ? -1 : now;
                return false;
            }
            return now - since >= 1.0;
        }

        static void OnEditorUpdate()
        {
            if (EditorApplication.isCompiling || EditorApplication.isUpdating) quietSince = -1;
            FlushUnopened(EditorApplication.timeSinceStartup);
            UpdateVerify();
            UpdateBeforeImport();
            Poll();
        }

        static void Poll()
        {
            var now = EditorApplication.timeSinceStartup;
            if (now - lastPoll < PollSeconds) return;
            lastPoll = now;
            var state = Load(out _);
            if (state == null && string.IsNullOrEmpty(desktopResult)) return;
            var busy = issuing || EditorApplication.isCompiling || EditorApplication.isUpdating;
            var windowOpen = !busy && ImportWindowOpen();
            if (!string.IsNullOrEmpty(desktopResult) || (state != null && state.completed))
            {
                if (!Settled(now, busy || windowOpen, ref quietSince)) return;
                if (!string.IsNullOrEmpty(desktopResult))
                {
                    var json = desktopResult;
                    SessionState.EraseString(DesktopKey);
                    desktopResult = "";
                    Task.Run(() => Bridge.TryPostSilent("import-result", json));
                    if (state == null && JsonUtility.FromJson<DesktopResult>(json)?.outcome == "completed") RequestScan();
                }
                if (state != null && state.completed) Advance(state);
                return;
            }
            if (state == null || state.opening || busy) return;
            if (!state.opened)
            {
                if (verifyJob == null && beforeImportCheckTask == null && beforeImportLedgerTask == null &&
                    postCaptureReverifyJob == null && !beforeImportRunning && !windowOpen) BeginVerifyCurrent();
                return;
            }
            if (windowOpen)
            {
                windowSeen = true;
                openedAt = now;
            }
            else if (openedAt == 0) openedAt = now;
            else if (!windowSeen && PackageImportWindow != null && now - openedAt >= WindowWaitSeconds)
                StopQueue("Import 画面の表示や取り込みの終了を確認できません。残りの取り込みを停止しました。");
        }

        static void Advance(State state)
        {
            if (!state.completed) return;
            state.completed = false;
            state.index++;
            state.importId = Guid.NewGuid().ToString("N");
            state.beforePointId = "";
            state.opened = false;
            if (state.index >= state.paths.Length)
            {
                Clear();
                return;
            }
            Save(state);
            // 取り込みの知らせの中では開かず、そのあとで照合して開く。
            EditorApplication.delayCall += BeginVerifyCurrent;
        }

        static void CancelVerifyJob()
        {
            verifyGeneration++;
            retirePlan = null;
            beforeImportCheckTask = null;
            beforeImportLedgerTask = null;
            beforeImportPendingJob = null;
            beforeImportRunning = false;
            ReleasePackage();
            DisposeJob(ref verifyJob);
            DisposeJob(ref postCaptureReverifyJob);
        }

        static void ReleasePackage()
        {
            checkedPackage?.Dispose();
            checkedPackage = null;
        }

        static void DisposeJob(ref VerifyJob slot)
        {
            var job = slot;
            slot = null;
            if (job == null) return;
            try { job.Cancel.Cancel(); }
            catch (ObjectDisposedException) { }
            job.Task.ContinueWith(_ =>
            {
                try { job.Cancel.Dispose(); }
                catch (ObjectDisposedException) { }
            });
        }

        static void BeginVerifyCurrent()
        {
            if (EditorApplication.isCompiling || EditorApplication.isUpdating || !string.IsNullOrEmpty(desktopResult)) return;
            var state = Load(out _);
            if (state == null || state.opened || state.opening) return;
            if (beforeImportRunning || beforeImportCheckTask != null) return;
            if (state.capturePending)
            {
                // Reload may even precede history-begin's response. Never silently
                // restart an interrupted save or assume its result is known.
                StopQueue("保存中に Unity が再読み込みされました。導入前の記録結果を改変履歴で確認してから、もう一度取り込んでください。");
                return;
            }
            // A reload after recording a plan must not reuse its ID for a fresh capture.
            // opening/opened never enter this branch, even if completion was lost.
            if (!string.IsNullOrEmpty(state.beforePointId))
            {
                if (beforeImportLedgerTask != null || postCaptureReverifyJob != null) return;
                if (retirePlan == null)
                {
                    retirePlan = RetireUnopened(state.historyTrackingId, state.importId, state.beforePointId,
                        new[] { state.names[state.index] });
                    return;
                }
                if (!retirePlan.IsCompleted) return;
                var retired = retirePlan;
                retirePlan = null;
                if (retired.IsCanceled || retired.IsFaulted || retired.Result != PlanResult.Accepted)
                {
                    StopQueue("再読み込み前の取り込み予定を確認できません。改変履歴で導入状況を確認してください。",
                        retired.IsCanceled || retired.IsFaulted || retired.Result != PlanResult.Rejected);
                    return;
                }
                state.importId = Guid.NewGuid().ToString("N");
                state.beforePointId = "";
                Save(state);
            }
            var index = state.index;
            var path = state.paths[index];
            var name = state.names[index];
            var expected = state.sha256s[index];
            if (verifyJob != null)
            {
                if (verifyJob.Index == index && verifyJob.Path == path && verifyJob.ExpectedSha256 == expected) return;
                CancelVerifyJob();
            }
            var generation = ++verifyGeneration;
            var cts = new CancellationTokenSource();
            var token = cts.Token;
            verifyJob = new VerifyJob
            {
                Generation = generation,
                Index = index,
                Path = path,
                Name = name,
                ExpectedSha256 = expected,
                Cancel = cts,
                Task = Task.Run(() => VerifyFileSha256(path, expected, token)),
            };
        }

        static void UpdateVerify()
        {
            if (verifyJob == null || !verifyJob.Task.IsCompleted) return;
            var job = verifyJob;
            verifyJob = null;
            try { job.Cancel.Dispose(); }
            catch (ObjectDisposedException) { }
            if (job.Generation != verifyGeneration) return;
            var state = Load(out _);
            if (state == null || state.opened || state.index != job.Index ||
                state.paths[state.index] != job.Path || state.sha256s[state.index] != job.ExpectedSha256)
            {
                return;
            }
            // 照合完了と重なってコンパイルや更新に入った場合は、終わってから直前に照合し直す。
            if (EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            if (job.Task.IsCanceled) return;
            if (job.Task.IsFaulted)
            {
                StopQueue("「" + job.Name + "」の整合性を確認できなかったため、安全のため取り込みを停止しました。もう一度取り込み直してください。");
                return;
            }
            switch (job.Task.Result)
            {
                case VerifyOutcome.Ok:
                    if (ImportWindowOpen())
                    {
                        StopQueue("別の Import 画面が開いています。閉じてから、もう一度取り込み直してください。");
                        return;
                    }
                    if (!HistoryConnected())
                    {
                        StopQueue("連携が切れました。再接続してから、もう一度取り込んでください。");
                        return;
                    }
                    beforeImportPendingJob = job;
                    beforeImportCheckTask = QueryHistory();
                    return;
                case VerifyOutcome.Mismatch:
                    StopQueue("「" + job.Name + "」の内容が検査時と一致しないため、安全のため取り込みを停止しました。もう一度取り込み直してください。");
                    break;
                case VerifyOutcome.Missing:
                    StopQueue("「" + job.Name + "」のファイルが見つからないため、安全のため取り込みを停止しました。もう一度取り込み直してください。");
                    break;
                case VerifyOutcome.Unreadable:
                    StopQueue("「" + job.Name + "」のファイルを読み取れないため、安全のため取り込みを停止しました。もう一度取り込み直してください。");
                    break;
                case VerifyOutcome.Cancelled:
                    break;
            }
        }

        static void UpdateBeforeImport()
        {
            // 1. 導入前保存の要否確認
            if (beforeImportCheckTask != null && beforeImportCheckTask.IsCompleted)
            {
                var task = beforeImportCheckTask;
                var job = beforeImportPendingJob;
                beforeImportCheckTask = null;
                if (job == null || job.Generation != verifyGeneration)
                {
                    beforeImportPendingJob = null;
                    return;
                }
                var state = Load(out _);
                if (state == null || state.opened || state.index != job.Index)
                {
                    beforeImportPendingJob = null;
                    ReleasePackage();
                    return;
                }
                var status = (!task.IsFaulted && !task.IsCanceled)
                    ? task.Result
                    : new HistoryStatusResult
                    {
                        Kind = HistoryStatusKind.Unknown,
                        ProjectState = "unknown",
                        Message = task.Exception?.GetBaseException()?.Message ?? "状態確認に失敗しました。",
                    };

                if (!HistoryConnected() || status == null || status.Kind == HistoryStatusKind.Unknown)
                {
                    beforeImportPendingJob = null;
                    StopQueue(status?.ProjectState == "needs_relink"
                        ? "履歴の再紐付けが必要なため、取り込みを停止しました。" + Bridge.ProductName + " の改変履歴を確認してください。"
                        : "ローカル履歴の状態を確認できません。再接続してから、もう一度取り込んでください。" + status?.Message);
                    return;
                }

                if (status.Kind == HistoryStatusKind.Inactive)
                {
                    beforeImportPendingJob = null;
                    if (state.historyState == "active")
                    {
                        StopQueue("取り込み開始時に有効だったローカル履歴が停止または対象外になったため、安全のため取り込みを停止しました。");
                        return;
                    }
                    OpenVerifiedPackage(job);
                    return;
                }

                // Active: この取り込みに導入前保存を必須として SessionState へ固定する。
                if (string.IsNullOrEmpty(status.TrackingId) ||
                    (state.historyState == "active" && state.historyTrackingId != status.TrackingId))
                {
                    StopQueue("履歴の追跡先が変更されました。もう一度取り込んでください。");
                    return;
                }
                if (checkedPackage != null)
                {
                    beforeImportPendingJob = null;
                    try
                    {
                        if (state.historyState != "active" || string.IsNullOrEmpty(state.beforePointId) ||
                            EditorApplication.isCompiling || EditorApplication.isUpdating ||
                            HistoryCoordinator.HasUnsavedChanges(out _, out _))
                        {
                            StopQueue("導入前の記録後に Unity の状態が変わりました。変更内容を確認してから、もう一度取り込んでください。");
                            return;
                        }
                        OpenVerifiedPackage(job);
                    }
                    finally { ReleasePackage(); }
                    return;
                }
                state.historyState = "active";
                state.capturePending = true;
                state.historyTrackingId = status.TrackingId;
                if (string.IsNullOrEmpty(state.importId)) state.importId = Guid.NewGuid().ToString("N");
                Save(state);

                beforeImportRunning = true;
                HistoryCoordinator.TryStartCoordinatedCapture("before_import", (ok, pointId, message) =>
                {
                    if (job.Generation != verifyGeneration) return;
                    beforeImportRunning = false;
                    if (!ok || string.IsNullOrEmpty(pointId))
                    {
                        beforeImportPendingJob = null;
                        // T03 / R13: 導入前保存に失敗した場合は ImportPackage を一切呼ばずに停止する。
                        StopQueue("導入前のローカル履歴保存に失敗したため取り込みを中止しました: " + message);
                        return;
                    }
                    var latest = Load(out _);
                    if (latest == null || latest.opened || latest.index != job.Index)
                    {
                        beforeImportPendingJob = null;
                        return;
                    }
                    latest.capturePending = false;
                    latest.beforePointId = pointId;
                    Save(latest);
                    // R13: 導入予定 ID と導入前時点を永続台帳へ記録してから最終再検証へ進む。
                    beforeImportLedgerTask = HistoryCoordinator.RecordImportPlanAsync(
                        latest.historyTrackingId,
                        latest.importId,
                        pointId,
                        new[] { latest.names[latest.index] });
                });
                return;
            }

            // 2. R13 永続台帳への導入予定記録の完了待ち -> 投入直前の実ファイル SHA-256 再照合を開始する（Review #3）。
            if (beforeImportLedgerTask != null && beforeImportLedgerTask.IsCompleted)
            {
                var ledgerTask = beforeImportLedgerTask;
                var job = beforeImportPendingJob;
                beforeImportLedgerTask = null;
                beforeImportPendingJob = null;
                if (job == null || job.Generation != verifyGeneration) return;
                if (ledgerTask.IsFaulted || ledgerTask.IsCanceled || ledgerTask.Result != PlanResult.Accepted)
                {
                    StopQueue("導入予定の記録を確定できなかったため、安全のため取り込みを中止しました。改変履歴で確認してください。",
                        ledgerTask.IsFaulted || ledgerTask.IsCanceled || ledgerTask.Result != PlanResult.Rejected);
                    return;
                }
                var state = Load(out _);
                if (state == null || state.opened || state.index != job.Index ||
                    state.paths[state.index] != job.Path || state.sha256s[state.index] != job.ExpectedSha256)
                {
                    return;
                }
                try
                {
                    checkedPackage = new FileStream(job.Path, FileMode.Open, FileAccess.Read, FileShare.Read);
                }
                catch (Exception)
                {
                    StopQueue("導入前の記録後にパッケージを開けなくなりました。もう一度取り込んでください。");
                    return;
                }
                var cts = new CancellationTokenSource();
                var token = cts.Token;
                postCaptureReverifyJob = new VerifyJob
                {
                    Generation = job.Generation,
                    Index = job.Index,
                    Path = job.Path,
                    Name = job.Name,
                    ExpectedSha256 = job.ExpectedSha256,
                    Cancel = cts,
                    Task = Task.Run(() => VerifyFileSha256(job.Path, job.ExpectedSha256, token)),
                };
                return;
            }

            // 3. 導入前保存のあとの実ファイル SHA-256 再照合・別 Import 画面・世代・有効期限の最終確認
            if (postCaptureReverifyJob != null && postCaptureReverifyJob.Task.IsCompleted)
            {
                var rejob = postCaptureReverifyJob;
                postCaptureReverifyJob = null;
                try { rejob.Cancel.Dispose(); }
                catch (ObjectDisposedException) { }
                if (rejob.Generation != verifyGeneration) return;
                if (StopBeforeOpen(EditorApplication.isCompiling || EditorApplication.isUpdating,
                    ImportWindowOpen, rejob.Task.IsCanceled || rejob.Task.IsFaulted || rejob.Task.Result != VerifyOutcome.Ok, rejob.Name)) return;
                // A valid token alone says nothing about a disconnected app, a
                // missing registry, or a project moved while we were saving.
                beforeImportPendingJob = rejob;
                beforeImportCheckTask = QueryHistory();
            }
        }

        internal static bool StopBeforeOpen(bool busy, Func<bool> anotherWindow, bool mismatch, string name)
        {
            if (busy) StopQueue("導入前保存のあとに Unity の更新・コンパイルが始まったため、取り込みを停止しました。");
            else if (anotherWindow()) StopQueue("別の Import 画面が開いているため、取り込みを停止しました。");
            else if (mismatch) StopQueue("導入前保存のあとに「" + name + "」の内容または状態が変化したため、取り込みを停止しました。");
            else return false;
            return true;
        }

        static void OpenVerifiedPackage(VerifyJob job)
        {
            var state = Load(out _);
            if (state == null || state.opened || state.index != job.Index ||
                state.paths[state.index] != job.Path || state.sha256s[state.index] != job.ExpectedSha256)
            {
                return;
            }
            if (EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            if (ImportWindowOpen())
            {
                StopQueue("別の Import 画面が開いています。閉じてから、もう一度取り込み直してください。");
                return;
            }
            if (!HistoryConnected() || (state.historyState == "active" && string.IsNullOrEmpty(state.beforePointId)))
            {
                StopQueue("接続または導入前の記録を確認できません。再接続してから、もう一度取り込んでください。");
                return;
            }
            issuing = true;
            try
            {
                state.opening = true;
                Save(state);
                if (!StillValid(state))
                {
                    StopQueue(Expired);
                    return;
                }
                if (!string.IsNullOrEmpty(state.importId) && !string.IsNullOrEmpty(state.beforePointId))
                {
                    HistoryCoordinator.MarkImportPhaseSilent(state.importId, "started");
                }
                VisualHistorySync.NotifyWorkspaceMutated();
                // 本体の確認必須方針どおり、必ず対話確認ダイアログ付き（interactive: true）で開く。
                AssetDatabase.ImportPackage(job.Path, true);
                if (job.Generation != verifyGeneration) return;
                state = Load(out _);
                if (state == null || state.completed) return;
                windowSeen = ImportWindowOpen();
                openedAt = EditorApplication.timeSinceStartup;
                state.opening = false;
                state.opened = true;
                Save(state);
            }
            catch (Exception)
            {
                if (state != null && !string.IsNullOrEmpty(state.importId) && !string.IsNullOrEmpty(state.beforePointId))
                {
                    HistoryCoordinator.MarkImportPhaseSilent(state.importId, "failed");
                }
                StopQueue("Import 画面を開けなかったため、取り込みを停止しました。Unity のコンソールを確認してください。");
            }
            finally { issuing = false; }
        }

        static VerifyOutcome VerifyFileSha256(string path, string expectedSha256, CancellationToken ct)
        {
            if (string.IsNullOrEmpty(path) || !File.Exists(path)) return VerifyOutcome.Missing;
            try
            {
                using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read, 81920))
                using (var sha = SHA256.Create())
                {
                    var buffer = new byte[81920];
                    int read;
                    while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
                    {
                        ct.ThrowIfCancellationRequested();
                        sha.TransformBlock(buffer, 0, read, null, 0);
                    }
                    ct.ThrowIfCancellationRequested();
                    sha.TransformFinalBlock(Array.Empty<byte>(), 0, 0);
                    var actual = Bridge.ToHex(sha.Hash);
                    return string.Equals(actual, expectedSha256, StringComparison.Ordinal)
                        ? VerifyOutcome.Ok
                        : VerifyOutcome.Mismatch;
                }
            }
            catch (OperationCanceledException)
            {
                return VerifyOutcome.Cancelled;
            }
            catch (FileNotFoundException)
            {
                return VerifyOutcome.Missing;
            }
            catch (DirectoryNotFoundException)
            {
                return VerifyOutcome.Missing;
            }
            catch (IOException)
            {
                return VerifyOutcome.Unreadable;
            }
            catch (UnauthorizedAccessException)
            {
                return VerifyOutcome.Unreadable;
            }
        }

        static State Load(out bool stoppedInvalid, bool stopOnInvalid = true)
        {
            stoppedInvalid = false;
            var json = SessionState.GetString(StateKey, "");
            if (string.IsNullOrEmpty(json)) return null;
            try
            {
                var state = JsonUtility.FromJson<State>(json);
                if (IsValidState(state) && (!state.opening || issuing))
                {
                    if (StillValid(state)) return state;
                    stoppedInvalid = true;
                    if (stopOnInvalid) StopQueue(Expired);
                    return null;
                }
            }
            catch (ArgumentException) { }
            stoppedInvalid = true;
            if (stopOnInvalid) StopQueue(OldQueueStoppedMessage);
            return null;
        }

        static bool IsValidState(State state)
        {
            if (state == null || state.paths == null || state.names == null || state.sha256s == null) return false;
            if (!ValidHistory(state.historyState, state.historyTrackingId)) return false;
            var count = state.paths.Length;
            if (count == 0 || state.names.Length != count || state.sha256s.Length != count) return false;
            if (state.index < 0 || state.index >= count) return false;
            if (state.completed && (!state.opened || state.opening)) return false;
            for (var i = 0; i < count; i++)
            {
                if (string.IsNullOrEmpty(state.paths[i]) || !Bridge.IsLowerSha256Hex(state.sha256s[i])) return false;
            }
            return true;
        }

        static void Save(State state)
        {
            SessionState.SetString(StateKey, JsonUtility.ToJson(state));
        }
    }
}
