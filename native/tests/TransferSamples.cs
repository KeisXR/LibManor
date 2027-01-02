#if LIBMANOR_TRIAL_SMOKE
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

internal sealed partial class DesktopHost
{
    internal void ReplayAgentDownload(string phase, long? received = null, long? total = null)
    {
        lock (sync)
        {
            if (disposed || listening) return;
            var packet = new JsonObject { ["id"] = ulong.MaxValue, ["phase"] = phase, ["received"] = received, ["total"] = total };
            using var json = JsonDocument.Parse(packet.ToJsonString());
            ReceiveAgentDownload(json.RootElement);
        }
    }
}

public sealed partial class MainPage
{
    // Only the disposable projects made by avatar-hero.mjs can exercise
    // this path. Simulate the acknowledgement, then use the real manual scan.
    private void ProjectTransferSample(MenuFlyout menu, UnityProject project, Func<bool> hold)
    {
        if (project.Name is not ("あさなぎの試着室" or "こもれびの衣装部屋" or
            "別館 あさなぎの試着室" or "別館 こもれびの衣装部屋")) return;
        string expected = Path.GetFullPath(Path.Combine(DesktopHost.TrialDirectory, "..", "Projects", project.Name));
        if (!string.Equals(project.ProjectFolder, expected, StringComparison.OrdinalIgnoreCase)) return;
        ActionItem(menu, "送信後の照合見本（送信なし）", () =>
        {
            if (busy || !hold()) return;
            var command = new JsonObject { ["op"] = "inspect", ["id"] = "999220011" };
            using var package = JsonDocument.Parse("""{"name":"Cape_Blue.unitypackage"}""");
            ShowDeliveryResult(command, project.Id, project.Name + "（操作見本・送信なし）", [0],
                [new TransferItem(package.RootElement, "波間のケープ")], 1, null);
        });
        // avatar-hero.mjs --set-picker has both Cape packages in this ZIP.
        // Build a display receipt only. No inspection, launch or Unity IPC.
        var source = workspace.State.Sets.FirstOrDefault(s => s.Name == "星降る夜の撮影" && !s.ReadOnly &&
            s.RootIds.Contains("999220011") && s.FilesFor(null, "999220011").Contains("Cape_Colors.zip"));
        if (source == null) return;
        ActionItem(menu, "セットの途中中断見本（送信なし）", () =>
        {
            if (busy || !hold() || !workspace.State.Sets.Contains(source)) return;
            var command = JsonNode.Parse("""
                {"op":"inspectSet","files":[{"boothId":"999220011","entries":["Blue","Coral"]}]}
                """)!.AsObject();
            command["setId"] = source.Id;
            using var packages = JsonDocument.Parse("""
                [{"name":"Cape_Blue.unitypackage"},{"name":"Cape_Coral.unitypackage"}]
                """);
            ShowDeliveryResult(command, project.Id, project.Name + "（中断見本・送信なし）", [0, 1],
                [new TransferItem(packages.RootElement[0], "波間のケープ"),
                 new TransferItem(packages.RootElement[1], "波間のケープ")], 1, null);
        });
    }

    // avatar-hero.mjs --explorer --download-history --interrupted-download
    // Only the isolated, offline fixture has this pair of journal entries.
    private DownloadEntry? InterruptedCape()
    {
        if (client.Host is not { Listening: false } || downloadHistoryError ||
            !string.Equals(DownloadHistoryPath, Path.Combine(DesktopHost.TrialDirectory, "uno-live.downloads.json"),
                StringComparison.OrdinalIgnoreCase) ||
            downloads.Count != 2 || !downloads.All(d => d.Previous && d.Id == "999220011") ||
            !downloads.Any(d => d.Target.DownloadId == "650221" && d.Outcome == DownloadOutcome.Done))
            return null;
        return downloads.FirstOrDefault(d => d.Target.DownloadId == "650222" && d.Outcome == DownloadOutcome.Interrupted);
    }

    private async Task ReplayCapeProgress(DownloadEntry interrupted, bool concurrent = false)
    {
        if (InterruptedCape() != interrupted) return;
        var owner = client;
        var files = (await Request("files", interrupted.Id)).EnumerateArray().ToArray();
        if (owner != client || InterruptedCape() != interrupted ||
            interrupted.Target.Resolve(files, out var file) != DownloadMatch.Available ||
            file.Text("file") != "Cape_Lite.zip" || file.Text("variation") != "軽量版")
            throw new InvalidOperationException("見本の軽量版が未取得であることを確認できません。");

        var sample = new DownloadEntry(interrupted.Target, interrupted.Title, DownloadOutcome.Receiving);
        sample.Bind(file);
        int index = downloads.IndexOf(interrupted);
        downloads.RemoveAt(index);
        downloads.Insert(0, sample);
        bool Current() => owner == client && !ExtensionEnabled && downloads.FirstOrDefault() == sample;
        try
        {
            if (concurrent)
            {
                var item = workspace.State.Items.Single(a => a.Id == sample.Id);
                ShowPanelProduct(item, Panel.Files);
                owner.Host?.ReplayAgentDownload("queued");
            }
            refreshDownloads?.Invoke();
            ReportDownloadProgress("queued", 0, 0);
            await Task.Delay(8000);
            if (!Current()) return;
            ReportDownloadProgress("receiving", 4096, 0);
            if (concurrent) owner.Host?.ReplayAgentDownload("receiving", 32768, 65536);
            await Task.Delay(8000);
            const long total = 256 * 1024;
            for (int step = 1; step <= 72; step++)
            {
                if (!Current()) return;
                if (concurrent && step == 24) owner.Host?.ReplayAgentDownload("moving");
                if (concurrent && step == 50) owner.Host?.ReplayAgentDownload("end");
                // The extension may omit one or both counts on later updates.
                ReportDownloadProgress("receiving", step % 4 == 3 ? null : 4096 + (total - 4096) * step / 72,
                    step == 1 ? total : null);
                await Task.Delay(500);
            }
            if (!Current()) return;
            // Mark only the in-memory sample as moving before reporting. This
            // keeps SetDownloadProgress from journaling a fictional transfer.
            sample.Outcome = DownloadOutcome.Moving;
            ReportDownloadProgress("moving", 0, 0);
            await Task.Delay(8000);
        }
        finally
        {
            if (concurrent) owner.Host?.ReplayAgentDownload("end");
            if (owner == client && downloads.Remove(sample))
            {
                // If "clear completed" saved the temporary row while the sample
                // ran, preserve that deletion and put back the interrupted row.
                downloads.Insert(Math.Min(index, downloads.Count), interrupted);
                if (downloads.Count == 1) SaveDownloads();
                UpdateDownloadCount();
                redrawDownloads?.Invoke();
            }
        }
    }

