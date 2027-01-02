using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // A card can stay visible while the editing set, selection or remote hints
    // change. Build only the opened menu, including its submenus, at that time.
    private MenuFlyout ProductMenu(Asset item, Action preview, bool useSelection = false, bool showLocation = false,
        LibrarySearch.Product? fileMatch = null, bool cardActions = false)
    {
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            menu.Items.Clear();
            var selected = useSelection && workspace.IsSelected(item.Id) ? workspace.Selected : [item];
            if (selected.Length == 0 || !selected.Any(row => row.Id == item.Id)) selected = [item];
            bool single = selected.Length == 1;
            bool live = client.Host != null;
            bool world = workspace.State.Worlds.Any(row => row.Id == item.Id);

            async void EditClassification()
            {
                if (live)
                    LiveWork("分類を編集", () => EditProductClassification(item), compact: true);
                else
                    await Classify(selected);
            }

            if (cardActions && single)
            {
                var state = workspace.State;
                var editing = state.Sets.Any(s => !s.ReadOnly && s.Id == editingSetId);
                ActionItem(menu, editing ? "別のセットに追加" : "セットに追加", async () =>
                {
                    if (ReferenceEquals(state, workspace.State)) await AddItems([item]);
                    else LiveMessage("セットの内容が変わりました。商品メニューを開き直してください。", InfoBarSeverity.Warning);
                });
                // Keep the row's ellipsis in the same order as ProductExclusions.
                // Right-click keeps the full context menu with nested tools.
                ActionItem(menu, "分類を編集", EditClassification);
                if (live)
                {
                    ActionItem(menu, "分類記録を見る", () => OpenProductLog(item));
                    AddProductGenres(menu, item, world, "移動");
                    AddClassificationShortcuts(item, world, (text, action) => ActionItem(menu, text, action));
                }
                menu.Items.Add(new MenuFlyoutSeparator());
            }
            if (!single)
                menu.Items.Add(new MenuFlyoutItem { Text = $"この商品のみ　{InspectionDisplay.Label(item.Title)}", IsEnabled = false });
            ActionItem(menu, "プレビューで見る", preview);
            if (showLocation && single)
                ActionItem(menu, world ? "ワールド一覧で見る" : "アセット一覧で見る", () => OpenProduct(item.Id));
            if (live && single && PreviewHidden(item)) ActionItem(menu, "画像の表示設定を開く", OpenImageSettings);
            if (single)
            {
                if (!cardActions) ActionItem(menu, "分類を編集…", EditClassification);
                menu.Items.Add(new MenuFlyoutSeparator());
            }

            // File and edition choices always belong to the row that opened the menu.
            var match = useSelection ? workspace.MatchFor(item) : fileMatch;
            var entries = live && ReferenceEquals(match?.Asset, item) ? ExplorerEntry.From(match) : [];
            if (entries.Length > 0) AddMatchingEntries(menu, item, entries, context: true);
            else if (route.Kind == Screen.Avatar && fileMatch is { Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0 })
                ActionItem(menu, "商品の全ファイルを見る", () => ShowAvatarProduct(item, null, Panel.Files));
            else if (fileMatch is { Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0 })
                ActionItem(menu, "ファイルタブで見る", () => ShowPanelProduct(item, Panel.Files));
            else AddProductFileActions(menu, item);

            menu.Items.Add(new MenuFlyoutSeparator());
            if (!single)
            {
                // Keep read-only shortcuts under "この商品のみ", above the counted batch actions.
                AddCompatibleAvatars(menu, item);
                AddProductLinks(menu, item);
                menu.Items.Add(new MenuFlyoutSeparator());
                ActionItem(menu, $"{selected.Length} 件の分類を編集…", async () => await Classify(selected));
            }
            AddProductSetActions(menu, item, selected, chooserVisible: cardActions && single);
            if (!single) return;

            if (menu.Items.LastOrDefault() is not MenuFlyoutSeparator) menu.Items.Add(new MenuFlyoutSeparator());
            if (live && !cardActions) AddProductGenres(menu, item, world);
            AddCompatibleAvatars(menu, item);
            AddProductTools(menu, item, world, entries, cardActions);
            menu.Items.Add(new MenuFlyoutSeparator());
            AddProductLinks(menu, item);

            if (live)
            {
                menu.Items.Add(new MenuFlyoutSeparator());
                AddProductUpdateAction(menu, item);
                ActionItem(menu, "管理対象から除外", () => ExcludeFromMenu(item, true));
            }
        };
        return menu;
    }

    private void AddProductLinks(MenuFlyout menu, Asset item)
    {
        if (BoothProductUrl(item) is { } url)
        {
            ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(item));
            ActionItem(menu, "BOOTH URL をコピー", () => CopyLibraryText("BOOTH URL ", url));
        }
        var copy = new MenuFlyoutSubItem { Text = "コピー" };
        ProductCommand(copy, "商品名をコピー", () => CopyLibraryText("商品名", item.Title));
        ProductCommand(copy, "商品ID をコピー", () => CopyLibraryText("商品ID ", item.Id));
        if (item.Shop.Length > 0)
            ProductCommand(copy, "ショップ名をコピー", () => CopyLibraryText("ショップ名", item.Shop));
        menu.Items.Add(copy);
    }

    private void AddProductUpdateAction(MenuFlyout menu, Asset item)
    {
        var host = Host;
        var state = workspace.State;
        bool Current() => host == client.Host && ReferenceEquals(state, workspace.State);
        void Settings() { if (Current()) OpenAssetSettings(); }

        // Use the rail's snapshot to avoid fetching the entire library on every menu open.
        if (assetOwner != host || assetStatus.ValueKind != JsonValueKind.Object)
        {
            ActionItem(menu, "確認対象を設定", Settings);
            return;
        }
        if (assetStatus.Flag("allProducts"))
        {
            ActionItem(menu, "全商品の更新確認設定を開く", Settings);
            return;
        }

        bool Watched(JsonElement status) =>
            status.Rows("rows").Any(row => row.Text("boothId") == item.Id && row.Flag("enabled"));
        bool before = Watched(assetStatus);
        string label = before ? "確認対象から外す" : "確認対象に追加する";
        ActionItem(menu, label, () => LiveWork(label, async () =>
        {
            if (!Current()) return;
            var latest = await Request("updateStatus");
            if (!Current()) return;
            if (checkingAssets || latest.Flag("running"))
                throw new InvalidOperationException("更新確認を停止するか、終了してから変更してください。");
            if (latest.Flag("allProducts") || Watched(latest) != before)
            {
                AcceptAssetStatus(latest, announce: false);
                LiveMessage("更新確認の設定が変わりました。商品メニューを開き直してください。", InfoBarSeverity.Warning);
                return;
            }
            await ChangeUpdateTargets(new JsonObject { ["boothId"] = item.Id, ["enabled"] = !before });
            if (host == client.Host)
                LiveMessage(before ? $"「{item.Title}」を更新確認の対象から外しました。" : $"「{item.Title}」を更新確認の対象にしました。");
        }, compact: true), enabled: !checkingAssets);
    }

    private static void ProductCommand(MenuFlyoutSubItem group, string label, Action action)
    {
        var button = new MenuFlyoutItem { Text = label };
        button.Click += (_, _) => action();
        group.Items.Add(button);
    }

    private void AddProductGenres(MenuFlyout menu, Asset item, bool world, string label = "ジャンルを変更")
    {
        var move = new MenuFlyoutSubItem { Text = label };
        void Group(bool toWorld)
        {
            bool same = toWorld == world;
            string kind = toWorld ? "ワールド" : "アセット";
            move.Items.Add(new MenuFlyoutItem { Text = same ? kind : kind + "へ移動", IsEnabled = false });
            foreach (var genre in toWorld ? workspace.State.WorldGenres : workspace.State.AssetGenres)
            {
                var option = new ToggleMenuFlyoutItem { Text = genre, IsChecked = same && genre == item.Genre };
                option.Click += (_, _) => MoveFromMenu(item, toWorld ? "world" : "asset", genre);
                move.Items.Add(option);
            }
        }
        Group(world);
        move.Items.Add(new MenuFlyoutSeparator());
        Group(!world);
        menu.Items.Add(move);
    }

    private void AddCompatibleAvatars(MenuFlyout menu, Asset item)
    {
        var keys = (item.Coverage?.Linked ?? item.Avatars).Concat(item.AvatarKeys).ToHashSet();
        if (keys.Count == 0) return;
        var avatars = new MenuFlyoutSubItem { Text = "対応アバターを見る" };
        foreach (var avatar in workspace.State.Avatars.Where(a => keys.Contains(workspace.State.KeyFor(a))))
            ProductCommand(avatars, InspectionDisplay.Label(avatar.Name), () => OpenAvatar(avatar));
        if (avatars.Items.Count > 0) menu.Items.Add(avatars);
    }

    private void AddProductTools(MenuFlyout menu, Asset item, bool world, ExplorerEntry[] entries, bool cardActions)
    {
        var tools = new MenuFlyoutSubItem { Text = "整理・その他" };
        if (client.Host != null)
        {
            if (!cardActions)
            {
                AddClassificationShortcuts(item, world, (text, action) => ProductCommand(tools, text, action));
                ProductCommand(tools, "分類記録を見る", () => OpenProductLog(item));
                tools.Items.Add(new MenuFlyoutSeparator());
            }
            if (entries.Length == 0)
                ProductCommand(tools, "配布ファイル・Unity", () => LiveWork("配布ファイル", () => FileActions(item.Id, item.Title)));
            else if (entries.Any(entry => !entry.Folder))
                ProductCommand(tools, "一致した配布ファイル・Unity", () => LiveWork("配布ファイル", async () =>
                {
                    var config = await Request("status");
                    var available = await FileChoices(item.Id, config);
                    var scope = ExplorerEntry.ForStatus(available.EnumerateArray().ToArray(), item.FolderNames, entries);
                    await FileActions(item.Id, item.Title, scope.Files, probed: config);
                }));
            ProductCommand(tools, "導入済みプロジェクト", () =>
                LiveWork("導入済みプロジェクト", () => InstalledProjects(item), compact: true));
        }
        if (item.Shop.Length > 0)
            ProductCommand(tools, "同じショップの商品を検索", () => Navigate(new(Screen.Search, item.Shop)));
        if (tools.Items.Count != 0) menu.Items.Add(tools);
    }

    private void AddClassificationShortcuts(Asset item, bool world, Action<string, Action> add)
    {
        if (!world)
            add("アバター本体として登録", () =>
                LiveWork("アバター本体として登録", () => RegisterOwnedBody(item.Id, item.Title), compact: true));
        if (item.Manual)
            add("自動分類に戻す", () => MoveFromMenu(item, null, null));
    }

    private void OpenProductLog(Asset item) => OpenClassificationLog(item.Id);

    private void MoveFromMenu(Asset item, string? kind, string? genre) =>
        LiveWork("分類を変更", async () =>
        {
            var request = new JsonObject { ["op"] = "classify", ["ids"] = new JsonArray(item.Id), ["canUndo"] = true };
            if (kind != null)
            {
                request["targetKind"] = kind;
                request["genre"] = genre;
            }
            var result = await Host.Send(request);
            await ReloadLive();
            string revision = result.Text("revision");
            if (revision == "")
            {
                LiveMessage("すでにこの分類に設定されています。");
                return;
            }
            LiveMessage(genre == null ? "自動分類の対象に戻しました。" : $"「{genre}」へ移動しました。",
                actions: [new("元に戻す", () => LiveWork("元に戻す", async () =>
            {
                await Host.Send(new JsonObject { ["op"] = "classifyUndo", ["id"] = item.Id, ["revision"] = revision });
                await ReloadLive();
                LiveMessage(genre == null ? "手動の分類に戻しました。" : "移動を元に戻しました。");
            }))]);
        }, compact: true);

    private void ExcludeFromMenu(Asset item, bool exclude) =>
        LiveWork(exclude ? "管理対象から除外" : "除外を元に戻す", async () =>
        {
            await Host.Send(new JsonObject { ["op"] = "exclude", ["id"] = item.Id, ["excluded"] = exclude });
            await ReloadLive();
            LiveMessage(exclude ? $"「{item.Title}」を管理対象から除外しました。手元のファイルは残ります。" : "除外を元に戻しました。",
                actions: exclude ? [new("元に戻す", () => ExcludeFromMenu(item, false))] : []);
        }, compact: true);
}
