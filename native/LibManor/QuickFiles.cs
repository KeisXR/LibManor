using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<LibraryState, LocalFileChecks> fileChecks = new();
    private LocalFileChecks CurrentFileChecks => fileChecks.GetValue(workspace.State, static _ => new());

    // The explorer and global search have different row collections. Check
    // object identity again after the host call, even for the same product ID.
    private bool CurrentFileRow(AssetRow row) => row.SearchMatch == null
        ? IsExplorer && rows.Contains(row)
        : route.Kind == Screen.Search && searchView?.Products.Contains(row) == true;

    private void OpenRowStatus(object sender, RoutedEventArgs e)
    {
        if (sender is not FrameworkElement { DataContext: AssetRow { CanCheckFiles: true } row } ||
            !CurrentFileRow(row)) return;
        if (row.HasTransfer)
        {
            pendingPreview = null;
            ShowDownloads();
            return;
        }
        if (busy) return;
        pendingPreview = null;
        LiveWork("配布ファイル", () => FileActions(row.Item.Id, row.Item.Title, explorer: row), compact: true);
    }

    private const string AssociatedPackageHint =
        "検査して、関連付けられたアプリで開きます。確認が必要なときは検査結果を表示します。プロジェクトは指定できません。";

    private Button CardFileName(Asset item, AssetFile expected, TextBlock info)
    {
        var owner = client;
        var state = workspace.State;
        bool package = expected.Name.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase);
        string action = package ? "検査して関連付けで開く" : "既定のアプリで開く";
        var label = InspectionDisplay.Label(expected.Name + "　" + expected.Variation);
        var link = InspectorRow(info, label.TrimEnd() + "　" + action);
        if (package) ToolTipService.SetToolTip(link, AssociatedPackageHint);
        link.Style = (Style)Application.Current.Resources["InlineActionStyle"];
        link.Padding = new(2, 3, 2, 3);
        info.IsHitTestVisible = false;
        bool Current() => link.IsLoaded && owner == client && state == workspace.State;
        link.Click += (_, _) =>
        {
            if (busy || !Current()) return;
            pendingPreview = null;
            if (CurrentFileChecks.ForFile(item.Id, expected) is { } missing)
            {
                RecheckCard(item, missing);
                return;
            }
            LiveWork(action, async () =>
            {
                var available = await FileChoices(item.Id, default);
                if (!Current()) return;
                var rows = available.EnumerateArray().ToArray();
                if (rows.Any(FileEdition.NeedsLocalCheck))
                {
                    var selected = ExplorerEntry.CardSelection(rows, expected);
                    if (FileEdition.NeedsLocalCheck(selected))
                    {
                        await FileActions(item.Id, item.Title, [selected]);
                        return;
                    }
                }
                var file = ExplorerEntry.ResolveCardFile(rows, expected);
                string path = file.Text("path"), stamp = file.Text("stamp");
                if (package)
                    await UnityImport(item.Id, path, stamp, sourceLabel: item.Title + "　" + SourceName(file),
                        edition: FileEdition.From(item.Title, file), association: true);
                else
                    await Host.Send(new System.Text.Json.Nodes.JsonObject { ["op"] = "local", ["id"] = item.Id,
                        ["path"] = path, ["stamp"] = stamp });
            }, compact: true);
        };
        return link;
    }

    private void RecheckCard(Asset item, FileEdition missing) =>
        LiveWork("登録先を再確認", () => RecheckFile(item.Id, missing, null, null, "", localCheck: true), compact: true);

    // A newly available remote sibling must not change the destination of
    // an explicitly local click. The host rechecks the named local edition.
    private bool CanUseLocalAction(AssetRow row) => CanUseLocalAction(row.Item.Id, row.RemoteFilter);

    private bool CanUseLocalAction(string id, string[] names) => RemoteUnresolved(id) ||
        workspace.State.RemoteConfigured && ReferenceEquals(hintLibrary, workspace.State) &&
        remoteHints.TryGetValue(id, out var hint) && hint.Status == "unity" &&
        hint.UnityFiles?.Overlaps(names) == true;

    // A matching remote edition must not change the meaning of the local
    // button while the user is about to click it. Share the explorer's policy.
    private Button? MixedSavedShortcut(Asset item, Func<Button, bool> current, string general = "Unity")
    {
        if (client.Host == null || !workspace.State.RemoteConfigured ||
            ExplorerEntry.RemoteNames(item, [], UnityMenuName) is not { Length: > 0 } names) return null;
        var shortcut = ExplorerLabels.LocalShortcut.Read(item, UnityMenuName);
        if (shortcut == default) return null;
        return LocalCardShortcut(item, shortcut, current, names, general);
    }

    // World browsing always keeps the named local choice. Only cards with
    // a remote name filter switch to a general action on a negative probe.
    private Button LocalCardShortcut(Asset item, ExplorerLabels.LocalShortcut shortcut, Func<Button, bool> current,
        string[]? names = null, string general = "Unity")
    {
        var (local, options) = shortcut;
        var owner = client;
        var checks = CurrentFileChecks;
        var button = FileLink(general);
        button.Style = (Style)Resources["FileShortcutStyle"];
        var label = local == null ? "" : InspectionDisplay.Label((local.Name + "　" + local.Variation).TrimEnd());
        var caption = new TextBlock { MaxWidth = 240, TextTrimming = TextTrimming.CharacterEllipsis };
        bool localOnly = true;
        void Update(string id)
        {
            if (id != item.Id) return;
            bool retry = localOnly && local != null && checks.ForFile(id, local) != null;
            caption.Text = options != null ? $"手元→Unity…　{options.Count:N0} 件" :
                (retry ? "登録先を再確認　" : "手元→Unity　") + label;
            button.Content = localOnly ? caption : general;
            var hint = !localOnly ? item.Title + "をUnityで開く" :
                options != null ? options.Hint + "\n手元のみ（リモートは確認しません）" :
                retry ? label + "の登録先を再確認" :
                $"{item.Title}　手元の {label} をUnityで開く（リモートは確認しません）";
            AutomationProperties.SetName(button, hint);
            ToolTipService.SetToolTip(button, hint);
        }
        Update(item.Id);
        if (local != null)
        {
            button.Loaded += (_, _) => checks.Changed += Update;
            button.Unloaded += (_, _) => checks.Changed -= Update;
        }
        if (names != null)
            TrackRemoteItem(button, item.Id, status =>
            {
                localOnly = shortcut.ForStatus(status) != default;
                Update(item.Id);
            }, names);
        button.Click += (_, _) =>
        {
            if (busy || !button.IsLoaded || client != owner || checks != CurrentFileChecks ||
                !current(button)) return;
            pendingPreview = null;
            if (!localOnly) { RunFileShortcut(item, null, true); return; }
            if ((names != null && !CanUseLocalAction(item.Id, names)) || local != null &&
                (ExplorerEntry.OfflineLocalFile(item, UnityMenuName) is not { } fresh ||
                 fresh.Name != local.Name || fresh.Variation != local.Variation || fresh.Bytes != local.Bytes))
            {
                LiveMessage("保存状態が変わりました。一覧を確認してもう一度選んでください。", InfoBarSeverity.Warning);
                return;
            }
            if (options != null)
                LiveWork("手元のファイルを選択", () => OpenProductFiles(item.Id, item.Title,
                    scope: ExplorerShortcut.ForSavedPicker(item, UnityMenuName, options)), compact: true);
            else if (local != null)
            {
                if (checks.ForFile(item.Id, local) is { } missing) RecheckCard(item, missing);
                else RunFileShortcut(item, local.Name, true, source: FileMenuSource.Local, directMatch: local);
            }
        };
        return button;
    }

    private bool ShowRowUnityMenu(FrameworkElement button, AssetRow row)
    {
        if (client.Host is not { } owner || row.RowMenuChoices is not { Count: 2 or 3 } displayed) return false;
        var files = ExplorerLabels.RowMenuFiles(row.Item, row.Entries, UnityMenuName, displayed);
        if (files.Length == 0) return false;
        var snapshot = workspace.State;
        bool Current() => button.IsLoaded && ReferenceEquals(button.DataContext, row) && CurrentFileRow(row) &&
            client.Host == owner && ReferenceEquals(snapshot, workspace.State) && row.RowMenuChoices == displayed &&
            row.PendingLocalCheck == null;
        if (!Current()) return true;
        var menu = new MenuFlyout();
        foreach (var file in files)
        {
            var (caption, full) = ExplorerLabels.SavedMenuLabel(file);
            ActionItem(menu, caption, () =>
            {
                if (busy || !Current()) return;
                pendingPreview = null;
                LiveWork("Unityで開く", () => OpenProductFiles(row.Item.Id, row.Item.Title,
                    scope: ExplorerShortcut.ForSavedMatches(row.Item, UnityMenuName, files),
                    rowChoice: (file, Current)), compact: true);
            });
            AutomationProperties.SetName(menu.Items[^1], full + "をUnityで開く");
            UnityMenuHelp(menu.Items[^1], full + " をUnityで開く");
        }
        menu.Items.Add(new MenuFlyoutSeparator());
        AddSavedUnityPicker(menu, row.Item, files, () => !busy && Current());
        menu.ShowAt(button);
        return true;
    }

    private void OpenRowFiles(object sender, RoutedEventArgs e)
    {
        if (busy || sender is not FrameworkElement { DataContext: AssetRow row } button || !rows.Contains(row)) return;
        pendingPreview = null;
        if (row.PendingLocalCheck is { } edition)
            LiveWork("登録先を再確認", () => RecheckFile(row.Item.Id, edition, null, null, "", localCheck: true), compact: true);
        else if (row.RemoteRetry) RetryRemoteItem(row.Item.Id);
        else if (ShowRowUnityMenu(button, row)) return;
        else if (row.LocalOnlyChoices is { } options)
        {
            if (!button.IsLoaded || !CurrentFileRow(row)) return;
            if (!CanUseLocalAction(row))
            {
                LiveMessage("保存状態が変わりました。一覧を確認してもう一度選んでください。", InfoBarSeverity.Warning);
                return;
            }
            LiveWork("手元のファイルを選択", () => OpenProductFiles(row.Item.Id, row.Item.Title,
                scope: ExplorerShortcut.ForSavedPicker(row.Item, UnityMenuName, options)), compact: true);
        }
        else if (row.LocalOnlyFile is { } local)
        {
            if (!button.IsLoaded || !CurrentFileRow(row)) return;
            if (!CanUseLocalAction(row) ||
                ExplorerEntry.OfflineLocalFile(row.Item, UnityMenuName) is not { } fresh ||
                fresh.Name != local.Name || fresh.Variation != local.Variation || fresh.Bytes != local.Bytes)
            {
                LiveMessage("保存状態が変わりました。一覧を確認してもう一度選んでください。", InfoBarSeverity.Warning);
                return;
            }
            RunFileShortcut(row.Item, local.Name, true, source: FileMenuSource.Local, directMatch: local);
        }
        else if (row.Entries.Length == 0 && row.DirectMatch is { IsEdition: true } productEdition)
        {
            if (row.RequiresMissingHint && !RemoteStillMissing(row.Item.Id))
                RunFileShortcut(row.Item, null, true);
            else LiveWork("Unityで開く", () =>
                OpenVerifiedEdition(row.Item, productEdition, true, null, productRow: row), compact: true);
        }
        else if (row.DirectMatch is { IsEdition: true } matched && row.Entries.Any(e => e.Probe && UnityMenuName(e.Name)))
            OpenScopedEdition(button, row.Item, row.Entries, matched, row.RequiresMissingHint, row);
        else if (row.DirectMatch is { IsEdition: true } exact) OpenEdition(row.Item, exact, true);
        else if (row.Entries is [var entry] && !row.ChooseEdition) OpenMatchedEntry(row.Item, entry, row.CanUnity);
        else if (row.DirectMatch is { } file && (!row.RequiresMissingHint || RemoteStillMissing(row.Item.Id)))
            RunFileShortcut(row.Item, file.Name, true, source: FileMenuSource.Local, directMatch: file);
        else if (row.ChooseEdition || row.Entries.Length > 1)
        {
            if (!button.IsLoaded || !CurrentFileRow(row)) return;
            if (client.Host != null && ExplorerEntry.SavedRowChoices(row.Item, row.Entries, UnityMenuName) is { Length: > 1 } saved)
            {
                LiveWork("配布ファイルを選択", () => OpenProductFiles(row.Item.Id, row.Item.Title,
                    scope: ExplorerShortcut.ForSavedMatches(row.Item, UnityMenuName, saved)), compact: true);
                return;
            }
            var menu = new MenuFlyout();
            AddMatchingEntries(menu, row.Item, row.Entries);
            menu.ShowAt(button);
        }
        else if (row.CanUnity) RunFileShortcut(row.Item, null, true);
        else RunFileShortcut(row.Item, null, false);
    }

    private void OpenMatchedEntry(Asset item, ExplorerEntry entry, bool unity)
    {
        if (entry.Edition is { } edition) OpenEdition(item, edition, unity);
        else if (entry.Folder)
            LiveWork("ファイルタブで見る", () => ShowProductFile(item, entry.Name, FileMenuSource.Folder), compact: true);
        else RunFileShortcut(item, entry.Name, unity);
    }

    private void OpenEditionPlace(Asset item, AssetFile edition, bool reveal, ProjectImport? origin = null) =>
        LiveWork(reveal ? "保存先を開く" : "ファイルタブで見る",
            () => ShowEditionPlace(item, edition, reveal, origin), compact: true);

    private async Task ShowEditionPlace(Asset item, AssetFile edition, bool reveal, ProjectImport? origin)
    {
        var owner = Host;
        var files = await FileChoices(item.Id, default);
        if (!IsLoaded || client.Host != owner) return;
        var file = ExplorerEntry.ResolveEdition(files.EnumerateArray().ToArray(), edition);
        if (FileEdition.NeedsLocalCheck(file))
        {
            await FileActions(item.Id, item.Title, [file], origin: origin);
            return;
        }
        if (file.Text("path") == "" || file.Text("stamp") == "")
            throw new InvalidOperationException("選んだ版の保存先を確認できません。配布ファイルを確認してください。");
        if (reveal)
            await owner.Send(new System.Text.Json.Nodes.JsonObject { ["op"] = "local", ["id"] = item.Id,
                ["path"] = file.Text("path"), ["stamp"] = file.Text("stamp"), ["reveal"] = true });
        else await BrowseSavedArchive(item.Id, file, origin: origin);
    }

    private void OpenEdition(Asset item, AssetFile edition, bool unity) =>
        LiveWork(unity ? "Unityで開く" : "配布ファイル",
            () => OpenVerifiedEdition(item, edition, unity, null), compact: true);

    private void OpenMenuEdition(Asset item, AssetFile edition, AssetFile[] offered, bool localMenu = false) =>
        LiveWork("Unityで開く", () => OpenVerifiedEdition(item, edition, true, null, offered, localMenu: localMenu), compact: true);

    private void OpenScopedEdition(FrameworkElement button, Asset item, ExplorerEntry[] entries,
        AssetFile edition, bool requiresMissing, AssetRow? row = null)
    {
        var owner = client.Host;
        var snapshot = workspace.State;
        bool Current() => button.IsLoaded && client.Host == owner && workspace.State == snapshot &&
            (row == null || button.DataContext == row && CurrentFileRow(row));
        if (busy || owner == null || !Current()) return;
        LiveWork("Unityで開く", async () =>
        {
            var files = await FileChoices(item.Id, default);
            if (!Current()) return;
            var available = files.EnumerateArray().ToArray();
            if (requiresMissing && !RemoteStillMissing(item.Id) ||
                row != null && (row.DirectMatch != edition || row.PendingLocalCheck != null) ||
                !ExplorerEntry.StillMatchingEdition(item, entries, available, edition, UnityMenuName))
            {
                var matched = ExplorerEntry.ForStatus(available, item.FolderNames, entries).Files;
                await FileActions(item.Id, item.Title, matched, explorer: row,
                    fileNotice: "一覧の表示後に版または保存状態が変わりました。渡すファイルを選び直してください。");
                return;
            }
            await OpenResolvedEdition(item, edition, available, true, null, null);
        }, compact: true);
    }

    private async Task OpenVerifiedEdition(Asset item, AssetFile edition, bool unity, ProjectImport? origin,
        AssetFile[]? offered = null, AssetRow? productRow = null, bool localMenu = false)
    {
        var owner = Host;
        var files = await FileChoices(item.Id, default);
        if (!IsLoaded || client.Host != owner) return;
        var available = files.EnumerateArray().ToArray();
        // An unfiltered product row offers the only usable edition in the
        // entire product. Reject a changed catalog even if that ZIP still exists.
        if (productRow != null)
        {
            if (!CurrentFileRow(productRow)) return;
            if (productRow.DirectMatch != edition || productRow.PendingLocalCheck != null ||
                productRow.RequiresMissingHint && !RemoteStillMissing(item.Id) ||
                !ExplorerEntry.StillSoleEdition(item, available, edition, UnityMenuName))
            {
                await FileActions(item.Id, item.Title, explorer: productRow,
                    fileNotice: "一覧の表示後に版または保存状態が変わりました。渡すファイルを選び直してください。");
                return;
            }
        }
        await OpenResolvedEdition(item, edition, available, unity, origin, offered, localMenu);
    }

    private async Task OpenResolvedEdition(Asset item, AssetFile edition, JsonElement[] available, bool unity,
        ProjectImport? origin, AssetFile[]? offered, bool localMenu = false)
    {
        var owner = Host;
        var file = ExplorerEntry.ResolveEdition(available, edition);
        if (unity && edition.Status == "保存済み" && ProjectTransfer.Sources(new[] { file }).Length == 1 &&
            (edition.Bytes is not > 0 || UnitySourceChoice.VerifiedBytes(file) == edition.Bytes))
        {
            bool canReturn = origin == null && offered is { Length: > 1 };
            var launch = new UnityLaunchChoice(origin?.Project);
            var result = await UnityImport(item.Id, file.Text("path"), file.Text("stamp"),
                origin: origin, sourceLabel: item.Title + "　" + SourceName(file), edition: FileEdition.From(item.Title, file),
                canChooseSource: canReturn, launch: launch);
            if (canReturn && result == ImportNavigation.Back && IsLoaded && client.Host == owner)
            {
                // The menu offered specific saved editions. Back must not expose
                // another file just because the host now lists it too.
                if (localMenu)
                {
                    if (offered == null || !offered.Contains(edition))
                        throw new InvalidOperationException("配布ファイルを選び直してください。");
                    await RestoreSavedMenu(item.Id, item.Title, available, offered, launch);
                    return;
                }
                var fresh = await FileChoices(item.Id, default);
                if (!IsLoaded || client.Host != owner) return;
                var previous = ExplorerEntry.MenuEditions(fresh.EnumerateArray().ToArray(), edition, offered!);
                await FileActions(item.Id, item.Title, previous, destination: launch);
            }
            return;
        }
        var config = await Request("status");
        if (!IsLoaded || client.Host != owner) return;
        await FileActions(item.Id, item.Title, [file], probed: config, origin: origin,
            fileNotice: unity ? "選んだ版の保存状態が変わりました。ファイルを確認してください。" : null);
    }

    private static void UnityMenuHelp(MenuFlyoutItemBase entry, string text)
    {
        AutomationProperties.SetHelpText(entry, text);
        ToolTipService.SetToolTip(entry, text);
    }

    // Both the unfiltered product menu and a scoped search can contain long
    // lists of ZIPs. Search only the saved choices that this menu offered.
    private void AddSavedUnityPicker(MenuFlyout menu, Asset item, AssetFile[] savedMenu, Func<bool> current)
    {
        ActionItem(menu, $"検索してUnityで開く（保存済み {savedMenu.Length:N0} 件）…", () =>
        {
            if (!current()) return;
            LiveWork("配布ファイルを選択", () => OpenProductFiles(item.Id, item.Title,
                scope: ExplorerShortcut.ForSavedMatches(item, UnityMenuName, savedMenu)), compact: true);
        });
        UnityMenuHelp(menu.Items[^1], "手元のファイルだけを、版名・ファイル名・保存先・パッケージ名で検索できます。");
    }

    private void AddMatchingEntries(MenuFlyout menu, Asset item, ExplorerEntry[] entries, bool context = false)
    {
        var owner = client.Host;
        var snapshot = workspace.State;
        var available = workspace.State.RemoteConfigured && ReferenceEquals(hintLibrary, workspace.State) &&
            !remoteUnavailable && remoteHints.TryGetValue(item.Id, out var hint) && hint.Until > Environment.TickCount64
            ? hint.UnityFiles : null;
        bool Remote(ExplorerEntry entry) => entry.Probe && available?.Contains(entry.Name) == true;
        var previous = entries.Where(e => !e.Folder).Select(e => e.Name).ToArray();
        var editions = item.FileDetails.ToLookup(file => file.Name, file => file.EditionLabels, StringComparer.Ordinal);
        bool hasRemote = entries.Any(Remote);
        bool mixed = hasRemote && entries.Any(e => e.Saved);
        bool unresolved = RemoteUnresolved(item.Id);
        bool CurrentMenu()
        {
            if (!IsLoaded || busy || client.Host != owner) return false;
            if (ReferenceEquals(snapshot, workspace.State)) return true;
            LiveMessage("商品の情報が変わりました。メニューを開き直してください。", InfoBarSeverity.Warning);
            return false;
        }
        var matched = entries.SelectMany(e => e.SavedEditions()).ToLookup(f => f.Name, StringComparer.Ordinal);
        var savedMenu = ExplorerEntry.SavedMatches(item, entries, UnityMenuName, matched);
        HashSet<string>? grouped = null;
        if (owner != null && savedMenu.Length > 1)
        {
            AddSavedUnityPicker(menu, item, savedMenu, CurrentMenu);
            // Keep short lists directly accessible. Beyond the three names
            // previewed on the row, do not bury the other context commands.
            if (context && savedMenu.Length > 3)
            {
                var names = savedMenu.Select(file => file.Name).Distinct(StringComparer.Ordinal).ToArray();
                grouped = names.ToHashSet(StringComparer.Ordinal);
                var choices = names.Select(name => (Name: name, Source: FileMenuSource.Local)).ToArray();
                var versions = new EditionMenu(matched, edition =>
                {
                    if (CurrentMenu() && savedMenu.Contains(edition))
                        OpenMenuEdition(item, edition, savedMenu, localMenu: true);
                });
                FileMenuChoices(menu, hasRemote ? "Unityで開く（ローカル）" : "Unityで開く", choices, (name, source) =>
                {
                    if (source != FileMenuSource.Local || !CurrentMenu()) return;
                    RunFileShortcut(item, name, true, source: source, previous: previous,
                        menuSnapshot: hasRemote ? null : savedMenu);
                }, item, versions, listNames: true);
            }
            menu.Items.Add(new MenuFlyoutSeparator());
        }
        // A mixed search can have one saved ZIP after a long list of
        // readmes and unavailable files. Keep it reachable with Enter, but
        // leave the original registration order intact for Back and browse.
        bool HasEditions(ExplorerEntry entry) => !entry.Folder && entry.Edition == null &&
            UnityMenuName(entry.Name) && matched.Contains(entry.Name);
        IEnumerable<ExplorerEntry> display = entries;
        if (owner != null && grouped == null && entries.Length > 1)
            display = entries.OrderByDescending(entry => entry.Saved && UnityMenuName(entry.Name) || HasEditions(entry));
        foreach (var entry in display)
        {
            if (context && entry.Folder) continue;
            // A shared name still needs its separate edition review action.
            bool inGroup = entry.Edition == null && grouped?.Contains(entry.Name) == true;
            if (inGroup && entry.Saved) continue;
            if (!inGroup && owner != null && HasEditions(entry))
            {
                var offered = matched[entry.Name].ToArray();
                foreach (var saved in offered)
                {
                    var caption = $"Unityで開く　{InspectionDisplay.Label(saved.Variation)}　{InspectionDisplay.Label(saved.Name)}";
                    ActionItem(menu, caption, () =>
                    {
                        if (!CurrentMenu()) return;
                        OpenMenuEdition(item, saved, savedMenu.Contains(saved) ? savedMenu : offered, localMenu: true);
                    });
                    ToolTipService.SetToolTip(menu.Items[^1], caption);
                }
            }
            bool unity = (entry.Saved && UnityMenuName(entry.Name)) || Remote(entry);
            string action = entry.Folder ? "ファイルタブで見る" : unity ? "Unityで開く" :
                entry.Probe && unresolved && UnityMenuName(entry.Name) ? "保存先を確認" :
                entry.Ambiguous ? "版を確認" : $"ファイルを確認（{entry.Status}）";
            string label = InspectionDisplay.Label(entry.Label);
            if (!entry.Folder && entry.Edition == null && editions[entry.Name].ToArray() is [var edition] &&
                !string.IsNullOrWhiteSpace(edition) && edition != entry.Name)
                label = InspectionDisplay.Label(edition) + "　" + label;
            if (Remote(entry)) action += "（リモート）";
            else if (mixed && entry.Saved) action += "（ローカル）";
            ActionItem(menu, action + "　" + label, () =>
            {
                if (!CurrentMenu()) return;
                if (unity && previous.Length > 1)
                    RunFileShortcut(item, entry.Name, true,
                        source: entry.Saved ? FileMenuSource.Local : FileMenuSource.Remote, previous: previous,
                        menuSnapshot: !hasRemote && entry.Saved && savedMenu.Length > 1 ? savedMenu : null);
                else OpenMatchedEntry(item, entry, unity);
            });
            ToolTipService.SetToolTip(menu.Items[^1], label);
        }
        if (entries.Any(e => e.Probe)) AddRemoteRetry(menu, item.Id);
        if (!context) return;
        if (entries is [{ Edition: { } selected, Saved: true }])
        {
            ActionItem(menu, "保存先フォルダを開く", () => OpenEditionPlace(item, selected, true));
            if (FilePlace.IsArchive(selected.Name))
                ActionItem(menu, "ファイルタブで見る", () => OpenEditionPlace(item, selected, false));
            return;
        }
        // A filename hit may represent several local editions. Never expand
        // the lookup from the whole product when the user searched a subset.
        EditionMenu? MatchedPlaces(bool reveal) => matched.Count == 0 ? null : new(matched, edition =>
        {
            if (!IsLoaded || busy || owner == null || client.Host != owner) return;
            if (ReferenceEquals(snapshot, workspace.State)) OpenEditionPlace(item, edition, reveal);
            else LiveMessage("商品の情報が変わりました。メニューを開き直してください。", InfoBarSeverity.Warning);
        });
        var places = entries.Where(e => e.Edition == null && (e.Folder || e.Saved || Remote(e) || matched.Contains(e.Name)))
            .Select(e => (e.Name, Source: e.Folder ? FileMenuSource.Folder : Remote(e) ? FileMenuSource.Remote : FileMenuSource.Local))
            .ToArray();
        var local = places.Where(p => p.Source != FileMenuSource.Remote).ToArray();
        if (local.Length > 0)
            FileMenuChoices(menu, "保存先フォルダを開く", local, (name, kind) =>
                LiveWork("保存先フォルダを開く", () => ShowProductFile(item, name, kind, revealSelection: true), compact: true), item, MatchedPlaces(true));
        var browse = places.Where(p => p.Source == FileMenuSource.Folder || FilePlace.IsArchive(p.Name)).ToArray();
        if (browse.Length > 0)
            FileMenuChoices(menu, "ファイルタブで見る", browse, (name, kind) =>
                LiveWork("ファイルタブで見る", () => ShowProductFile(item, name, kind), compact: true), item, MatchedPlaces(false));
    }

    // Use the clicked product even when other rows are selected. Never redirect
    // a filename hit to an unrelated edition or to the first file of a set.
    private void RunFileShortcut(Asset item, string? name, bool unity, string[]? recorded = null,
        FileMenuSource? source = null, string[]? previous = null, AssetFile? directMatch = null,
        LibrarySearch.SetFiles? setFiles = null, AssetFile[]? menuSnapshot = null)
    {
        recorded = setFiles?.Names ?? recorded;
        // An incomplete local catalog cannot authorize a return by name alone.
        if (menuSnapshot is []) previous = null;
        var scope = unity ? new ExplorerShortcut(item, UnityMenuName, name, recorded, source,
            OfferedRemoteFiles(item.Id), previous) { DirectMatch = directMatch } : null;
        var saved = source == FileMenuSource.Local && previous is { Length: > 1 } ? menuSnapshot : null;
        LiveWork(unity ? "Unityで開く" : "配布ファイル",
            () => OpenProductFiles(item.Id, item.Title, name, unity, recorded, scope: scope, setFiles: setFiles,
                savedMenu: saved), compact: true);
    }

    private async Task RestoreSavedMenu(string id, string title, JsonElement[] before, AssetFile[] offered, UnityLaunchChoice launch)
    {
        var owner = Host;
        var config = await Request("status");
        if (!IsLoaded || client.Host != owner) return;
        var listing = await FileChoices(id, default);
        if (!IsLoaded || client.Host != owner) return;
        var previous = ExplorerEntry.ReturnSavedMenu(before, listing, offered);
        // Supplying the configuration prevents FileActions from automatically
        // expanding the fresh local listing into a remoteFiles query.
        await FileActions(id, title, previous, probed: config, destination: launch);
    }

    private Task OpenProductFiles(Asset item, string? name = null, bool unity = true) =>
        OpenProductFiles(item.Id, item.Title, name, unity);

    private ExplorerShortcut ProjectShortcut(Asset item, ProjectImport origin, string? name = null, FileMenuSource? source = null) =>
        ExplorerShortcut.ForProject(item, origin, UnityMenuName, name, source, OfferedRemoteFiles(item.Id));

    private async Task OpenProductFiles(string id, string title, string? name = null, bool unity = true,
        string[]? recorded = null, (string DownloadId, string Variation)? update = null, ProjectImport? origin = null,
        ExplorerShortcut? scope = null, LibrarySearch.SetFiles? setFiles = null, AssetFile[]? savedMenu = null,
        (AssetFile File, Func<bool> Current)? rowChoice = null)
    {
        bool previewEntries = unity && name == null && update == null;
        var listing = await FileChoices(id, default, previewEntries);
        if (rowChoice is { } request && !request.Current()) return;
        var files = ProjectTransfer.MatchingFiles(listing, name, recorded, update);
        setFiles?.CheckListing(workspace.State, id, files);
        if (origin != null) files = origin.Files(files);
        scope?.CheckSavedPicker(files);
        if (scope?.NeedsLocalReview(files) == true)
        {
            await FileActions(id, title, files, origin: origin);
            return;
        }
        scope?.CheckDirectMatch(files);
        scope?.CheckProject(id, origin, name, files);
        if (files.Length == 0 && update != null)
            throw new InvalidOperationException("更新記録と一致する配布ファイルが見つかりません。「配布ファイル」で現在の版を確認してください。");
        if (files.Length == 0 && recorded is { Length: > 0 })
            throw new InvalidOperationException("指定した配布ファイルが見つかりません。マイセットの「ファイル指定」で選び直してください。");
        if (files.Length == 0 && name != null)
            throw new InvalidOperationException("選んだファイルの情報が変わりました。一覧を読み直してください。");
        var sources = ProjectTransfer.Sources(files);
        sources = SharedLocalFile.Choices(files, sources);
        if (scope != null) sources = scope.Local(sources);
        if (scope?.SavedPicker == true && sources.Length == 0)
            throw new InvalidOperationException("手元のファイルを確認できません。配布ファイルで保存先を確認してください。");
        JsonElement? config = null;
        // A regular saved file never has to wait for a remote check. A mixed
        // product can also have *other* editions available only on the share.
        bool probe = scope != null ? scope.NeedsRemote(files) :
            sources.Length == 0 && files.Any(f => f.Flag("copyAllowed"));
        if (unity && probe && workspace.State.RemoteConfigured)
        {
            var status = await Request("status");
            var current = ProjectTransfer.MatchingFiles(await FileChoices(id, status, previewEntries), name, recorded, update);
            setFiles?.CheckListing(workspace.State, id, current);
            if (origin != null) current = origin.Files(current);
            scope?.CheckDirectMatch(current);
            scope?.CheckProject(id, origin, name, current);
            static (string, string, string, string, string) Identity(JsonElement row) =>
                (row.Text("file"), row.Text("variation"), row.Text("downloadId"), row.Text("path"), row.Text("stamp"));
            if (!current.Select(Identity).SequenceEqual(files.Select(Identity)))
                throw new InvalidOperationException("配布ファイルが変わりました。もう一度選択してください。");
            config = status;
            files = current;
            var remoteSources = ProjectTransfer.RemoteSources(files);
            sources = scope == null ? remoteSources : [.. sources, .. scope.Remote(remoteSources)];
        }
        bool reviewRemote = workspace.State.RemoteConfigured && scope?.ReviewRemote(files) == true;
        if (reviewRemote) sources = []; // Keep the complete files list for an explicit choice.
        if (!unity || sources.Length == 0)
        {
            bool shared = unity && files.Any(f => f.Flag("sharedLocal") && f.Text("path") != "");
            await FileActions(id, title, files, explainUnity: unity && scope == null && !shared, probed: config, origin: origin,
                fileNotice: shared ? SharedLocalFile.Changed :
                    reviewRemote ? "リモートの版を確認できません。接続を確認するか、手元のファイルを選んでください。" :
                    unity && scope != null ? "選んだ保存先でファイルを確認できません。保存先と版を確認して選び直してください。" : null);
            return;
        }

        bool multipleNames = origin == null && recorded is { Length: > 1 };
        var choices = UnitySourceChoice.From(files, sources, origin?.Hit, id, listing);
        bool showPicker = sources.Length > 1 || multipleNames || choices[0].SharedName || scope?.MissingLocal(sources) == true ||
            scope?.SharedName == true || scope?.SavedPicker == true || (name != null && files.Length > 1) || (origin?.Hit != null && files.Length > 1);
        if (origin == null && recorded == null && update == null && sources is [var single] &&
            scope?.IsOnlySharedFile(files, single) == true) showPicker = false;
        bool changedSetFile = !showPicker && name == null && setFiles?.Names is [_] &&
            scope?.ChangedSetFile(sources[0]) != false;
        if (changedSetFile || !showPicker && scope?.ChangedSingleLocal(sources[0]) == true)
        {
            await FileActions(id, title, [sources[0]], probed: config, origin: origin,
                fileNotice: "一覧の表示後に版またはファイルの容量が変わりました。内容を確認して選び直してください。");
            return;
        }
        bool chooseSource = showPicker || scope?.CanReturn == true;
        int initial = rowChoice is { } menu && scope is { SavedPicker: true }
            ? scope.RowMenuIndex(files, sources, menu.File) : -1;
        var filter = new UnityFileFilter();
        var launch = new UnityLaunchChoice(origin?.Project);
        var owner = Host;
        while (true)
        {
            int chosen = initial >= 0 ? initial :
                showPicker ? await PickUnityFile(title, choices, multipleNames, origin, filter, scope?.SavedPicker == true) : 0;
            initial = -1; // Back must show the other saved choices, never reopen the last one.
            if (chosen < 0 || !IsLoaded || client.Host != owner) return;
            var selected = sources[chosen];
            var selectedOrigin = origin?.Narrow(selected.Text("file"));
            string packageQuery = showPicker ? choices[chosen].Preview(new LibrarySearch(filter.Query)).Query : "";
            if (filter.ShortcutEntry is { } shortcut)
                packageQuery = choices[chosen].ShortcutQuery(new LibrarySearch(filter.Query), shortcut, filter.PackageLimit(chosen));
            var result = selected.Text("path") == "" && config is { } remote
                ? await OpenRemoteFile(id, title, selected, remote, chooseSource, selectedOrigin, launch, packageQuery,
                    choices[chosen].ReviewArchive)
                : await UnityImport(id, selected.Text("path"), selected.Text("stamp"),
                    sourceLabel: title + "　" + SourceName(selected), canChooseSource: chooseSource, origin: selectedOrigin, launch: launch,
                    edition: FileEdition.From(title, selected), packageQuery: packageQuery,
                    entryName: filter.ShortcutEntry, allowDirect: filter.ShortcutEntry == null && filter.PreviewBatch == null,
                    previewBatch: filter.PreviewBatch, reviewArchive: choices[chosen].ReviewArchive,
                    sharedPreview: filter.ShortcutEntry != null && choices[chosen].SharedLocal ? choices[chosen] : null,
                    previewChecks: showPicker && filter.ShortcutEntry == null ? filter.Draft(chosen) : null);
            if (result == ImportNavigation.PreviewChanged && showPicker && IsLoaded && client.Host == owner)
            {
                choices[chosen] = choices[chosen].DiscardPreview(filter);
                continue;
            }
            if (result != ImportNavigation.Back || !chooseSource) return;
            if (showPicker) continue;
            if (scope is { CanReturn: true })
            {
                if (savedMenu != null)
                {
                    await RestoreSavedMenu(id, title, listing.EnumerateArray().ToArray(), savedMenu, launch);
                    return;
                }
                var fresh = await Request("status");
                var previous = scope.ReturnFiles(await FileChoices(id, fresh));
                await FileActions(id, title, previous, probed: fresh, origin: scope.ReturnOrigin ?? origin, destination: launch);
            }
            return;
        }
    }

    private static string SourceName(JsonElement file) => file.Text("variation") is { Length: > 0 } edition
        ? edition + "　" + file.Text("file") : file.Text("file");

    private Task<ImportNavigation> OpenRemoteFile(string id, string title, JsonElement file, JsonElement config,
        bool canChooseSource = false, ProjectImport? origin = null, UnityLaunchChoice? launch = null, string packageQuery = "",
        bool reviewArchive = false) =>
        UnityImport(id, file.Text("remotePath"), file.Text("remoteStamp"),
            sourceLabel: "リモート　" + title + "　" + SourceName(file),
            remoteSource: ProjectTransfer.RemoteSelection(file, config.Text("remote")), canChooseSource: canChooseSource,
            origin: origin, launch: launch, edition: FileEdition.From(title, file), packageQuery: packageQuery,
            reviewArchive: reviewArchive);

    private bool CanOfferFileShortcut(Asset item) => client.Host != null &&
        (item.Saved || (workspace.State.RemoteConfigured && item.Files.Length > 0));

    private Button FileShortcut(Asset item, string? name = null, bool compact = false, LibrarySearch.SetFiles? setFiles = null,
        bool showRemote = false)
    {
        if (client.Host == null) return PanelFilesButton(item, "ファイル");
        var recorded = setFiles?.Names;
        var saved = ExplorerEntry.SavedUnity(item, UnityMenuName, name, recorded);
        var action = saved ? "unity" : "files";
        var button = FileLink(saved ? compact ? "Unity" : "Unityで開く" : "ファイル", () =>
        {
            if (action == "offline") RetryRemoteItem(item.Id);
            else RunFileShortcut(item, name, action == "unity", setFiles: setFiles);
        });
        var hint = (name ?? item.Title) + (saved ? "をUnityで開く" : "の配布ファイルを確認");
        AutomationProperties.SetName(button, hint);
        string Description(string label, bool unity) => recorded is { Length: > 0 } ? label + "\n" + string.Join("\n", recorded)
            : unity && name != null ? label + "\n" + UnityFileHint(name) : label;
        ToolTipService.SetToolTip(button, Description(hint, saved));
        if (saved) button.Style = (Style)Resources["FileShortcutStyle"];
        else if (workspace.State.RemoteConfigured && item.Files.Length > 0)
        {
            var style = button.Style;
            TrackRemoteItem(button, item.Id, status =>
            {
                action = status;
                button.Content = status switch
                {
                    "offline" => "再試行", "unity" when showRemote => "Unity（リモート）",
                    "unity" => compact ? "Unity" : "Unityで開く", _ => "ファイル"
                };
                string label = status switch
                {
                    "offline" => item.Title + "のリモートを再確認",
                    "unity" when showRemote => (name ?? item.Title) + "をリモートからUnityで開く",
                    "unity" => (name ?? item.Title) + "をUnityで開く",
                    _ => hint
                };
                button.Style = status == "unity" ? (Style)Resources["FileShortcutStyle"] : style;
                AutomationProperties.SetName(button, label);
                ToolTipService.SetToolTip(button, Description(label, status == "unity"));
            }, name != null ? [name] : recorded is { Length: > 0 } ? recorded : null);
        }
        return button;
    }

    private FrameworkElement AvatarFiles(Asset item, LibrarySearch.Product? match)
    {
        // Align with the title on wide cards. On narrow layouts keep the
        // full width available for long edition names and wrapped commands.
        var body = new Border { Child = CardFiles(item, match, compact: true), Margin = new(0, 0, 0, 4) };
        body.SizeChanged += (_, e) =>
        {
            double indent = e.NewSize.Width >= 600 ? 80 : 0;
            if (body.Padding.Left != indent) body.Padding = new(indent, 0, 0, 0);
        };
        return body;
    }
}