    private TaskCompletionSource? holdDownloadReview;

    // Exercise the production distribution list across a 40-row boundary.
    // No path, stamp or click handler in this sample can start an import.
    private async Task FileKeySample()
    {
        var files = Enumerable.Range(1, 42).Select(i => JsonSerializer.SerializeToElement(new
        {
            file = $"Cape_{i:00}.zip", variation = i == 40 ? "特別" : "通常",
            canUnityOpen = i is 40 or 42, path = i is 40 or 42 ? "sample" : "", stamp = i is 40 or 42 ? "sample" : ""
        })).ToArray();
        var panel = new StackPanel { Spacing = 6 };
        var label = InspectorNote("検索欄から ↓ で 40 件目、もう一度 ↓ で 42 件目へ移動します。");
        panel.Children.Add(label);
        var state = new FileReviewFilter(null);
        AddFileActionList(panel, files, [], file =>
        {
            var name = file.Text("file");
            var title = Paragraph(name + "　" + file.Text("variation"));
            if (!file.Flag("canUnityOpen")) return title;
            var button = new Button { Content = "Unityで開く" };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(button, name + "　Unityで開く");
            button.GotFocus += (_, _) => label.Text = "フォーカス　" + name;
            state.UnityButtons.Add(button);
            return InspectorLine(title, button);
        }, name => Paragraph(name), state);
        var dialog = new ContentDialog { Title = "配布ファイル一覧のキー移動見本（送信なし）",
            XamlRoot = XamlRoot, Content = panel, CloseButtonText = "閉じる" };
        await dialog.ShowAsync();
    }

    // Only the discovery response is simulated. The picker still filters,
    // rechecks the target and returns its result, which we never dispatch.
    private async Task RunningTargetSample()
    {
        using var data = JsonDocument.Parse("""
            [
              {"window":"101","pid":5001,"project":"衣装テスト","scene":"海辺","version":"2022.3.22f1"},
              {"window":"102","pid":5002,"project":"衣装テスト","scene":"夜空","version":"2022.3.22f1"},
              {"window":"103","pid":5003,"project":"アバター試着室","scene":"試着","version":"2022.3.6f1"},
              {"window":"104","pid":5004,"project":"撮影用","scene":"夜空","version":"2022.3.22f1"}
            ]
            """);
        var answer = await PickRunningUnity(new UnityLaunchChoice(), () => Task.FromResult(data.RootElement),
            "起動中の Unity の見本（送信なし）", [], false, null, null, 1, allowDirect: false);
        if (answer is { Accepted: true, Target: { } target })
            LiveMessage($"選択した見本　PID {target["pid"]}（送信なし）", InfoBarSeverity.Success);
    }

