using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private static void DescribeEdition(Button button, AssetFile edition)
    {
        var variation = InspectionDisplay.Label(edition.Variation);
        button.Content = new TextBlock { Text = "Unity　" + variation, MaxWidth = 155,
            TextTrimming = TextTrimming.CharacterEllipsis };
        var title = variation + "　" + InspectionDisplay.Label(edition.Name) + "をUnityで開く";
        AutomationProperties.SetName(button, title);
        ToolTipService.SetToolTip(button, title);
    }

    private Button ScopedEditionButton(Asset item, ExplorerEntry[] entries, AssetFile edition, string[]? remoteNames = null)
    {
        var button = FileLink("Unityで開く");
        button.Style = (Style)Resources["FileShortcutStyle"];
        bool direct = remoteNames == null;
        if (direct) DescribeEdition(button, edition);
        else TrackRemoteItem(button, item.Id, (_, missing) =>
        {
            direct = missing;
            if (direct) DescribeEdition(button, edition);
            else
            {
                button.Content = "Unity…";
                string label = item.Title + "の保存先と版を確認してUnityで開く";
                AutomationProperties.SetName(button, label);
                ToolTipService.SetToolTip(button, label);
            }
        }, remoteNames);
        button.Click += (_, _) =>
        {
            if (direct && (remoteNames == null || RemoteStillMissing(item.Id)))
                OpenScopedEdition(button, item, entries, edition, remoteNames != null);
            else RunFileShortcut(item, null, true);
        };
        return button;
    }

    private FrameworkElement DownloadFileRows(Asset item, InventoryFiles inventory)
    {
        var list = new StackPanel { Spacing = 3 };
        AddCardFiles(list, item, inventory.Files, inventory.Folders, compact: true);
        return list;
    }

    private Button SavedPickerButton(Asset item, string caption, string hint, Func<ExplorerShortcut> scope,
        Func<bool>? current = null)
    {
        var owner = client.Host;
        var state = workspace.State;
        var button = FileLink(caption);
        button.Style = (Style)Resources["FileShortcutStyle"];
        AutomationProperties.SetName(button, hint);
        ToolTipService.SetToolTip(button, hint);
        if (route.Kind == Screen.Search && current == null)
            current = BindSearchPicker(button, item, hint);
        button.Click += (_, _) =>
        {
            if (busy || !button.IsLoaded || owner == null || owner != client.Host ||
                !ReferenceEquals(state, workspace.State) || current?.Invoke() == false) return;
            pendingPreview = null;
            LiveWork("配布ファイルを選択", () => OpenProductFiles(item.Id, item.Title, scope: scope()), compact: true);
        };
        return button;
    }

    private Button? DownloadStatusAction(Asset item, ExplorerEntry[] entries)
    {
        if (entries.Length == 0)
        {
            if (!CanOfferFileShortcut(item)) return null;
            if (ExplorerEntry.SoleProductEdition(item, UnityMenuName, remoteConfigured: false) is { } only)
            {
                var alternatives = ExplorerEntry.RemoteNames(item, entries, UnityMenuName);
                return ScopedEditionButton(item, entries, only,
                    workspace.State.RemoteConfigured && alternatives.Length > 0 ? alternatives : null);
            }
            if (ExplorerLabels.SavedUnityChoices(item, UnityMenuName, workspace.State.RemoteConfigured) is { } choices)
                return SavedPickerButton(item, choices.Caption, choices.Hint,
                    () => ExplorerShortcut.ForSavedPicker(item, UnityMenuName, choices));
            return FileShortcut(item, compact: true, showRemote: true);
        }
        if (ExplorerEntry.SoleSavedEdition(entries, UnityMenuName) is { } saved)
        {
            var open = FileLink("Unityで開く", () => OpenEdition(item, saved, true));
            open.Style = (Style)Resources["FileShortcutStyle"];
            DescribeEdition(open, saved);
            return open;
        }
        if (ExplorerEntry.SoleLocalUnity(item, entries, UnityMenuName, workspace.State.RemoteConfigured) is { } file)
        {
            if (file.IsEdition) return ScopedEditionButton(item, entries, file);
            var direct = FileLink("Unityで開く", () =>
                RunFileShortcut(item, file.Name, true, source: FileMenuSource.Local, directMatch: file));
            direct.Style = (Style)Resources["FileShortcutStyle"];
            var title = string.Join("　", new[] { file.Variation, file.Name }.Where(v => v.Length > 0));
            AutomationProperties.SetName(direct, title + "をUnityで開く");
            ToolTipService.SetToolTip(direct, title);
            return direct;
        }
        if (entries is [var entry] && !(UnityMenuName(entry.Name) && entry.SavedEditions().Length > 0))
        {
            if (entry.Edition != null)
            {
                bool unity = entry.Saved && UnityMenuName(entry.Name);
                var open = FileLink(unity ? "Unityで開く" : "ファイル", () => OpenMatchedEntry(item, entry, unity));
                if (unity) open.Style = (Style)Resources["FileShortcutStyle"];
                AutomationProperties.SetName(open, entry.Label + (unity ? "をUnityで開く" : "の配布ファイルを確認"));
                ToolTipService.SetToolTip(open, entry.Label);
                return open;
            }
            if (!entry.Folder && !entry.Ambiguous)
                return FileShortcut(item, entry.Name, compact: true, showRemote: true);
            // A folder can share a name with an archive. A reused filename
            // must lead to the edition review even if another copy is saved.
            var action = entry.Folder ? "開く" : "版を確認";
            var button = FileLink(action, () => OpenMatchedEntry(item, entry, false));
            var hint = entry.Folder ? entry.Name + "をファイルタブで見る" : entry.Name + "の版を確認";
            AutomationProperties.SetName(button, hint);
            ToolTipService.SetToolTip(button, hint);
            return button;
        }

        // Search and inventory may contain folders or remote-only matches.
        // Keep the menu when any displayed choice would be lost in a local picker.
        if (ExplorerEntry.SavedRowChoices(item, entries, UnityMenuName) is { Length: > 1 } matches)
        {
            var preview = ExplorerLabels.MatchedUnityChoices(item, matches);
            return SavedPickerButton(item, preview.Caption, preview.Hint,
                () => ExplorerShortcut.ForSavedMatches(item, UnityMenuName, matches));
        }

        var choose = FileLink(entries.Length == 1 ? "Unity…" : "選択…");
        var label = entries.Length == 1 ? entries[0].Name + "の保存済みの版を選んでUnityで開く" :
            $"{item.Title}に一致した {entries.Length} 件から選択";
        AutomationProperties.SetName(choose, label);
        ToolTipService.SetToolTip(choose, label);
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            AddMatchingEntries(menu, item, entries);
        };
        var names = ExplorerEntry.RemoteNames(item, entries, UnityMenuName);
        if (workspace.State.RemoteConfigured && names.Length > 0)
        {
            var candidate = ExplorerEntry.SoleLocalUnity(item, entries, UnityMenuName, confirmedMissing: true);
            bool direct = false;
            var normal = choose.Style;
            TrackRemoteItem(choose, item.Id, (status, confirmedMissing) =>
            {
                direct = confirmedMissing && candidate != null;
                choose.Style = direct ? (Style)Resources["FileShortcutStyle"] : normal;
                if (direct && candidate is { IsEdition: true })
                {
                    DescribeEdition(choose, candidate);
                    return;
                }
                choose.Content = direct ? "Unityで開く" : "選択…";
                var hint = direct ? candidate!.Name + "をUnityで開く" : status switch
                {
                    "pending" => label + "　リモートを確認中…",
                    "offline" => label + "　リモートを確認できません",
                    _ => label
                };
                AutomationProperties.SetName(choose, hint);
                ToolTipService.SetToolTip(choose, hint);
            }, names);
            choose.Click += (_, _) =>
            {
                if (direct && candidate != null && RemoteStillMissing(item.Id))
                {
                    if (candidate.IsEdition) OpenScopedEdition(choose, item, entries, candidate, true);
                    else RunFileShortcut(item, candidate.Name, true, source: FileMenuSource.Local, directMatch: candidate);
                }
                else menu.ShowAt(choose);
            };
        }
        else choose.Flyout = menu;
        return choose;
    }
}
