using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace LibManor;

// Only the parent and child can access this channel. Do not log requests, responses or stderr.
internal sealed partial class DesktopHost : IDisposable
{
    private readonly SemaphoreSlim commands = new(1, 1);
    private readonly object sync = new();
    private Process? child;
    private Task reader = Task.CompletedTask;
    private bool listening;
    public bool Listening { get { lock (sync) return child != null && listening; } }
    private TaskCompletionSource<JsonElement>? pending;
    private bool disposed, negotiated;
    private long nextId, pendingId, activity;
    private JsonElement greeting;
    public static bool IsTrial
    {
        get
        {
#if LIBMANOR_TRIAL
            return true;
#else
            return false;
#endif
        }
    }
    private const int Protocol = 1;
    // A smoke build cannot be published. Keep its preferences, 2.x source and
    // DB in the same per-build temporary directory, even after reopening.
#if LIBMANOR_TRIAL_SMOKE
    private static string TestName => "LibManor-Uno-" + typeof(DesktopHost).Module.ModuleVersionId.ToString("N");
    public static string TrialDirectory => Path.Combine(Path.GetTempPath(), TestName, "trial");
    public const string TrialTitle = "Windows 試用版（動作確認用）";
#else
    public static string TrialDirectory => Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "app.libmanor.uno.trial");
    public const string TrialTitle = "Windows 試用版";
#endif
    private static readonly string Version = typeof(DesktopHost).Assembly.GetName().Version!.ToString(3);
    public event Action<string,int,int,string>? Progress;
    internal sealed record IndexStep(string Job, long Current, long Total);
    private IndexStep? indexStep;
    internal IndexStep? IndexProgress { get { lock (sync) return indexStep; } }
    internal event Action? IndexProgressChanged;

    private void SetIndexProgress(IndexStep? step)
    {
        if (indexStep == step) return;
        indexStep = step;
        IndexProgressChanged?.Invoke();
    }
    internal sealed record Extraction(string Id, int Current, int Total, string State, bool Stopping = false)
    {
        internal bool Running => State == "running";
        internal bool CanStop => Running && !Stopping && Current < Total && Id.Length == 32 &&
            Id.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');
    }
    private Extraction? extraction;
    internal Extraction? Classification { get { lock (sync) return extraction; } }
    internal event Action? ClassificationChanged;
    public event Action<JsonElement>? SyncProgress;
    private readonly SyncNoticeBatch syncNotices = new();
    internal event Action<string?>? SyncNoticeChanged;
    internal event Action? SyncTrayChanged;
    internal string? SyncTrayLabel { get { lock (sync) return syncNotices.TrayLabel; } }
    private string? lastTrayLabel;

    private void PublishSyncTray()
    {
        if (lastTrayLabel == syncNotices.TrayLabel) return;
        lastTrayLabel = syncNotices.TrayLabel;
        SyncTrayChanged?.Invoke();
    }
    internal string? SyncSession { get { lock (sync) return syncNotices.Session; } }
    internal SyncAlert? TakeSyncAlert(string session)
    {
        lock (sync) return syncNotices.Take(session);
    }

    private void EndSyncNotices()
    {
        bool active = syncNotices.Session != null;
        syncNotices.Reset();
        PublishSyncTray();
        if (active) SyncNoticeChanged?.Invoke(null);
    }

    private void ReceiveSyncNotice(JsonElement notice)
    {
        if (syncNotices.Receive(notice))
        {
            PublishSyncTray();
            SyncNoticeChanged?.Invoke(syncNotices.Pending ? syncNotices.Session : null);
        }
    }
#if LIBMANOR_TRIAL_SMOKE
    internal void SampleSyncNotices(JsonElement rows)
    {
        lock (sync)
        {
            if (syncNotices.Session != null && syncNotices.Session != rows[0].Text("session")) return;
            foreach (var row in rows.EnumerateArray()) ReceiveSyncNotice(row);
        }
    }
