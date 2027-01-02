using System.Runtime.CompilerServices;
using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.System;
using Windows.UI.Core;
using static LibManor.BrowseControls;

namespace LibManor;

internal static class ActivityPages
{
    private const int PageSize = 50;
    private const string Unlinked = "対応情報なし";
    private enum Section { Purchases, Logs, Downloads }
    private sealed record Row(int Key, string Title, string Detail, string Date, string Label,
        Asset? Product, bool World, string Search, string Basic = "")
    {
        public string Year => Date.Length >= 4 ? Date[..4] : "";
        public string Month => Date.Length >= 7 ? $"{Year} 年 {Date[5..7]} 月" : "日時不明";
        public string[] Targets => Product?.AvatarKeys is { Length: > 0 } keys ? keys : [Unlinked];
    }

    private static readonly ConditionalWeakTable<LibraryState, ActivityView[]> RecordViews = new();

    public static FrameworkElement Records(LibraryState state, bool purchases, Action<string> openProduct, FrameworkElement? tools = null,
        Action<MenuFlyout, Asset>? logActions = null)
    {
        var products = state.Items.Concat(state.Worlds).ToDictionary(a => a.Id);
        var worlds = state.Worlds.Select(a => a.Id).ToHashSet();
        var rows = (purchases ? state.Purchases : state.Logs).Select((record, key) =>
        {
            var item = record.ProductId is { } id ? products.GetValueOrDefault(id) : null;
            var label = record.Detail.Split('·', 2)[0].Trim();
            var names = item == null ? "" : string.Join(" ", item.TargetLabels);
            string alias = label == "贈ったギフト" ? "ギフト（贈った）" : "";
            var search = Workspace.Fold($"{record.Title} {record.Detail} {record.Date} {item?.Shop} {record.ProductId} {names} {alias}");
            return new Row(key, record.Title, record.Detail, record.Date, label, item,
                item != null && worlds.Contains(item.Id), search);
        }).ToArray();
        return Browse(state, purchases ? Section.Purchases : Section.Logs, rows, openProduct, tools, logActions: logActions);
    }

    public static FrameworkElement Downloads(LibraryState state, Action<string> openProduct, ActivityView inventory,
        FrameworkElement? tools = null, Func<Asset, ExplorerEntry[], Button?>? fileAction = null,
        Func<Asset, InventoryFiles, FrameworkElement>? fileRows = null)
    {
        var rows = state.Items.Concat(state.Worlds).Select((item, key) =>
        {
            var detail = string.Join("　", new[] { item.Shop, item.Status }.Where(s => s.Length > 0));
            // Keep filenames out of Basic. A hit in the detail text must not
            // enable a shortcut to a different edition of the same product.
            var basic = Workspace.Fold($"{item.Title} {item.Id} {item.Genre} {item.Shop} {item.Status} {string.Join(" ", item.TargetLabels)}");
            var names = item.Files.Concat(item.FileDetails.Select(f => f.Name + "\n" + f.EditionLabels)).Concat(item.FolderNames);
            var search = basic + "\n" + Workspace.Fold(string.Join("\n", names));
            return new Row(key, item.Title, detail, "", item.Status, item, key >= state.Items.Length, search, basic);
        }).ToArray();
        return Browse(state, Section.Downloads, rows, openProduct, tools, fileAction, inventory, fileRows);
    }