    // Exercise the real queue and notices without opening Unity, sending a
    // package, or scanning a real project. Use non-contiguous review indices.
    private void TransferSamples(MenuFlyout menu)
    {
        ActionItem(menu, "起動中の Unity の検索見本（送信なし）", () =>
            LiveWork("宛先の検索見本", RunningTargetSample, compact: true));
        ActionItem(menu, "配布ファイルの選択見本（送信なし）", () =>
            LiveWork("配布ファイルの選択見本", PreviewPackageChoices, compact: true));
        ActionItem(menu, "配布ファイル一覧のキー移動見本（送信なし）", () =>
            LiveWork("配布ファイル一覧のキー移動見本", FileKeySample, compact: true));
        ActionItem(menu, "配布ファイル 40 件目からの移動見本（送信なし）", () =>
            LiveWork("配布ファイルの移動見本", async () =>
            {
                var files = Enumerable.Range(1, 42).Select(i => JsonSerializer.SerializeToElement(new {
                    file = $"Cape_{i:00}.zip", variation = $"ケープ {i:00}",
                    packageEntries = i == 1 ? new[] { "Blue.unitypackage", "Coral.unitypackage" } : Array.Empty<string>()
                })).ToArray();
                await PickUnityFile("配布ファイル 42 件（送信なし）", UnitySourceChoice.From(files, files),
                    false, null, new UnityFileFilter { Previous = 39 });
            }, compact: true));
        ActionItem(menu, "セットの起動先を選び直す見本（送信なし）", () =>
            LiveWork("セットの操作見本", () => SetSelectionSample(new SetLaunchSample()), compact: true));
        ActionItem(menu, "単品の起動失敗から選び直す見本（送信なし）", () =>
            LiveWork("起動候補の操作見本", FileLaunchFailureSample, compact: true));
        if (InterruptedCape() is { } interrupted)
        {
            ActionItem(menu, "保存確認中に履歴を閉じる見本（取得なし）", () =>
            {
                if (busy || InterruptedCape() != interrupted || downloadsFlyout != null || downloadCommand == null) return;
                downloads.Single(d => d.Target.DownloadId == "650221").Outcome = DownloadOutcome.Connection;
                UpdateDownloadCount();
                holdDownloadReview = new(TaskCreationOptions.RunContinuationsAsynchronously);
                ShowDownloads();
                ScheduleDownloadCheck();
            });
            ActionItem(menu, "配布ファイル差し替えの見本（取得なし）", () =>
            {
                if (busy || InterruptedCape() != interrupted) return;
                interrupted.Outcome = DownloadOutcome.Gone;
                UpdateDownloadCount();
                LiveWork("配布情報を確認", () => ReviewReplacedDownload(interrupted));
            });
            ActionItem(menu, "ダウンロード進捗の見本（取得なし）", () =>
                LiveWork("ダウンロード進捗の見本（取得なし）", () => ReplayCapeProgress(interrupted)));
            ActionItem(menu, "同時ダウンロードの見本（取得なし）", () =>
                LiveWork("同時ダウンロードの見本（取得なし）", () => ReplayCapeProgress(interrupted, true)));
            ActionItem(menu, "保存完了が遅れた見本（取得なし）", () =>
            {
                if (busy || InterruptedCape() != interrupted) return;
                // Only the known, already saved edition should recover. The
                // Lite edition must remain interrupted, without a second request.
                var placed = downloads.Single(d => d.Target.DownloadId == "650221");
                placed.Outcome = DownloadOutcome.Connection;
                UpdateDownloadCount();
                ScheduleDownloadCheck();
            });
        }
        if (downloads.FirstOrDefault(d => d.Id == "999220011" && d.Succeeded == true) is { } saved)
            ActionItem(menu, "保存完了と通知の見本（取得なし）", () => LiveWork("保存済みの見本を確認", async () =>
            {
                await DownloadCompletedNotice(saved);
                LiveMessage("後から届いた通知の見本です。");
                LiveMessage("接続エラーの見本（通信なし）", InfoBarSeverity.Error);
                LiveMessage("保存エラーの見本（書き込みなし）", InfoBarSeverity.Error);
            }));
        ActionItem(menu, "連続送信の操作見本", () => DeliverySample("manual"));
        ActionItem(menu, "送信した版の照合見本（送信なし）", () => LiveWork("導入状況を照合", async () =>
        {
            string coral = new('c', 64);
            var receipt = ProjectTransfer.DeliveryReceipt.From("見本・衣装部屋（実際の送信なし）",
                ["Cape/Coral.unitypackage"], 1, false).WithScanTarget("sample", ["cape"], [coral]);
            var result = JsonNode.Parse("""
                {"scannedAt":1234567890,"stale":false,"complete":true,"products":[
                  {"boothId":"cape","title":"波間のケープ","verdict":"installed","packages":[
                    {"name":"Blue.unitypackage","verdict":"installed","uniqueMatched":12,"uniqueTotal":12},
                    {"name":"Coral.unitypackage","verdict":"missing","uniqueMatched":0,"uniqueTotal":12}]}]}
                """)!.AsObject();
            result["deliveryChecks"] = new JsonObject { [coral] = "missing" };
            await CheckImported(() => Task.FromResult(JsonElement.Parse(result.ToJsonString())), receipt, ["cape"]);
        }));
        ActionItem(menu, "同梱版を検査前に選ぶ見本（送信なし）", () => LiveWork("同梱版の操作見本", BundledSelectionSample, compact: true));
        ActionItem(menu, "不足商品を検査前に確認する見本（送信なし）", () => LiveWork("必要なものの操作見本", DependencyReviewSample, compact: true));
        ActionItem(menu, "セットの必須商品を確認（送信なし）", () => LiveWork("検査の操作見本", async () =>
        {
            var review = JsonElement.Parse("""
                {"destinationLabel":"衣装部屋（操作見本・送信なし）","operationId":"sample","packages":[
                    {"name":"Blue.unitypackage","size":1000,"level":"info","action":"proceed","coverage":"complete","avScan":"disabled","findings":[]},
                    {"name":"Coral.unitypackage","size":1100,"level":"notice","action":"review","coverage":"complete","avScan":"disabled","findings":[]}],
                 "dependencies":{"checked":true,"installed":false,"missing":[
                    {"kind":"product","name":"波間のケープ","boothId":"999220011"}],"bundled":[]}}
                """);
            UnitySelection.Package Sample(string name) =>
                new("999220011", "波間のケープ", "cape", "Cape.zip", "Cape.zip", name + ".unitypackage", true);
            await ChooseInspectedPackages(review, 2, "選択中の必須商品（操作見本・送信なし）", "", [],
                fileReview: null, canBack: false, setPackages: [Sample("Blue"), Sample("Coral")]);
        }, compact: true));
        ActionItem(menu, "素材の関連付け結果の見本（送信なし）", () => LiveWork("素材の操作見本", () =>
        {
            var report = JsonElement.Parse("""{"name":"Palette.unitypackage"}""");
            var command = JsonNode.Parse("""
                {"op":"inspect","useAssociation":true,"entries":["Blue/Trim.png","Red/Trim.png"]}
                """)!.AsObject();
            ShowDeliveryResult(command, "", "OS の関連付け（操作見本・送信なし）", [0],
                [new TransferItem(report, null)], 1, null, importPath: "Assets/VRCLibMan/布見本/Palette/",
                distribution: "星明かりの布見本 ／ 配色 ／ Palette.zip");
            return Task.CompletedTask;
        }, compact: true));
        ActionItem(menu, "未登録の宛先への送信見本（送信なし）", () => LiveWork("送信の操作見本", () =>
        {
            var report = JsonElement.Parse("""{"name":"TwinNight.unitypackage"}""");
            var edition = new FileEdition("星めぐりのマント", "Orbit_Twin.zip", "双星・夜版", "", false);
            ShowDeliveryResult(new JsonObject { ["op"] = "inspect" }, "", "見本・未登録の Unity（送信なし）",
                [0], [new TransferItem(report, null)], 1, null, distribution: edition.DisplayLabel);
            return Task.CompletedTask;
        }, compact: true));
        ActionItem(menu, "Import 応答待ちの見本（送信なし）", () => DeliverySample("pending"));
        ActionItem(menu, "単品の応答切断見本（送信なし）", () => DeliverySample("lost"));
        ActionItem(menu, "連続送信の途中切断見本（送信なし）", () => DeliverySample("partial"));
        void DeliverySample(string mode) => LiveWork("連続送信の操作見本", async () =>
        {
            const string destination = "見本・衣装部屋（実際の送信なし）";
            var command = JsonNode.Parse("""
                {"op":"inspectSet","files":[{"boothId":"cape","entries":["Blue","Coral"]},{"boothId":"hat","entries":["Hat"]}]}
                """)!.AsObject();
            using var packages = JsonDocument.Parse("""
                [{"name":"Coral.unitypackage","size":3472000},{"name":"Hat.unitypackage","size":780000}]
                """);
            TransferItem[] items = [new(packages.RootElement[0], "波間のケープ"), new(packages.RootElement[1], "夏帽子")];
            static Task<JsonElement> Reply(string json)
            {
                using var response = JsonDocument.Parse(json);
                return Task.FromResult(response.RootElement.Clone());
            }
            if (mode == "lost") items = [items[0]];
            if (mode == "partial")
            {
                // Coral was acknowledged, Hat lost its reply and Scarf was
                // never attempted. The real selection skips the first entry.
                command["files"]!.AsArray().Add(JsonNode.Parse("""{"boothId":"scarf","entries":["Scarf"]}"""));
                items = [.. items, new TransferItem(JsonElement.Parse("""{"name":"Scarf.unitypackage","size":85000}"""), "マフラー")];
            }
            int sent;
            ProjectTransfer.DeliveryStopped? stopped = null;
            try
            {
                sent = await ProjectTransfer.Deliver(items.Length,
                    left => mode == "lost" || mode == "partial" && left[0] == 1
                        ? throw new InvalidOperationException("見本の接続が切れました。") :
                        Reply(left.Length > 1 ? """{"launched":1,"waiting":true}""" : """{"launched":1,"waiting":false}"""),
                    i => RetryBusy(destination, items, i, 0),
                    i => mode == "partial" ? Task.FromResult(true) :
                        WaitForImportDialog(destination, items, i, 0, () => Task.FromResult(mode)),
                    i => items[i].Label);
            }
            catch (ProjectTransfer.DeliveryStopped error)
            {
                stopped = error;
                sent = error.Sent;
            }
            // A cancelled queue also exercises a failed first scan. Retrying
            // must only read the products already acknowledged above.
            bool failOnce = sent == 1 || mode == "lost";
            Task<JsonElement> Scan()
            {
                if (failOnce)
                {
                    failOnce = false;
                    throw new InvalidOperationException("見本のプロジェクトを使用中です。");
                }
                return Reply("""
                    {"scannedAt":1234567890,"stale":false,"complete":true,"products":[
                      {"boothId":"cape","title":"波間のケープ","verdict":"installed","packages":[
                        {"name":"Coral.unitypackage","verdict":"installed","uniqueMatched":12,"uniqueTotal":12}]},
                      {"boothId":"hat","title":"夏帽子","verdict":"missing"}]}
                    """);
            }
            ShowDeliveryResult(command, "sample", destination, Enumerable.Range(1, items.Length).ToArray(), items, sent, stopped, Scan);
        }, compact: true);
        ActionItem(menu, "セット選択の操作見本", async () =>
        {
            if (busy) return;
            busy = true;
            try { await SetSelectionSample(); }
            catch (InvalidOperationException error) { LiveMessage(error.Message, InfoBarSeverity.Error); }
            finally { busy = false; }
        });
        ActionItem(menu, "ファイルの宛先の操作見本", () =>
            LiveWork("ファイルの宛先の操作見本", () => FileDestinationSample(false), compact: true));
        ActionItem(menu, "起動待ちから宛先を選び直す見本", () =>
            LiveWork("起動待ちの操作見本", () => FileDestinationSample(false, waiting: true), compact: true));
        ActionItem(menu, "起動後の検査から宛先に戻る見本（送信なし）", () =>
            LiveWork("起動後の操作見本", () => FileDestinationSample(false, reviewFiles: true, ready: true), compact: true));
        ActionItem(menu, "同名パッケージの検査見本", () =>
            LiveWork("同名パッケージの検査見本", () => FileDestinationSample(false, reviewFiles: true), compact: true));
        ActionItem(menu, "検査前にファイルを選び直す見本（送信なし）", () =>
            LiveWork("検査前の選び直し見本", () => FileDestinationSample(false, reviewFiles: true, precheck: true), compact: true));
        ActionItem(menu, "候補が 1 件の操作見本", () =>
            LiveWork("候補が 1 件の操作見本", () => FileDestinationSample(true), compact: true));
        ActionItem(menu, "検査を中止して戻る見本（送信なし）", () =>
            LiveWork("検査の操作見本", PreparationSample, compact: true));
    }

