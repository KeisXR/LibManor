using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;

namespace LibManor;

public sealed partial class MainPage
{
    private void ShowSetMenu(FrameworkElement anchor, AssetSet set) => ShowSetMenu(anchor, set, stayOnPage: false);

    private void ShowSetMenu(FrameworkElement anchor, AssetSet set, bool stayOnPage)
    {
        var menu = new MenuFlyout();
        var owner = client;
        bool InSetTab() => details && panel == Panel.Sets && tabs.Contains(panel) && client == owner;
        if (stayOnPage && browsedSetId != set.Id)
            ActionItem(menu, "開く", () =>
            {
                if (InSetTab() && workspace.State.Sets.Contains(set)) BrowseSet(set.Id);
            });
        if (route != new Route(Screen.Set, set.Id))
            ActionItem(menu, stayOnPage ? "セット詳細ページを開く" : "セットを開く", () => OpenSet(set.Id));
        if (!set.ReadOnly)
        {
            ActionItem(menu, "商品を追加", () => BeginEditing(set, stayOnPage: stayOnPage));
            if (stayOnPage)
                ActionItem(menu, "下に固定", () => BeginEditing(set, editingSetId == set.Id ? editingFolderId : null,
                    stayOnPage: true), editingSetId != set.Id || !editorPinned);
        }
        if (client.Host != null && set.Ids.Length != 0)
            ActionItem(menu, "Unity に渡す", () => OpenSetUnity(set));
        ActionItem(menu, "セット名をコピー", () => CopyLibraryText("セット名", set.Name));
        if (set.ReadOnly)
        {
            menu.Items.Add(new MenuFlyoutItem { Text = "未対応の構造があるため閲覧のみです", IsEnabled = false });
            menu.ShowAt(anchor);
            return;
        }
        ActionItem(menu, set.Pinned ? "固定を解除" : "よく使う項目に固定", async () => await Change(() => client.PinAsync(set.Id)));
        ActionItem(menu, "名前・対象アバターを編集", () => EditSet(set));
        if (client.Host != null)
        {
            void Picture(bool clear) => LiveWork("表紙画像", () => ChangePicture(set.Id, null, clear, cover: true), compact: true);
            ActionItem(menu, "表紙画像を選ぶ…", () => Picture(false));
            if (set.HasCover) ActionItem(menu, "商品画像を表紙に戻す", () => Picture(true));
            ActionItem(menu, "派生フォルダを追加", () => PickSetParent(set));
        }
        ActionItem(menu, "フォルダを追加", () => EditSetFolder(set));
        ActionItem(menu, "複製", async () =>
        {
            if (client != owner || !workspace.State.Sets.Contains(set)) return;
            var previous = browsedSetId;
            var query = panelSetQuery;
            if (await Change(() => owner.DuplicateAsync(set.Id)) is not { ChangedId: { } id } result ||
                client != owner || workspace.State != result || !result.Sets.Any(copy => copy.Id == id)) return;
            // A panel operation must not switch the library page or the editing target.
            if (!stayOnPage) OpenSet(id);
            else if (InSetTab() && browsedSetId == previous && panelSetQuery == query) BrowseSet(id);
        });
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "セットを削除", async () =>
        {
            var children = workspace.State.Sets.SelectMany(s => s.Folders).Count(f => f.ParentId == set.Id);
            var effect = children > 0 ? $"\nこのセットから派生した {children} 個のフォルダは、今の内容を保ったまま切り離されます。" : "";
            var dialog = Prompt("セットを削除しますか？", $"「{set.Name}」を削除します。商品や保存済みのファイルは残ります。{effect}", "削除", true);
            if (await dialog.ShowAsync() == ContentDialogResult.Primary)
                await Change(() => client.DeleteAsync(set.Id));
        });
        menu.ShowAt(anchor);
    }

    private ContentDialog Prompt(string title, object content, string primary, bool destructive = false) => new()
    {
        Title = title, Content = content, XamlRoot = XamlRoot, PrimaryButtonText = primary,
        CloseButtonText = "キャンセル", DefaultButton = destructive ? ContentDialogButton.Close : ContentDialogButton.Primary
    };

    private async void RemoveFromSet(object sender, RoutedEventArgs e)
    {
        if (workspace.CurrentSet != null) await RemoveProducts(workspace.CurrentSet, workspace.Selected);
    }
    private async Task RemoveProducts(AssetSet set, Asset[] items, string? folderId = null)
        => await RemoveSetEntries(set, items.Select(a => a.Id).ToArray(), folderId);

    private async Task RemoveSetEntries(AssetSet set, string[] ids, string? folderId, bool quick = false)
    {
        if (busy || set.ReadOnly || ids.Length == 0) return;
        var folder = set.Folders.FirstOrDefault(f => f.Id == folderId);
        if (folderId != null && folder == null) return;
        var target = folder != null ? set.Name + " › " + folder.Name :
            set.Folders.Length == 0 ? set.Name : set.Name + " › セット直下";
        if (ids.Length > 1 || (client.Host == null && !quick))
        {
            var dialog = Prompt("セットから外しますか？",
                $"「{target}」から {ids.Length} 件を外します。ライブラリの商品やファイルは残ります。", "外す", true);
            if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        }
        var state = await Change(() => client.RemoveAsync(set.Id, ids, folderId));
        if (state != null) SetChangeNotice(state, folderId, ids, target, added: false);
    }

    private void SetChangeNotice(LibraryState state, string? folderId, string[] ids, string target, bool added,
        bool copied = false, bool selectionBar = false)
    {
        var message = copied ? $"「{target}」にコピーしました。" :
            added ? $"「{target}」に {ids.Length} 件追加しました。" : $"「{target}」から {ids.Length} 件外しました。";
        var saved = selectionBar ? state.Sets.FirstOrDefault(s => s.Id == state.ChangedId) : null;
        if (state.UndoRevision is not { } revision || state.ChangedId is not { } id)
        {
            if (saved != null) SelectionAddedNotice(message, saved);
            else LiveMessage(message);
            return;
        }
        if (id == editingSetId && folderId == editingFolderId && ReferenceEquals(state, workspace.State))
        {
            var product = ids.Length == 1 ? state.Items.Concat(state.Worlds).FirstOrDefault(a => a.Id == ids[0]) : null;
            var subject = product == null ? $"{ids.Length} 件" : $"「{product.Title}」";
            var summary = copied ? $"{subject}をコピーしました。" :
                added ? $"{subject}を追加しました。" : $"{subject}を外しました。";
            if (SetEditUndo.Capture(client, state, folderId, summary) is { } undo)
            {
                editUndo = undo;
                if (saved != null) SelectionAddedNotice(message, saved);
                SyncSetIndicator();
                return;
            }
        }
        var revert = new NoticeCommand("元に戻す", async () =>
        {
            if (busy) return;
            if (await Change(() => client.UndoSetChangeAsync(id, revision)) != null)
                LiveMessage("セットの変更を元に戻しました。");
        });
        if (saved != null) SelectionAddedNotice(message, saved, revert);
        else LiveMessage(message, actions: [revert]);
    }

    private void RowMenu(object sender, RightTappedRoutedEventArgs e)
    {
        if (e.Handled || sender is not FrameworkElement { DataContext: AssetRow row } element ||
            e.OriginalSource is not DependencyObject source || ChildOwnsContext(source, element)) return;
        e.Handled = true;
        ShowProductMenu(element, row.Item, e.GetPosition(element));
    }
    private void RowActions(object sender, RoutedEventArgs e)
    {
        if (sender is Button { DataContext: AssetRow row } button) ShowProductMenu(button, row.Item, cardActions: true);
    }

    private void ShowProductMenu(FrameworkElement anchor, Asset item, Windows.Foundation.Point? point = null, bool cardActions = false)
    {
        var menu = route.Kind == Screen.Search
            ? ProductMenu(item, () => ShowPanelProduct(item), showLocation: true,
                fileMatch: (anchor.DataContext as AssetRow)?.SearchMatch, cardActions: cardActions)
            : ProductMenu(item, () => SelectProduct(item.Id, false, false, false, true), useSelection: true, cardActions: cardActions);
        if (point is { } location) menu.ShowAt(anchor, location);
        else menu.ShowAt(anchor);
    }

    private async void ClassifySelection(object sender, RoutedEventArgs e) => await Classify(workspace.Selected);
    private async Task Classify(Asset[] selected, string? destination = null, bool? destinationWorld = null)
    {
        if (busy || selected.Length == 0) return;
        var owner = client;
        var snapshot = workspace.State;
        var world = workspace.State.Worlds.ToHashSet();
        if (selected.Any(world.Contains) && !selected.All(world.Contains))
        {
            LiveMessage("アセットとワールドは別々に選択してください。", InfoBarSeverity.Warning);
            return;
        }
        bool fromWorld = world.Contains(selected[0]);
        bool assetBatch = !fromWorld && selected.Length > 1;
        var origin = fromWorld ? 1 : 0;
        var initialKind = (destinationWorld ?? fromWorld) ? 1 : 0;
        if (initialKind != origin && owner.Host == null) return;
        var kind = new ComboBox { Header = "移動先", HorizontalAlignment = HorizontalAlignment.Stretch,
            ItemsSource = new[] { "アセット", "ワールド" }, SelectedIndex = initialKind };
        var target = new ComboBox { Header = "ジャンル", PlaceholderText = "ジャンルを選択",
            HorizontalAlignment = HorizontalAlignment.Stretch };
        string[] genres = [];
        void UpdateGenres()
        {
            target.SelectedIndex = -1;
            target.Items.Clear();
            genres = kind.SelectedIndex == 1 ? workspace.State.WorldGenres : workspace.State.AssetGenres;
            foreach (var label in genres) target.Items.Add(label);
            if (kind.SelectedIndex == origin && (client.Host == null || selected.All(a => a.Manual)))
                target.Items.Add(client.Host == null ? "最初の分類に戻す" : "手動分類の固定を解除");
            if (kind.SelectedIndex != initialKind) return;
            // AssetsPage starts a batch with no genre. Confirming the current
            // genre would also pin every automatically classified item.
            if (assetBatch && destination == null) return;
            string initial = destination ?? (selected.All(a => a.Genre == selected[0].Genre) ? selected[0].Genre : "");
            target.SelectedIndex = Array.IndexOf(genres, initial);
        }
        kind.SelectionChanged += (_, _) => UpdateGenres();
        UpdateGenres();
        var body = new StackPanel { MinWidth = 300, Spacing = 10 };
        body.Children.Add(InspectorHeading($"選択中の {selected.Length:N0} 件", 14));
        var products = new StackPanel { Spacing = 7, Padding = new Thickness(0, 0, 12, 0) };
        body.Children.Add(new ScrollViewer { MaxHeight = 155, Content = products });
        if (client.Host != null) body.Children.Add(kind);
        body.Children.Add(target);
        var explanation = InspectorNote("");
        body.Children.Add(explanation);
        if (client.Host != null && selected.Any(a => a.Manual) && selected.Any(a => !a.Manual))
            body.Children.Add(Paragraph($"自動分類の商品が {selected.Count(a => !a.Manual)} 件あります。固定の解除は手動分類の商品だけを選んでください。", 12));
        body.Children.Add(Paragraph(IsTrial ? "試用版でのみ変更します。2.x には書き戻しません。" :
            "開発版でのみ変更します。元のライブラリには書き戻しません。", 12));
        var dialog = Prompt(assetBatch ? "ジャンルを変更" : "分類を編集", body, "変更");
        Asset[] applicable = [];
        string? choice = null;
        var labels = new List<(Asset Item, TextBlock Detail)>();
        var changes = new HashSet<Asset>();
        string Review(Asset item)
        {
            string current = (item.Genre.Length == 0 ? "未分類" : item.Genre) +
                (item.Manual ? "（手動固定済み）" : "（自動）");
            if (target.SelectedIndex < 0) return current;
            if (!changes.Contains(item)) return current + "　変更なし";
            if (choice == null) return current + (owner.Host == null ? " → 最初の分類" : " → 固定を解除");
            if (kind.SelectedIndex == origin && choice == item.Genre) return current + " → 手動で固定";
            string category = kind.SelectedIndex == origin ? "" : kind.SelectedIndex == 1 ? "ワールド / " : "アセット / ";
            return current + " → " + category + choice + "（手動）";
        }
        void UpdateCount()
        {
            int index = target.SelectedIndex;
            bool picked = index >= 0 && index < target.Items.Count;
            choice = picked && index < genres.Length ? genres[index] : null;
            var moving = kind.SelectedIndex != origin;
            applicable = picked ? ClassificationDisplay.Applicable(selected, choice, moving) : [];
            changes = applicable.ToHashSet();
            foreach (var (item, detail) in labels) detail.Text = Review(item);
            int skipped = selected.Length - applicable.Length;
            bool reset = picked && choice == null;
            bool pinOnly = choice != null && !moving && applicable.Length > 0 && applicable.All(a => a.Genre == choice);
            dialog.IsPrimaryButtonEnabled = applicable.Length > 0;
            dialog.PrimaryButtonText = reset
                ? (owner.Host == null ? $"{applicable.Length:N0} 件を戻す" : $"{applicable.Length:N0} 件の固定を解除")
                : pinOnly ? $"{applicable.Length:N0} 件を手動で固定"
                : $"{applicable.Length:N0} 件を移動";
            explanation.Text = !picked ? "移動先のジャンルを選んでください。" :
                reset ? (owner.Host == null ? "最初の分類に戻します。" : "手動分類の固定を解除し、自動分類の対象に戻します。") :
                skipped == selected.Length ? "すべて選択したジャンルに手動で固定済みです。" :
                (skipped > 0 ? $"固定済みの {skipped:N0} 件は変更しません。" : "") +
                (pinOnly ? "現在のジャンルに固定し、自動分類の対象から外します。" :
                    "変更する商品は手動分類になり、自動分類の対象から外れます。");
        }
        target.SelectionChanged += (_, _) => UpdateCount();
        UpdateCount();
        AppendBatch(products, selected, item =>
        {
            var row = new StackPanel { Spacing = 2 };
            row.Children.Add(Paragraph(InspectionDisplay.Label(item.Title), 13));
            var detail = InspectorNote(Review(item));
            labels.Add((item, detail));
            row.Children.Add(detail);
            return row;
        });
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        if (owner != client || applicable.Length == 0) return;
        if (snapshot != workspace.State)
        {
            LiveMessage("ライブラリが更新されました。分類する商品を選び直してください。", InfoBarSeverity.Warning);
            return;
        }
        var ids = applicable.Select(a => a.Id).ToArray();
        var targetKind = kind.SelectedIndex == origin ? null : kind.SelectedIndex == 1 ? "world" : "asset";
        // The host can reverse a single edit by revision. A batch stays one transaction.
        if (owner.Host != null && applicable is [var one] && (fromWorld || snapshot.Items.Contains(one)))
        {
            MoveFromMenu(one, choice == null ? null : targetKind ?? (fromWorld ? "world" : "asset"), choice);
            return;
        }
        if (await Change(() => client.ClassifyAsync(ids, choice, targetKind)) == null) return;
        LiveMessage(choice == null ? (client.Host == null ? $"{ids.Length} 件を最初の分類に戻しました。" : $"{ids.Length} 件の固定を解除しました。") : $"{ids.Length} 件を「{choice}」に変更しました。");
    }
}
