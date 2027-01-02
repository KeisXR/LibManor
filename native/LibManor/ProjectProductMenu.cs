using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    // The two searches coexist on the same page. Keep each shortcut within
    // its own results, including any rows appended after a search or expansion.
    private static void BindProjectResultKeys(TextBox query, FilterInput input, IEnumerable<Button> rows,
        params FrameworkElement[] regions)
    {
        const string help = "↓ で商品へ移動、↑↓ で行を移動、Shift+F10 で商品の操作、Ctrl+F で検索、Esc で検索語を消去";
        AutomationProperties.SetHelpText(query, help);
        ToolTipService.SetToolTip(query, help);
        foreach (var region in regions)
            region.PreviewKeyDown += (_, e) =>
            {
                if (e.Handled || input.Composing || query.Text != input.Text ||
                    Down(VirtualKey.Menu) || Down(VirtualKey.Shift)) return;
                if (MultiKey())
                {
                    if (e.Key != VirtualKey.F) return;
                    e.Handled = query.Focus(FocusState.Keyboard);
                    if (e.Handled) query.SelectAll();
                    return;
                }
                if (query.FocusState != FocusState.Unfocused)
                {
                    if (e.Key == VirtualKey.Escape && query.Text.Length > 0)
                    {
                        e.Handled = true;
                        query.Text = "";
                    }
                    else if (e.Key == VirtualKey.Down && rows.FirstOrDefault() is { } first)
                        e.Handled = first.Focus(FocusState.Keyboard);
                    return;
                }
                if (e.Key is not (VirtualKey.Up or VirtualKey.Down)) return;
                var buttons = rows.ToArray();
                int index = Array.FindIndex(buttons, button => button.FocusState != FocusState.Unfocused);
                if (index < 0) return; // Preserve native navigation in filters and file controls.
                int next = index + (e.Key == VirtualKey.Up ? -1 : 1);
                if (next < 0) e.Handled = query.Focus(FocusState.Keyboard);
                else if (next < buttons.Length) e.Handled = buttons[next].Focus(FocusState.Keyboard);
            };
    }

    private static void FocusAddedProduct(StackPanel panel, List<Button> rows, int start)
    {
        if (start >= rows.Count) return;
        var first = rows[start];
        panel.UpdateLayout();
        if (first.Focus(FocusState.Keyboard))
            first.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0.5 });
    }

    // Both the scan results and the suggested assets can include several
    // editions of one product. A product's verdict never selects an edition.
    private void ProjectUnityMenu(MenuFlyout menu, Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, Func<bool> current, Func<Task> recheck, Action? allSources)
    {
        ProjectUnityCommands(menu, item, origin, scan, product, current, recheck, savedOnly: false);
        if (allSources != null)
            ActionItem(menu, "リモートも含めてUnityで開く…", allSources);
    }

    // The product menu lists individual files. In local-only mode, return
    // one primary button instead, with a flat picker only for multiple files.
    private Button? ProjectUnityCommands(MenuFlyout menu, Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, Func<bool> current, Func<Task> recheck, bool savedOnly)
    {
        (AssetFile File, FileMenuSource Source)[] Choices()
        {
            var remote = !savedOnly && workspace.State.RemoteConfigured && hintLibrary == workspace.State && !remoteUnavailable &&
                remoteHints.TryGetValue(item.Id, out var hint) && hint.Status == "unity" && hint.Until > Environment.TickCount64
                ? hint.UnityFiles : null;
            return ProjectDistribution.UnityChoices(item, origin, scan, product, UnityMenuName, remote);
        }
        static string Label(AssetFile file, FileMenuSource source) =>
            InspectionDisplay.Label(file.Name) + (file.Variation == "" ? "" : $"（{InspectionDisplay.Label(file.Variation)}）") +
            (source == FileMenuSource.Remote ? "　リモート" : "");

        var choices = Choices();
        if (choices.Length == 0 || choices.Select(c => Workspace.Fold(Label(c.File, c.Source))).Distinct().Count() != choices.Length)
            return null;
        var group = !savedOnly && choices.Length > 1 ? new MenuFlyoutSubItem { Text = "Unityで開く" } : null;
        foreach (var (file, source) in choices)
        {
            var expected = (file.Name, file.Variation, file.Bytes, file.IsEdition);
            var label = Label(file, source);
            var hint = $"{label} を「{InspectionDisplay.Label(origin.Project.Name)}」に渡す";
            void Open() => LiveWork("Unityで開く", async () =>
            {
                // A filter, storage hint or background scan may have changed
                // while the menu was open. Never substitute a different source.
                if (!current() || Choices().Where(c => c.Source == source &&
                    (c.File.Name, c.File.Variation, c.File.Bytes, c.File.IsEdition) == expected).ToArray() is not [var chosen])
                    throw new InvalidOperationException("候補が変わりました。プロジェクトの配布ファイルを選び直してください。");
                await OpenProjectDistribution(item, origin, chosen.File, source);
                if (current()) await recheck();
            }, compact: true);
            if (savedOnly && choices.Length == 1)
            {
                var direct = FileLink("手元→Unity", Open);
                AutomationProperties.SetName(direct, "手元→Unity　" + hint);
                ToolTipService.SetToolTip(direct, hint);
                return direct;
            }
            var command = new MenuFlyoutItem { Text = choices.Length == 1 ? "Unityで開く　" + label : label };
            AutomationProperties.SetName(command, "Unityで開く　" + hint);
            ToolTipService.SetToolTip(command, hint);
            command.Click += (_, _) => Open();
            if (group == null) menu.Items.Add(command);
            else group.Items.Add(command);
        }
        if (group != null) menu.Items.Add(group);
        if (savedOnly)
        {
            var picker = FileLink($"手元→Unity…　{choices.Length} 件");
            var hint = $"{item.Title} の保存済みファイルから「{InspectionDisplay.Label(origin.Project.Name)}」に渡すものを選びます。";
            AutomationProperties.SetName(picker, "手元→Unity　" + hint);
            ToolTipService.SetToolTip(picker, hint);
            picker.Flyout = menu;
            picker.Unloaded += (_, _) => { if (menu.IsOpen) menu.Hide(); };
            return picker;
        }
        return null;
    }

    // Prefer a local shortcut when a share could delay the ordinary choice.
    private Button? ProjectSavedButton(Asset item, ProjectImport origin, ProjectScan scan,
        JsonElement product, Func<bool> current, Func<Task> recheck)
    {
        if (!scan.Complete || !workspace.State.RemoteConfigured ||
            !ExplorerEntry.RemoteNames(item, [], UnityMenuName).Any(name => origin.Hit == null || origin.Hit.Names.Contains(name)))
            return null;
        return ProjectUnityCommands(new MenuFlyout(), item, origin, scan, product, current, recheck, savedOnly: true);
    }

    private void ProjectProductMenu(Button button, JsonElement product, Asset? asset, ProjectImport origin, Action open,
        Action<MenuFlyout>? addUnity = null, Func<bool>? current = null)
    {
        if (asset != null)
        {
            BindProductDrag(button, asset);
            BindPreviewSelection(button, () => panelProduct?.Target is { } target &&
                target.MatchesRow(asset, origin) && PanelProject(asset) != null);
        }
        var menu = ProjectContextMenu(product, asset, origin, open, addUnity: addUnity);
        if (current != null)
        {
            menu.Opening += (_, _) => { if (!current()) menu.Items.Clear(); };
            button.Unloaded += (_, _) => { if (menu.IsOpen) menu.Hide(); };
        }
        button.ContextFlyout = menu;
    }

    // Like the 2.x li/article, the product includes the inline commands and
    // the space between them. Leave each command's normal click untouched.
    private static void BindProjectRowMenu(Microsoft.UI.Xaml.Controls.Panel row, Button button)
    {
        if (button.ContextFlyout is not MenuFlyout menu) return;
        row.Background = BrowseControls.Ink(0);
        row.ContextFlyout = menu;
        row.KeyDown += (_, e) =>
        {
            if (e.Handled || (e.Key != VirtualKey.Application && !(e.Key == VirtualKey.F10 && Down(VirtualKey.Shift)))) return;
            e.Handled = true;
            menu.ShowAt(button);
        };
    }

    private MenuFlyout ProjectContextMenu(JsonElement product, Asset? asset, ProjectImport origin, Action open,
        bool inPreview = false, Action<MenuFlyout>? addUnity = null)
    {
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            var id = asset?.Id ?? product.Text("boothId");
            var title = asset?.Title ?? product.Text("title");
            // Avatar bodies can have a library link without an Asset row.
            var target = asset ?? new Asset { Id = id, Title = title };
            if (asset != null)
            {
                ActionItem(menu, "詳細を開く", () => OpenProduct(asset.Id));
                if (!inPreview && !origin.Unresolved)
                    ActionItem(menu, "プレビューで見る", () => ShowPanelProduct(asset, project: origin));
            }
            else if (product.TryGetProperty("link", out var link) && link.Text("kind").Length > 0)
                ActionItem(menu, "詳細を開く", open);
            if (BoothProductUrl(target) is { } url)
            {
                ActionItem(menu, "BOOTH ページを開く", () => OpenBoothProduct(target));
                ActionItem(menu, "BOOTH URL をコピー", () => CopyLibraryText("BOOTH URL", url));
            }

            // A scan's source path is never a file action. Re-resolve only
            // registered names within the current project search result.
            if (client.Host != null && !origin.Unresolved && id.Length > 0)
            {
                menu.Items.Add(new MenuFlyoutSeparator());
                addUnity?.Invoke(menu);
                ActionItem(menu, "配布ファイルを見る", () => LiveWork("配布ファイル",
                    () => FileActions(id, title, origin: origin), compact: true));
                if (asset != null && origin.Hit?.MatchedEdition is { } chosen)
                {
                    if (chosen.Status == "保存済み")
                    {
                        ActionItem(menu, "保存先フォルダを開く", () => OpenEditionPlace(asset, chosen, true, origin));
                        if (FilePlace.IsArchive(chosen.Name))
                            ActionItem(menu, "ファイルタブで見る", () => OpenEditionPlace(asset, chosen, false, origin));
                    }
                }
                else if (asset != null)
                {
                    var local = asset.FileDetails.Where(file => file.Status is "保存済み" or "一部あり")
                        .Where(file => origin.Hit == null || origin.Hit.Names.Contains(file.Name))
                        .Select(file => (Name: file.Name, Source: FileMenuSource.Local));
                    var places = local.Concat(asset.FolderNames.Where(_ => origin.Hit == null)
                        .Select(name => (Name: name, Source: FileMenuSource.Folder))).Distinct().ToArray();
                    void Places(string label, bool reveal)
                    {
                        var choices = places.Where(p => reveal || p.Source == FileMenuSource.Folder ||
                            FilePlace.IsArchive(p.Name)).ToArray();
                        if (choices.Length > 0)
                            FileMenuChoices(menu, label, choices, (name, source) => LiveWork(label,
                                () => ShowProductFile(asset, name, source, revealSelection: reveal,
                                    origin: reveal || source == FileMenuSource.Folder ? null : origin), compact: true), asset);
                    }
                    Places("保存先フォルダを開く", true);
                    Places("ファイルタブで見る", false);
                }
                else if (origin.Hit == null && product.Rows("packages").Length > 0)
                {
                    // Avatar bodies have no cached file names. Only an unfiltered
                    // result may reveal the first file in the current registration.
                    ActionItem(menu, "保存先フォルダを開く", () => LiveWork("保存先を開く",
                        () => ShowProductFile(target, null, FileMenuSource.Local, revealSelection: true), compact: true));
                }
            }
            if (asset != null)
            {
                menu.Items.Add(new MenuFlyoutSeparator());
                AddProductSetActions(menu, asset, [asset]);
                if (client.Host != null)
                {
                    menu.Items.Add(new MenuFlyoutSeparator());
                    ActionItem(menu, "分類を編集…", () => LiveWork("分類を編集", () => EditProductClassification(asset), compact: true));
                    AddProductGenres(menu, asset, workspace.State.Worlds.Any(row => row.Id == asset.Id));
                }
                AddCompatibleAvatars(menu, asset);
            }
            menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "商品名をコピー", () => CopyLibraryText("商品名", title));
            if (id.Length > 0) ActionItem(menu, "商品ID をコピー", () => CopyLibraryText("商品ID ", id));
            if (asset != null && client.Host != null)
            {
                menu.Items.Add(new MenuFlyoutSeparator());
                ActionItem(menu, "管理対象から除外", () => ExcludeFromMenu(asset, true));
            }
        };
        return menu;
    }
}