    private async Task DependencyReviewSample()
    {
        var command = JsonNode.Parse("""
            {"op":"inspect","id":"999220012","path":"Star.zip","entries":["Main.unitypackage"]}
            """)!.AsObject();
        var check = JsonElement.Parse("""
            {"projectName":"海辺の試着室（操作見本・送信なし）","dependencies":{"checked":true,"installed":true,
             "missing":[{"kind":"product","name":"波間のケープ","boothId":"999220011"}],"bundled":[]}}
            """);
        var original = UnityPrecheck.Create(command, null, null, 1);
        if (!NeedsDependencyReview(check, set: false)) return;
        var choice = await ChooseBundledPackages(original, [], check, "星明かりのワンピース", false);
        if (choice.Navigation == null)
            LiveMessage("選択を確認しました。操作見本のため検査・送信は行いません。");
    }

    // Exercise the real picker and index filtering with two identically named entries.
    private async Task BundledSelectionSample()
    {
        var command = JsonNode.Parse("""
            {"op":"inspectSet","setId":"demo","files":[
              {"boothId":"999220011","path":"Blue.zip","entries":["Main.unitypackage","Shader.unitypackage"]},
              {"boothId":"999220012","path":"Star.zip","entries":["Main.unitypackage"]}]}
            """)!.AsObject();
        var check = JsonElement.Parse("""
            {"projectName":"海辺の試着室（操作見本・送信なし）","dependencies":{"checked":true,"installed":false,
             "missing":[],"bundled":[{"index":1,"entry":"Shader.unitypackage","name":"海辺シェーダー"}]}}
            """);
        UnitySelection.Package Cape(string name) =>
            new("999220011", "波間のケープ", "blue", "Blue.zip", "Blue.zip", name, true);
        var original = UnityPrecheck.Create(command, [Cape("Main.unitypackage"), Cape("Shader.unitypackage"),
            new("999220012", "星明かりのワンピース", "star", "Star.zip", "Star.zip", "Main.unitypackage", true)], null, 3);
        var owners = ProjectTransfer.BundledOwners(command, check, 3);
        while (true)
        {
            var choice = await ChooseBundledPackages(original, owners, check, "海辺のおでかけ", true);
            if (choice.Navigation != null) return;
            var filtered = original.Keep(choice.Selected);
            var reports = new JsonArray();
            var included = new Dictionary<int, string>();
            foreach (var index in choice.Selected)
            {
                if (owners.TryGetValue(index, out var name)) included.Add(reports.Count, name);
                reports.Add(new JsonObject { ["name"] = original.Packages![index].Entry,
                    ["size"] = 1200, ["action"] = "proceed", ["level"] = "info", ["coverage"] = "complete",
                    ["avScan"] = "disabled", ["findings"] = new JsonArray() });
            }
            var review = new JsonObject { ["destinationLabel"] = check.Text("projectName"),
                ["operationId"] = "sample", ["packages"] = reports };
            var result = await ChooseInspectedPackages(JsonElement.Parse(review.ToJsonString()), reports.Count,
                "検査対象の見本（送信なし）", "", included, null, true, filtered.Packages, includedBundles: included);
            if (result.Navigation != ImportNavigation.Back) return;
        }
    }