    private static Row DownloadResult(Row row, LibrarySearch query, Func<Asset, ExplorerEntry[], Button?>? fileAction,
        out Button? shortcut, out InventoryFiles files)
    {
        var item = row.Product!;
        if (query.Terms.All(row.Basic.Contains))
        {
            files = InventoryFiles.Resolve(item, [], wholeProduct: true);
            shortcut = fileAction?.Invoke(item, []);
            var summary = files.SavedEditionSummary(MainPage.UnityMenuName) ?? files.Summary();
            return files.Count == 0 ? row : row with { Detail = (row.Detail + "　" + summary).Trim() };
        }

        // Resolve only the current page, using the same name/edition rules as
        // the explorer. If a file hit cannot be resolved, never widen it.
        var entries = ExplorerEntry.From(query.MatchFiles(item, row.Basic, new(item, includeProductVariations: false)));
        files = InventoryFiles.Resolve(item, entries, wholeProduct: false);
        if (entries.Length == 0) { shortcut = null; return row; }
        shortcut = fileAction?.Invoke(item, entries);
        if (entries.Length > 1 && files.SavedEditionSummary(MainPage.UnityMenuName) is { } saved)
            return row with { Detail = (item.Shop + "　" + saved).Trim() };
        // Use all labels only when the search did not identify a specific edition.
        var editions = item.FileDetails.ToLookup(f => f.Name, f => f.EditionLabels, StringComparer.Ordinal);
        string Describe(ExplorerEntry entry)
        {
            if (entry.Folder) return entry.Label;
            IEnumerable<string> labels = entry.Edition is { } selected ? new[] { selected.Variation } :
                editions[entry.Name].Where(v => v.Length > 0 && v != entry.Name).Distinct();
            var status = entry.Ambiguous ? ExplorerLabels.AmbiguousStatus(item, entry) :
                entry.Status == "未取得" ? "手元に未保存" : entry.Status;
            return string.Join("　", labels.Append(entry.Name).Append(status));
        }
        var detail = string.Join("　", entries.Select(Describe).Prepend(item.Shop).Where(text => text.Length > 0));
        return row with { Detail = detail };
    }

    private static FrameworkElement Browse(LibraryState state, Section section, Row[] rows, Action<string> openProduct,
        FrameworkElement? tools = null, Func<Asset, ExplorerEntry[], Button?>? fileAction = null,
        ActivityView? inventory = null, Func<Asset, InventoryFiles, FrameworkElement>? fileRows = null,
        Action<MenuFlyout, Asset>? logActions = null)
    {
        bool purchases = section == Section.Purchases, logs = section == Section.Logs, downloads = section == Section.Downloads;
        var view = inventory ?? RecordViews.GetValue(state, _ => [new(), new()])[(int)section];
        var root = new Grid { RowSpacing = 14 };
        foreach (var height in new[] { GridLength.Auto, Star, GridLength.Auto })
            root.RowDefinitions.Add(new RowDefinition { Height = height });
        var header = new StackPanel { Spacing = 12, Margin = new Thickness(3, 0, 12, 0) };
        var body = new StackPanel { Spacing = 8, Margin = new Thickness(3, 3, 12, 8) };
        var scroll = new ScrollViewer
        {
            Content = body, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
        };
        Place(root, scroll, 0, 1);
        root.Children.Add(header);
        var title = purchases ? "購入履歴" : logs ? "ログ" : DesktopHost.IsTrial ? "ファイルの保存状況" : "ダウンロード";
        var heading = Line(Star, GridLength.Auto);
        var caption = Text(title, 26);
        heading.Children.Add(caption);
        if (state.Sample) Place(heading, Text("見本", 12), 1);
        var note = Text("", 13);
        var targets = new List<Button>();
        var footer = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 12 };
        var previous = new Button { Content = Icon("\uE76B") };
        var next = new Button { Content = Icon("\uE76C") };
        AutomationProperties.SetName(previous, "前のページ");
        AutomationProperties.SetName(next, "次のページ");
        ToolTipService.SetToolTip(previous, "前のページ");
        ToolTipService.SetToolTip(next, "次のページ");
        var count = Text("", 13);
        footer.Children.Add(previous);
        footer.Children.Add(count);
        footer.Children.Add(next);
        Place(root, footer, 0, 2);

        string[] labels = purchases ? ["履歴", "アバター別"] : logs ? ["分類記録", "アセット更新"]
            : ["すべて", "未取得", "保存済み", "更新あり"];
        var tabs = new Choices(title + "の表示", labels, true, view.Tab);
        if (logs && tools == null) header.Children.Add(tabs.Panel);
        if (downloads && tools != null) header.Children.Add(LibraryPages.Band(heading, tools, DesktopHost.IsTrial ? 440 : 650));
        else
        {
            header.Children.Add(heading);
            if (tools != null) header.Children.Add(tools);
        }
        header.Children.Add(note);
        if (!logs) header.Children.Add(tabs.Panel);