#endif
    public event Action? Changed;
    public event Action? HistoryChanged;
    public event Action? UnityIndexChanged;
    public event Action? InspectionIndexChanged;
    public event Action? OpenRequested;
    public event Action<string>? PortraitReady;
    private event Action<string, bool>? PreviewReady;
    public event Action? ConnectionChanged;
    public event Action<string,long?,long?>? DownloadProgress;
    private readonly AgentDownloadProgress agentDownloads = new();
    internal AgentTransferSummary AgentTransfers { get { lock (sync) return agentDownloads.Summary; } }
    internal event Action? AgentTransfersChanged;

    private void ReceiveAgentDownload(JsonElement data)
    {
        agentDownloads.Apply(data);
        AgentTransfersChanged?.Invoke();
    }

    private void ClearAgentDownloads()
    {
        if (agentDownloads.Summary.Count == 0) return;
        agentDownloads.Clear();
        AgentTransfersChanged?.Invoke();
    }

    public static string Executable => Path.Combine(AppContext.BaseDirectory,
        OperatingSystem.IsWindows() ? "LibManor.Host.exe" : "LibManor.Host");

    internal static string StartProblem(int code)
    {
        if (OperatingSystem.IsWindows() && code == 4551)
            return "Windows のアプリケーション制御により、連携用の LibManor.Host.exe を起動できませんでした（4551）。" +
                "使用が許可された配布版かどうかを確認してください。管理された端末では管理者に相談してください。";
        return $"連携用のホストを起動できませんでした（エラー番号 {code}）。配布フォルダーと実行権限を確認してください。";
    }

    // Some Windows launchers pass ProgramData without its older alias.
    // Unity 2022's package manager still reads ALLUSERSPROFILE on startup.
    internal static void FillCommonProfile(IDictionary<string, string?> environment)
    {
        if (environment.TryGetValue("ALLUSERSPROFILE", out var current) && !string.IsNullOrWhiteSpace(current)) return;
        if (environment.TryGetValue("ProgramData", out var folder) && !string.IsNullOrWhiteSpace(folder) &&
            Path.IsPathFullyQualified(folder))
            environment["ALLUSERSPROFILE"] = folder;
    }

    private Process Start()
    {
        if (!File.Exists(Executable)) throw new InvalidOperationException("連携用のホストがありません。LibManor の配布フォルダーを確認してください。");
        var info = new ProcessStartInfo(Executable, IsTrial ? "--uno-trial" : "--uno-host")
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardInput = true,
            RedirectStandardOutput = true, RedirectStandardError = true,
            StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8,
            WorkingDirectory = AppContext.BaseDirectory
        };
        info.Environment.Remove("VRCLIBMAN_DEV_DATA_DIR");
        info.Environment.Remove("LIBMANOR_UNO_TEST_NAME");
#if LIBMANOR_TRIAL_SMOKE
        Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), TestName));
        info.Environment["LIBMANOR_UNO_TEST_NAME"] = TestName;
        // unity-index.sqlite must follow the isolated test library too.
        info.Environment["VRCLIBMAN_DEV_DATA_DIR"] = Path.Combine(Path.GetTempPath(), TestName);
        // Match the isolated host fixture, including project and editor discovery.
        var profile = Path.Combine(Path.GetTempPath(), TestName, "profile");
        // Windows resolves known folders under USERPROFILE as well as the
        // explicit app data locations. Create both before starting the host,
        // or an empty trial cannot validate its first library folder.
        foreach (var folder in new[] { "Roaming", "Local" })
        {
            Directory.CreateDirectory(Path.Combine(profile, folder));
            Directory.CreateDirectory(Path.Combine(profile, "AppData", folder));
        }
        info.Environment["APPDATA"] = Path.Combine(profile, "Roaming");
        info.Environment["LOCALAPPDATA"] = info.Environment["XDG_DATA_HOME"] = Path.Combine(profile, "Local");
        info.Environment["XDG_CONFIG_HOME"] = Path.Combine(profile, "Config");
        info.Environment["HOME"] = info.Environment["USERPROFILE"] = profile;
        info.Environment["ProgramFiles"] = Path.Combine(profile, "Programs");