    // Finish the simulated inspection at the exact moment the user asks to
    // cancel it. No host commands, archives or real destinations are involved.
    private async Task PreparationSample()
    {
        const string source = "波間のケープ　Cape.zip（操作見本・送信なし）";
        UnityChoice[] choices = [new("Cape/Blue.unitypackage", "209 B", "Blue.unitypackage"),
            new("Cape/Coral.unitypackage", "210 B", "Coral.unitypackage")];
        var filter = new UnityFileFilter();
        int[] chosen = [];
        while (true)
        {
            chosen = await PickUnityArchive("Unity に渡すパッケージ", source, choices, chosen, false, false, filter, "", checkEditor: false);
            if (chosen.Length == 0) return;
            var reply = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            bool discarded = false;
            var operation = new UnityPreparation(true, () => reply.TrySetResult(true),
                () => { discarded = true; return Task.CompletedTask; });
            var pending = WaitForPreparation(Host, reply.Task, operation, source, chosen.Length, true, false,
                "圧縮ファイルから取り出して検査しています");
            await Task.Delay(900);
            if (!pending.IsCompleted) unityPreparationProgress?.Invoke(1, 2);
            var result = await pending;
            if (!discarded || !result.Stopped || result.Value)
                throw new InvalidOperationException("検査結果を破棄できませんでした。");
            if (result.Back) continue;
            LiveMessage("検査の見本を中止しました。Unity には送信していません。");
            return;
        }
    }