        var placeholder = purchases ? "商品名・ショップ・アバター・日付" :
            logs ? "商品名・商品 ID・記録内容" : "商品名・ショップ・ファイル名・版名・フォルダー名";
        var search = new TextBox { Text = view.Query, PlaceholderText = placeholder };
        AutomationProperties.SetName(search, title + "を検索");
        var actions = Line(Star, GridLength.Auto, GridLength.Auto);
        actions.Children.Add(search);
        var filters = Line(Star, Star, Star);
        var filterButton = new ToggleButton { IsChecked = view.Filters };
        AutomationProperties.SetName(filterButton, "絞り込み");
        var filterLabel = Text("絞り込み");
        filterButton.Content = new StackPanel
        {
            Orientation = Orientation.Horizontal, Spacing = 8, Children = { Icon("\uE71C"), filterLabel }
        };
        if (!downloads) Place(actions, filterButton, 1);
        var sort = new ComboBox
        {
            ItemsSource = downloads ? new[] { "保存状態順", "商品名順", "ショップ順" } :
                new[] { "新しい順", "古い順", "商品名順" },
            SelectedIndex = view.Sort, MaxWidth = 142
        };
        AutomationProperties.SetName(sort, "並べ替え");
        Place(actions, sort, 2);
        header.Children.Add(actions);
        header.Children.Add(filters);
        previous.Click += (_, _) => Draw(view.Offset - PageSize);
        next.Click += (_, _) => Draw(view.Offset + PageSize);
        filterButton.Click += (_, _) => { view.Filters = filterButton.IsChecked == true; BuildFilters(); };
        tabs.Changed += tab =>
        {
            if (tab == view.Tab) return;
            view.Tab = tab;
            if (purchases) view.Avatar = "";
            BuildFilters();
            Draw(0);
        };

        bool Summary() => purchases && view.Tab == 1;
        void BuildFilters()
        {
            filters.Children.Clear();
            filterButton.IsChecked = view.Filters;
            filters.Visibility = view.Filters && !downloads ? Visibility.Visible : Visibility.Collapsed;
            if (!view.Filters || downloads) return;
            var years = rows.Select(r => r.Year).Where(y => y.Length != 0).Distinct().OrderDescending().ToArray();
            Place(filters, Choice("年", "全期間", years, view.Year, year => view.Year = year), 0);
            if (!purchases) return;
            var statuses = rows.Select(r => r.Label).Where(s => s.Length > 0).Distinct().ToArray();
            Place(filters, Choice("購入状態", "すべての状態", statuses, view.Status, value => view.Status = value), 1);
            if (Summary()) return;
            var keys = rows.SelectMany(r => r.Targets).Distinct().OrderBy(state.AvatarLabel, Names).ToArray();
            Place(filters, Choice("対応アバター", "すべての対応先", keys, view.Avatar, key => view.Avatar = key, state.AvatarLabel), 2);
        }

        ComboBox Choice(string name, string all, string[] options, string current, Action<string> set, Func<string, string>? label = null)
        {
            var box = new ComboBox
            {
                ItemsSource = options.Select(key => label?.Invoke(key) ?? key).Prepend(all).ToArray(), SelectedIndex = Array.IndexOf(options, current) + 1,
                HorizontalAlignment = HorizontalAlignment.Stretch, MinWidth = 0
            };
            AutomationProperties.SetName(box, name);
            box.SelectionChanged += (_, _) =>
            {
                if (box.SelectedIndex < 0) return;
                var choice = box.SelectedIndex == 0 ? "" : options[box.SelectedIndex - 1];
                if (choice == current) return;
                set(current = choice);
                Draw(0);
            };
            return box;
        }

        bool InScope(Row row) => section switch
        {
            Section.Purchases => (view.Status == "" || view.Status == row.Label) &&
                (view.Avatar == "" || row.Targets.Contains(view.Avatar)),
            Section.Logs => row.Label == (view.Tab == 0 ? "分類" : "アセット更新"),
            _ => view.Tab switch
            {
                1 => row.Product!.Missing, 2 => row.Product!.Saved, 3 => row.Product!.Updated, _ => true
            }
        };