#endif
        if (OperatingSystem.IsWindows()) FillCommonProfile(info.Environment);
        info.Environment.Remove("RUST_LOG");
        Process process;
        try
        {
#if LIBMANOR_TRIAL_SMOKE
            if (File.Exists(Path.Combine(TrialDirectory, ".test-host-blocked"))) throw new Win32Exception(4551);
#endif
            process = Process.Start(info) ?? throw new InvalidOperationException("連携用のホストを起動できません。");
        }
        catch (Win32Exception error)
        {
            // No child was created. A broken pipe after a request has different recovery rules.
            throw new InvalidOperationException(StartProblem(error.NativeErrorCode), error);
        }
        process.BeginErrorReadLine();
        child = process;
        negotiated = false;
        listening = false;
        reader = Task.Run(() => Read(process));
        return process;
    }

    private async Task Read(Process process)
    {
        try
        {
            while (await process.StandardOutput.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (!line.StartsWith('{')) continue;
                using var document = JsonDocument.Parse(line);
                var root = document.RootElement;
                lock (sync) if (process != child) return;
                if (root.TryGetProperty("connectionChanged", out _)) { ConnectionChanged?.Invoke(); continue; }
                if (root.TryGetProperty("historyChanged", out _)) { HistoryChanged?.Invoke(); continue; }
                bool unityChanged = root.Flag("unityIndexChanged"), inspectionChanged = root.Flag("inspectionIndexChanged");
                if (unityChanged || inspectionChanged)
                {
                    if (unityChanged) UnityIndexChanged?.Invoke();
                    if (inspectionChanged) InspectionIndexChanged?.Invoke();
                    continue;
                }
                if (root.TryGetProperty("downloadProgress", out var download))
                {
                    Interlocked.Exchange(ref activity, Stopwatch.GetTimestamp());
                    DownloadProgress?.Invoke(download.Text("phase"), DownloadBytes.Read(download, "received"),
                        DownloadBytes.Read(download, "total"));
                    continue;
                }
                if (root.TryGetProperty("agentDownload", out var agentDownload))
                {
                    // An independent MCP transfer is not a heartbeat for the
                    // currently pending screen request, even during a stall.
                    lock (sync)
                    {
                        if (process != child || disposed) return;
                        ReceiveAgentDownload(agentDownload);
                    }
                    continue;
                }
                if (root.TryGetProperty("syncNotice", out var notice))
                {
                    lock (sync)
                    {
                        if (process != child || disposed) return;
                        ReceiveSyncNotice(notice);
                    }
                    continue;
                }
                // An unsolicited summary must never satisfy a command or
                // extend the deadline of an unrelated stalled operation.
                if (root.TryGetProperty("syncTray", out var summary))
                {
                    lock (sync)
                    {
                        if (process != child || disposed) return;
                        syncNotices.ReceiveTray(summary);
                        PublishSyncTray();
                    }
                    continue;
                }
                if (root.TryGetProperty("syncProgress", out var step))
                {
                    lock (sync)
                    {
                        if (process != child || disposed) return;
                        if (pending != null)
                        {
                            syncNotices.ReceiveProgress(step);
                            PublishSyncTray();
                        }
                    }
                    Interlocked.Exchange(ref activity, Stopwatch.GetTimestamp());
                    SyncProgress?.Invoke(step.Clone());
                    continue;
                }
                if (root.TryGetProperty("progress", out var p))
                {
                    // Idle work has its own status line and must never extend
                    // the timeout or change the counts of a user command.
                    if (p.Flag("background"))
                    {
                        string job = p.Text("job");
                        if (job is "unity-index" or "unity-project-sync" or "inspection-prefetch")
                        {
                            lock (sync)
                            {
                                if (process != child || disposed) return;
                                if (p.Text("state") == "running")
                                    SetIndexProgress(new(job, p.Number("current"), p.Number("total")));
                                else if (indexStep?.Job == job) SetIndexProgress(null);
                            }
                        }
                        continue;
                    }
                    Interlocked.Exchange(ref activity, Stopwatch.GetTimestamp());
                    if (p.Text("job") == "extract")
                    {
                        var run = new Extraction(p.Text("extractId"), p.GetProperty("current").GetInt32(),
                            p.GetProperty("total").GetInt32(), p.Text("state"));
                        lock (sync)
                        {
                            if (child != process) return;
                            extraction = run.Running && extraction is { Stopping: true } last && last.Id == run.Id
                                ? run with { Stopping = true } : run;
                        }
                        ClassificationChanged?.Invoke();
                        continue;
                    }
                    Progress?.Invoke(p.Text("job"), p.GetProperty("current").GetInt32(),
                        p.GetProperty("total").GetInt32(), p.Text("state"));
                    continue;
                }
                if (root.TryGetProperty("open", out _)) { OpenRequested?.Invoke(); continue; }
                if (root.Text("portraitReady") is { Length: > 0 } project) { PortraitReady?.Invoke(project); continue; }
                if (root.Text("previewReady") is { Length: > 0 } product)
                {
                    PreviewReady?.Invoke(product, root.Flag("ok"));
                    continue;
                }
                if (root.TryGetProperty("changed", out _)) { Changed?.Invoke(); continue; }
                lock (sync)
                {
                    if (process != child) return;
                    if (!root.TryGetProperty("seq", out var seq) || !seq.TryGetInt64(out long id) || id != pendingId)
                        throw new InvalidOperationException("連携用ホストの応答が一致しません。");
                    if (root.TryGetProperty("error", out var e))
                        pending?.TrySetException(new InvalidOperationException(e.GetString()));
                    else if (root.TryGetProperty("result", out var result))
                    {
                        if (result.ValueKind == JsonValueKind.Object && result.TryGetProperty("listening", out _))
                            listening = result.Flag("listening");
                        pending?.TrySetResult(result.Clone());
                    }
                }
            }
        }
        catch (Exception ex) when (ex is IOException or JsonException or InvalidOperationException or KeyNotFoundException or FormatException) { }
        finally
        {
            bool wasListening = false;
            lock (sync)
            {
                if (process == child)
                {
                    wasListening = listening && !disposed;
                    child = null;
                    SetIndexProgress(null);
                    EndSyncNotices();
                    ClearAgentDownloads();
                    EndClassification();
                    pending?.TrySetException(new InvalidOperationException("連携が終了しました。操作結果を確認してから再接続してください。"));
                }
            }
            try { process.StandardInput.Close(); } catch (IOException) { }
            try { await process.WaitForExitAsync().ConfigureAwait(false); }
            finally { process.Dispose(); }
            if (wasListening) ConnectionChanged?.Invoke();
        }
    }

    public Task<JsonElement> HelloAsync() => Transact(null);
    public Task<JsonElement> Send(JsonObject request) => Send(request.ToJsonString());
    public Task<JsonElement> Send(JsonObject request, CancellationToken token) => Transact(request.ToJsonString(), token);
    public Task<JsonElement> Send(string line) => Transact(line);

    // Inspections live only in the process that produced them. Check under
    // the command lock, including after time spent queued behind another call.
    internal sealed class NotSentException() : InvalidOperationException(
        "検査時の接続が切れました。ファイルと渡す先を選び直してください。") { }

    internal sealed class ReviewSession(DesktopHost host)
    {
        private Process? inspected;

        internal Task<JsonElement> Send(JsonObject request)
        {
            bool inspect = request["op"]?.GetValue<string>() switch
            {
                "inspect" or "inspectSet" => true,
                "launch" or "importStatus" or "cancelReview" => false,
                _ => throw new NotSentException()
            };
            return host.Transact(request.ToJsonString(), review: this, inspect: inspect);
        }

        internal Process RequireProcess(bool inspect)
        {
            if (inspect)
            {
                if (inspected != null) throw new NotSentException();
                return inspected = host.child ?? host.Start();
            }
            if (inspected == null || host.child != inspected || !host.negotiated) throw new NotSentException();
            return inspected;
        }
    }

    internal ReviewSession BeginReview() => new(this);

    // The image fetch runs outside the host's command queue. Subscribe before
    // starting it, since a fast completion can race the initial response.
    internal async Task<string?> PreviewAsync(string id, Action loading, CancellationToken token)
    {
        string Request(string op) => new JsonObject { ["op"] = op, ["id"] = id }.ToJsonString();
        async Task<string?> Cached()
        {
            var result = await Transact(Request("productPreview"), token);
            return result.ValueKind == JsonValueKind.String ? result.GetString() : null;
        }

        var path = await Cached();
        token.ThrowIfCancellationRequested();
        if (path != null || !Listening) return path;
        // Match PREVIEW_SETTLE_MS. Passing through a row by keyboard should
        // neither start a network request nor leave one queued behind a job.
        await Task.Delay(600, token);
        if (!Listening) return null;
        var completion = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Ready(string product, bool ok)
        {
            if (id == product) completion.TrySetResult(ok);
        }
        PreviewReady += Ready;
        try
        {
            loading();
            var result = await Transact(Request("fetchProductPreview"), token);
            if (!result.Flag("pending")) return result.Text("path") is { Length: > 0 } hit ? hit : null;
            if (!await completion.Task.WaitAsync(TimeSpan.FromSeconds(35), token)) return null;
            // Only the current DB and its checked cache may supply an image.
            return await Cached();
        }
        finally { PreviewReady -= Ready; }
    }

    private async Task<JsonElement> Exchange(Process process, string request, TimeSpan limit, bool reviewed = false)
    {
        var wait = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        long id;
        lock (sync)
        {
            if (process != child && reviewed) throw new NotSentException();
            if (process != child) throw new InvalidOperationException("ホストに再接続してください。");
            pendingId = id = ++nextId;
            pending = wait;
        }
        Interlocked.Exchange(ref activity, Stopwatch.GetTimestamp());
        try
        {
            await Task.Run(() =>
            {
                lock (sync)
                {
                    if (process != child && reviewed) throw new NotSentException();
                    if (process != child) throw new InvalidOperationException("ホストに再接続してください。");
                    process.StandardInput.WriteLine($"{{\"seq\":{id},\"request\":{request}}}");
                    process.StandardInput.Flush();
                }
            }).ConfigureAwait(false);
            while (true)
            {
                try { return await wait.Task.WaitAsync(limit).ConfigureAwait(false); }
                catch (TimeoutException) when (Stopwatch.GetElapsedTime(Interlocked.Read(ref activity)) < limit) { }
            }
        }
        catch (TimeoutException)
        {
            Disconnect(process);
            throw new InvalidOperationException("応答が途絶えました。処理結果が不明です。再実行する前にライブラリを読み直してください。");
        }
        finally
        {
            lock (sync)
            {
                pending = null;
                // A failed command can end without a final progress event.
                syncNotices.EndProgress();
                PublishSyncTray();
            }
        }
    }

    private void Disconnect(Process process)
    {
        lock (sync)
        {
            if (child != process) return;
            child = null;
            SetIndexProgress(null);
            EndSyncNotices();
            ClearAgentDownloads();
            EndClassification();
            negotiated = false;
            try { process.StandardInput.Close(); } catch (IOException) { }
        }
    }

    private async Task<JsonElement> Transact(string? line, CancellationToken token = default,
        ReviewSession? review = null, bool inspect = false)
    {
        await commands.WaitAsync(token).ConfigureAwait(false);
        try
        {
            Process process = await Task.Run(() =>
            {
                lock (sync)
                {
                    if (disposed && review != null) throw new NotSentException();
                    ObjectDisposedException.ThrowIf(disposed, this);
                    if (review != null) return review.RequireProcess(inspect);
                    return child ?? Start();
                }
            }).ConfigureAwait(false);
            if (line == null || !negotiated)
            {
                var hello = new JsonObject { ["op"] = "hello", ["protocol"] = Protocol, ["version"] = Version, ["trial"] = IsTrial };
                greeting = await Exchange(process, hello.ToJsonString(), TimeSpan.FromSeconds(20)).ConfigureAwait(false);
#if LIBMANOR_TRIAL_SMOKE
                if (!greeting.Flag("isolated"))
                {
                    Disconnect(process);
                    throw new InvalidOperationException("動作確認用の一時保存先がありません。Debug ホストを指定してください。");
                }
#endif
                bool recoveryOnly = greeting.Flag("recoveryOnly");
                var capabilities = greeting.Rows("capabilities");
                if (greeting.Number("protocol") != Protocol || greeting.Flag("trial") != IsTrial ||
                    IsTrial && (greeting.Text("version") != Version ||
                    (recoveryOnly ? capabilities.Length != 1 || capabilities[0].GetString() != "historyRecovery" :
                    !capabilities.Any(v => v.GetString() == "load"))))
                {
                    Disconnect(process);
                    throw new InvalidOperationException("画面とホストが一致しません。同じ配布物を使用してください。");
                }
                negotiated = true;
            }
            if (line == null) return greeting;
            // Once written, the reply must still be drained to preserve sequence.
            token.ThrowIfCancellationRequested();
            return await Exchange(process, line, TimeSpan.FromMinutes(3), reviewed: review != null).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is IOException or System.ComponentModel.Win32Exception)
        {
            throw new InvalidOperationException("連携用のホストと通信できません。操作結果を確認してください。", ex);
        }
        finally { commands.Release(); }
    }

    public async Task<string?> StopAsync()
    {
        if (!await commands.WaitAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false))
            throw new InvalidOperationException("処理の終了を待ってから、もう一度操作してください。");
        try
        {
            Process? process;
            lock (sync) process = child;
            if (process == null) return null;
            var result = await Exchange(process, "{\"op\":\"shutdown\"}", TimeSpan.FromSeconds(30)).ConfigureAwait(false);
            if (!result.Flag("stopped"))
                return result.Text("reason") is { Length: > 0 } reason ? reason : "終了を確認できません。";
            Disconnect(process);
            try { await reader.WaitAsync(TimeSpan.FromSeconds(5)).ConfigureAwait(false); }
            catch (TimeoutException) { throw new InvalidOperationException("受信の終了を確認できません。試用版を終了してください。常駐中はトレイから「終了」を選びます。"); }
            return null;
        }
        finally { commands.Release(); }
    }

    // Caller holds sync. A replacement process must never inherit a pending stop.
    private void EndClassification()
    {
        if (extraction is not { Running: true }) return;
        extraction = extraction with { State = "disconnected" };
        ClassificationChanged?.Invoke();
    }

    internal bool StopClassification(string displayedId)
    {
        lock (sync)
        {
            if (disposed || child == null || extraction is not { CanStop: true } run || run.Id != displayedId)
                return false;
            try
            {
                child.StandardInput.WriteLine(new JsonObject { ["op"] = "cancel", ["extractId"] = run.Id }.ToJsonString());
                child.StandardInput.Flush();
            }
            catch (Exception error) when (error is IOException or InvalidOperationException) { return false; }
            extraction = run with { Stopping = true };
        }
        ClassificationChanged?.Invoke();
        return true;
    }

    public void Cancel() => SignalCancel("{\"op\":\"cancel\"}");
    public void CancelTransfer(string transferId) =>
        SignalCancel(new JsonObject { ["op"] = "cancel", ["transferId"] = transferId }.ToJsonString());
    public void CancelHistory(string jobKey) =>
        SignalCancel(new JsonObject { ["op"] = "cancel", ["historyId"] = jobKey }.ToJsonString());
    public void CancelInspection(string requestId, bool review = false) =>
        SignalCancel(new JsonObject { ["op"] = "cancel", [review ? "reviewId" : "inspectionId"] = requestId }.ToJsonString());

    private void SignalCancel(string line)
    {
        lock (sync)
        {
            try { child?.StandardInput.WriteLine(line); child?.StandardInput.Flush(); }
            catch (Exception error) when (error is IOException or InvalidOperationException) { }
        }
    }

    public void Dispose()
    {
        lock (sync)
        {
            if (disposed) return;
            disposed = true;
            SetIndexProgress(null);
            EndSyncNotices();
            ClearAgentDownloads();
            try { child?.StandardInput.Close(); } catch (IOException) { }
        }
    }
}

internal static class HostFields
{
    internal static string Text(this JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String
            ? value.GetString() ?? "" : "";
    internal static long Number(this JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.Number
            ? value.GetInt64() : 0;
    internal static bool Flag(this JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.True;
    internal static JsonElement[] Rows(this JsonElement row, string field) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.Array
            ? value.EnumerateArray().ToArray() : [];
}
