using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static string UnityFileHint(string name) => FilePlace.IsArchive(name)
        ? "書庫内の Unity パッケージを開きます。パッケージがない場合は、PNG などの素材を選んでまとめて渡せます。"
        : name.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase)
            ? "パッケージを検査して Unity の Import 画面を開きます。"
            : "素材を Unity パッケージにまとめます。次の画面で Unity 内の配置先を確認できます。";

    // A display hint only. QuickFiles re-resolves the clicked name and the
    // host checks the actual path and stamp before package inspection.
    internal static bool UnityMenuName(string name) => Path.GetExtension(name.Trim()).ToLowerInvariant() is
        ".zip" or ".7z" or ".rar" or ".unitypackage" or ".mp3" or ".wav" or ".ogg" or ".aif" or ".aiff" or
        ".png" or ".jpg" or ".jpeg" or ".psd" or ".tga" or ".fbx" or ".blend" or ".obj" or ".exr" or ".hdr" or ".mp4";

    // Each caller supplies only the editions in its own result scope.
    private sealed record EditionMenu(ILookup<string, AssetFile> Saved, Action<AssetFile> Open);

    private static void FileMenuChoices(MenuFlyout menu, string title, (string Name, FileMenuSource Source)[] choices,
        Action<string, FileMenuSource> choose, Asset item, EditionMenu? versions = null, bool listNames = false)
    {
        if (choices.Length == 1 && !listNames)
        {
            if (choices[0].Source != FileMenuSource.Local || versions?.Saved.Contains(choices[0].Name) != true)
            {
                ActionItem(menu, title, () => choose(choices[0].Name, choices[0].Source));
                return;
            }
            if (versions.Saved[choices[0].Name].Take(2).ToArray() is [var only])
            {
                var label = title + "　" + InspectionDisplay.Label(only.Variation);
                ActionItem(menu, label, () => versions.Open(only));
                ToolTipService.SetToolTip(menu.Items[^1], label + "　" + InspectionDisplay.Label(only.Name));
                return;
            }
        }
        var group = new MenuFlyoutSubItem { Text = title };
        var editions = item.FileDetails.ToLookup(f => f.Name, f => f.EditionLabels, StringComparer.Ordinal);
        foreach (var (name, source) in choices)
        {
            if (source == FileMenuSource.Local && versions != null && versions.Saved.Contains(name))
            {
                foreach (var saved in versions.Saved[name])
                {
                    var text = InspectionDisplay.Label(name) + "（" + InspectionDisplay.Label(saved.Variation) + "）";
                    var entry = new MenuFlyoutItem { Text = text };
                    AutomationProperties.SetName(entry, text);
                    ToolTipService.SetToolTip(entry, text);
                    entry.Click += (_, _) => versions.Open(saved);
                    group.Items.Add(entry);
                }
                continue;
            }
            string edition = source == FileMenuSource.Folder ? "" : string.Join("・", editions[name]
                .Where(v => !string.IsNullOrWhiteSpace(v) && v != name).Distinct());
            string label = InspectionDisplay.Label(name) +
                (edition.Length > 0 ? "（" + InspectionDisplay.Label(edition) + "）" : "") +
                (source == FileMenuSource.Folder ? "（フォルダ）" : source == FileMenuSource.Remote ? "（リモート）" : "");
            var option = new MenuFlyoutItem { Text = label };
            AutomationProperties.SetName(option, label);
            ToolTipService.SetToolTip(option, label);
            option.Click += (_, _) => choose(name, source);
            group.Items.Add(option);
        }
        menu.Items.Add(group);
    }

    private bool RemoteOffline(string id) =>
        workspace.State.RemoteConfigured && ReferenceEquals(hintLibrary, workspace.State) &&
        (remoteUnavailable || remoteHints.TryGetValue(id, out var hint) && hint.Status == "offline");

    private void AddRemoteRetry(MenuFlyout menu, string id)
    {
        if (RemoteOffline(id)) ActionItem(menu, "リモートを再確認", () => RetryRemoteItem(id));
    }

    // Menu construction must not wait for a removable drive or network share.
    // Only consume hints already obtained for the current library.
    private void AddProductFileActions(MenuFlyout menu, Asset item)
    {
        const string unity = "Unityで開く", reveal = "保存先フォルダを開く", inspect = "ファイルタブで見る";
        void FilesTab() => ShowPanelProduct(item, Panel.Files);
        if (client.Host == null)
        {
            ActionItem(menu, inspect, FilesTab);
            return;
        }
        var local = item.FileDetails.Where(f => f.Status is "保存済み" or "一部あり")
            .Select(f => f.Name).ToHashSet(StringComparer.Ordinal);
        var savedEditions = item.FileDetails
            .Where(f => f.SharedName && local.Contains(f.Name) && !DuplicateFileNames(item).Contains(f.Name))
            .SelectMany(f => f.Editions()).Where(f => f.Status == "保存済み")
            .ToLookup(f => f.Name, StringComparer.Ordinal);
        var owner = client.Host;
        var snapshot = workspace.State;
        // A global search may have been narrowed to a particular edition
        // since this flyout opened. Never expand that result to the whole item.
        var searchRow = route.Kind == Screen.Search ? searchView?.Products.FirstOrDefault(row =>
            ReferenceEquals(row.Item, item) && row.SearchMatch is
                { Variation: false, MatchedFiles.Length: 0, MatchedFolders.Length: 0 }) : null;
        var avatarPage = route.Kind == Screen.Avatar ? route : null;
        var avatarAnchor = avatarPage == null ? null : menu.Target as FrameworkElement;
        bool CurrentMenu()
        {
            if (searchRow != null && !CurrentFileRow(searchRow)) return false;
            if (avatarPage != null && (!ReferenceEquals(route, avatarPage) || avatarAnchor is { IsLoaded: false })) return false;
            if (!IsLoaded || busy || client.Host != owner) return false;
            if (ReferenceEquals(snapshot, workspace.State)) return true;
            LiveMessage("商品の情報が変わりました。メニューを開き直してください。", InfoBarSeverity.Warning);
            return false;
        }
        EditionMenu ForEditions(Action<AssetFile> open) => new(savedEditions, edition =>
        {
            if (CurrentMenu()) open(edition);
        });
        var remote = workspace.State.RemoteConfigured && ReferenceEquals(hintLibrary, workspace.State) && !remoteUnavailable &&
            remoteHints.TryGetValue(item.Id, out var hint) && hint.Until > Environment.TickCount64 && hint.Status == "unity"
            ? hint : null;
        var files = local.Concat(remote?.UnityFiles ?? []).Distinct(StringComparer.Ordinal).Order(StringComparer.Ordinal)
            .Select(name => (Name: name, Source: local.Contains(name) ? FileMenuSource.Local : FileMenuSource.Remote)).ToArray();
        var candidates = files.Where(f => UnityMenuName(f.Name)).ToArray();
        // Capture every displayed local choice before the catalog can change.
        // A single saved edition may still have other ZIPs to return to.
        var saved = candidates.Where(f => f.Source == FileMenuSource.Local).ToArray();
        var names = saved.Select(f => f.Name).ToArray();
        var savedMenu = ExplorerEntry.SavedMenuFiles(item, names, savedEditions);
        var sendEdition = ForEditions(edition => OpenMenuEdition(item, edition,
            savedMenu.Contains(edition) ? savedMenu : savedEditions[edition.Name].ToArray(), localMenu: true));
        bool checkRemote = workspace.State.RemoteConfigured && ExplorerEntry.RemoteNames(item, [], UnityMenuName).Length > 0;
        // A solitary local hint while the share is still being checked is
        // not an explicit choice of the local edition.
        if (candidates.Length > 0 && checkRemote && RemoteUnresolved(item.Id))
        {
            ActionItem(menu, "リモートも確認してUnityで開く…", () =>
            {
                if (CurrentMenu()) RunFileShortcut(item, null, true);
            });
            UnityMenuHelp(menu.Items[^1], "手元のファイルに加えて、リモートにある別の版も確認します。");
            // Keep the whole-product action above. A named local choice is
            // independent of the share, including when returning from Unity.
            if (saved.Length > 0)
            {
                const string title = "保存済みをUnityで開く";
                if (savedMenu is [var single])
                {
                    var (caption, full) = ExplorerLabels.SavedMenuLabel(single);
                    ActionItem(menu, title + "　" + caption, () =>
                    {
                        if (single.IsEdition) sendEdition.Open(single);
                        else if (CurrentMenu()) RunFileShortcut(item, single.Name, true,
                            source: FileMenuSource.Local, directMatch: single);
                    });
                    AutomationProperties.SetName(menu.Items[^1], title + "　" + full);
                    UnityMenuHelp(menu.Items[^1], title + "　" + full);
                }
                else
                {
                    FileMenuChoices(menu, title, saved, (name, source) =>
                    {
                        if (source != FileMenuSource.Local || !CurrentMenu()) return;
                        RunFileShortcut(item, name, true, source: source, previous: names, menuSnapshot: savedMenu);
                    }, item, sendEdition, listNames: true);
                    UnityMenuHelp(menu.Items[^1], "リモートの確認を待たずに、手元のファイルを名前で選べます。");
                }
            }
        }
        else if (candidates.Length > 1)
        {
            var previous = candidates.Select(candidate => candidate.Name).ToArray();
            // Mixed menus still restore their remote choices by name.
            var localReturn = saved.Length == candidates.Length && names.Any(savedEditions.Contains) ? savedMenu : null;
            FileMenuChoices(menu, unity, candidates, (name, source) =>
            {
                if (!CurrentMenu()) return;
                RunFileShortcut(item, name, true, source: source, previous: previous, menuSnapshot: localReturn);
            }, item, sendEdition);
            // The explorer, search and avatar cards stay local. Keep
            // the combined searchable picker next to the named files.
            if ((IsExplorer || searchRow != null || avatarPage != null) && saved.Length > 0 && saved.Length < candidates.Length)
                ActionItem(menu, "リモートも含めてUnityで開く…", () =>
                {
                    if (CurrentMenu()) RunFileShortcut(item, null, true);
                });
        }
        else if (candidates.Length == 1)
            FileMenuChoices(menu, unity, candidates, (name, source) =>
            {
                if (CurrentMenu()) RunFileShortcut(item, name, true, source: source);
            }, item, sendEdition);
        else if (remote is { UnityFiles: null })
            ActionItem(menu, unity, () =>
            {
                if (CurrentMenu()) RunFileShortcut(item, null, true, source: FileMenuSource.Remote);
            });
        else if (checkRemote && RemoteUnresolved(item.Id) && !RemoteOffline(item.Id))
        {
            // No known source yet. A pending or expired hint may offer a
            // fresh file list, never a default import or a stale path.
            bool Current() => IsLoaded && client.Host == owner && ReferenceEquals(snapshot, workspace.State);
            ActionItem(menu, "リモートの配布ファイルを確認…", () =>
            {
                if (!IsLoaded || busy || client.Host != owner) return;
                if (!Current()) LiveMessage("商品の情報が変わりました。メニューを開き直してください。", InfoBarSeverity.Warning);
                else LiveWork("配布ファイルを確認", () => FileActions(item.Id, item.Title, current: Current), compact: true);
            });
        }
        if (savedMenu.Length > 1) AddSavedUnityPicker(menu, item, savedMenu, CurrentMenu);
        if (checkRemote) AddRemoteRetry(menu, item.Id);
        // A registered directory can itself be called "Assets.zip". Keep its
        // kind through selection and never offer it to the Unity shortcut.
        if (item.Saved || item.FolderNames.Length > 0)
        {
            if (savedEditions.Count > 0)
            {
                var locations = files.Where(f => f.Source == FileMenuSource.Local)
                    .Concat(item.FolderNames.Select(name => (Name: name, Source: FileMenuSource.Folder))).ToArray();
                FileMenuChoices(menu, reveal, locations, (name, source) =>
                    LiveWork(reveal, () => ShowProductFile(item, name, source, revealSelection: true), compact: true),
                    item, ForEditions(edition => OpenEditionPlace(item, edition, true)));
            }
            else ActionItem(menu, reveal, () => LiveWork(reveal, () =>
                ShowProductFile(item, null, item.Saved ? FileMenuSource.Local : FileMenuSource.Folder), compact: true));
        }
        var places = files.Where(f => FilePlace.IsArchive(f.Name))
            .Concat(item.FolderNames.Select(name => (Name: name, Source: FileMenuSource.Folder))).ToArray();
        if (places.Length > 0)
            FileMenuChoices(menu, inspect, places, (name, source) =>
                LiveWork(inspect, () => ShowProductFile(item, name, source), compact: true), item,
                ForEditions(edition => OpenEditionPlace(item, edition, false)));
        else ActionItem(menu, inspect, FilesTab);
    }

    // A null name reveals the first local file, then a linked folder if none
    // remain. An explicit selection never falls back to another kind or name.
    private async Task ShowProductFile(Asset item, string? name, FileMenuSource source, bool revealSelection = false,
        ProjectImport? origin = null)
    {
        bool reveal = name == null || revealSelection;
        bool remote = source == FileMenuSource.Remote;
        string pathKey = remote ? "remotePath" : "path";
        const string changed = "保存先または登録が変わりました。一覧を読み直してください。";
        if (remote && reveal) throw new InvalidOperationException(changed);
        // Project scope belongs to this archive alone. Validate the original
        // search result before narrowing it to the file chosen for the tab.
        ExplorerShortcut? scope = null;
        if (origin != null)
        {
            if (reveal || name == null || !FilePlace.IsArchive(name)) throw new InvalidOperationException(changed);
            scope = ProjectShortcut(item, origin, name, source);
            origin = origin.Narrow(name);
        }
        var config = remote ? await Request("status") : default;
        JsonElement? offline = null;
        async Task<JsonElement[]> Resolve()
        {
            if (source == FileMenuSource.Folder)
            {
                var folders = await Request("productFolders", item.Id);
                return ProjectTransfer.MatchingFiles(folders, name, item.FolderNames)
                    .Where(f => Path.IsPathFullyQualified(f.Text("path")))
                    .DistinctBy(f => f.Text("path"), StringComparer.Ordinal).ToArray();
            }
            var listing = remote ? await FileChoices(item.Id, config) : await Request("files", item.Id);
            var matches = ProjectTransfer.MatchingFiles(listing, name);
            scope?.CheckProject(item.Id, origin, name, matches);
            if (!remote && origin == null && name != null && matches is [var only] && FileEdition.NeedsLocalCheck(only))
                offline = only;
            var found = remote ? ProjectTransfer.RemoteSources(matches) :
                matches.Where(f => f.Text("path") != "" && f.Text("stamp") != "").ToArray();
            return found.Where(f => reveal || FilePlace.IsArchive(f.Text(pathKey)))
                .DistinctBy(f => f.Text(pathKey), StringComparer.Ordinal).ToArray();
        }
        var files = await Resolve();
        if (offline is { } missing)
        {
            await FileActions(item.Id, item.Title, [missing]);
            return;
        }
        if (name == null && source == FileMenuSource.Local && files.Length == 0 && item.FolderNames.Length > 0)
        {
            source = FileMenuSource.Folder;
            files = await Resolve();
        }
        if (files.Length == 0) throw new InvalidOperationException(changed);
        bool folder = source == FileMenuSource.Folder;
        var selected = files[0];
        // FileDetails collapses same-name editions. Disambiguate real paths
        // here, without making unrelated filenames appear in the picker.
        var editions = files.Where(f => f.Text("file") == selected.Text("file")).ToArray();
        if (editions.Length > 1)
        {
            int index = await PickOne(folder ? "同名のフォルダを選択" : "同名のファイルを選択",
                editions.Select(f => InspectionDisplay.Label(SourceName(f)) + "\n" + f.Text(pathKey)).ToArray(),
                reveal ? "保存先を開く" : "ファイルタブで見る", description: item.Title);
            if (index < 0) return;
            selected = editions[index];
            if (!(await Resolve()).Any(f => JsonElement.DeepEquals(f, selected)))
                throw new InvalidOperationException(changed);
        }
        if (folder)
        {
            string path = selected.Text("path");
            if (reveal) await Host.Send(new JsonObject { ["op"] = "revealPath", ["path"] = path });
            else await BrowseSavedFile(new(path));
            return;
        }
        if (reveal)
        {
            await Host.Send(new JsonObject
            {
                ["op"] = "local", ["id"] = item.Id, ["path"] = selected.Text("path"),
                ["stamp"] = selected.Text("stamp"), ["reveal"] = true
            });
            return;
        }
        await BrowseSavedArchive(item.Id, selected, remote ? config.Text("remote") : null, origin);
    }
}