    // The multi-package sample loses the second editor at confirmation.
    // The one-package sample keeps both, including after Back.
    private async Task FileDestinationSample(bool single, bool reviewFiles = false, bool waiting = false, bool precheck = false,
        bool ready = false)
    {
        var launch = new UnityLaunchChoice();
        if (waiting || ready) launch.Choose(new UnityProject { Id = "night", Name = "夜の衣装部屋", Version = "2022.3.22f1" });
        var state = launch.Files;
        int reads = 0;
        async Task<JsonElement> Discover(UnityProject? project)
        {
            await Task.Delay(250);
            if (ready && project != null)
                return JsonSerializer.SerializeToElement(new {
                    projectStatus = "ready",
                    instances = new[] { new { window = "202", pid = 2202, projectId = project.Id, version = project.Version } },
                    projects = new[] { new { id = project.Id, name = project.Name, version = project.Version, state = "ok", running = "open" } }
                });
            if (project != null)
                return JsonSerializer.SerializeToElement(new { projectStatus = "unknown", instances = Array.Empty<object>() });
            // Two editors, then one, none, and one again. An empty snapshot
            // must offer a refresh without silently sending on rediscovery.
            reads++;
            if (!waiting && !single && !reviewFiles && reads == 3)
                return JsonSerializer.SerializeToElement(new { instances = Array.Empty<object>() });
            using var data = JsonDocument.Parse(!waiting && (single || reviewFiles || reads == 1) ? """
                {"instances":[
                  {"window":"101","pid":1101,"project":"朝の衣装部屋","scene":"Blue","version":"2022.3.22f1","projectId":"morning"},
                  {"window":"202","pid":2202,"project":"夜の衣装部屋","scene":"Star","version":"2022.3.22f1","projectId":"night"}],
                 "projects":[
                  {"id":"morning","name":"朝の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open"},
                  {"id":"night","name":"夜の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open"}],
                 "linkedProjectIds":["night"]}
                """ : """
                {"instances":[{"window":"101","pid":1101,"project":"朝の衣装部屋","scene":"Blue","version":"2022.3.22f1","projectId":"morning"}],
                 "projects":[{"id":"morning","name":"朝の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open"}]}
                """);
            return data.RootElement.Clone();
        }
        const string source = "波間のケープ　Cape.zip（実際の送信なし）";
        UnityChoice[] choices = [new("Cape/Blue.unitypackage", "209 B", "Blue.unitypackage"),
            new("Cape/Coral.unitypackage", "210 B", "Coral.unitypackage"),
            new("Cape/Silver.unitypackage", "211 B", "Silver.unitypackage")];
        var filter = new UnityFileFilter();
        if (single) choices = [choices[0]];
        if (reviewFiles) choices = [new("Blue/Cape.unitypackage", "209 B", "Cape.unitypackage"),
            new("Coral/Cape.unitypackage", "210 B", "Cape.unitypackage"), choices[2]];
        int[] chosen = single ? [] : [0, 1];
        bool targetOnly = false;
        while (true)
        {
            if (!targetOnly)
                chosen = await PickUnityArchive("Unity に渡すパッケージ", source, choices, chosen, false, false, filter, "", checkEditor: false);
            targetOnly = false;
            if (chosen.Length == 0) return;
            var result = await UnityTarget(launch, Discover, source, chosen.Select(i => choices[i].Label).ToArray(),
                true, changed: null, id: null, count: chosen.Length);
            if (result.Back) continue;
            if (result.Accepted && (launch.Project?.Name ?? state.Selected?.Name) is { } selectedName)
            {
                if (reviewFiles)
                {
                    var entries = chosen.Select(i => choices[i].Label).ToArray();
                    var files = new UnityFileReview(true, result.HadChoice, entries);
                    var included = new Dictionary<int, string>();
                    if (precheck)
                    {
                        // Coral is bundled. Going back here keeps both original ZIP
                        // checks. Going on to the simulated review commits the subset.
                        var command = new JsonObject { ["op"] = "inspect", ["path"] = "Cape.zip",
                            ["entries"] = ProjectTransfer.Values(entries) };
                        var check = JsonSerializer.SerializeToElement(new {
                            projectName = selectedName,
                            dependencies = new { @checked = true, installed = true, missing = Array.Empty<object>(),
                                bundled = new[] { new { entry = choices[1].Label, name = "夏色のケープ" } } }
                        });
                        var original = UnityPrecheck.Create(command, null, files, entries.Length);
                        var owners = ProjectTransfer.BundledOwners(command, check, entries.Length);
                        var before = await ChooseBundledPackages(original, owners, check, source, true);
                        if (before.Navigation == ImportNavigation.ReselectFiles) continue;
                        if (before.Navigation == ImportNavigation.Back) { targetOnly = true; continue; }
                        if (before.Navigation != null) return;
                        files = original.Keep(before.Selected).FileReview!;
                        chosen = UnityPrecheck.RestoreArchiveChoices(chosen, entries, files.ArchivePaths!);
                        entries = files.ArchivePaths!;
                        for (int i = 0; i < before.Selected.Length; ++i)
                            if (owners.TryGetValue(before.Selected[i], out var name)) included.Add(i, name);
                    }
                    var report = JsonSerializer.SerializeToElement(new {
                        destinationLabel = selectedName, operationId = "sample",
                        packages = chosen.Select(i => new {
                            name = choices[i].Name, size = 209 + i, level = i == 1 ? "notice" : "info",
                            action = i == 1 ? "review" : "proceed", coverage = "complete", avScan = "disabled",
                            findings = Array.Empty<string>()
                        })
                    });
                    var choice = await ChooseInspectedPackages(report, chosen.Length,
                        string.Join("\n", entries.Prepend(source)), "", included, files, true, includedBundles: included);
                    ResetLaunchOnBack(launch, result.HadChoice, choice.Navigation);
                    if (choice.Navigation == ImportNavigation.ReselectFiles) continue;
                    if (choice.Navigation == ImportNavigation.Back) { targetOnly = result.HadChoice; continue; }
                    return;
                }
                LiveMessage($"操作見本で「{selectedName}」と {chosen.Length} 件を選びました。Unity には送信していません。");
                // Keep the test receipt available for the next observation.
                StopNoticeClock();
                Notice.ActionButton = LiveButton("確認しました", () => Notice.IsOpen = false);
            }
            return;
        }
    }

    // Exercise the source picker alone. The fake labels have no backing
    // files or destination. Discard the selection without starting an import.
    private async Task PreviewPackageChoices()
    {
        using var data = JsonDocument.Parse("""
            [
              {"file":"Orbit_01_Azure.zip","variation":"青空","verifiedBytes":16384,
               "packageEntries":["Orbit/Azure.unitypackage","Orbit/Azure_Belt.unitypackage","Orbit/Azure_Cape.unitypackage",
                                 "Orbit/Azure_Ribbon.unitypackage","Orbit/Azure_Trim.unitypackage"]},
              {"file":"Orbit_02_Rose.zip","variation":"薄紅","verifiedBytes":24576,
               "packageEntries":["Orbit/Rose.unitypackage"]}
            ]
            """);
        var files = data.RootElement.EnumerateArray().ToArray();
        var choices = UnitySourceChoice.From(files, files);
        var filter = new UnityFileFilter();
        int chosen = await PickUnityFile("選択画面の見本（送信なし）", choices, false, null, filter);
        if (chosen < 0 || filter.PreviewBatch == null) return;
        var packages = files[chosen].Rows("packageEntries")
            .Select(p => JsonSerializer.SerializeToElement(new { entry = p.GetString() })).ToArray();
        var indices = UnityArchiveSelection.ConfirmPreviewBatch(packages,
            choices[chosen].Preview(new LibrarySearch(filter.Query)).Query, filter.PreviewBatch);
        LiveMessage($"表示中の {indices.Length} 件を書庫と照合しました。Unity には送信していません。");
        StopNoticeClock();
        Notice.ActionButton = LiveButton("確認しました", () => Notice.IsOpen = false);
    }

