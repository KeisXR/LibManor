// 選んだパッケージの Import 画面を 1 件ずつ開く。
// Unity の Import 画面は 1 枚だけなので、続けて ImportPackage を呼ぶと最後のものしか残らない。
// 1 件を取り込むかキャンセルして画面が閉じたら、次を開く。取り込むかどうかは、それぞれ本人が決める。
// スクリプトを取り込むと Unity はスクリプトを読み直し、static の値が消えるので、順番と SHA-256 は SessionState に置く
// （エディタを閉じると消える）。各件を開く直前に別スレッドで SHA-256 を照合し、不一致や旧形式のキューは停止する。
using System;
using System.IO;
using System.Security.Cryptography;
using System.Threading;
using System.Threading.Tasks;
using Stopwatch = System.Diagnostics.Stopwatch;
using UnityEditor;
using UnityEngine;

namespace VRCLibMan.Editor
{
    [InitializeOnLoad]
    internal static class ImportQueue
    {
        const string StateKey = "VRCLibMan.ImportQueue";
        const string CompletedKey = "VRCLibMan.ImportQueue.Completed";
        const string StoppedKey = "VRCLibMan.ImportQueue.Stopped";
        // 表示と終了のどちらも確認できなければ、次を開かず停止する。
        const double WindowWaitSeconds = 15.0;
        const double PollSeconds = 0.5;
        const string Expired = "検査結果の有効期限が切れました。残りのパッケージをもう一度選んで検査してください。";
        const string OldQueueStoppedMessage = "以前の形式または不正な取り込み待ちが見つかったため、安全のため取り込みを停止しました。もう一度取り込み直してください。";

        /// キューの全件が閉じた直後に発火する（スクリプト再読み込みをまたぐ場合は ConsumeCompleted で拾う）。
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

        /// Unity の Import 画面の型。見つからない版の Unity では、閉じたかを画面で確かめず、
        /// 取り込み・キャンセルの知らせ（と窓の「次を開く」）だけで進む。
        static readonly Type PackageImportWindow = typeof(EditorWindow).Assembly.GetType("UnityEditor.PackageImport");

        static double openedAt;
        static bool issuing;
        static bool windowSeen;
        static double lastPoll;
        static int verifyGeneration;
        static VerifyJob verifyJob;

        static ImportQueue()
        {
            AssemblyReloadEvents.beforeAssemblyReload += CancelVerifyJob;
            AssetDatabase.importPackageCompleted += name =>
            {
                // Unity から直接取り込んだときも、次の表示で実ファイルを照合し直す。
                var state = Load(out var stoppedInvalid);
                if (state == null)
                {
                    if (!stoppedInvalid) RequestScan();
                }
                else
                {
                    Finished(name);
                }
            };
            AssetDatabase.importPackageCancelled += Finished;
            AssetDatabase.importPackageFailed += (name, _) => Finished(name);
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

        /// 有効期限の違う別操作を待機列に混ぜない。再読み込みや時計の巻き戻しで延長しない。
        public static bool Enqueue(PreparedItem[] items, long expiresAtMs)
        {
            if (items == null || items.Length == 0 || !ValidExpiry(expiresAtMs)) return false;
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

        /// Import 画面が開いているか。確かめられない版の Unity では false。
        static bool ImportWindowOpen()
        {
            return PackageImportWindow != null && Resources.FindObjectsOfTypeAll(PackageImportWindow).Length > 0;
        }

        /// Import 画面が閉じたかを確かめられない版の Unity か。そのときだけ、窓に「次を開く」を出す。
        /// 確かめられるときに本人が進めると、閉じたあと取り込んでいる途中で次を開いてしまうため。
        public static bool NeedsManualAdvance => PackageImportWindow == null;

        /// 確かめられないときに、本人が押して次へ進む。照合中・取り込み・スクリプトの読み直しの途中では進めない。
        public static void OpenNext()
        {
            if (!NeedsManualAdvance || EditorApplication.isCompiling || EditorApplication.isUpdating || verifyJob != null) return;
            var state = Load(out _);
            if (state == null || !state.opened) return;
            Advance(state);
        }

        /// 残りを開かない（いま開いている Import 画面はそのまま）。
        public static void Clear()
        {
            CancelVerifyJob();
            SessionState.EraseString(StateKey);
            RequestScan();
        }

        static void StopQueue(string message)
        {
            CancelVerifyJob();
            SessionState.EraseString(StateKey);
            SessionState.EraseBool(CompletedKey);
            SessionState.SetString(StoppedKey, message);
            Debug.LogWarning("VRCLibMan: パッケージの取り込みを停止しました。詳細は VRCLibMan の画面で確認してください。");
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

        static void Finished(string packageName)
        {
            var state = Load(out _);
            if (state == null || !state.opened) return;
            // ほかの取り込みの知らせでは進まない。
            if (!string.Equals(packageName, Path.GetFileNameWithoutExtension(state.paths[state.index]), StringComparison.Ordinal)) return;
            Advance(state);
        }

        static void OnEditorUpdate()
        {
            UpdateVerify();
            Poll();
        }

        static void Poll()
        {
            var now = EditorApplication.timeSinceStartup;
            if (now - lastPoll < PollSeconds) return;
            lastPoll = now;
            var state = Load(out _);
            if (state == null || state.opening) return;
            if (!state.opened)
            {
                if (verifyJob == null && !EditorApplication.isCompiling && !EditorApplication.isUpdating)
                {
                    BeginVerifyCurrent();
                }
                return;
            }
            if (PackageImportWindow == null) return;
            if (EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            if (openedAt == 0) openedAt = now;
            if (ImportWindowOpen()) windowSeen = true;
            else if (windowSeen) Advance(state);
            else if (now - openedAt >= WindowWaitSeconds)
                StopQueue("Import 画面の表示や取り込みの終了を確認できません。残りの取り込みを停止しました。");
        }

        static void Advance(State state)
        {
            state.index++;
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
            var job = verifyJob;
            verifyJob = null;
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
            if (EditorApplication.isCompiling || EditorApplication.isUpdating) return;
            var state = Load(out _);
            if (state == null || state.opened || state.opening) return;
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
                        AssetDatabase.ImportPackage(job.Path, true);
                        if (job.Generation != verifyGeneration) return;
                        windowSeen = ImportWindowOpen();
                        openedAt = EditorApplication.timeSinceStartup;
                        state.opening = false;
                        state.opened = true;
                        Save(state);
                    }
                    catch (Exception)
                    {
                        StopQueue("Import 画面を開けなかったため、取り込みを停止しました。Unity のコンソールを確認してください。");
                    }
                    finally { issuing = false; }
                    break;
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
            var count = state.paths.Length;
            if (count == 0 || state.names.Length != count || state.sha256s.Length != count) return false;
            if (state.index < 0 || state.index >= count) return false;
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