        IEnumerable<Row> Sorted(IEnumerable<Row> matches)
        {
            if (downloads) return view.Sort switch
            {
                1 => matches.OrderBy(r => r.Title, Names),
                2 => matches.OrderBy(r => r.Product!.Shop, Names).ThenBy(r => r.Title, Names),
                _ => matches.OrderBy(r => r.Product!.Missing ? 0 : r.Product.Updated ? 1 : r.Product.Saved ? 2 : 3)
                    .ThenBy(r => r.Label, Names).ThenBy(r => r.Title, Names)
            };
            return view.Sort switch
            {
                1 => matches.OrderBy(r => r.Date == "").ThenBy(r => r.Date, StringComparer.Ordinal),
                2 => matches.OrderBy(r => r.Title, Names),
                _ => matches.OrderByDescending(r => r.Date, StringComparer.Ordinal)
            };
        }

        void Reset()
        {
            view.Status = view.Avatar = view.Year = view.Query = "";
            search.Text = "";
            view.Tab = 0;
            tabs.Mark(0);
            BuildFilters();
            Draw(0);
            search.Focus(FocusState.Keyboard);
        }

        void Focus(int index)
        {
            if (index >= 0 && index < targets.Count) targets[index].Focus(FocusState.Keyboard);
        }

        void Track(Button button, string key)
        {
            var index = targets.Count;
            targets.Add(button);
            button.KeyDown += (_, e) =>
            {
                switch (e.Key)
                {
                    case VirtualKey.Up: Focus(index - 1); break;
                    case VirtualKey.Down: Focus(index + 1); break;
                    case VirtualKey.Home: Focus(0); break;
                    case VirtualKey.End: Focus(targets.Count - 1); break;
                    default: return;
                }
                e.Handled = true;
            };
            if (view.ReturnKey == key) button.Loaded += (_, _) => button.Focus(FocusState.Keyboard);
        }