    // First failure leaves the desktop idle. After the second failure only
    // an unrelated editor is running, and it must not be selected for us.
    private sealed class SetLaunchSample
    {
        private int attempts;
        internal JsonElement Options { get; init; } = JsonElement.Parse("""
            {"instances":[],"launchProjectIds":["night","east","west"],"projects":[
              {"id":"night","name":"夜の衣装部屋","path":"D:/見本/夜の衣装部屋","state":"ok","running":"closed","version":"2022.3.22f1","editorAvailable":true},
              {"id":"east","name":"双星のアトリエ","path":"D:/見本/東館/双星のアトリエ","state":"ok","running":"closed","version":"2022.3.22f1","editorAvailable":true},
              {"id":"west","name":"双星のアトリエ","path":"D:/見本/西館/双星のアトリエ","state":"ok","running":"closed","version":"2022.3.22f1","editorAvailable":true}
            ]}
            """);
        internal InvalidOperationException FailedLaunch()
        {
            attempts++;
            return new("見本のプロジェクトを開けませんでした。渡す先を選び直せます。");
        }
        internal Task<JsonElement> Discover(UnityProject? project) => Task.FromResult(JsonElement.Parse(
            project != null ? """
                {"projectStatus":"closed","instances":[],"projects":[
                  {"id":"night","name":"夜の衣装部屋","state":"ok","running":"closed","version":"2022.3.22f1"}]}
                """ : attempts < 2 ? """{"instances":[]}""" : """
                {"instances":[{"window":"101","pid":1101,"project":"朝の衣装部屋","scene":"Blue","version":"2022.3.22f1"}]}
                """));
    }

    private async Task FileLaunchFailureSample()
    {
        var launch = new UnityLaunchChoice();
        var panel = new StackPanel { Spacing = 8 };
        var dialog = Prompt("起動候補の見本（送信なし）", new ScrollViewer { Content = panel, MaxHeight = 360 }, "");
        dialog.DefaultButton = ContentDialogButton.None;
        dialog.Tag = new SetLaunchSample
        {
            Options = JsonElement.Parse("""
                {"instances":[],"launchProjectIds":["night","morning"],"linkedProjectIds":["night","morning"],"projects":[
                  {"id":"night","name":"夜の衣装部屋","path":"D:/見本/夜の衣装部屋","state":"ok","running":"closed","version":"2022.3.22f1","editorAvailable":true},
                  {"id":"morning","name":"朝の衣装部屋","path":"D:/見本/朝の衣装部屋","state":"ok","running":"closed","version":"2022.3.22f1","editorAvailable":true}
                ]}
                """)
        };
        var label = InspectorNote("選択なし");
        panel.Children.Add(label);
        void Choose(UnityProject project)
        {
            launch.Choose(project);
            label.Text = "選択中　" + project.Name;
        }
        void Clear()
        {
            launch.Reselect();
            label.Text = "選択なし";
        }
        var rows = await ImportProjectOptions("sample", null, dialog, choose: Choose, reselect: Clear);
        if (rows == null) throw new InvalidOperationException("見本の候補がありません。");
        panel.Children.Add(rows);
        await dialog.ShowAsync();
    }

