using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private DesktopHost Host => client.Host ?? throw new InvalidOperationException("連携ライブラリを開いてください。");
    private bool ExtensionEnabled => client.Host?.Listening == true;
    private bool liveJob, externalChange;
    private string liveOperation = "";
    private string liveFolder = "";
    private JsonElement[] hiddenProjects = [];
    private UnityIndexRefresh? previewInstalls, visibleContents;

    internal void Shutdown()
    {
        inspectionIndex.Stop();
        inspectionDetails?.Stop();
        visibleContents?.Stop();
        visibleProjectCounts?.Stop();
        ClearLargePreview();
        successTimer.Stop();
        downloadChecksStopped = true;
        downloadCheckTimer.Stop();
        downloadRevision++;
        recheckDownloads = refreshRecoveredFiles = false;
        assetTimer.Stop();
        FlushPreferences();
        client.Host?.Dispose();
    }

    private void ReportDownloadProgress(string phase, long? reportedReceived, long? reportedTotal)
    {
        if (!liveJob || phase is not ("queued" or "receiving" or "moving") ||
            downloads.FirstOrDefault() is not { Succeeded: null } entry) return;
        // A late byte update cannot turn a placement back into a transfer.
        if (entry.Outcome == DownloadOutcome.Moving && phase != "moving") return;
        var (received, total) = new DownloadBytes(entry.Received, entry.Total).Apply(phase, reportedReceived, reportedTotal);
        var message = phase == "queued" ? "順番待ち" : phase == "moving" ? "保存先に整理しています…" :
            total > 0 ? $"ダウンロード中　{FormatSize(received)} / {FormatSize(total)}" : $"ダウンロード中　{FormatSize(received)}";
        if (Notice.Severity == InfoBarSeverity.Informational) Notice.Message = message;
        SetDownloadProgress(entry, phase, message, received, total);
    }

    private LibraryClient CreateLiveClient()
    {
        var queue = DispatcherQueue;
        var host = new DesktopHost();
#if WINDOWS
        // Read the latest value on the dispatcher. A queued change from a
        // stopped session must not put its label back on the new icon.
        int trayQueued = 0;
        host.SyncTrayChanged += () =>
        {
            if (Interlocked.Exchange(ref trayQueued, 1) != 0) return;
            if (!queue.TryEnqueue(() =>
            {
                Interlocked.Exchange(ref trayQueued, 0);
                if (client.Host == host) Presence?.SetSyncSummary(host.SyncTrayLabel);
            })) Interlocked.Exchange(ref trayQueued, 0);
        };
#endif
        host.SyncNoticeChanged += pending => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            if (pending == null) RetireSyncAlerts(host);
            else ScheduleSyncAlert(host, pending);
        });
        // Thousands of products may finish before the next frame. Read the
        // latest snapshot on the UI thread and never queue one draw per item.
        int queued = 0;
        host.ClassificationChanged += () =>
        {
            if (Interlocked.Exchange(ref queued, 1) != 0) return;
            if (!queue.TryEnqueue(() =>
            {
                Interlocked.Exchange(ref queued, 0);
                if (client.Host == host) ShowClassification();
            })) Interlocked.Exchange(ref queued, 0);
        };
        host.Progress += (job, current, total, state) => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            if (job == "booth-purchases" && !purchaseRead.CanStop) return;
            if (job == "scan")
            {
                if (scanningLibrary && liveJob && state == "running" && Notice.Severity == InfoBarSeverity.Informational)
                    Notice.Message = total > 0 ? $"商品と照合しています　{current:N0} / {total:N0}" :
                        current > 0 ? $"フォルダを調べています　{current:N0} 件" : "フォルダを調べています…";
                return;
            }
            // MoveHistoryDialog owns both the per-project progress and the result.
            if (job == "local-history-move") return;
            // Background Unity captures use a per-project job id. Their
            // progress must not replace an unrelated foreground operation.
            if (job.StartsWith("local-history-", StringComparison.Ordinal) && job.Contains(':')) return;
            if (job == "inspection-manual")
            {
                if (state == "running") inspectionProgress?.Invoke(current, total);
                return;
            }
            if (job == "unity-prepare")
            {
                if (state == "running") unityPreparationProgress?.Invoke(current, total);
                return;
            }
            if (job is "assetUpdates" or "autoUpdates")
            {
                AssetProgress(job, current, total, state);
                return;
            }
            if (job == "trial-transfer" && zipTransferId != null)
            {
                if (state != "running" || !TrialZipCancel.IsEnabled) return;
                TrialProgress.IsIndeterminate = total == 0;
                TrialProgress.Maximum = Math.Max(total, 1);
                TrialProgress.Value = current;
                if (total > 0) TrialStatus.Text = $"{TrialTitle.Text}　{current:N0} / {total:N0}";
                return;
            }
            if (job == "trial")
            {
                if (!trialPreparing || state != "running" || TrialWelcome.Visibility != Visibility.Visible) return;
                TrialProgress.IsIndeterminate = total == 0;
                TrialProgress.Maximum = Math.Max(total, 1);
                TrialProgress.Value = current;
                TrialStatus.Text = $"ライブラリを準備しています　{current:N0} / {total:N0}";
            }
            else if (liveJob && state == "running" && Notice.Severity == InfoBarSeverity.Informational)
                Notice.Message = total > 0 ? $"{liveOperation}　{current:N0} / {total:N0}" :
                    current > 0 ? $"{liveOperation}　{current:N0} 件" : liveOperation.TrimEnd('…') + "…";
        });
        int agentQueued = 0;
        host.AgentTransfersChanged += () =>
        {
            if (Interlocked.Exchange(ref agentQueued, 1) != 0) return;
            if (!queue.TryEnqueue(() =>
            {
                Interlocked.Exchange(ref agentQueued, 0);
                if (client.Host == host) UpdateDownloadRail();
            })) Interlocked.Exchange(ref agentQueued, 0);
        };
        host.DownloadProgress += (phase, received, total) => queue.TryEnqueue(() =>
        {
            if (client.Host == host) ReportDownloadProgress(phase, received, total);
        });
        host.ConnectionChanged += () => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            ScheduleDownloadCheck();
            ObserveAssetUpdates();
            if (route.Kind != Screen.Import || busy) RefreshBridge();
            if (!busy) RefreshBooth();
        });
        host.OpenRequested += () => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            openPending = true;
            OpenFromExtension();
        });
        host.InspectionIndexChanged += () => queue.TryEnqueue(() =>
        {
            if (client.Host == host) ScheduleInspectionRefresh(host);
        });
        host.UnityIndexChanged += () => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            _ = previewInstalls?.Changed();
            _ = avatarInstalls?.Changed();
            _ = visibleContents?.Changed();
            client.Discovery.CountsPending = true;
            _ = visibleProjectCounts?.Changed();
        });
        host.Changed += () => queue.TryEnqueue(() =>
        {
            if (client.Host != host) return;
            externalChange = true;
            ScheduleDownloadCheck();
            // A batch may update hundreds of products. Refresh once on completion.
            if (checkingAssets) return;
            ObserveAssetUpdates();
            if (!busy) { OfferRefresh(); RefreshBooth(); }
        });
        var folder = IsTrial ? DesktopHost.TrialDirectory : Path.GetDirectoryName(new LibraryClient().DatabasePath)!;
        var live = new LibraryClient(folder) { Host = host };
        return live;
    }

    internal event Action? ActivationRequested;
    private bool openPending;

    private void OpenFromExtension()
    {
        if (!openPending || client.Host == null || busy) return;
        openPending = false;
        LiveWork("連携先を確認", async () =>
        {
            var pending = !IsTrial || Host.Listening ? await Request("pending") : default;
            if (pending.Text("route") == "" && (pending.ValueKind != JsonValueKind.Object ||
                pending.GetProperty("unity").ValueKind == JsonValueKind.Null))
            {
                if (!IsTrial || !(await Request("editorStatus")).Flag("enabled")) return;
                pending = await Host.Send(new JsonObject { ["op"] = "editorDrafts", ["takeRoute"] = true });
                if (pending.Text("route") == "")
                {
                    if (pending.Rows("drafts") is { Length: > 0 } drafts)
                    {
                        ActivationRequested?.Invoke();
                        await ReviewEditorDrafts(drafts);
                    }
                    return;
                }
            }
            ActivationRequested?.Invoke();
            await ReloadLive();
            switch (pending.Text("route").Split('/'))
            {
                case ["#", "avatar", var key]:
                    if (workspace.State.Avatars.FirstOrDefault(a => a.Id == Uri.UnescapeDataString(key)) is { } avatar)
                        OpenAvatar(avatar);
                    break;
                case ["#", "projects", var project]:
                    await UpdateProjects(await Request("projects"));
                    OpenProject(project);
                    break;
                case ["#", "assets" or "worlds" or "import", "item", var id]:
                    if (workspace.State.Items.Concat(workspace.State.Worlds).Any(a => a.Id == id)) OpenProduct(id);
                    else Navigate(new(Screen.Import));
                    break;
            }
            if (pending.TryGetProperty("unity", out var unity) && unity.ValueKind == JsonValueKind.Object)
                await UnityImport(unity.Text("boothId"), unity.Text("path"), allowDirect: false);
        });
    }

    private async void OfferRefresh(bool onStartup = false)
    {
        if (client.Host is not { } host || ImportCheckVisible || currentNotice?.Value.Actions.Length > 0) return;
        if (!onStartup)
        {
            LiveMessage("ライブラリが更新されました。", InfoBarSeverity.Informational);
            Notice.ActionButton = LiveButton("再読み込み", () => LiveWork("一覧を更新", ReloadLive));
            Notice.ActionButton.Tag = client;
        }
        try
        {
            var count = (await Request("classificationQueue")).GetArrayLength();
            if (client.Host != host || busy || ImportCheckVisible || currentNotice?.Value.Actions.Length > 0 || count == 0 || (!onStartup && !externalChange) ||
                Notice.IsOpen && Notice.Severity == InfoBarSeverity.Error) return;
            LiveMessage($"取得した商品が {count:N0} 件、分類を待っています。", InfoBarSeverity.Informational);
            void Review() => LiveWork("取得した商品の分類", async () =>
            {
                await ReloadLive();
                await ReviewClassification();
            });
            Notice.ActionButton = LiveButton("分類を確認", Review);
            if (!onStartup) NotifyDesktop("取得した商品の分類", $"分類を待っている商品が {count:N0} 件あります。", Review);
        }
        catch (Exception) { /* A failed status check must leave the reload action available. */ }
    }

    private void LiveMessage(string message, InfoBarSeverity severity = InfoBarSeverity.Success,
        bool delivery = false, params NoticeCommand[] actions)
    {
        // An interrupted handoff has a dedicated scan-only recovery action.
        if (severity == InfoBarSeverity.Error && !delivery)
        {
            ShowError(message);
            return;
        }
        ShowResultNotice(message, severity, actions);
    }

    private void ShowResultNotice(string message, InfoBarSeverity severity, NoticeCommand[] actions, bool persist = false)
    {
        DeferImportCheck();
        SaveCurrentNotice(message);
        var expires = !persist && actions.Length > 0 && severity == InfoBarSeverity.Success
            ? Environment.TickCount64 + NoticeClock.WithAction : (long?)null;
        PresentNotice(new(message, new(client, severity, actions, Persist: persist), expires));
    }

    private static StackPanel LiveLine(params UIElement[] controls)
    {
        var line = new StackPanel { Spacing = 8, Orientation = Orientation.Horizontal };
        foreach (var control in controls) line.Children.Add(control);
        return line;
    }

    private Button LiveButton(string title, Action action)
    {
        var button = new Button { Content = title };
        button.Click += (_, _) => action();
        return button;
    }

    private Button Operation(string title, Func<Task> work, bool cancel = false) =>
        LiveButton(title, () => LiveWork(title, work, cancel));

    private async void LiveWork(string title, Func<Task> work, bool cancel = false, bool compact = false)
    {
        if (busy || client.Host == null) return;
        busy = liveJob = true;
        liveOperation = title;
        if (compact)
        {
            SaveCurrentNotice(null);
            DeferImportCheck();
            Notice.IsOpen = false;
            Notice.ClearValue(InfoBar.ActionButtonProperty);
            Notice.Severity = InfoBarSeverity.Informational;
            FileProgress.Visibility = Visibility.Visible;
        }
        else LiveMessage(title.TrimEnd('…') + "…", InfoBarSeverity.Informational);
        if (cancel) OfferJobCancellation();
        try
        {
            await work();
            if (Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false;
        }
        catch (Exception error)
        {
            LiveMessage(error is InvalidOperationException ? error.Message : "処理を完了できませんでした。接続と保存先を確認してください。", InfoBarSeverity.Error);
        }
        finally
        {
            if (compact) FileProgress.Visibility = Visibility.Collapsed;
            if (Notice.Severity == InfoBarSeverity.Informational && !ImportCheckVisible)
                Notice.ClearValue(InfoBar.ActionButtonProperty);
            liveJob = busy = false;
            ResumeNotices();
            // A transfer can finish while its flyout is open. Local file
            // resolution is deferred while a foreground job owns the host.
            refreshDownloads?.Invoke();
            RefreshBooth();
            if (openPending) DispatcherQueue.TryEnqueue(OpenFromExtension);
            else if (externalChange && Notice.Severity != InfoBarSeverity.Error) OfferRefresh();
        }
    }

    private async Task ReloadLive()
    {
        externalChange = false;
        var owner = client;
        var state = await owner.LoadAsync();
        if (owner != client) return;
        workspace.Update(state);
        if (route.Kind == Screen.Set && workspace.CurrentSet == null) SetSource(new(Screen.Sets));
        if (route.Kind != Screen.Projects) Refresh();
        else ProjectPages.RefreshList(owner, () =>
        {
            if (route.Kind == Screen.Projects && owner == client && workspace.State == state) Refresh();
        });
    }

    private Task<JsonElement> Request(string op, string? id = null) =>
        Host.Send(new JsonObject { ["op"] = op, ["id"] = id });

    private async Task<bool> ConfirmLive(string title, object body, string accept)
    {
        var dialog = Prompt(title, body, accept, true);
        return await dialog.ShowAsync() == ContentDialogResult.Primary;
    }

    private async Task Present(string title, UIElement content)
    {
        await new ContentDialog
        {
            Title = title, Content = new ScrollViewer { MaxHeight = 440, Content = content },
            XamlRoot = XamlRoot, CloseButtonText = "閉じる"
        }.ShowAsync();
    }

    private async Task Pair(bool renew)
    {
        if (renew && !await ConfirmLive("ペアリングコードを作り直しますか？", "接続済みの拡張機能は再接続が必要です。", "作り直す")) return;
        // Only the development host uses Pair as its explicit receiver start.
        var info = await Request(renew ? "renew" : IsTrial || ExtensionEnabled ? "pairingCode" : "connect");
        if (!IsPairingCode(info.Text("code"))) throw new InvalidOperationException("ペアリングコードを確認できませんでした。");
        var panel = new StackPanel { Spacing = 12 };
        panel.Children.Add(Paragraph("Chrome / Edge の LibManor 拡張機能にコードを貼り付けて、「接続する」を押します。"));
        var code = new TextBox { Header = "ペアリングコード", Text = info.Text("code"), IsReadOnly = true, FontSize = 22 };
        panel.Children.Add(code);
#if WINDOWS
        var copy = new Button { Content = "コードをコピー" };
        copy.Click += (_, _) =>
        {
            if (CopyProtectedPairingCode(code.Text))
            {
                copy.Content = "コピーしました";
                return;
            }
            code.SelectAll();
            copy.Content = "コピーできません。コードを選んでください";
        };
        panel.Children.Add(copy);
#endif
        panel.Children.Add(Paragraph("接続後の取り込み先はこのライブラリです。2.x に戻すときは、2.x のペアリングコードで再接続してください。"));
        await Present("ブラウザ拡張を接続", panel);
    }

    private void OfferJobCancellation()
    {
        Notice.ActionButton = LiveButton("中止", () =>
        {
            Host.Cancel();
            Notice.Message = "中止しています…";
            Notice.ClearValue(InfoBar.ActionButtonProperty);
        });
    }

    private async Task<bool> Walk(bool full, bool confirmed = false)
    {
        var owner = client;
        if (full && !confirmed && !await ConfirmLive("ライブラリをすべて再取得しますか？",
            "BOOTH の全ページを順番に確認します。途中で中止できます。", "全ページを再取得する")) return false;
        if (owner != client) return false;
        var view = importView;
        JsonElement result;
        try
        {
            result = await Host.Send(new JsonObject { ["op"] = "library", ["full"] = full });
        }
        catch
        {
            view?.RecordWalk("読み込み結果を確認できませんでした。拡張機能の接続と「記録」の未送信分を確認してください。", true);
            throw;
        }
        var notice = result.Text("notice");
        bool incomplete = result.Flag("cancelled") || notice != "";
        var done = result.Flag("cancelled") ? "中止しました。" :
            incomplete ? "読み込み結果を確認してください。" : "読み込みが完了しました。";
        var summary = $"追加 {result.Number("inserted")} 件、更新 {result.Number("updated")} 件";
        if (result.Number("linkedFiles") > 0) summary += $"、手元ファイル {result.Number("linkedFiles")} 件を結び付け";
        var checkedCounts = $"確認したページ {result.Number("pages")} 件・商品 {result.Number("products")} 件";
        // Keep only the known library notice from walker.js in the page.
        // A bridge can send arbitrary text, including a path or an address.
        const string truncated = "一覧が 200 ページを超えていたため、200 ページ目までで止めました。それより古いものは読んでいません";
        if (notice != "" && notice != truncated) notice = "一部のページを読み込めませんでした。拡張機能の「記録」を確認してください。";
        bool incremental;
        try { incremental = (await Request("status")).Flag("canIncremental"); }
        catch
        {
            var warning = notice == "" ? "" : notice + "\n";
            view?.RecordWalk($"{done} {summary}　{checkedCounts}\n{warning}次回の取得方法を確認できませんでした。接続を確認してください。", true);
            throw;
        }
        if (!incremental || (full && result.Flag("stoppedEarly")))
        {
            incomplete = true;
            done = (result.Flag("cancelled") ? "中止しました。" : "") + "次回もすべて取り込んでください。";
        }
        if (!full && !incomplete && !result.Flag("classifying") && result.Number("inserted") == 0 &&
            result.Number("updated") == 0 && result.Number("linkedFiles") == 0) summary = "新しい商品はありませんでした。";
        if (!full && result.Flag("stoppedEarly")) summary += "（登録済みまで確認）";
        if (result.Flag("classifying")) summary += "。未分類の商品の自動分類を依頼しました。";
        var receipt = $"{done} {summary}　{checkedCounts}";
        if (notice != "") receipt += "\n" + notice;
        view?.RecordWalk(receipt, incomplete);
        await ReloadLive();
        if (full && !incomplete && !result.Flag("stoppedEarly"))
            foreach (var entry in downloads.Where(e => e.Outcome == DownloadOutcome.Gone))
                entry.LibraryReread = true;
        LiveMessage($"{done} {summary} {notice}", incomplete ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
        return !incomplete && !result.Flag("stoppedEarly");
    }

    private bool scanningLibrary;
    private async Task ScanLibraryFolder(bool choose, bool disabled = false)
    {
        if (choose)
        {
            if (await PickImportPath(true) is not { Length: > 0 } path) return;
            var folder = LocalImportPath(path);
            var saved = await Host.Send(new JsonObject { ["op"] = "folder", ["path"] = folder });
            liveFolder = folder;
            disabled = saved.Flag("routeDisabled");
        }
        JsonElement result;
        scanningLibrary = true;
        try { result = await Request("scan"); }
        finally { scanningLibrary = false; }
        await ReloadLive();
        LiveMessage((disabled ? "保存先を変更し、自動整理をオフにしました。" : "") +
            $"{result.Number("indexed")} 件を調べ、{result.Number("linked")} 件を結び付けました。" +
            (result.Flag("truncated") ? "上限に達したため、一部のファイルは調査していません。" : ""),
            disabled || result.Flag("truncated") ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }

    // The import page still offers a standalone dialog. The settings page
    // uses the same host operation directly from its inline editor.
    private async Task SetRemoteFolder()
    {
        var owner = client;
        var config = await Request("status");
        var previous = config.Text("remote");
        var input = new TextBox { Header = "リモートのフォルダ", Text = previous, PlaceholderText = "共有フォルダのパス" };
        var panel = new StackPanel { Spacing = 10, MinWidth = 320 };
        panel.Children.Add(Paragraph("ネットワークドライブやマウントしたフォルダを選びます。配布ファイルの表示時にこの場所を確認します。"));
        panel.Children.Add(input);
        var browse = LiveButton("フォルダを選ぶ…", async () =>
        {
            try { if (await PickImportPath(true) is { Length: > 0 } path) input.Text = path; }
            catch { input.Header = "フォルダのパスを入力してください"; }
        });
        var clear = LiveButton("設定を解除", () => input.Text = "");
        clear.Visibility = If(previous.Length > 0);
        panel.Children.Add(LiveLine(browse, clear));
        panel.Children.Add(InspectorNote("ファイルのコピーは商品ごとの手動操作です。自動で同期したり、同名のファイルを上書きしたりしません。解除してもファイルは残ります。"));
        var dialog = Prompt("リモートライブラリ", panel, "保存");
        void Validate()
        {
            dialog.IsPrimaryButtonEnabled = input.Text.Trim() != previous;
            dialog.PrimaryButtonText = input.Text.Trim() == "" && previous.Length > 0 ? "解除する" : "保存";
        }
        input.TextChanged += (_, _) => Validate();
        Validate();
        if (await dialog.ShowAsync() != ContentDialogResult.Primary || client != owner) return;
        await SaveRemotePath(previous, input.Text.Trim());
    }

    private async Task SaveRemotePath(string previous, string remote, FolderDraft? draft = null)
    {
        var owner = client;
        var host = Host;
        await host.Send(new JsonObject { ["op"] = "remote", ["path"] = remote, ["previous"] = previous, ["confirmed"] = true });
        draft?.Reset(remote);
        fileSessions.Remove(owner);
        if (client != owner || owner.Host != host) return;
        await ReloadLive();
        LiveMessage(remote.Length == 0 ? "リモートの設定を解除しました。ファイルは残ります。" : "リモートライブラリを設定しました。商品の配布ファイルからコピーできます。");
    }

    private async Task ImportJson(ImportView view)
    {
        var owner = client;
        bool extractAfter = view.ExtractAfter;
        bool firstLibrary = view.Empty;
        string draft = view.Json;
        // A bridge refresh can rebuild the form while the host reads the preview.
        bool Current() => IsLoaded && owner == client && view == importView && ReferenceEquals(view.Owner, route) &&
            view.Json == draft && view.ExtractAfter == extractAfter;
        if (!Current()) return;
        var input = (await ReadImport(draft)).TrimStart('\uFEFF');
        if (!Current()) return;
        var preview = await Host.Send(new JsonObject { ["op"] = "jsonPreview", ["json"] = input });
        if (!Current()) return;
        var source = PastedJson(draft) ? "貼り付けた JSON" : InspectionDisplay.Label(Path.GetFileName(LocalImportPath(draft)));
        var examples = preview.Rows("examples");
        var warnings = preview.Rows("warnings");
        var mode = extractAfter ? "追加・更新があれば未分類の商品を分類します。" : "読み込み後の分類は行いません。";
        var summary = new StackPanel { Spacing = 8 };
        summary.Children.Add(Paragraph(source));
        summary.Children.Add(Paragraph($"商品 {preview.Number("count"):N0} 件　スキップ {preview.Number("skipped"):N0} 件"));
        summary.Children.Add(InspectorNote(mode + " 配布ファイルはダウンロードしません。"));
        foreach (var detail in warnings) summary.Children.Add(Paragraph(detail.GetString() ?? ""));
        if (examples.Length > 0)
        {
            summary.Children.Add(InspectorNote($"商品名（先頭 {examples.Length} 件）"));
            foreach (var example in examples)
                summary.Children.Add(Paragraph(InspectionDisplay.Label(example.GetString() ?? ""), 13));
        }
        if (!await ConfirmLive(IsTrial ? "試用版に取り込む" : "連携ライブラリに取り込む",
            new ScrollViewer { MaxHeight = 345, Content = summary }, "取り込む") || !Current()) return;
        var report = await Host.Send(new JsonObject { ["op"] = "json", ["json"] = input, ["extractAfter"] = extractAfter });
        if (client != owner) return;
        var result = report.GetProperty("result");
        if (view.Json == draft) view.Json = "";
        view.LastJson = $"追加 {result.Number("inserted"):N0} 件　更新 {result.Number("updated"):N0} 件　変更なし {result.Number("unchanged"):N0} 件";
        var unnamed = result.Number("unnamedDownloads");
        view.JsonDetails = $"スキップ {result.Number("skipped"):N0} 件　バリエーション {result.Number("variations"):N0} 件　ファイル情報 {result.Number("downloads"):N0} 件" +
            (unnamed > 0 ? $"（名前なし {unnamed:N0} 件）" : "");
        bool warning = report.Text("notice").Length > 0;
        if (warning) view.LastJson += "\n" + report.Text("notice");
        if (report.TryGetProperty("classification", out var stats) && stats.ValueKind == JsonValueKind.Object)
        {
            warning |= stats.Flag("cancelled");
            var processed = stats.Number("processed");
            view.LastJson += stats.Flag("cancelled") ? "\n分類を中止しました。" :
                processed == 0 ? "　追加の分類対象なし" : $"　読み込み後に分類 {processed:N0} 件";
            if (processed > 0)
                view.JsonDetails += $"\nカテゴリとタグで {stats.Number("boothSettled"):N0} 件、タイトルと説明で {stats.Number("ruleFilled"):N0} 件";
        }
        foreach (var detail in result.Rows("warnings").Take(3))
            view.LastJson += "\n" + detail.GetString();
        view.GuideAfterJson = firstLibrary && result.Number("inserted") > 0;
        if (view.GuideAfterJson) view.Go("import-existing-files");
        else if (view.First) view.Step = 2;
        else view.Target = "import-json";
        await ReloadLive();
        LiveMessage(view.LastJson, warning || result.Rows("warnings").Length > 0 ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }

    private async Task SaveThumbnails()
    {
        var count = await Request("thumbnails");
        await ReloadLive();
        LiveMessage($"サムネイルを {count.GetInt32()} 件保存しました。");
    }

    private async Task ResolveKnowledge()
    {
        if (!await ConfirmLive("辞書の変更を反映しますか？", "手動で固定した対応先を残して再確認します。", "反映")) return;
        var result = await Request("resolve");
        await ReloadLive();
        LiveMessage($"{result.GetInt32()} 件を処理しました。");
    }

    private async Task RegisterFree(ImportView view)
    {
        var result = await Host.Send(new JsonObject { ["op"] = "free", ["url"] = view.Url.Trim() });
        var id = result.Text("id");
        var title = $"商品 {id}";
        view.Url = "";
        view.Free = false;
        await ReloadLive();
        LiveMessage(result.Flag("existing") ? $"{title} は登録済みです。" : $"{title} を無料商品として登録しました。「まとめて分類」で分類できます。",
            actions: [result.Text("kind") == "free"
                ? new(FindFreeFiles, () => LiveWork(FindFreeFiles, () => LookupFiles(id, title, "free")))
                : new("配布ファイル", () => LiveWork("配布ファイル", () => FileActions(id, title)))]);
    }

    private async Task ClassifyLive(ClassificationTarget target)
    {
        if (target == ClassificationTarget.All && !await ConfirmLive("すべて再分類しますか？", "手動で固定した項目を残し、自動分類を更新します。", "再分類する")) return;
        if (target == ClassificationTarget.Stale)
        {
            var count = ClassificationWork.Read(await Request("status")).Stale;
            if (count <= 0) { LiveMessage("古い分類の商品はありません。"); return; }
            if (!await ConfirmLive("古い分類を再分類しますか？",
                $"古い分類ルールで分類された {count:N0} 件を再分類します。手動で固定したカテゴリや対応アバターは維持します。", "再分類する")) return;
        }
        var mode = target switch
        {
            ClassificationTarget.Unclassified => "unclassified", ClassificationTarget.Stale => "stale",
            ClassificationTarget.All => "all", _ => throw new InvalidOperationException("分類対象を選んでください。")
        };
        if (Host.Classification is { Running: true }) return;
        var result = await Host.Send(new JsonObject { ["op"] = "reclassify", ["target"] = mode });
        // Manual runs have a detailed result notice. Keep the band for automatic runs.
        if (result.Flag("cancelled") && Host.Classification is { State: "cancelled" } stopped)
        {
            dismissedClassification = stopped;
            ShowClassification();
        }
        await ReloadLive();
        LiveMessage(ClassificationDisplay.Summary(result),
            result.Flag("cancelled") ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }
}
