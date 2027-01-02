using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // ProductExclusions.tsx reads the full list only while its disclosure is open.
    private Expander ImportProducts(ImportView view)
    {
        var contents = new StackPanel { Spacing = 10 };
        var section = ImportDisclosure(view, "import-exclusions", "商品を管理・除外", contents);
        bool loading = false;
        async void Load()
        {
            if (!section.IsLoaded || !section.IsExpanded || loading) return;
            loading = true;
            contents.Children.Clear();
            contents.Children.Add(BrowseControls.Text("読み込み中", 13));
            try
            {
                var products = (await Request("managed")).EnumerateArray().ToArray();
                if (!section.IsLoaded || !section.IsExpanded) return;
                contents.Children.Clear();
                ShowManagedProducts(contents, view, products);
            }
            catch (Exception)
            {
                if (!section.IsLoaded) return;
                contents.Children.Clear();
                contents.Children.Add(Paragraph("商品を読み込めませんでした。"));
                contents.Children.Add(LiveButton("もう一度読み込む", Load));
            }
            finally { loading = false; }
        }
        section.Loaded += (_, _) => Load();
        section.Expanding += (_, _) => DispatcherQueue.TryEnqueue(Load);
        return section;
    }

    private void ShowManagedProducts(StackPanel body, ImportView view, JsonElement[] products)
    {
        var host = Host;
        body.Children.Add(BrowseControls.Text("除外した商品は表示・分類・ファイル整理の対象から外れます。手元のファイルは削除しません。", 13));
        var query = new TextBox { Header = "商品を検索", Text = view.Query, PlaceholderText = "商品名・ショップ名・商品ID" };
        var scope = new ComboBox { Header = "表示する商品", ItemsSource = new[] { "すべて", "対象の商品", "未分類", "除外中" }, SelectedIndex = view.Filter };
        AutomationProperties.SetName(query, "商品を検索");
        AutomationProperties.SetName(scope, "表示する商品");
        body.Children.Add(ImportRow(query, scope, 400));
        var counts = BrowseControls.Text("", 13);
        var items = new StackPanel { Spacing = 8 };
        body.Children.Add(counts);
        body.Children.Add(items);
        var excluded = products.Count(p => p.Flag("excluded"));
        var searchable = products.Select(p => (Row: p, Text: Workspace.Fold($"{p.Text("title")} {p.Text("shop")} {p.Text("boothId")}"))).ToArray();
        var assets = workspace.State.Items.Concat(workspace.State.Worlds).DistinctBy(item => item.Id).ToDictionary(item => item.Id);
        void Filter()
        {
            items.Children.Clear();
            var terms = new LibrarySearch(view.Query).Terms;
            var matches = searchable.Where(p => view.Filter switch
            {
                1 => !p.Row.Flag("excluded"),
                2 => !p.Row.Flag("excluded") && p.Row.Text("category") == "",
                3 => p.Row.Flag("excluded"),
                _ => true
            }).Where(p => terms.All(t => p.Text.Contains(t, StringComparison.Ordinal))).Select(p => p.Row).ToArray();
            var count = matches.Length == products.Length ? $"合計 {products.Length:N0} 件" :
                $"{products.Length:N0} 件中 {matches.Length:N0} 件を表示";
            counts.Text = $"{count}・除外中 {excluded:N0} 件";
            if (matches.Length == 0) { items.Children.Add(Paragraph("該当する商品はありません")); return; }
            var shown = 0;
            void More()
            {
                int end = Math.Min(shown == 0 ? view.ManagedLimit : shown + 40, matches.Length);
                view.ManagedLimit = Math.Max(40, end);
                while (shown < end)
                {
                    var product = matches[shown++];
                    var id = product.Text("boothId");
                    var title = product.Text("title");
                    bool removed = product.Flag("excluded");
                    bool Current() => body.IsLoaded && host == client.Host && view == importView;
                    var controls = new List<Button>();
                    Action? editClassification = null;
                    if (!removed)
                    {
                        var files = Operation("配布ファイル", () => FileActions(id, title));
                        AutomationProperties.SetName(files, title + "の配布ファイルを確認");
                        controls.Add(files);
                        // Avatar bodies and uncategorized products can have no catalog card.
                        // The editor loads the current product and its revision by ID.
                        var item = assets.GetValueOrDefault(id) ?? new Asset { Id = id, Title = title };
                        editClassification = () =>
                        {
                            if (Current()) LiveWork("分類を編集", () => EditProductClassification(item), compact: true);
                        };
                        var edit = LiveButton("編集", editClassification);
                        AutomationProperties.SetName(edit, title + "の分類を編集");
                        controls.Add(edit);
                    }
                    bool canMarkOwned = CatalogDisplay.ShowOwnedAction(product);
                    if (canMarkOwned)
                    {
                        var own = Operation("所持アバターにする", async () =>
                        {
                            var owner = Host;
                            if (!await ConfirmLive("所持アバターにしますか？",
                                $"{title}\nこの商品を、持っているアバター本体として記録します。", "所持アバターにする")
                                || owner != client.Host || importView != view) return;
                            await Request("markOwnedAvatar", id);
                            if (owner != client.Host) return;
                            view.Target = "import-exclusions";
                            await ReloadLive();
                            LiveMessage("所持アバターにしました。", InfoBarSeverity.Success);
                        });
                        AutomationProperties.SetName(own, title + "を所持アバターにする");
                        controls.Add(own);
                    }
                    async Task ChangeExclusion()
                    {
                        if (!Current()) return;
                        if (!await ConfirmLive(removed ? "一覧に戻しますか？" : "一覧から除外しますか？", title, removed ? "元に戻す" : "除外")) return;
                        if (!Current()) return;
                        await host.Send(new JsonObject { ["op"] = "exclude", ["id"] = id, ["excluded"] = !removed });
                        if (host != client.Host) return;
                        view.Target = "import-exclusions";
                        await ReloadLive();
                        if (host != client.Host) return;
                        if (removed) LiveMessage("除外を解除しました。");
                        else LiveMessage($"「{title}」を管理対象から除外しました。手元のファイルは残ります。",
                            actions: [new("元に戻す", () => ExcludeFromMenu(new Asset { Id = id, Title = title }, false))]);
                    }
                    var change = Operation(removed ? "元に戻す" : "除外", ChangeExclusion);
                    AutomationProperties.SetName(change, title + "を" + (removed ? "元に戻す" : "除外"));
                    controls.Add(change);
                    var menu = new MenuFlyout();
                    menu.Opening += (_, _) =>
                    {
                        menu.Items.Clear();
                        if (!Current()) return;
                        if (editClassification != null) ActionItem(menu, "分類を編集…", editClassification, !busy);
                        var toggle = removed ? "除外を解除" : "管理対象から除外";
                        ActionItem(menu, toggle, () => LiveWork(toggle, ChangeExclusion), !busy);
                        ActionItem(menu, "分類記録を見る", () =>
                        {
                            if (!Current()) return;
                            view.ManagedProduct = id;
                            OpenClassificationLog(id);
                        });
                        var link = new Asset { Id = id };
                        if (BoothProductUrl(link) != null)
                            ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(link));
                        menu.Items.Add(new MenuFlyoutSeparator());
                        ActionItem(menu, "商品名をコピー", () => CopyLibraryText("商品名", title));
                        ActionItem(menu, "商品 ID をコピー", () => CopyLibraryText("商品 ID", id));
                    };
                    var more = new Button { Content = "⋯", Style = (Style)Resources["Quiet"], Flyout = menu };
                    AutomationProperties.SetName(more, title + " の操作");
                    // The row and focus outline extend above the menu button.
                    if (view.ManagedProduct == id) FocusRecordTarget(more, verticalAlignment: 0.5);
                    ToolTipService.SetToolTip(more, "分類記録を見る・BOOTH で開く・コピー");
                    controls.Add(more);
                    var genre = removed ? "除外中" : product.Text("category") == "avatar" ? "アバター" :
                        assets.GetValueOrDefault(id)?.Genre ?? "未分類";
                    items.Children.Add(ImportDivider());
                    var shop = product.Text("shop") is { Length: > 0 } name ? name : "ショップ不明";
                    var row = ImportRow(ImportCaption(title, $"{shop} ・ {id} ・ {genre}"),
                        ImportButtons(controls.ToArray()), canMarkOwned ? 680 : 460);
                    row.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent);
                    row.ContextFlyout = menu;
                    items.Children.Add(row);
                }
                if (shown == matches.Length) return;
                var next = new Button { Content = $"さらに表示　残り {matches.Length - shown:N0} 件" };
                next.Click += (_, _) => { items.Children.Remove(next); More(); };
                items.Children.Add(next);
            }
            More();
        }
        var input = query.WatchFilter(text =>
        {
            view.Query = text;
            view.ManagedLimit = 40;
            Filter();
        });
        query.KeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing || e.Key != Windows.System.VirtualKey.Escape || input.Text == "") return;
            e.Handled = true;
            query.Text = "";
        };
        scope.SelectionChanged += (_, _) =>
        {
            if (scope.SelectedIndex < 0 || scope.SelectedIndex == view.Filter) return;
            view.Filter = scope.SelectedIndex;
            view.ManagedLimit = 40;
            Filter();
        };
        Filter();
        view.ManagedProduct = null;
    }
}
