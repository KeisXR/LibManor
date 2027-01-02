using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private string DownloadHistoryPath => Path.Combine(Path.GetDirectoryName(client.DatabasePath)!, "uno-live.downloads.json");
    private bool downloadHistoryError;
    private readonly DispatcherTimer downloadCheckTimer = new() { Interval = TimeSpan.FromMilliseconds(500) };
    private bool recheckDownloads, refreshRecoveredFiles, checkingDownloads, downloadChecksStopped;
    private int downloadRevision;

    private void ScheduleDownloadCheck()
    {
        // A browser can finish placing the file after the bridge stopped waiting.
        // Collapse a burst of library and connection events into one local check.
        if (downloadChecksStopped || (!downloads.Any(e => e.Succeeded != true) && !refreshRecoveredFiles)) return;
        downloadRevision++;
        recheckDownloads = true;
        downloadCheckTimer.Stop();
        downloadCheckTimer.Start();
    }

    private async void CheckDownloadChanges(object? sender, object e)
    {
        if (checkingDownloads || busy || checkingAssets) return;
        downloadCheckTimer.Stop();
        if (!ready || downloadChecksStopped || client.Host == null) return;
        var owner = client;
        int revision = downloadRevision;
        bool Current() => owner == client && revision == downloadRevision && ready && !busy && !checkingAssets;
        checkingDownloads = true;
        try
        {
            if (recheckDownloads)
            {
                recheckDownloads = false;
                if (refreshDownloads != null)
                {
                    refreshDownloads();
                    return;
                }
                await ResolveDownloads(() => Current() && refreshDownloads == null, failedOnly: true);
                if (owner != client) return;
                UpdateDownloadCount();
                if (!Current())
                {
                    ScheduleDownloadCheck();
                    return;
                }
            }
            if (!refreshRecoveredFiles || refreshDownloads != null) return;
            // Do not rebuild an editor, replace a newer load, or interrupt IME input.
            if (editingSetId != null || !(IsExplorer || route.Kind == Screen.Search))
            {
                refreshRecoveredFiles = false;
                return;
            }
            if (composingSearch || ExplorerInput.Composing) return;
            var previous = workspace.State;
            var page = route;
            var state = await owner.LoadAsync();
            if (!Current() || page != route || !ReferenceEquals(previous, workspace.State) ||
                refreshDownloads != null || editingSetId != null || composingSearch || ExplorerInput.Composing) return;
            refreshRecoveredFiles = externalChange = false;
            workspace.Update(state);
            Refresh();
            if (Notice.IsOpen && Notice.ActionButton?.Tag is LibraryClient source && source == owner)
                Notice.IsOpen = false;
        }
        catch (Exception error) when (error is IOException or InvalidOperationException or JsonException)
        {
            if (owner == client && !downloadChecksStopped)
            {
                refreshRecoveredFiles = false;
                externalChange = true;
                if (!busy) OfferRefresh();
            }
        }
        finally
        {
            checkingDownloads = false;
            if (!downloadChecksStopped && owner == client && refreshRecoveredFiles && refreshDownloads == null)
                downloadCheckTimer.Start();
        }
    }

    private void RestoreDownloads()
    {
        downloadCheckTimer.Stop();
        downloadRevision++;
        recheckDownloads = refreshRecoveredFiles = false;
        downloads.Clear();
        downloadHistoryError = false;
        if (client.Host == null) return;
        try
        {
            foreach (var saved in DownloadJournal.Read(DownloadHistoryPath))
            {
                var title = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(p => p.Id == saved.Target.Id)?.Title;
                downloads.Add(new DownloadEntry(saved.Target, title ?? $"商品 ID　{saved.Target.Id}", saved.Outcome)
                    { Previous = true });
            }
            ScheduleDownloadCheck();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidDataException)
        {
            downloadHistoryError = true;
        }
    }

    private bool SaveDownloads()
    {
        if (client.Host == null) return false;
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(DownloadHistoryPath)!);
            DownloadJournal.Save(DownloadHistoryPath, downloads.Select(e => new DownloadRecord(e.Target, e.Outcome)));
            downloadHistoryError = false;
            return true;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            downloadHistoryError = true;
            return false;
        }
    }

    // Request local file registrations only. Never enqueue an extension command
    // on startup, even if a previous hand-off succeeded just before shutdown.
    private async Task ResolveDownloads(Func<bool> current, bool failedOnly = false,
        Dictionary<DownloadEntry, SavedDownload>? saved = null, Action<DownloadEntry>? rowChecked = null,
        DownloadIdentity? priority = null)
    {
        if (client.Host is not { } host) return;
        bool changed = false;
        // Returning from setup or a notification should not wait for every
        // unrelated product on a slow drive. Keep the visible order unchanged.
        var groups = downloads.Where(e => e.Succeeded.HasValue && (!failedOnly || e.Succeeded == false))
            .GroupBy(e => e.Id).OrderByDescending(group => group.Key == priority?.Id).ToArray();
        foreach (var group in groups)
        {
            if (host != client.Host || busy || !current()) break;
            try
            {
                var files = (await Request("files", group.Key)).EnumerateArray().ToArray();
                if (host != client.Host || busy || !current()) break;
                foreach (var entry in group.Where(downloads.Contains))
                {
                    var match = entry.Target.Resolve(files, out var file);
                    entry.Bind(file);
                    var local = match == DownloadMatch.Saved ? SavedDownload.From(entry.Target, file) : null;
                    if (match == DownloadMatch.Saved && local == null) match = DownloadMatch.CheckStorage;
                    if (saved != null && local != null) saved[entry] = local;
                    if (match == DownloadMatch.Saved && entry.Succeeded == false)
                    {
                        entry.Outcome = DownloadOutcome.Done;
                        changed = true;
                    }
                    entry.Warning = match switch
                    {
                        DownloadMatch.Changed => "配布情報が変わりました。対象の版を選び直してください。",
                        DownloadMatch.CheckStorage => "保存記録があります。保存先の接続とファイルを確認してください。",
                        DownloadMatch.Available when entry.Succeeded == true => "現在の保存先にファイルが見つかりません。",
                        _ => ""
                    };
                }
            }
            catch (Exception e) when (e is InvalidOperationException or JsonException or IOException)
            {
                if (host != client.Host || !current()) break;
                foreach (var entry in group.Where(downloads.Contains))
                {
                    saved?.Remove(entry);
                    entry.Warning = "現在の保存状況を確認できませんでした。";
                }
            }
            if (rowChecked != null && current())
                foreach (var entry in group.Where(downloads.Contains)) rowChecked(entry);
        }
        if (changed && host == client.Host && !downloadChecksStopped)
        {
            SaveDownloads();
            refreshRecoveredFiles = true;
            if (!checkingDownloads && refreshDownloads == null) downloadCheckTimer.Start();
        }
    }

    // A completed transfer can outlive a moved file or a replaced edition.
    // Only offer the original edition when its full identity still resolves.
    private async Task ReviewDownloadFiles(DownloadEntry entry)
    {
        var owner = Host;
        var files = (await Request("files", entry.Id)).EnumerateArray().ToArray();
        if (!IsLoaded || client.Host != owner || !downloads.Contains(entry) || entry.Succeeded != true) return;
        var match = entry.Target.Resolve(files, out var file);
        if (match == DownloadMatch.Changed)
        {
            await FileActions(entry.Id, entry.Title,
                fileNotice: "以前の配布情報と一致しません。現在の版を選び直してください。");
            return;
        }
        await FileActions(entry.Id, entry.Title, [file], journalRow: entry.Target);
    }

    private void AlreadySaved(DownloadEntry entry, JsonElement file)
    {
        entry.Bind(file);
        if (SavedDownload.From(entry.Target, file) is not { } saved)
        {
            LiveMessage("この版には保存記録があります。保存先の接続とファイルを確認してください。",
                InfoBarSeverity.Warning, actions: [new("ダウンロード履歴を見る", ReturnToDownload(entry.Target))]);
            return;
        }
        entry.Warning = "";
        entry.Outcome = DownloadOutcome.Done;
        SaveDownloads();
        UpdateDownloadCount();
        SavedDownloadNotice(entry, saved, " はすでに保存されています。");
    }

    private async Task RecoverDownload(DownloadEntry entry, bool fromHistory = true)
    {
        if (!downloads.Contains(entry) || entry.Succeeded != false) return;
        var owner = Host;
        var navigation = productNavigation;
        bool Current() => IsLoaded && client.Host == owner && navigation == productNavigation &&
            downloads.Contains(entry) && entry.Succeeded == false;
        // The history flyout closes to make room for the confirmation dialog.
        // Cancelling returns to the original attempt, without retrying it.
        // An inline retry keeps its own panel in place instead.
        void ReturnAfterCancel() => QueueDownloadReturn(() =>
        {
            if (fromHistory && Current()) ShowDownloads(entry.Target);
        });
        var rows = (await Request("files", entry.Id)).EnumerateArray().ToArray();
        if (!Current()) return;
        var match = entry.Target.Resolve(rows, out var file);
        if (match == DownloadMatch.Saved)
        {
            AlreadySaved(entry, file);
            return;
        }
        entry.Bind(file);
        if (entry.Outcome == DownloadOutcome.Gone && match != DownloadMatch.CheckStorage)
        {
            await ReviewReplacedDownload(entry);
            return;
        }
        if (match == DownloadMatch.Changed || match == DownloadMatch.CheckStorage)
        {
            var reason = match == DownloadMatch.CheckStorage ? "保存記録があります。保存先が接続されていることを確認してください。" :
                "以前の配布情報を確認できません。ファイルを選び直してください。";
            int choice = await PickOne("配布ファイルを確認", ["配布ファイルを見る", "インポートで購入ライブラリを確認"], "開く", -1, reason);
            if (!Current()) return;
            if (choice == 0) await FileActions(entry.Id, entry.Title,
                match == DownloadMatch.CheckStorage ? [file] : null, journalRow: entry.Target);
            else if (choice == 1) OpenDownloadSetup(entry.Target, new(Screen.Import, "import-library-walk"));
            else ReturnAfterCancel();
            return;
        }
        var config = await Request("status");
        if (!Current()) return;
        // Local staging recovery needs the receiver, but not a running browser.
        if (config.Flag("listening") && await HasStagedDownload(entry.Id, ReturnAfterCancel)) return;
        if (!Current()) return;
        var requirement = DownloadSetup.Check(config, file, entry.Target);
        if (requirement != DownloadRequirement.Ready)
        {
            // Resolve above has already excluded manual and ambiguous files.
            DownloadRecoveryNotice(entry, requirement);
            return;
        }
        await DownloadSelectedFile(entry.Id, entry.Title, file, config, retry: true, returnToDownloads: (target, saved) =>
        {
            if (!saved && target == entry.Target) ReturnAfterCancel();
        });
    }

    private void OpenDownloadSetup(DownloadIdentity target, Route destination)
    {
        // The user may have switched tabs since navigating to the same anchor.
        // Revisit it and retain a Back entry even when the route hasn't changed.
        void Reopen()
        {
            if (destination.Kind == Screen.Import) importView?.Go(destination.Key);
        }
        Navigate(destination, destination == route ? Reopen : null, journalRow: target);
    }

    private void RetireDownloadWarnings()
    {
        // A delayed placement, dismissal or new attempt supersedes only this
        // attempt's warning. Other editions and unrelated notices stay queued.
        bool Expired(NoticePayload value) => value.Download is { } row &&
            (value.Owner != client || row.Succeeded != false || !downloads.Contains(row));
        notices.RemoveWhere(Expired);
        if (currentNotice is { } current && Expired(current.Value)) Notice.IsOpen = false;
    }

    private void DownloadRecoveryNotice(DownloadEntry entry, DownloadRequirement? blocked = null)
    {
        if (!IsLoaded || !downloads.Contains(entry) || entry.Succeeded != false) return;
        var requirement = blocked ?? (entry.Outcome switch
        {
            DownloadOutcome.Folder or DownloadOutcome.Placement => DownloadRequirement.Folder,
            DownloadOutcome.Routing when ExtensionEnabled => DownloadRequirement.Routing,
            _ => DownloadRequirement.Connection
        });
        var (hint, label, destination) = DownloadDestination(requirement);
        var name = entry.File == "" ? $"配布 ID　{entry.Target.DownloadId}" :
            InspectionDisplay.Label((entry.Variation + "　" + entry.File).Trim());
        // A newly detected blocker takes precedence over the previous failure.
        bool verifyBooth = !blocked.HasValue && entry.Outcome is DownloadOutcome.Login or DownloadOutcome.Age;
        var message = name + "\n" + (blocked.HasValue
            ? hint + "確認後、履歴に戻って「再試行」を押してください。"
            : verifyBooth
            ? entry.Status + "　拡張機能を接続したブラウザで確認後、ダウンロード履歴から「再試行」を押してください。"
            : entry.Status + "　再取得の前にブラウザのダウンロード履歴と整理待ちを確認してください。");
        var actions = new List<NoticeCommand>
        {
            new(label, () => OpenDownloadSetup(entry.Target, destination)),
            new("ダウンロード履歴を見る", ReturnToDownload(entry.Target))
        };
        if (verifyBooth && entry.Target.Valid)
            actions.Insert(0, new("BOOTH の商品ページを開く", () =>
            {
                if (downloads.Contains(entry) && entry.Succeeded == false) OpenBoothProduct(new Asset { Id = entry.Id });
            }));
        else if (!blocked.HasValue && ExtensionEnabled)
            actions.Insert(0, new("この商品の整理待ち", () =>
            {
                if (ExtensionEnabled) LiveWork("整理待ちを確認", () => StagedDownloadsFor(entry.Id));
                else OpenDownloadSetup(entry.Target, new(Screen.Import, "import-pairing-code"));
            }));
        DeferImportCheck();
        SaveCurrentNotice(message);
        notices.RemoveWhere(value => value.Download == entry);
        PresentNotice(new(message, new(client, InfoBarSeverity.Warning, actions.ToArray(), Download: entry)));
    }

    // The old download ID is no longer a safe way to choose a replacement.
    // Only refresh metadata here. The user picks a new file in the normal files tab.
    private async Task ReviewReplacedDownload(DownloadEntry entry)
    {
        var owner = client;
        bool Current() => owner == client && !downloadChecksStopped && downloads.Contains(entry) &&
            entry.Outcome == DownloadOutcome.Gone;
        if (!Current()) return;
        if (!entry.LibraryReread)
        {
            var status = await Request("status");
            if (!Current()) return;
            bool connected = status.Flag("listening") && status.GetProperty("integration").Flag("extensionBridgeConnected");
            var name = entry.File == "" ? $"配布 ID　{entry.Target.DownloadId}" : entry.File;
            var explanation = connected
                ? "BOOTH の購入ライブラリを全ページ読み直し、この商品のファイルを表示します。ダウンロードするファイルは後で選べます。"
                : "購入ライブラリを読み直すにはブラウザの拡張機能を接続し、履歴から「配布情報を確認」を選んでください。";
            var prompt = Prompt("このアセットを更新しますか？",
                Paragraph($"{entry.Title}\n{entry.Variation}　{name}\n\nBOOTH でファイルが差し替えられた可能性があります。{explanation}"),
                connected ? "ライブラリを読み直す" : "接続を確認", true);
            prompt.SecondaryButtonText = "現在のファイルを見る";
            var answer = await prompt.ShowAsync();
            if (!Current() || answer == ContentDialogResult.None) return;
            if (answer == ContentDialogResult.Primary)
            {
                if (!connected)
                {
                    OpenDownloadSetup(entry.Target, new(Screen.Import, "import-pairing-code"));
                    return;
                }
                liveOperation = "購入ライブラリを読み直しています";
                LiveMessage(liveOperation + "…", InfoBarSeverity.Informational);
                OfferJobCancellation();
                if (!await Walk(true, confirmed: true) || !Current()) return;
            }
        }
        var item = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == entry.Id);
        if (item == null)
        {
            LiveMessage("商品が一覧に見つかりません。インポート画面で取り込み結果と除外設定を確認してください。",
                InfoBarSeverity.Warning, actions: [new("インポートを開く", () => Navigate(new(Screen.Import)))]);
            return;
        }
        ShowPanelProduct(item, Panel.Files, file: "");
    }

    private async Task<bool> DownloadReady(DownloadIdentity target, string folder, bool retry)
    {
        var owner = Host;
        // The same interrupted edition can be picked again from the product
        // or from history. Only explicit recovery sets the host's retry flag.
        var previous = downloads.Find(e => e.Target == target && e.Succeeded == false);
        bool Current() => IsLoaded && client.Host == owner &&
            (!retry || previous != null && downloads.Contains(previous) && previous.Succeeded == false);
        if (!Current()) return false;
        var config = await Request("status");
        if (!Current()) return false;
        bool disconnected = !config.Flag("listening") || !config.GetProperty("integration").Flag("extensionBridgeConnected");
        bool changedFolder = folder.Length == 0 || config.Text("folder") != folder;
        if (disconnected || changedFolder || !config.Flag("routeDownloads"))
        {
            var requirement = disconnected ? DownloadRequirement.Connection :
                changedFolder ? DownloadRequirement.Folder : DownloadRequirement.Routing;
            if (previous != null)
            {
                DownloadRecoveryNotice(previous, requirement);
                return false;
            }
            // First attempt: no journal row exists because nothing was sent.
            var (hint, label, destination) = DownloadDestination(requirement);
            if (requirement == DownloadRequirement.Folder && config.Text("folder") != "")
                hint = "保存先が変更されました。現在の保存先を確認してください。";
            LiveMessage("ダウンロードは開始していません。" + hint, InfoBarSeverity.Warning,
                actions: [new(label, () =>
                {
                    if (destination.Kind == Screen.Import) ShowConnectionSettings();
                    else Navigate(destination);
                })]);
            return false;
        }
        if (await HasStagedDownload(target.Id)) return false;
        if (!Current()) return false;
        var files = (await Request("files", target.Id)).EnumerateArray().ToArray();
        if (!Current()) return false;
        var match = target.Resolve(files, out var file);
        if (match == DownloadMatch.Available || !retry && match == DownloadMatch.CheckStorage) return true;
        if (match == DownloadMatch.Saved)
        {
            if (downloads.Find(e => e.Target == target) is { } entry) AlreadySaved(entry, file);
            else LiveMessage("この版のファイルはすでに保存されています。");
            return false;
        }
        var reason = match == DownloadMatch.Changed
            ? "配布情報が変わりました。ファイルと版を選び直してください。"
            : "このファイルには保存記録があります。保存先の接続を確認してください。";
        if (previous == null) throw new InvalidOperationException(reason);
        LiveMessage(reason, InfoBarSeverity.Warning,
            actions: [new("履歴で保存状況を確認", ReturnToDownload(previous.Target))]);
        return false;
    }

    private async Task<bool> HasStagedDownload(string productId, Action? cancelled = null)
    {
        // Staging cannot disambiguate editions. Never infer an edition from a filename.
        var count = (await Request("staged")).EnumerateArray().Count(s => s.Text("boothId") == productId);
        if (count == 0) return false;
        if (await ConfirmLive("整理待ちのファイルがあります",
            $"同じ商品に整理待ちのファイルが {count:N0} 件あります。再取得の前に、移動できるか確認してください。",
            "整理待ちを確認")) await StagedDownloadsFor(productId);
        else cancelled?.Invoke();
        return true;
    }

    private async Task ReconcilePlacement(string id)
    {
        var entries = downloads.Where(e => e.Id == id && e.Succeeded == false).ToArray();
        if (entries.Length == 0) return;
        try
        {
            var files = (await Request("files", id)).EnumerateArray().ToArray();
            foreach (var entry in entries)
            {
                if (entry.Target.Resolve(files, out var file) != DownloadMatch.Saved ||
                    SavedDownload.From(entry.Target, file) == null) continue;
                entry.Bind(file);
                entry.Warning = "";
                entry.Outcome = DownloadOutcome.Done;
            }
            SaveDownloads();
            UpdateDownloadCount();
        }
        catch (InvalidOperationException) { /* Recheck the placement when the history is opened. */ }
    }

    private DownloadEntry BeginDownload(DownloadIdentity target, string title, JsonElement file)
    {
        var previous = downloads.ToArray();
        var entry = new DownloadEntry(target, title, DownloadOutcome.Receiving);
        entry.Bind(file);
        downloads.RemoveAll(e => e.Target == target);
        downloads.Insert(0, entry);
        if (downloads.Count > DownloadJournal.Limit) downloads.RemoveRange(DownloadJournal.Limit, downloads.Count - DownloadJournal.Limit);
        // Persist intent before handing a request to the browser, including on a retry.
        if (!SaveDownloads())
        {
            downloads.Clear();
            downloads.AddRange(previous);
            throw new InvalidOperationException("ダウンロード履歴を保存できません。空き容量と書き込み権限を確認してください。");
        }
        UpdateDownloadCount();
        refreshDownloads?.Invoke();
        return entry;
    }
}