        void Draw(int offset, bool restore = false, bool animate = true)
        {
            if (!restore)
            {
                view.ReturnKey = null;
                view.Scroll = 0;
                view.Expanded.Clear();
            }
            targets.Clear();
            body.Children.Clear();
            caption.Text = logs ? (view.Tab == 0 ? "分類記録" : "アセット更新記録") : title;
            note.Text = downloads && fileAction != null ? "保存済みのファイルは一覧から Unity で開けます。ファイル名や版名で絞り込めます。"
                : downloads ? "商品を選ぶと、右パネルでファイルごとの保存状態を確認できます。"
                : logs ? "分類と更新の記録から直近 200 件まで。時刻は検出時の日本時間です。"
                : Summary() ? "対応アバターごとの商品件数です。複数に対応する商品はそれぞれに数えます。"
                : "直近 200 件までの商品と購入状態を表示します。金額・注文番号は含みません。";
            filterLabel.Text = view.FilterCount == 0 ? "絞り込み" : $"絞り込み  {view.FilterCount}";
            AutomationProperties.SetName(filterButton, filterLabel.Text);
            sort.Visibility = Summary() ? Visibility.Collapsed : Visibility.Visible;
            var query = downloads ? new LibrarySearch(view.Query) : null;
            var terms = query?.Terms ?? Workspace.Fold(view.Query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
            var matches = rows.Where(r => InScope(r) && (view.Year.Length == 0 || r.Year == view.Year)
                && terms.All(r.Search.Contains)).ToArray();
            int total;
            if (Summary())
            {
                var groups = matches.SelectMany(r => r.Targets.Distinct()).GroupBy(n => n)
                    .OrderByDescending(g => g.Count()).ThenBy(g => state.AvatarLabel(g.Key), Names).ToArray();
                total = groups.Length;
                foreach (var group in groups.Skip(offset).Take(PageSize))
                {
                    var link = Command(state.AvatarLabel(group.Key) + " の購入履歴を見る", () =>
                    {
                        view.Avatar = group.Key;
                        view.Tab = 0;
                        view.Filters = true;
                        tabs.Mark(0);
                        BuildFilters();
                        Draw(0);
                    });
                    var row = Line(GridLength.Auto, Star, GridLength.Auto, GridLength.Auto);
                    row.Padding = new Thickness(4, 6, 4, 6);
                    row.Children.Add(Icon(group.Key == Unlinked ? "\uE8B7" : "\uE77B", 16));
                    Place(row, Matched(state.AvatarLabel(group.Key), terms, 15), 1);
                    Place(row, Text($"{group.Count()} 件", 14), 2);
                    Place(row, Icon("\uE76C", 12), 3);
                    link.Content = row;
                    link.HorizontalAlignment = link.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                    body.Children.Add(link);
                    Track(link, "");
                }
            }
            else
            {
                total = matches.Length;
                string? group = null;
                var ordered = Sorted(matches).ToArray();
                if (downloads && restore) offset = view.RestorePage(ordered.Select(r => r.Product!.Id).ToArray(), PageSize);
                foreach (var row in ordered.Skip(offset).Take(PageSize))
                {
                    var key = downloads ? (view.Sort == 0 ? row.Label : null) : view.Sort != 2 ? row.Month : null;
                    if (group != key && key != null)
                    {
                        group = key;
                        var label = Text(group, 15);
                        label.Margin = new Thickness(0, 8, 0, 2);
                        body.Children.Add(label);
                    }
                    Button? shortcut = null;
                    InventoryFiles? files = null;
                    var display = query == null ? row : DownloadResult(row, query, fileAction, out shortcut, out files);
                    var focusKey = downloads ? row.Product!.Id : row.Key.ToString();
                    var entry = Entry(display, terms, () =>
                    {
                        view.Scroll = scroll.VerticalOffset;
                        view.ReturnKey = focusKey;
                        openProduct(row.Product!.Id);
                    });
                    if (logs && row.Label == "分類" && row.Product is { } product && entry.ContextFlyout is MenuFlyout menu)
                        logActions?.Invoke(menu, product);
                    if (fileRows != null && files is { Count: > 0 })
                        body.Children.Add(InventoryRow(row.Product!, entry, shortcut, files, view, fileRows));
                    else body.Children.Add(shortcut == null ? entry : LibraryPages.Band(entry, shortcut, 410));
                    if (entry is Button button) Track(button, focusKey);
                }
            }
            if (total == 0)
            {
                body.Children.Add(Text(rows.Length == 0 ? $"このライブラリには{title}がありません。" :
                    "条件に一致する項目がありません。"));
                if (view.Query != "" || view.FilterCount != 0 || (downloads && view.Tab != 0))
                    body.Children.Add(Command("絞り込みを解除", Reset));
            }
            view.Offset = offset;
            count.Text = total <= PageSize ? $"{total} 件" : $"{offset + 1} – {Math.Min(offset + PageSize, total)} / {total} 件";
            previous.Visibility = next.Visibility = total > PageSize ? Visibility.Visible : Visibility.Collapsed;
            previous.IsEnabled = offset > 0;
            next.IsEnabled = offset + PageSize < total;
            if (!restore) scroll.ChangeView(null, 0, null, true);
            if (animate) Motion.Enter(body);
        }
        void ApplyQuery(string value)
        {
            if (view.Query == value) return;
            view.Query = value;
            Draw(0, animate: false);
        }
        if (downloads) search.WatchFilter(ApplyQuery);
        else search.TextChanged += (_, _) => ApplyQuery(search.Text);
        sort.SelectionChanged += (_, _) =>
        {
            if (sort.SelectedIndex < 0 || sort.SelectedIndex == view.Sort) return;
            view.Sort = sort.SelectedIndex;
            Draw(0);
        };
        root.KeyDown += (_, e) =>
        {
            if (e.Handled) return;
            if (e.Key == VirtualKey.F && (InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control) & CoreVirtualKeyStates.Down) != 0)
            {
                search.Focus(FocusState.Keyboard);
                search.SelectAll();
                e.Handled = true;
            }
            else if (e.Key == VirtualKey.Down && search.FocusState != FocusState.Unfocused && targets.Count > 0)
            {
                Focus(0);
                e.Handled = true;
            }
            else if (e.Key == VirtualKey.Escape && view.Filters && search.FocusState == FocusState.Unfocused)
            {
                view.Filters = false;
                BuildFilters();
                filterButton.Focus(FocusState.Keyboard);
                e.Handled = true;
            }
        };
        BuildFilters();
        Draw(view.Offset, restore: true, animate: false);
        var restoreOffset = view.Scroll;
        root.Loaded += (_, _) =>
        {
            if (restoreOffset > 0) scroll.ChangeView(null, restoreOffset, null, true);
        };
        if (downloads) scroll.ViewChanged += (_, _) =>
        {
            if (root.IsLoaded) view.Scroll = scroll.VerticalOffset;
        };
        return root;
    }

    private static FrameworkElement InventoryRow(Asset item, FrameworkElement entry, Button? shortcut,
        InventoryFiles files, ActivityView view, Func<Asset, InventoryFiles, FrameworkElement> fileRows)
    {
        var rows = new StackPanel { Spacing = 4 };
        var actions = Line(GridLength.Auto, GridLength.Auto);
        if (shortcut != null) actions.Children.Add(shortcut);
        var toggle = new ToggleButton { MinWidth = 32, Padding = new(7, 5, 7, 5) };
        Place(actions, toggle, 1);
        rows.Children.Add(LibraryPages.Band(entry, actions, 470));
        void Expand(bool expanded)
        {
            toggle.IsChecked = expanded;
            toggle.Content = Icon(expanded ? "\uE70E" : "\uE70D", 12);
            string hint = $"ファイルの内訳を{(expanded ? "閉じる" : "表示")}（{files.Count}件）";
            AutomationProperties.SetName(toggle, item.Title + "　" + hint);
            ToolTipService.SetToolTip(toggle, hint);
            if (expanded)
            {
                view.Expanded.Add(item.Id);
                var details = fileRows(item, files);
                details.Margin = new Thickness(14, 0, 4, 6);
                rows.Children.Add(details);
            }
            else
            {
                view.Expanded.Remove(item.Id);
                if (rows.Children.Count > 1) rows.Children.RemoveAt(1);
            }
        }
        toggle.Click += (_, _) => Expand(toggle.IsChecked == true);
        Expand(view.Expanded.Contains(item.Id));
        return rows;
    }

    private static FrameworkElement Entry(Row row, string[] terms, Action open)
    {
        var line = Line(GridLength.Auto, Star, GridLength.Auto);
        line.ColumnSpacing = 14;
        line.Padding = new Thickness(14, 10, 14, 10);
        if (row.Product is { } product) line.Children.Add(AssetRow.Artwork(product, 48));
        else line.Children.Add(new Border { Width = 48, Child = Icon("\uE8B7", 18) });
        var copy = new StackPanel { Spacing = 3, VerticalAlignment = VerticalAlignment.Center };
        copy.Children.Add(Matched(row.Title, terms, 15));
        copy.Children.Add(Matched(row.Detail, terms, 13));
        if (row.Date.Length > 0) copy.Children.Add(Matched(row.Date, terms, 12));
        Place(line, copy, 1);
        ToolTipService.SetToolTip(line, $"{row.Title}\n{row.Detail}".Trim());
        if (row.Product == null) return line;
        var destination = row.World ? "ワールドを見る" : "アセットを見る";
        var action = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8, VerticalAlignment = VerticalAlignment.Center };
        var label = Text(destination, 13);
        action.Children.Add(label);
        action.Children.Add(Icon("\uE76C", 12));
        Place(line, action, 2);
        line.SizeChanged += (_, e) => label.Visibility = e.NewSize.Width < 440 ? Visibility.Collapsed : Visibility.Visible;
        var button = Command($"{row.Title}　{destination}", open);
        button.HorizontalAlignment = button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.Padding = new Thickness(0);
        button.Content = line;
        AutomationProperties.SetHelpText(button, row.Detail);
        var menu = new MenuFlyout();
        var show = new MenuFlyoutItem { Text = destination, Icon = Icon("\uE8A7", 16) };
        show.Click += (_, _) => open();
        menu.Items.Add(show);
        button.ContextFlyout = menu;
        return button;
    }
}