    // Only the picker and review are real. No host, files, Unity or delivery
    // queue are involved, even when the review's primary button is pressed.
    private async Task SetSelectionSample(SetLaunchSample? launchSample = null)
    {
        using var plan = JsonDocument.Parse("""
            {"items":[
              {"boothId":"cape","title":"波間のケープ","status":"ready","reason":"未導入のためインポート候補として選択しました",
               "files":[{"name":"Cape.zip","pathKey":"見本\\cape.zip","path":"見本/Cape.zip",
                 "entries":[{"entry":"Blue/Main.unitypackage","name":"Main.unitypackage","selected":true}]}]},
              {"boothId":"hat","title":"星明かりの夏帽子","status":"ready","reason":"未導入のためインポート候補として選択しました",
               "files":[{"name":"SummerHat.zip","pathKey":"見本\\summerhat.zip","path":"見本/SummerHat.zip",
                 "entries":[{"entry":"Star/Main.unitypackage","name":"Main.unitypackage","selected":true}]}]},
              {"boothId":"boots","title":"水辺のブーツ","status":"installed","reason":"対象プロジェクトに導入済みです",
               "files":[{"name":"Boots.unitypackage","pathKey":"見本\\boots.unitypackage","path":"見本/Boots.unitypackage",
                 "entries":[{"entry":"","name":"Boots.unitypackage","selected":false}]}]},
              {"boothId":"earrings","title":"潮風のイヤリング","status":"missing","reason":"セットで指定されたファイルが見つかりません（未取得または削除された可能性があります）","files":[]},
              {"boothId":"eyes","title":"ガラスの瞳","status":"review","reason":"セットで指定されたファイルが見つからないため自動選択していません。別の候補ファイルを確認してください",
               "files":[{"name":"Eyes.zip","pathKey":"見本\\eyes.zip","path":"見本/Eyes.zip",
                 "entries":[{"entry":"Aqua/Main.unitypackage","name":"Aqua/Main.unitypackage","selected":false},
                            {"entry":"Coral/Main.unitypackage","name":"Coral/Main.unitypackage","selected":false}]},
                        {"name":"Eyes_Lite.zip","pathKey":"見本\\eyes_lite.zip","path":"見本/Eyes_Lite.zip",
                 "entries":[{"entry":"Aqua/Main.unitypackage","name":"Aqua/Main.unitypackage","selected":false},
                            {"entry":"Silver/Main.unitypackage","name":"Silver/Main.unitypackage","selected":false}]}]},
              {"boothId":"camera","title":"海辺のカメラ","status":"unknown","reason":"導入状況を確認できません。",
               "files":[{"name":"Camera.zip","pathKey":"見本\\camera.zip","path":"見本/Camera.zip",
                 "entries":[{"entry":"Camera.unitypackage","name":"Camera.unitypackage","selected":false}]}]},
              {"boothId":"pin","title":"珊瑚の髪留め","status":"installed","reason":"対象プロジェクトに導入済みです",
               "files":[{"name":"Pin.zip","pathKey":"見本\\pin.zip","path":"見本/Pin.zip",
                 "entries":[{"entry":"Pin.unitypackage","name":"Pin.unitypackage","selected":false}]}]}
            ]}
            """);
        var set = new AssetSet
        {
            Id = "sample", Name = "海辺のおでかけ（実際の送信なし）", AvatarIds = ["sample"],
            // The host aggregates the two placements into one product. A
            // missing recorded edition leaves other eligible files visible.
            FilesByProduct = new() { ["cape"] = ["Cape.zip"], ["earrings"] = ["Shell.zip"], ["eyes"] = ["Eyes.zip"] },
            Folders = [new("summer", "夏の差分", ["eyes"])
                { FilesByProduct = new() { ["eyes"] = ["Eyes_Old.zip"] } }],
            Ids = plan.RootElement.Rows("items").Select(item => item.Text("boothId")).ToArray()
        };
        // Refresh once to simulate the second editor closing. An unrelated
        // surviving window must never receive the previous selection.
        int reads = 0;
        Task<JsonElement> Editors(UnityProject? _)
        {
            using var data = JsonDocument.Parse(++reads == 2 ? """
                {"instances":[{"window":"101","pid":1101,"project":"朝の衣装部屋","scene":"Blue","version":"2022.3.22f1","projectId":"morning"}],
                 "projects":[{"id":"morning","name":"朝の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open","avatars":[{"id":"sample"}]}]}
                """ : """
                {"instances":[
                  {"window":"101","pid":1101,"project":"朝の衣装部屋","scene":"Blue","version":"2022.3.22f1","projectId":"morning"},
                  {"window":"202","pid":2202,"project":"夜の衣装部屋","scene":"Star","version":"2022.3.22f1","projectId":"night"}],
                 "projects":[
                  {"id":"morning","name":"朝の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open","avatars":[{"id":"sample"}]},
                  {"id":"night","name":"夜の衣装部屋","version":"2022.3.22f1","state":"ok","running":"open","avatars":[]}]}
                """);
            return Task.FromResult(data.RootElement.Clone());
        }
        async Task<JsonElement> Candidates(JsonObject? target)
        {
            bool night = target?["window"]?.GetValue<string>() == "202";
            var copy = JsonNode.Parse(plan.RootElement.GetRawText())!.AsObject();
            copy["projectName"] = night ? "夜の衣装部屋" : "朝の衣装部屋";
            if (night)
            {
                var cape = copy["items"]![0]!;
                cape["status"] = "installed";
                cape["reason"] = "対象プロジェクトに導入済みです";
                cape["files"]![0]!["entries"]![0]!["selected"] = false;
            }
            await Task.Delay(350);
            using var result = JsonDocument.Parse(copy.ToJsonString());
            return result.RootElement.Clone();
        }
        var session = new UnitySetSession(set.AvatarIds, launchSample == null ? Editors : launchSample.Discover, Candidates);
        var picker = UnitySetPicker(set, session, offerProjects: launchSample != null);
        picker.Tag = launchSample;
        while (await picker.ShowAsync() == ContentDialogResult.Primary)
        {
            if (session.Ready is not { } ready) return;
            var selection = ready.Selection;
            var project = ready.ProjectName + "（実際の送信なし）";
            var ordered = selection.Summarize(selection.Groups).Ordered;
            if (ordered.Length == 0) continue;
            var packages = new JsonArray();
            foreach (var package in ordered)
            {
                // The second recommendation sorts above the first in review.
                bool notice = package.Product == "hat";
                packages.Add(new JsonObject
                {
                    ["name"] = Path.GetFileName(package.Label), ["size"] = 780000,
                    ["level"] = notice ? "notice" : "info", ["action"] = notice ? "review" : "proceed",
                    ["coverage"] = "complete", ["avScan"] = "disabled", ["findings"] = new JsonArray(),
                    ["reason"] = notice ? "スクリプトが含まれています。内容を確認してください。（見本）" : ""
                });
            }
            var report = new JsonObject { ["destinationLabel"] = project, ["operationId"] = "sample", ["packages"] = packages };
            using var review = JsonDocument.Parse(report.ToJsonString());
            string description = string.Join("\n", selection.Request().Names.Prepend(set.Name));
            var choice = await ChooseInspectedPackages(review.RootElement, ordered.Length, description, "", [],
                fileReview: null, canBack: true, setPackages: ordered);
            if (choice.Navigation == ImportNavigation.Back) continue;
            if (choice.Selected.Length > 0)
                LiveMessage($"操作見本で {choice.Selected.Length} 件を選びました。Unity には送信していません。");
            return;
        }
    }
}
#endif
