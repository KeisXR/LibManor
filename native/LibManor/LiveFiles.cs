using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<int> PickOne(string title, string[] labels, string accept, int selected = -1, string? description = null)
    {
        if (labels.Length == 0) throw new InvalidOperationException("対象がありません。");
        var source = labels.Select((label,i) => (label,i)).ToArray();
        var visible = source;
        var list = new ListView { ItemsSource = labels, SelectedIndex = selected, MaxHeight = 310 };
        var box = new StackPanel { Spacing = 8, MinWidth = 310 };
        if (description != null) box.Children.Add(Paragraph(description));
        if (labels.Length > 8)
        {
            var query = new TextBox { PlaceholderText = "絞り込む" };
            query.TextChanged += (_, _) =>
            {
                var value = Workspace.Fold(query.Text.Trim());
                visible = source.Where(item => Workspace.Fold(item.label).Contains(value)).ToArray();
                list.ItemsSource = visible.Select(item => item.label).ToArray();
                list.SelectedIndex = -1;
            };
            box.Children.Add(query);
        }
        box.Children.Add(list);
        var dialog = Prompt(title, box, accept, true);
        dialog.IsPrimaryButtonEnabled = selected >= 0;
        list.SelectionChanged += (_, _) => dialog.IsPrimaryButtonEnabled = list.SelectedIndex >= 0;
        if (await dialog.ShowAsync() != ContentDialogResult.Primary || list.SelectedIndex < 0) return -1;
        return visible[list.SelectedIndex].i;
    }

    private async Task RegisterFiles()
    {
        if (await PickImportPath(true) is not { Length: > 0 } path) return;
        await ReviewExistingFiles(LocalImportPath(path), inLibrary: false);
    }

    private Button MatchLibraryFiles(string folder) =>
        Operation("保存先のファイルを配布情報と照合", () => ReviewExistingFiles(LocalImportPath(folder), inLibrary: true));

    private async Task OpenRegisteredFile(string title, FilePanelSource source)
    {
        var owner = Host;
        var match = await ResolvePanelFile(source.Product, source.DiskPath, source);
        if (IsLoaded && owner == client.Host)
            await UnityImport(source.Product, source.DiskPath, source.Stamp, allowDirect: false,
                sourceLabel: title + "　" + SourceName(match), edition: FileEdition.From(title, match));
    }

    private async Task PickRegisteredFile(ExistingFileSelection.Option[] candidates)
    {
        var owner = Host;
        bool Current() => IsLoaded && client.Host == owner;
        var choices = ExistingFileSelection.RegistrationChoices(candidates);
        var filter = new UnityFileFilter();
        bool multiple = choices.Length > 1;
        var issues = new Dictionary<int, string>();
        while (Current() && choices.Length > 0)
        {
            int index = multiple ? await PickUnityFile("今回登録したファイル", choices, false, null, filter,
                registrationIssues: issues) : 0;
            if (index < 0 || !Current()) return;
            var option = candidates[index];
            // Do not fan out requests across all registered products. The
            // picker is a snapshot, not authority to hand a file to Unity.
            var files = await Request("files", option.BoothId);
            if (!Current()) return;
            if (option.RegisteredSource(files) is not { } source)
            {
                const string issue = "登録した版と保存先を確認できません。商品からファイルを確認してください。";
                if (!multiple) throw new InvalidOperationException(issue);
                issues[index] = issue;
                continue;
            }
            var match = FilePanelSource.Resolve(option.BoothId, source.DiskPath, files, source);
            try
            {
                var result = await UnityImport(option.BoothId, source.DiskPath, source.Stamp,
                    sourceLabel: option.Title + "　" + SourceName(match), canChooseSource: multiple,
                    allowDirect: false, edition: FileEdition.From(option.Title, match));
                if (!multiple || result != ImportNavigation.Back) return;
                issues.Remove(index);
            }
            catch (EmptyUnitySourceException error) when (multiple)
            {
                // Only an empty inspection can come back here. Never retry a
                // failed or interrupted delivery.
                issues[index] = error.Message + "ほかのファイルを選んでください。";
            }
        }
    }

    private async Task ReviewExistingFiles(string path, bool inLibrary)
    {
        var owner = Host;
        bool Current() => IsLoaded && owner == client.Host;
        var view = importView;
        LocalImportReceipt? previous = null;
        string expectedFolder = "";
        HashSet<(string Path, long Size, string Stamp)> remaining = [];
        void Success(LocalImportReceipt result)
        {
            NoticeCommand assets = new("アセット一覧を見る", () => Navigate(new(Screen.Assets)));
            if (result.UnityFile is { } saved)
            {
                var edition = saved.File.Edition with { Title = saved.Title };
                LiveMessage(result.Summary + "　" + edition.DisplayLabel, actions: [
                    new("Unityで開く", () => LiveWork("Unityで開く", () => OpenRegisteredFile(saved.Title, saved.File))), assets]);
            }
            else if (result.CanPick)
                LiveMessage(result.Summary + "　" + result.PickHint, actions: [
                    new(result.PickLabel, () => LiveWork("Unityで開く", () => PickRegisteredFile(result.Candidates))), assets]);
            else LiveMessage(result.Summary, actions: [assets]);
        }
        while (Current())
        {
            string folder;
            JsonElement preview;
            try
            {
                folder = (await Request("status")).Text("folder");
                if (!Current()) return;
                if ((inLibrary && folder != path) || (previous != null && folder != expectedFolder))
                    throw new InvalidOperationException("保存先が変わりました。読み直してから照合してください。");
                preview = await owner.Send(new JsonObject { ["op"] = "previewFiles", ["path"] = path });
            }
            catch (InvalidOperationException error) when (previous != null)
            {
                if (Current()) LiveMessage($"{previous.Summary}。残りのファイルを再照合できませんでした。{error.Message}",
                    InfoBarSeverity.Warning);
                return;
            }
            if (!Current()) return;
            var entries = preview.Rows("entries");
            var selection = previous == null ? new ExistingFileSelection(entries)
                : ExistingFileSelection.RefreshReviews(entries, remaining);
            if (selection == null)
            {
                Success(previous!);
                return;
            }
            if (selection.Rows.Length == 0)
            {
                LiveMessage("このフォルダーには取り込みに対応するファイルがありません。", InfoBarSeverity.Warning);
                return;
            }
            var choice = await PickExistingFiles(path, folder, inLibrary, selection, preview.Flag("truncated"), previous);
            if (!Current()) return;
            if (choice == null || selection.Count == 0)
            {
                if (previous != null) Success(previous);
                return;
            }
            if ((await Request("status")).Text("folder") != folder)
                throw new InvalidOperationException("保存先が変わりました。読み直してから照合してください。");
            if (!Current()) return;
            // Validate the entire batch before changing the configured folder.
            // A missing stamp must not turn a copy into a legacy request.
            bool moving = !inLibrary && choice.Move;
            bool copying = !inLibrary && choice.Copy;
            var selections = selection.Selections(requireStamp: moving || copying);
            if (choice.NewFolder != "")
            {
                var saved = await owner.Send(new JsonObject { ["op"] = "folder", ["path"] = choice.NewFolder });
                if (!Current()) return;
                liveFolder = choice.NewFolder;
                fileSessions.Remove(client);
                if (saved.Flag("routeDisabled"))
                    LiveMessage("保存先を変更し、自動整理をオフにしました。", InfoBarSeverity.Warning);
            }
            string destination = choice.NewFolder != "" ? choice.NewFolder : folder;
            var action = moving ? "移動" : copying ? "コピー" : "登録";
            Notice.Message = $"{selections.Count} 件のファイルを{action}しています…";
            var request = new JsonObject { ["op"] = moving ? "moveFiles" : "registerFiles", ["path"] = path,
                ["copy"] = copying, ["selections"] = selections };
            if (moving || copying)
            {
                request["folder"] = destination;
                request["placementReceipts"] = true;
                if (moving) request["confirmed"] = true;
            }
            var report = await owner.Send(request);
            if (!Current()) return;
            var receipt = new LocalImportReceipt(path, inLibrary, choice.Mode, action, report.Number("registered"),
                report.Rows("errors").Select(error => error.ToString()).ToArray());
            var candidates = selection.RegisteredCandidates(receipt.Registered, receipt.Mode == LocalImportMode.Register,
                receipt.Errors.Length, UnityMenuName, previous?.Candidates ?? [], report.Rows("placements"), destination);
            if (receipt.Errors.Length == 0 && receipt.Registered == selections.Count)
            {
                receipt = receipt with
                {
                    Candidates = candidates,
                    Registered = receipt.Registered + (previous?.Registered ?? 0),
                    Action = previous != null && previous.Mode != receipt.Mode ? "取り込み" : action
                };
            }
            if (receipt is { Registered: 1, Errors.Length: 0 } && candidates is [var option])
            {
                try
                {
                    var files = await Request("files", option.BoothId);
                    if (option.RegisteredSource(files) is { } source)
                        receipt = receipt with { UnityFile = (option.Title, source) };
                }
                catch (InvalidOperationException) { /* Registration succeeded. Omit the optional shortcut. */ }
                if (!Current()) return;
            }
            if (view != null && view == importView) view.LocalResult = receipt;
            await ReloadLive();
            if (!Current()) return;
            if (receipt.Errors.Length == 0)
            {
                remaining = selection.RemainingReviews();
                if (remaining.Count > 0 && receipt.Registered == selections.Count)
                {
                    previous = receipt;
                    Notice.Message = receipt.Summary;
                    expectedFolder = choice.NewFolder != "" ? choice.NewFolder : folder;
                    continue;
                }
                Success(receipt);
                return;
            }
            var dialog = Prompt(receipt.Summary, LocalErrors(receipt), "同じフォルダーを再照合");
            dialog.CloseButtonText = "閉じる";
            if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
            previous = null;
        }
    }

    private async Task ManageExclusions()
    {
        var products = (await Request("managed")).EnumerateArray().OrderByDescending(p => p.Flag("excluded")).ToArray();
        var i = await PickOne("商品を除外・復元", products.Select(p => (p.Flag("excluded") ? "除外中　" : "") + p.Text("title") +
            "\n" + p.Text("shop") + "　" + p.Text("boothId")).ToArray(), "次へ");
        if (i < 0) return;
        var product = products[i];
        var remove = !product.Flag("excluded");
        if (!await ConfirmLive(remove ? "一覧から除外しますか？" : "一覧に戻しますか？", product.Text("title"), remove ? "除外" : "復元")) return;
        await Host.Send(new JsonObject { ["op"] = "exclude", ["id"] = product.Text("boothId"), ["excluded"] = remove });
        await ReloadLive();
        LiveMessage(remove ? "商品を除外しました。ファイルは残ります。" : "商品を復元しました。");
    }

    private Task StagedDownloads() => StagedDownloadsFor(null);

    private async Task StagedDownloadsFor(string? productId)
    {
        var entries = (await Request("staged")).EnumerateArray()
            .Where(f => productId == null || f.Text("boothId") == productId).ToArray();
        if (entries.Length == 0) { LiveMessage("整理待ちのファイルはありません。"); return; }
        var ready = entries.Where(f => f.Flag("ready")).ToArray();
        var labels = entries.Select(f => $"{f.Text("filename")}　{f.Text("title")}\n{f.Text("reason")}").ToList();
        if (productId == null && ready.Length > 1) labels.Add($"移動できる {ready.Length} 件をまとめて移す");
        int i = await PickOne("整理待ちのダウンロード", labels.ToArray(), "次へ");
        if (i < 0) return;
        if (i < entries.Length && !entries[i].Flag("ready")) throw new InvalidOperationException(entries[i].Text("reason"));
        var selected = i == entries.Length ? ready : [entries[i]];
        var folder = (await Request("status")).Text("folder");
        if (folder.Length == 0) throw new InvalidOperationException("先に保存先を指定してください。");
        var prompt = Paragraph($"保存先　{folder}\n\n" + string.Join("\n", selected.Select(e => e.Text("filename"))));
        if (!await ConfirmLive($"{selected.Length} 件を保存先に移しますか？", new ScrollViewer { MaxHeight = 320, Content = prompt }, "移す")) return;
        var failed = new List<string>();
        int index = 0;
        foreach (var file in selected)
        {
            Notice.Message = $"整理中　{++index} / {selected.Length}";
            try
            {
                await Host.Send(new JsonObject { ["op"] = "moveStaged", ["path"] = file.Text("path"),
                    ["confirmed"] = true, ["folder"] = folder });
                await ReconcilePlacement(file.Text("boothId"));
            }
            catch (InvalidOperationException e) { failed.Add($"{file.Text("filename")}　{e.Message}"); }
        }
        await ReloadLive();
        LiveMessage($"{selected.Length - failed.Count} 件を移しました。", failed.Count == 0 ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
        if (failed.Count != 0) await Present("移せなかったファイル", Paragraph(string.Join("\n", failed)));
    }

    private static JsonObject TransferRequest(string action, string id, JsonElement file, JsonElement config) =>
        new() { ["op"] = action, ["id"] = id, ["confirmed"] = true,
            ["remote"] = config.Text("remote"), ["folder"] = config.Text("folder"),
            ["remotePath"] = file.Text("remotePath"), ["remoteStamp"] = file.Text("remoteStamp"),
            ["path"] = file.Text("path"), ["stamp"] = file.Text("stamp"),
            ["variation"] = file.Text("variation"), ["file"] = file.Text("file") };

    private async Task CompareRemote(string id, JsonElement file, JsonElement config)
    {
        var result = await Host.Send(TransferRequest("compareRemote", id, file, config));
        bool same = result.Flag("equal");
        LiveMessage(file.Text("file") + (same ? " はリモートと内容が一致しました。" :
            " はリモートと内容が異なります。どちらのファイルも変更していません。"),
            same ? InfoBarSeverity.Success : InfoBarSeverity.Warning);
    }

    private async Task CopyFile(string id, JsonElement file, bool push, JsonElement config, ProjectImport? origin = null)
    {
        if (!push && config.Text("folder") == "")
        {
            await PickLibraryFolder();
            var current = await Request("status");
            if (current.Text("folder") == "") return;
            if (current.Text("remote") != config.Text("remote"))
                throw new InvalidOperationException("リモートの設定が変わりました。配布ファイルを確認し直してください。");
            config = current;
        }
        var destination = config.Text(push ? "remote" : "folder");
        if (destination == "") throw new InvalidOperationException("インポート画面でコピー先を指定してください。");
        var source = file.Text(push ? "path" : "remotePath");
        var name = file.Text("file");
        var edition = file.Text("variation") is { Length: > 0 } label ? label + "　" : "";
        var to = Path.Combine(destination, id, name);
        var summary = Paragraph($"{edition}{name}\n\nコピー元　{source}\nコピー先　{to}\n\n同名のファイルは上書きしません。元のファイルも残ります。");
        if (!await ConfirmLive(push ? "リモートへコピーしますか？" : "ローカルへコピーしますか？",
            new ScrollViewer { Content = summary, MaxHeight = 330 }, "コピー")) return;
        var result = await Host.Send(TransferRequest(push ? "push" : "pull", id, file, config));
        await ReloadLive();
        var status = result.Text("status");
        var message = status switch
        {
            "conflict" => $"同名の別ファイルがあります。コピーしませんでした。元 {FormatSize(result.Number("sourceSize"))} ／ 保存先 {FormatSize(result.Number("existingSize"))}",
            "already" => $"{name} と同じファイルがコピー先にあります。",
            "copied" => $"{name} を{(push ? "リモート" : "ローカル")}へコピーしました。",
            _ => throw new InvalidOperationException("コピーの結果を確認できません。保存先を確認してください。")
        };
        if (!push && status != "conflict")
        {
            try
            {
                var copies = (await Request("files", id)).EnumerateArray().Where(f =>
                    f.Text("file") == name && f.Text("variation") == file.Text("variation") &&
                    f.Text("downloadId") == file.Text("downloadId")).Take(2).ToArray();
                if (copies is [var copy] && copy.Flag("canUnityOpen") && copy.Text("stamp").Length > 0)
                {
                    LiveMessage(message, actions: [new("Unityで開く", () =>
                        LiveWork("Unityで開く", () => UnityImport(id, copy.Text("path"), copy.Text("stamp"),
                            origin: origin?.Narrow(name))))]);
                    return;
                }
            }
            catch (InvalidOperationException)
            {
                LiveMessage("コピー先のファイルは保存済みです。Unity に渡すには、配布ファイルから保存状況を確認してください。", InfoBarSeverity.Warning);
                return;
            }
        }
        LiveMessage(message, status == "conflict" ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }

    // A regular Unity shortcut stays local. Only the file chooser and the
    // visible product's inspector ask for the configured share.
    private Task<JsonElement> FileChoices(string id, JsonElement config, bool includePackageEntries = false)
    {
        var request = new JsonObject { ["op"] = "files", ["id"] = id };
        if (config.Text("remote") is { Length: > 0 } remote)
        {
            request["op"] = "remoteFiles";
            request["remote"] = remote;
        }
        if (includePackageEntries) request["includePackageEntries"] = true;
        return Host.Send(request);
    }

    // The same file buttons appear in the preview, the files tab and the selector
    // reached from the product menu. Preserve the exact variation, ID and stamp.
    private async Task<string> FileCheckKind(string id, JsonElement config) =>
        config.Flag("listening") ? (await Request("fileCheck", id)).Text("kind") : "offline";

    private const string FindFreeFiles = "無料配布のファイルを探す";
    private const string ReadPurchasedFiles = "購入したファイルを読み込む";

    private void MissingFileActions(StackPanel list, string id, string title, string kind, JsonElement config,
        Action<string, Func<Task>> execute, ProjectImport? origin = null, Action<Route>? setup = null)
    {
        void Add(string label, Func<Task> run) => list.Children.Add(LiveButton(label, () => execute(label, run)));
        void Link(string label, Action open) => Add(label, () => { open(); return Task.CompletedTask; });
        void Open(Route next)
        {
            if (setup != null) setup(next);
            else Navigate(next);
        }
        if (kind == "free")
        {
            list.Children.Add(InspectorNote("BOOTH の公開情報からこの商品のファイルを探します。ダウンロードは別に選べます。"));
            Add(FindFreeFiles, () => LookupFiles(id, title, kind, origin));
        }
        else if (kind == "purchased" && config.GetProperty("integration").Flag("extensionBridgeConnected"))
        {
            list.Children.Add(InspectorNote("拡張機能で BOOTH の購入ライブラリからこの商品のファイルを確認します。"));
            Add(ReadPurchasedFiles, () => LookupFiles(id, title, kind, origin));
        }
        else if (kind is "offline" or "purchased")
        {
            list.Children.Add(InspectorNote(kind == "offline" ? "配布ファイルの確認には「BOOTH の読み込み方」で受信を開始してください。" :
                "購入したファイルを読み込むにはブラウザの拡張機能を接続してください。"));
            Link("接続を確認", () => Open(new(Screen.Import, "import-pairing-code")));
        }
        else if (kind == "unverified")
        {
            list.Children.Add(InspectorNote("購入履歴でギフトかどうかを確認してから、配布ファイルを読み込めます。"));
            Link("購入履歴を開く", () => Open(new(Screen.Purchases)));
        }
        else list.Children.Add(InspectorNote(kind == "unpublished" ? "公開終了のため配布ファイルを探せません。" : "ファイル情報がまだありません。"));
        Link("インポートを開く", () => Open(new(Screen.Import)));
    }

    private async Task LookupFiles(string id, string title, string kind, ProjectImport? origin = null)
    {
        JsonElement result;
        while (true)
        {
            try
            {
                Notice.Message = kind == "free" ? "無料配布のファイルを探しています…" : "購入したファイルを読み込んでいます…";
                result = await Host.Send(new JsonObject
                {
                    ["op"] = "fetchFiles", ["id"] = id, ["kind"] = kind, ["confirmed"] = true
                });
                break;
            }
            catch (InvalidOperationException ex)
            {
                if (!await ConfirmLive("配布ファイルを確認できませんでした",
                    Paragraph($"{title}\n{ex.Message}\n後で「商品を管理・除外」の「配布ファイル」から再開できます。"), "もう一度確認")) return;
                var config = await Request("status");
                if (await FileCheckKind(id, config) != kind ||
                    kind == "purchased" && !config.GetProperty("integration").Flag("extensionBridgeConnected"))
                {
                    await FileActions(id, title, origin: origin);
                    return;
                }
            }
        }
        var count = result.Number("files");
        if (count == 0)
        {
            LiveMessage(result.Text("notice") is { Length: > 0 } notice ? notice : "配布ファイルは見つかりませんでした。",
                actions: [new("もう一度確認", () => LiveWork("もう一度確認", () => LookupFiles(id, title, kind, origin)))]);
            return;
        }
        await ReloadLive();
        LiveMessage($"配布ファイルが {count:N0} 件見つかりました。「ダウンロード」で 1 件ずつ保存できます。");
        await FileActions(id, title, origin: origin);
    }

    private async Task<bool> ChooseUnityFolder(string id, string path, string stamp,
        Func<bool>? projectScanActive = null)
    {
        var owner = Host;
        var panel = new StackPanel { Spacing = 12, MinWidth = 320 };
        panel.Children.Add(Paragraph("試用版の保存先が未設定です。このファイルを含むライブラリのフォルダーを選んでください。"));
        var file = InspectorNote(path);
        file.IsTextSelectionEnabled = true;
        panel.Children.Add(new ScrollViewer { Content = file, MaxHeight = 96 });
        var input = new TextBox { Header = "配布ファイルの保存先", PlaceholderText = "フォルダーのパス" };
        var error = Paragraph("");
        error.Visibility = Visibility.Collapsed;
        void Problem(string message)
        {
            error.Text = message;
            error.Visibility = Visibility.Visible;
        }
        var browse = LiveButton("フォルダーを選ぶ…", async () =>
        {
            try { if (await PickImportPath(true) is { Length: > 0 } folder) input.Text = folder; }
            catch { Problem("フォルダーを開けません。保存先のパスを入力してください。"); }
        });
        panel.Children.Add(input);
        if (ProjectTransfer.LocalParent(path) is { } parent)
        {
            var useParent = LiveButton("ファイルと同じフォルダー", () => input.Text = parent);
            ToolTipService.SetToolTip(useParent, parent);
            panel.Children.Add(new CommandStrip { Spacing = 8, Children = { useParent, browse } });
        }
        else panel.Children.Add(browse);
        panel.Children.Add(error);
        panel.Children.Add(InspectorNote("試用版で今後も使う保存先です。ファイルの移動、自動整理、Unity への送信は行いません。"));
        var dialog = Prompt("保存先を指定", new ScrollViewer
        {
            Content = panel, HorizontalContentAlignment = HorizontalAlignment.Stretch, MaxHeight = 430
        }, "この保存先を使う");
        if (projectScanActive != null)
        {
            panel.Children.Add(InspectorNote("指定した保存先の配布ファイルと、このプロジェクトの導入状況を照合します。"));
            dialog.PrimaryButtonText = "この保存先で照合";
        }
        else panel.Children.Add(InspectorNote("次に Unity に渡す内容を選びます。"));
        dialog.DefaultButton = ContentDialogButton.None;
        dialog.IsPrimaryButtonEnabled = false;
        input.TextChanged += (_, _) =>
        {
            dialog.IsPrimaryButtonEnabled = !string.IsNullOrWhiteSpace(input.Text);
            error.Visibility = Visibility.Collapsed;
        };
        while (await dialog.ShowAsync() == ContentDialogResult.Primary && IsLoaded && client.Host == owner
            && (projectScanActive == null || projectScanActive()))
        {
            try
            {
                string folder = LocalImportPath(input.Text);
                await owner.Send(new JsonObject
                {
                    ["op"] = "folder", ["path"] = folder, ["confirmed"] = true,
                    ["unitySource"] = new JsonObject { ["id"] = id, ["path"] = path, ["stamp"] = stamp }
                });
                if (!IsLoaded || client.Host != owner) return false;
                liveFolder = folder;
                fileSessions.Remove(client);
                return true;
            }
            catch (InvalidOperationException ex) when (!ProjectTransfer.SourceChanged(ex.Message))
            {
                Problem(ex.Message);
            }
        }
        return false;
    }

    private async Task RecheckFile(string id, FileEdition edition, ProjectImport? origin, UnityLaunchChoice? launch,
        string reason, bool rescan = false, bool localCheck = false)
    {
        var owner = Host;
        if (origin?.Hit != null) origin = origin.Narrow(edition.Name);
        if (rescan)
        {
            var previous = liveOperation;
            liveOperation = "保存先を再スキャン";
            try
            {
                LiveMessage("保存先を再スキャンしています…", InfoBarSeverity.Informational);
                var scan = await Request("scan");
                if (!IsLoaded || client.Host != owner) return;
                Notice.IsOpen = false;
                await ReloadLive();
                reason = $"保存先を再スキャンしました。照合 {scan.Number("indexed")} 件　関連付け {scan.Number("linked")} 件";
            }
            finally { liveOperation = previous; }
        }
        if (!IsLoaded || client.Host != owner) return;
        var config = await Request("status");
        if (!IsLoaded || client.Host != owner) return;
        // Do not wait for a share to reconnect when the user is checking a local drive.
        var current = localCheck ? edition.Resolve(await FileChoices(id, default))
            : edition.Resolve(await FileChoices(id, config));
        if (!IsLoaded || client.Host != owner) return;
        if (localCheck && current is { } local && local.Text("path") == "" && config.Text("remote") != "")
        {
            current = edition.Resolve(await FileChoices(id, config));
            if (!IsLoaded || client.Host != owner) return;
        }
        if (current is not { } file)
        {
            LiveMessage((reason == "" ? "" : reason + "　") + "選んだ版を特定できません。商品の配布ファイルから選び直してください。",
                InfoBarSeverity.Warning);
            return;
        }
        if (localCheck)
            reason = file.Text("path") != "" && file.Text("stamp") != ""
                ? "登録先にファイルが見つかりました。操作を選んでください。"
                : "登録先のファイルを確認できませんでした。";
        if (Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false;
        await FileActions(id, edition.Title, [file], probed: config, origin: origin,
            destination: launch, fileNotice: reason);
    }

    private void ResumeFileReview(FileReviewReturn review)
    {
        var owner = client.Host;
        var navigation = productNavigation;
        var state = workspace.State;
        bool Current() => IsLoaded && owner == client.Host && navigation == productNavigation && state == workspace.State;
        LiveWork("配布ファイルを確認", async () =>
        {
            var item = state.Items.Concat(state.Worlds).FirstOrDefault(a => a.Id == review.Id);
            var project = review.Project;
            var origin = project != null && item != null ? project.Resolve(route.Key, state.Projects, item) : null;
            if (project != null && (route.Kind != Screen.Project || origin == null))
                throw new InvalidOperationException("プロジェクトの登録または配布ファイルが変わりました。もう一度選び直してください。");
            UnityLaunchChoice? destination = null;
            if (review.DestinationId is { } target)
            {
                if (state.Projects.Where(p => p.Id == target).Take(2).ToArray() is not [{ State: "ok" } selected])
                    throw new InvalidOperationException("渡す先のプロジェクトが変わりました。選び直してください。");
                destination = new UnityLaunchChoice(selected);
            }
            var config = await Request("status");
            if (!Current()) return;
            var available = await FileChoices(review.Id, config);
            if (!Current()) return;
            var files = review.Resolve(available.EnumerateArray().ToArray());
            await FileActions(review.Id, item?.Title ?? review.Title, files, probed: config,
                origin: origin, destination: destination, restore: review, current: Current);
        }, compact: true);
    }

    private async Task FileActions(string id, string title, JsonElement[]? resolved = null, bool explainUnity = false,
        JsonElement? probed = null, ProjectImport? origin = null, AssetRow? explorer = null,
        UnityLaunchChoice? destination = null, string? fileNotice = null, DownloadIdentity? journalRow = null,
        FileReviewReturn? restore = null, Func<bool>? current = null)
    {
        var config = probed ?? await Request("status");
        var files = resolved;
        if (files == null || (probed == null && config.Text("remote") != ""))
        {
            var available = (await FileChoices(id, config)).EnumerateArray().ToArray();
            if (resolved == null) files = available;
            else
            {
                // A set or filename shortcut must not expand into all other editions.
                var exact = resolved.Select(f => (f.Text("file"), f.Text("variation"), f.Text("downloadId"), f.Text("path"))).ToHashSet();
                files = available.Where(f => exact.Contains((f.Text("file"), f.Text("variation"), f.Text("downloadId"), f.Text("path")))).ToArray();
                if (files.Length != resolved.Length)
                    throw new InvalidOperationException("配布ファイルが変わりました。もう一度選択してください。");
            }
        }
        if (current != null && !current()) return;
        if (origin != null) files = origin.Files(files);
        string[] folders = [];
        if (explorer != null)
        {
            if (!CurrentFileRow(explorer)) return;
            (files, folders) = ExplorerEntry.ForStatus(files, explorer.Item.FolderNames, explorer.Entries);
        }
        var folderOwner = explorer?.Item;
        if (restore is { Folders.Length: > 0 })
        {
            folderOwner = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == id);
            if (folderOwner != null) folders = restore.Folders.Intersect(folderOwner.FolderNames).ToArray();
        }
        CurrentFileChecks.Observe(id, title, files);
        var filter = new FileReviewFilter(restore);
        void Setup(Route next, DownloadIdentity? anchor)
        {
            if (journalRow != null) { OpenDownloadSetup(journalRow, next); return; }
            var source = origin == null ? null : ProjectPanelTarget.Capture(id, origin);
            var review = new FileReviewReturn(id, title, anchor, files.Select(f => FileReviewKey.From(id, f)).ToArray(),
                folders, source, filter.Query, filter.Scope, origin == null ? destination?.Project?.Id : null);
            Navigate(next, fileReview: review);
        }
        var list = new StackPanel { Spacing = 12 };
        var launch = destination ?? new UnityLaunchChoice(origin?.Project);
        if (launch.Project is { } project)
            list.Children.Add(InspectorNote("渡す先のプロジェクト　" + InspectionDisplay.Label(project.Name)));
        if (fileNotice != null) list.Children.Add(Paragraph(fileNotice, 14));
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = title, CloseButtonText = "閉じる",
            Content = list
        };
        Func<Task>? selected = null;
        if (explainUnity && files.Length > 0)
            list.Children.Add(InspectorNote("Unity に渡せる保存済みファイルがありません。形式と保存先を確認してください。"));
        void Choose(string label, Func<Task> run)
        {
            selected = run;
            dialog.Hide();
        }
        bool back;
        // Restore the same control, not a filename lookup. Two editions may
        // have the same filename and the filter may be several pages deep.
        Button? returnButton = null;
        var owner = client.Host;
        bool CanResume() => IsLoaded && owner != null && client.Host == owner &&
            current?.Invoke() != false && (explorer == null || CurrentFileRow(explorer));
        void AfterInspection(Button button)
        {
            if (!CanResume()) return;
            returnButton = button;
            back = true;
        }
        dialog.Opened += (_, _) =>
        {
            if (returnButton is not { } button) return;
            returnButton = null;
            // On reopening, ContentDialog can focus the first text field
            // after Opened, or reattach the result rows on the next layout.
            void RestoreFocus() => DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                if (!CanResume() || !button.IsLoaded) return;
                button.Focus(FocusState.Keyboard);
                button.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
            });
            void Attached(object sender, RoutedEventArgs args)
            {
                button.Loaded -= Attached;
                RestoreFocus();
            }
            if (button.IsLoaded) RestoreFocus();
            else button.Loaded += Attached;
        };
        async Task PickUnity(JsonElement file, bool association, Button source)
        {
            var selectedOrigin = origin?.Narrow(file.Text("file"));
            var result = file.Text("path") == ""
                ? await OpenRemoteFile(id, title, file, config, canChooseSource: true, origin: selectedOrigin, launch: launch)
                : await UnityImport(id, file.Text("path"), file.Text("stamp"),
                    sourceLabel: title + "　" + SourceName(file), canChooseSource: true, origin: selectedOrigin, launch: launch,
                    edition: FileEdition.From(title, file), association: association);
            // Only an explicit Back returns to this picker. A filename or
            // edition can occur more than once, so restore the actual opener.
            back = result == ImportNavigation.Back && CanResume();
            if (back) returnButton = source;
        }
        if (files.Length + folders.Length == 0)
        {
            var missing = new StackPanel { Spacing = 8 };
            MissingFileActions(missing, id, title, await FileCheckKind(id, config), config, Choose, origin,
                next => Setup(next, null));
            if (current != null && !current()) return;
            list.Children.Add(new ScrollViewer { Content = missing, MaxHeight = 360 });
        }
        else
        {
            AddFileActionList(list, files, folders,
                file => LiveFileLine(id, title, file, config, null, Choose, origin, PickUnity, launch,
                    openSetup: Setup, returnToFiles: AfterInspection, registerUnity: filter.UnityButtons.Add),
                name => FileActionFolder(folderOwner!, name, Choose), filter);
        }
        // A nested package picker can return here without losing the edition
        // filter. Never carry over an earlier click or an import authorization.
        do
        {
            back = false;
            selected = null;
            var progress = FileProgress.Visibility;
            FileProgress.Visibility = Visibility.Collapsed;
            try { await dialog.ShowAsync(); }
            finally { FileProgress.Visibility = progress; }
            if (selected != null) await selected();
        } while (back);
    }

    private StackPanel LiveFileLine(string id, string title, JsonElement file, JsonElement config,
        long? bytes, Action<string, Func<Task>> execute, ProjectImport? origin = null,
        Func<JsonElement, bool, Button, Task>? pickUnity = null, UnityLaunchChoice? launch = null,
        Action<DownloadIdentity, bool>? returnToDownloads = null,
        Action<Route, DownloadIdentity>? openSetup = null, Action<Button>? returnToFiles = null,
        Action<Button>? registerUnity = null)
    {
        string path = file.Text("path");
        var remote = config.Text("remote") != "" && file.Flag("copyAllowed") ? file.Text("remoteState") : "";
        var archiveOrigin = origin ?? (launch?.Project is { } target ? new ProjectImport(target, null) : null);
        var line = new StackPanel { Spacing = 4 };
        // In searchable lists the primary action stays with its edition,
        // separate from the wrapping secondary actions.
        var facts = registerUnity == null ? line : new StackPanel { Spacing = 4 };
        Button? unityAction = null;
        var name = file.Text("file");
        string edition = InspectionDisplay.Label(SourceName(file));
        bool associated = archiveOrigin == null && ProjectTransfer.CanOpenAssociated(file);
        Task OpenAssociated(Button source) => pickUnity?.Invoke(file, true, source) ??
            UnityImport(id, path, file.Text("stamp"), sourceLabel: title + "　" + SourceName(file),
                edition: FileEdition.From(title, file), association: true);
        if (associated)
        {
            var link = InspectorRow(InspectorHeading(InspectionDisplay.Label(name)), edition + "を検査して関連付けで開く");
            link.Click += (_, _) => execute("関連付けで開く", () => OpenAssociated(link));
            ToolTipService.SetToolTip(link, AssociatedPackageHint);
            facts.Children.Add(link);
        }
        else facts.Children.Add(pickUnity == null ? Paragraph(name) : InspectorHeading(InspectionDisplay.Label(name)));
        // Wrap between the edition and the status first. A long edition can
        // still use the full row width without truncation.
        var meta = new CommandStrip { Spacing = 6 };
        void Fact(string value) => meta.Children.Add(InspectorNote(value));
        if (file.Text("variation") != "") Fact(file.Text("variation"));
        if (path != "" && file.Flag("sharedLocal")) Fact(SharedLocalFile.Label);
        string status = remote == "remote" ? "リモート" : path != "" ? (file.Flag("localOnly") ? "手元のファイル" : "保存済み") :
            file.Flag("saved") ? "保存記録あり・要再照合" : "未ダウンロード";
        var size = UnitySourceChoice.VerifiedBytes(file) ?? (bytes is > 0 ? bytes : null);
        var availability = InspectorNote(FileStatusText(status, size));
        meta.Children.Add(availability);
        if (remote == "missing") Fact("リモートになし");
        if (remote == "both") Fact("リモートにも同名のファイルあり");
        facts.Children.Add(meta);

        var actions = new CommandStrip { Spacing = registerUnity == null ? 6 : 4 };
        void Add(string caption, Func<Task> run) => AddAction(caption, _ => run());
        void AddAction(string caption, Func<Button, Task> run)
        {
            var button = CreateAction(caption);
            button.Click += (_, _) => execute(caption, () => run(button));
        }
        Button CreateAction(string caption)
        {
            var button = new Button { Content = caption };
            if (caption == "Unityで開く")
                button.Style = (Style)Resources["FileShortcutStyle"];
            AutomationProperties.SetName(button, edition + "　" + caption);
            button.FontSize = 13;
            button.Padding = registerUnity == null || caption == "Unityで開く" ? new(9,4,9,4) : new(6,4,6,4);
            ToolTipService.SetToolTip(button, edition + "　" + (caption switch
            {
                "Unityで開く" => UnityFileHint(name),
                "関連付けで開く" => AssociatedPackageHint,
                _ => caption
            }));
            if (registerUnity != null && caption == "Unityで開く")
            {
                button.VerticalAlignment = VerticalAlignment.Center;
                unityAction = button;
                registerUnity(button);
            }
            else actions.Children.Add(button);
            return button;
        }
        if (FileEdition.NeedsLocalCheck(file))
        {
            line.Children.Add(InspectorNote("ドライブの接続を確認するか、元の場所にファイルを戻して再確認してください。"));
            Add("登録先を再確認", () => RecheckFile(id, FileEdition.From(title, file), origin, launch, "", localCheck: true));
        }
        if (remote == "unreachable")
        {
            line.Children.Add(InspectorNote("リモートのフォルダを確認できません。接続を確認してください。"));
            Add("リモートを再確認", () => RecheckFile(id, FileEdition.From(title, file), origin, launch, "リモートの保存先を再確認しました。"));
        }
        else if (remote == "mismatch")
            line.Children.Add(InspectorNote("リモートのファイルが登録したサイズと異なるため、コピーできません。"));
        else if (remote == "outside")
            line.Children.Add(InspectorNote("リモートへコピーするには、ファイルをライブラリの保存先に置いてください。"));
        if (path != "")
        {
            var stamp = file.Text("stamp");
            if (file.Flag("localOnly")) line.Children.Add(InspectorNote(path));
            if (FilePlace.IsArchive(path))
                Add("中身を見る", () => BrowseSavedArchive(id, file, origin: archiveOrigin));
            else if (Path.GetDirectoryName(path) is { Length: > 0 } folder)
                Add("フォルダをたどる", () => BrowseSavedFile(new(folder)));
            Add("保存先を開く", () => Host.Send(new JsonObject { ["op"] = "local",
                ["id"] = id, ["path"] = path, ["stamp"] = stamp, ["reveal"] = true }));
            if (stamp != "" && file.Flag("canUnityOpen"))
                AddAction("Unityで開く", button => pickUnity?.Invoke(file, false, button) ?? UnityImport(id, path, stamp, origin: origin,
                    edition: FileEdition.From(title, file)));
            if (CanInspectFile(path) && WithinInspectionRoots(path, config))
                actions.Children.Add(InspectionButton(path, execute, returnToFiles, edition));
            if (associated) AddAction("関連付けで開く", OpenAssociated);
            else if (!path.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase))
                Add("既定のアプリで開く", () => Host.Send(new JsonObject {
                    ["op"] = "local", ["id"] = id, ["path"] = path, ["stamp"] = stamp }));
            if (remote == "local") Add("リモートへコピー", () => CopyFile(id, file, true, config));
            if (remote == "both") Add("内容を照合", () => CompareRemote(id, file, config));
        }
        else if (remote == "remote")
        {
            if (ProjectTransfer.IsRemoteSource(file))
            {
                if (FilePlace.IsArchive(file.Text("remotePath")))
                    Add("中身を見る", () => BrowseSavedArchive(id, file, config.Text("remote"), archiveOrigin));
                AddAction("Unityで開く", button => pickUnity?.Invoke(file, false, button) ?? OpenRemoteFile(id, title, file, config, origin: origin));
            }
            else if (file.Flag("supported"))
                line.Children.Add(InspectorNote("リモートから直接渡せるファイルを特定できません。版とファイル名を確認してください。"));
            var shared = file.Text("remotePath");
            if (CanInspectFile(shared) && WithinInspectionRoots(shared, config))
                actions.Children.Add(InspectionButton(shared, execute, returnToFiles, edition));
            Add(config.Text("folder") == "" ? "保存先を選んでコピー" : "ローカルへコピー",
                () => CopyFile(id, file, false, config, origin));
        }
        else
        {
            var identity = DownloadIdentity.From(id, file);
            var requirement = DownloadSetup.Check(config, file, identity);
            bool canDownload = requirement == DownloadRequirement.Ready;
            // Only a live inline row can follow the attempt. Dialogs retain
            // their own return destination and recorded files need review.
            bool inline = registerUnity != null && pickUnity == null && returnToDownloads == null &&
                identity.Resolve(new[] { file }, out _) == DownloadMatch.Available;
            TextBlock? setupHint = null;
            if (inline)
                WatchFileDownload(availability, identity, edition, canDownload ? CreateAction("ダウンロード") : null,
                    execute, () => DownloadSelectedFile(id, title, file, config), active =>
                    {
                        if (setupHint != null) setupHint.Visibility = If(!active);
                        if (!canDownload) actions.Visibility = If(!active);
                    });
            else if (canDownload) Add("ダウンロード", returnToDownloads == null
                ? () => DownloadSelectedFile(id, title, file, config)
                : () => DownloadSelectedFile(id, title, file, config, returnToDownloads: returnToDownloads));
            if (!canDownload)
            {
                if (requirement == DownloadRequirement.Manual)
                {
                    line.Children.Add(InspectorNote("この形式は手動で取得してください。"));
                    if (config.Text("folder") == "") requirement = DownloadRequirement.Folder;
                }
                if (requirement != DownloadRequirement.Manual)
                {
                    var (hint, label, destination) = DownloadDestination(requirement);
                    setupHint = InspectorNote(hint);
                    line.Children.Add(setupHint);
                    Add(label, () =>
                    {
                        if (openSetup != null) openSetup(destination, identity);
                        else Navigate(destination);
                        return Task.CompletedTask;
                    });
                }
            }
            if (config.Text("folder") != "")
                Add("保存先を再スキャン", () => RecheckFile(id, FileEdition.From(title, file), origin, launch, "", rescan: true));
        }
        if (registerUnity != null)
        {
            // A narrow preview needs a full line for the filename. Keep Unity
            // immediately below the name when it won't fit beside it.
            line.Children.Insert(0, unityAction == null ? facts : pickUnity == null
                ? LibraryPages.Band(facts, unityAction, 252) : InspectorLine(facts, unityAction));
        }
        line.Children.Add(actions);
        return line;
    }

    private void WatchFileDownload(TextBlock availability, DownloadIdentity target, string edition, Button? receive,
        Action<string, Func<Task>> execute, Func<Task> start, Action<bool> showActive)
    {
        var owner = client;
        var idle = availability.Text;
        DownloadEntry? shown = null;
        DownloadEntry? Current() => downloads.Find(entry => entry.Target == target);

        void Update()
        {
            if (owner != client) return;
            shown = Current();
            string status = shown switch
            {
                { Succeeded: false, Warning.Length: > 0 } entry => entry.Warning,
                { Succeeded: null or false } entry => entry.DisplayStatus(ExtensionEnabled),
                _ => idle
            };
            if (availability.Text != status) availability.Text = status;
            bool active = shown is { Succeeded: null };
            showActive(active);
            if (receive == null) return;
            string caption = shown switch
            {
                { Outcome: DownloadOutcome.Moving } => "整理中",
                { Succeeded: null, Progress: "順番待ち" } => "順番待ち",
                { Succeeded: null } => "ダウンロード中",
                { Outcome: DownloadOutcome.Gone, LibraryReread: true } => "更新後のファイルを見る",
                { Succeeded: false, Warning.Length: > 0 } or { Outcome: DownloadOutcome.Gone } => "配布情報を確認",
                { Succeeded: false } => "再試行",
                _ => "ダウンロード"
            };
            if (receive.IsEnabled == active) receive.IsEnabled = !active;
            if (Equals(receive.Content, caption)) return;
            receive.Content = caption;
            AutomationProperties.SetName(receive, edition + "　" + caption);
            ToolTipService.SetToolTip(receive, edition + "　" + caption);
        }

        availability.Loaded += (_, _) =>
        {
            CardDownloadsChanged -= Update;
            CardDownloadsChanged += Update;
            Update();
        };
        availability.Unloaded += (_, _) => CardDownloadsChanged -= Update;
        if (receive == null) return;
        receive.Click += (_, _) =>
        {
            if (busy || !receive.IsLoaded || owner != client || downloads.Any(entry => entry.Succeeded == null)) return;
            if (!ReferenceEquals(shown, Current())) { Update(); return; }
            if (shown is { Succeeded: false } failed)
                execute("保存状況を確認", () => RecoverDownload(failed, fromHistory: false));
            else execute("ダウンロード", start);
        };
    }

    private static (string Hint, string Label, Route Destination) DownloadDestination(DownloadRequirement requirement) =>
        requirement switch
        {
            DownloadRequirement.Connection => ("取得するには拡張機能を接続してください。", "接続を確認", new(Screen.Import, "import-pairing-code")),
            DownloadRequirement.Catalog => ("配布 ID を特定できません。購入ライブラリを読み直してください。", "再取得の確認へ", new(Screen.Import, "import-full-confirm")),
            DownloadRequirement.Folder => ("ライブラリの保存先を指定してください。", "保存先を設定", new(Screen.Settings, "library")),
            DownloadRequirement.Routing => ("ダウンロードの自動整理をオンにしてください。", "自動整理の設定", new(Screen.Settings, "routing")),
            _ => throw new ArgumentOutOfRangeException(nameof(requirement))
        };

    private async Task DownloadSelectedFile(string id, string title, JsonElement file, JsonElement config, bool retry = false,
        Action<DownloadIdentity, bool>? returnToDownloads = null)
    {
        var target = DownloadIdentity.From(id, file);
        if (!target.Valid || file.Flag("ambiguous") || !file.Flag("supported"))
            throw new InvalidOperationException("配布 ID を特定できません。ファイルを選び直してください。");
        var folder = config.Text("folder");
        bool failedBefore = downloads.Any(e => e.Target == target && e.Succeeded == false);
        var caution = retry || failedBefore ? "\n\nブラウザで取得中または保存済みでないことを確認してください。" :
            file.Flag("saved") ? "\n\n以前の保存記録があります。保存先が接続されていることを確認してください。" : "";
        if (!await ConfirmLive(retry ? "この 1 件を再試行しますか？" : "拡張機能で1件ダウンロードしますか？",
            $"{title}\n{file.Text("variation")}　{file.Text("file")}\n配布 ID　{target.DownloadId}\n保存先　{folder}" + caution,
            retry ? "再試行" : "ダウンロード"))
        {
            returnToDownloads?.Invoke(target, false);
            return;
        }
        if (!await DownloadReady(target, folder, retry)) return;
        var entry = BeginDownload(target, title, file);
        try
        {
            await Host.Send(new JsonObject { ["op"] = "download", ["id"] = id, ["variation"] = file.Text("variation"),
                ["file"] = file.Text("file"), ["downloadId"] = file.Text("downloadId"),
                ["confirmed"] = true, ["folder"] = folder, ["retry"] = retry });
            FinishDownload(entry, DownloadOutcome.Done);
        }
        catch (InvalidOperationException error)
        {
            FinishDownload(entry, DownloadJournal.Failure(error.Message, entry.Outcome == DownloadOutcome.Moving));
            if (entry.Outcome != DownloadOutcome.Gone) DownloadRecoveryNotice(entry);
            await ReloadLive();
            if (entry.Outcome == DownloadOutcome.Gone) await ReviewReplacedDownload(entry);
            return;
        }
        catch
        {
            FinishDownload(entry, DownloadOutcome.Unknown);
            DownloadRecoveryNotice(entry);
            throw;
        }
        await ReloadLive();
        await DownloadCompletedNotice(entry);
        // Recovery, staging and warning notices must remain unobscured.
        if (entry.Succeeded == true && entry.Warning.Length == 0 && downloads.Contains(entry))
            returnToDownloads?.Invoke(target, true);
    }

    private async Task DownloadCompletedNotice(DownloadEntry entry)
    {
        var owner = client;
        if (!downloads.Contains(entry) || entry.Succeeded != true) return;
        const string fallback = "配布ファイルを1件ダウンロードし、保存先に整理しました。";
        JsonElement files;
        try { files = await Request("files", entry.Id); }
        catch (InvalidOperationException)
        {
            if (owner == client && downloads.Contains(entry) && entry.Succeeded == true)
            {
                entry.Warning = "現在の保存状況を確認できませんでした。";
                LiveMessage(fallback + " 保存状況はダウンロード履歴で確認してください。",
                    actions: [new("ダウンロード履歴を見る", ReturnToDownload(entry.Target))]);
            }
            return;
        }
        if (owner != client || !downloads.Contains(entry) || entry.Succeeded != true) return;
        if (entry.Target.Resolve(files.EnumerateArray(), out var file) != DownloadMatch.Saved ||
            SavedDownload.From(entry.Target, file) is not { } saved)
        {
            entry.Warning = "保存先と版をダウンロード履歴で確認してください。";
            LiveMessage(fallback, actions: [new("ダウンロード履歴を見る", ReturnToDownload(entry.Target))]);
            return;
        }
        entry.Bind(file);
        SavedDownloadNotice(entry, saved, " をライブラリに移しました。");
    }

    private void SavedDownloadNotice(DownloadEntry entry, SavedDownload saved, string result)
    {
        void Open(bool unity) => LiveWork(unity ? "Unityで開く" : "保存先を開く",
            () => OpenSavedDownload(entry, saved, unity), compact: true);
        NoticeCommand reveal = new("保存先を開く", () => Open(false));
        LiveMessage(InspectionDisplay.Label((entry.Variation + "　" + entry.File).Trim()) + result,
            actions: saved.CanUnityOpen ? [new("Unityで開く", () => Open(true)), reveal] : [reveal]);
    }

}
