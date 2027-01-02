using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;
using LibManor;

// Exercise the real C# pipe reader and process lifecycle without any library or user data.
// Run the test binary from an empty temp directory so the host path cannot name a real host.
internal static class HostProtocol
{
    private const string Mode = "LIBMANOR_MOCK_RESPONSE";
    private static readonly string Root = AppContext.BaseDirectory;

    public static async Task Run()
    {
        if (!OperatingSystem.IsWindows()) throw new PlatformNotSupportedException("Windows x64 の起動試験です。");
        var dir = Directory.CreateTempSubdirectory("LibManor-Pipe-");
        try
        {
            foreach (string suffix in new[] { ".exe", ".dll", ".runtimeconfig.json", ".deps.json" })
            {
                string file = "WorkspaceTests" + suffix;
                File.Copy(Path.Combine(Root, file), Path.Combine(dir.FullName, file));
            }
            using var client = Process.Start(new ProcessStartInfo(Path.Combine(dir.FullName, "WorkspaceTests.exe"), "--protocol-client")
            {
                WorkingDirectory = dir.FullName, UseShellExecute = false, CreateNoWindow = true
            }) ?? throw new InvalidOperationException("試験用クライアントを開始できません。");
            try { await client.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(60)); }
            catch (TimeoutException) { client.Kill(entireProcessTree: true); throw; }
            if (client.ExitCode != 0) throw new InvalidOperationException("ホストの通信試験が失敗しました。");
            Console.WriteLine("Host protocol OK");
        }
        finally
        {
            // Antivirus and the last child can briefly keep the temporary apphost open.
            for (var attempt = 0; ; attempt++)
            {
                try { dir.Delete(recursive: true); break; }
                catch (IOException) when (attempt < 20) { await Task.Delay(100); }
                catch (UnauthorizedAccessException) when (attempt < 20) { await Task.Delay(100); }
            }
        }
    }

    public static void Serve()
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        string mode = Environment.GetEnvironmentVariable(Mode) ?? throw new InvalidOperationException();
        bool syncing = false;
        bool cached = false;
        while (Console.ReadLine() is { } line)
        {
            using var message = JsonDocument.Parse(line);
            long seq = message.RootElement.GetProperty("seq").GetInt64();
            string op = message.RootElement.GetProperty("request").GetProperty("op").GetString()!;
            File.AppendAllText(Path.Combine(Root, "calls.txt"), op + "\n");
            if (op == "hello" && mode == "silent") continue; // Exit when the client closes stdin.
            if (op is "edit" or "importStatus") return; // Received and logged, but no acknowledgement.
            if (op == "wrongId") seq++;
            var result = new JsonObject();
            if (op == "load") result["listening"] = true;
            if (op == "inspect") result["operationId"] = "mock-review";
            if (op == "inspectSet") result["operationId"] = "mock-set";
            if (op == "launch")
            {
                if (message.RootElement.GetProperty("request").Text("id") != "mock-set") return;
                result["launched"] = 1;
                result["waiting"] = true;
            }
            if (op == "productPreview")
            {
                var id = message.RootElement.GetProperty("request").Text("id");
                string? path = cached && id == "1234" ? "1234.png" : null;
                Console.WriteLine(new JsonObject { ["seq"] = seq, ["result"] = path }.ToJsonString());
                continue;
            }
            if (op == "fetchProductPreview")
            {
                var id = message.RootElement.GetProperty("request").Text("id");
                result["pending"] = true;
                // A notification can even arrive before the start reply.
                Console.WriteLine("""{"previewReady":"9999","ok":false}""");
                if (id == "1234")
                {
                    cached = true;
                    Console.WriteLine("""{"previewReady":"1234","ok":true}""");
                }
                else Console.WriteLine("""{"previewReady":"5678","ok":false}""");
            }
            if (op == "hello")
            {
                result["protocol"] = mode == "wrongVersion" ? 0 : 1;
                result["trial"] = false;
            }
            if (op == "extractWait")
            {
                Console.WriteLine("""{"progress":{"job":"extract","current":1,"total":2,"state":"running"}}""");
                Console.WriteLine("""{"progress":{"job":"extract","current":1,"total":2,"state":"running","extractId":"0123456789abcdef0123456789abcdef"}}""");
                using var cancel = JsonDocument.Parse(Console.ReadLine()!);
                result["stoppedExtract"] = cancel.RootElement.Text("op") == "cancel" &&
                    cancel.RootElement.Text("extractId") == "0123456789abcdef0123456789abcdef";
                Console.WriteLine("""{"progress":{"job":"extract","current":0,"total":0,"state":"cancelled","extractId":"0123456789abcdef0123456789abcdef"}}""");
            }
            if (op == "wait")
            {
                Console.WriteLine("""{"historyChanged":true}""");
                Console.WriteLine("""{"unityIndexChanged":true}""");
                Console.WriteLine("""{"inspectionIndexChanged":true}""");
                Console.WriteLine("""{"progress":{"background":true,"job":"unity-index","current":1,"total":3,"state":"running"}}""");
                Console.WriteLine("""{"progress":{"background":true,"job":"unity-index","current":3,"total":3,"state":"done"}}""");
                Console.WriteLine("""{"progress":{"background":true,"job":"inspection-prefetch","current":1,"total":2,"state":"running"}}""");
                Console.WriteLine("""{"progress":{"background":true,"job":"unity-index","current":3,"total":3,"state":"done"}}""");
                Console.WriteLine("""{"progress":{"background":true,"job":"inspection-prefetch","current":1,"total":2,"state":"cancelled"}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"receiving","received":40,"total":100}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"receiving","received":60,"total":null}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"receiving","total":120}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"receiving","received":18446744073709551615,"total":-1}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"receiving","received":0}}""");
                Console.WriteLine("""{"downloadProgress":{"phase":"moving"}}""");
                Console.WriteLine("""{"progress":{"job":"mock","current":1,"total":2,"state":"running"}}""");
                using var cancel = JsonDocument.Parse(Console.ReadLine()!);
                result["cancelled"] = cancel.RootElement.GetProperty("op").GetString() == "cancel";
            }
            if (op == "syncStart") syncing = true;
            if (op == "syncStop") syncing = false;
            result["stopped"] = op == "shutdown" && !syncing;
            if (op == "shutdown" && syncing) result["reason"] = "同期を終了してください。";
            result["ok"] = true;
            Console.WriteLine(new JsonObject { ["seq"] = seq, ["result"] = result }.ToJsonString());
        }
    }

    private static async Task Reject(Task<JsonElement> request, string expected)
    {
        try { await request; }
        catch (InvalidOperationException ex) when (ex.Message.Contains(expected)) { return; }
        throw new InvalidOperationException($"期待したエラーがありません。{expected}");
    }

    private static async Task CheckInterruptedLaunch(DesktopHost host)
    {
        var review = host.BeginReview();
        var inspected = await review.Send(new JsonObject { ["op"] = "inspect" });
        string operation = inspected.Text("operationId");
        if (operation != "mock-review") throw new InvalidOperationException("検査結果が届いていません。");
        Task<JsonElement> Launch(int[] indices) => review.Send(new JsonObject
        {
            ["op"] = "launch", ["id"] = operation, ["indices"] = ProjectTransfer.Values(indices), ["confirmed"] = true
        });

        try
        {
            await ProjectTransfer.Deliver(1, Launch, _ => throw new InvalidDataException("再試行"),
                _ => throw new InvalidDataException("Import 待機"));
            throw new InvalidOperationException("返信前に切断した受け渡しを未確認として扱っていません。");
        }
        catch (ProjectTransfer.DeliveryStopped ex) when (ex is { Sent: 0, Unconfirmed: true }) { }

        // A normal request may reconnect. It cannot revive the old review.
        if (!(await host.Send("""{"op":"load"}""")).Flag("ok"))
            throw new InvalidOperationException("受け渡しの中断後に再接続できません。");
        try { await Launch([0]); }
        catch (DesktopHost.NotSentException) { return; }
        throw new InvalidOperationException("再接続後に以前の検査結果で送信できてしまいました。");
    }

    private static async Task CheckInterruptedWait(DesktopHost host)
    {
        var review = host.BeginReview();
        var inspection = await review.Send(new JsonObject { ["op"] = "inspectSet" });
        var operation = inspection.Text("operationId");
        try
        {
            await ProjectTransfer.Deliver(2,
                left => review.Send(new JsonObject { ["op"] = "launch", ["id"] = operation,
                    ["indices"] = ProjectTransfer.Values(left), ["confirmed"] = true }),
                _ => throw new InvalidDataException("処理中の再試行"),
                async next =>
                {
                    await review.Send(new JsonObject { ["op"] = "importStatus", ["id"] = operation, ["nextIndex"] = next });
                    throw new InvalidDataException("切断後に完了通知を受け取りました。");
                }, index => index == 0 ? "A.unitypackage" : "B.unitypackage");
            throw new InvalidDataException("応答待ち中の切断を成功として扱っています。");
        }
        catch (ProjectTransfer.DeliveryStopped ex) when (ex is { Sent: 1, Unconfirmed: false } &&
            ex.Message.Contains("B.unitypackage") && ex.Message.Contains("渡していません")) { }
        // Session-bound cleanup and polling must not start a fresh child.
        foreach (var op in new[] { "cancelReview", "importStatus", "launch" })
        {
            try { await review.Send(new JsonObject { ["op"] = op, ["id"] = operation }); }
            catch (DesktopHost.NotSentException) { continue; }
            throw new InvalidDataException("切断後の操作が拒否されませんでした。");
        }
        if (!(await host.Send("""{"op":"load"}""")).Flag("ok"))
            throw new InvalidOperationException("応答待ちの中断後に一覧を読み直せません。");
    }

    public static async Task Check()
    {
        var environment = new Dictionary<string, string?>(StringComparer.OrdinalIgnoreCase);
        DesktopHost.FillCommonProfile(environment);
        if (environment.Count != 0) throw new InvalidOperationException("共有先を推測で追加しています。");
        environment["ProgramData"] = "relative";
        DesktopHost.FillCommonProfile(environment);
        if (environment.ContainsKey("ALLUSERSPROFILE")) throw new InvalidOperationException("共有先が相対パスです。");
        environment["PROGRAMDATA"] = Root;
        DesktopHost.FillCommonProfile(environment);
        if (environment["ALLUSERSPROFILE"] != Root) throw new InvalidOperationException("Unity 起動用の共有先がありません。");
        environment["ALLUSERSPROFILE"] = "original";
        DesktopHost.FillCommonProfile(environment);
        if (environment["ALLUSERSPROFILE"] != "original") throw new InvalidOperationException("既存の共有先を変更しています。");
        string blocked = DesktopHost.StartProblem(4551);
        if (!blocked.Contains("アプリケーション制御") || !blocked.Contains("LibManor.Host.exe") ||
            !blocked.Contains("4551") || DesktopHost.StartProblem(5).Contains("アプリケーション制御"))
            throw new InvalidOperationException("ホスト起動時の実行制限とその他の失敗を区別できません。");
        if (!new DirectoryInfo(Root).Name.StartsWith("LibManor-Pipe-") || File.Exists(DesktopHost.Executable))
            throw new InvalidOperationException("試験専用の空のフォルダーが必要です。");
        using var host = new DesktopHost();
        await Reject(host.HelloAsync(), "ホストがありません");
        File.Copy(Path.Combine(Root, "WorkspaceTests.exe"), DesktopHost.Executable);
        Environment.SetEnvironmentVariable(Mode, "wrongVersion");
        await Reject(host.HelloAsync(), "一致しません");
        Environment.SetEnvironmentVariable(Mode, "silent");
        await Reject(host.HelloAsync(), "応答が途絶えました");
        Environment.SetEnvironmentVariable(Mode, "normal");
        await Reject(host.Send("""{"op":"wrongId"}"""), "連携が終了");
        await Reject(host.Send("""{"op":"edit"}"""), "連携が終了");
        if (!(await host.Send("""{"op":"load"}""")).Flag("ok")) throw new InvalidOperationException("再接続");
        await CheckInterruptedLaunch(host);
        await CheckInterruptedWait(host);
        var progress = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        int historyChanges = 0, indexChanges = 0;
        DownloadBytes bytes = default;
        List<DownloadBytes> observations = [];
        host.DownloadProgress += (phase, received, total) =>
            observations.Add(bytes = bytes.Apply(phase, received, total));
        host.HistoryChanged += () => historyChanges++;
        host.UnityIndexChanged += () => indexChanges++;
        int inspectionChanges = 0;
        List<DesktopHost.IndexStep?> idle = [];
        host.InspectionIndexChanged += () => inspectionChanges++;
        host.IndexProgressChanged += () => idle.Add(host.IndexProgress);
        host.Progress += (job, current, total, state) =>
            progress.TrySetResult(job == "mock" && current == 1 && total == 2 && state == "running");
        var pending = host.Send("""{"op":"wait"}""");
        if (!await progress.Task.WaitAsync(TimeSpan.FromSeconds(5))) throw new InvalidOperationException("進捗");
        if (historyChanges != 1) throw new InvalidOperationException("履歴の更新が届いていません");
        if (indexChanges != 1) throw new InvalidOperationException("Unity の索引変更が届いていません");
        if (inspectionChanges != 1 || !idle.SequenceEqual(new DesktopHost.IndexStep?[] {
            new("unity-index", 1, 3), null, new("inspection-prefetch", 1, 2), null }))
            throw new InvalidOperationException("照合と先読みの進捗が手動操作と分離されていません。");
        if (!observations.SequenceEqual(new DownloadBytes[] {
            new(40, 100), new(60, 100), new(60, 120), new(60, 120), new(0, 120), default }))
            throw new InvalidOperationException("受信量と総量の省略、明示したゼロ、整理開始を区別できません。");
        using var queued = new CancellationTokenSource();
        var obsolete = host.PreviewAsync("2345", () => throw new InvalidOperationException(), queued.Token);
        queued.Cancel();
        try { await obsolete.WaitAsync(TimeSpan.FromSeconds(1)); throw new InvalidOperationException("待機中の選択変更"); }
        catch (OperationCanceledException) { }
        host.Cancel();
        if (!(await pending).Flag("cancelled")) throw new InvalidOperationException("中止");
        var active = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        bool legacy = false;
        host.ClassificationChanged += () =>
        {
            if (host.Classification is { Id: "", Running: true, CanStop: false }) legacy = true;
            if (host.Classification is { CanStop: true, Current: 1, Total: 2 } run) active.TrySetResult(run.Id);
        };
        var classify = host.Send("""{"op":"extractWait"}""");
        var extractId = await active.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (!legacy || new DesktopHost.Extraction(extractId, 2, 2, "running").CanStop ||
            host.StopClassification("00000000000000000000000000000000") ||
            !host.StopClassification(extractId) || host.StopClassification(extractId) ||
            !(await classify).Flag("stoppedExtract") || host.Classification is not { State: "cancelled", CanStop: false } ||
            host.StopClassification(extractId)) throw new InvalidOperationException("実行中の分類だけを一度中止する");
        int downloads = 0;
        Task<string?> Preview(string id, CancellationToken token = default) =>
            host.PreviewAsync(id, () => ++downloads, token);
        using var selection = new CancellationTokenSource();
        var brieflySelected = Preview("3456", selection.Token);
        await Task.Delay(100);
        selection.Cancel();
        try { await brieflySelected; throw new InvalidOperationException("選択移動中のダウンロード"); }
        catch (OperationCanceledException) { }
        var elapsed = Stopwatch.StartNew();
        if (await Preview("1234") != "1234.png" || downloads != 1 || elapsed.ElapsedMilliseconds < 570)
            throw new InvalidOperationException("選択が止まった後の取得と再照合");
        if (await Preview("1234") != "1234.png" || downloads != 1)
            throw new InvalidOperationException("保存済みのプレビューを再取得しています。");
        if (await Preview("5678") != null || downloads != 2)
            throw new InvalidOperationException("別の商品の画像を使っています。");
        await host.Send("""{"op":"syncStart"}""");
        if (await host.StopAsync() != "同期を終了してください。") throw new InvalidOperationException("停止拒否が画面に届きません");
        await host.Send("""{"op":"syncStop"}""");
        if (await host.StopAsync() != null) throw new InvalidOperationException("停止を確認できません");
        string[] calls = File.ReadAllLines(Path.Combine(Root, "calls.txt"));
        if (!calls.SequenceEqual(new[] { "hello", "hello", "hello", "wrongId", "hello", "edit", "hello", "load",
            "inspect", "launch", "hello", "load", "inspectSet", "launch", "importStatus", "hello", "load", "wait",
            "extractWait", "productPreview", "productPreview", "fetchProductPreview", "productPreview", "productPreview",
            "productPreview", "fetchProductPreview",
            "syncStart", "shutdown", "syncStop", "shutdown" }))
            throw new InvalidOperationException("変更が再送されたか、接続確認または終了の順序が異なります。");
    }
}
