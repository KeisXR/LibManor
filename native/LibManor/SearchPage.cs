using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record SearchHit(string Title, string Key, Action? Open, Func<FrameworkElement> Draw)
    {
        public override string ToString() => Title;
    }

    private sealed partial class SearchTemplates(DataTemplate product, DataTemplate destination) : DataTemplateSelector
    {
        protected override DataTemplate SelectTemplateCore(object item) => item is AssetRow ? product : destination;
        protected override DataTemplate SelectTemplateCore(object item, DependencyObject container) => SelectTemplateCore(item);
    }

    private sealed partial class SearchStyles(Style entry, Style heading) : StyleSelector
    {
        protected override Style SelectStyleCore(object item, DependencyObject container) =>
            item is SearchHit { Open: null } ? heading : entry;
    }

    // Only the navigation history retains a search. Never persist search terms.
    private sealed class SearchPosition
    {
        public readonly HashSet<string> Expanded = new();
        public string? Focus;
        public double Offset;
        public LibrarySearch.AvatarScope? Preview;
        public PanelChoice? PendingPreview;
    }
    private readonly ConditionalWeakTable<Route, SearchPosition> searchPositions = new();

    private sealed class SearchView(Button preview)
    {
        public readonly Button Preview = preview;
        public Action? ProjectLookupFailed;
        public event Action? ProjectLookupFinished;
        public void FinishProjectLookup()
        {
            ProjectLookupFailed = null;
            ProjectLookupFinished?.Invoke();
            ProjectLookupFinished = null;
        }
        public ListView? Results;
        public AssetRow[] Products = [];
        public AssetRow? Selected;
    }
    private SearchView? searchView;

    // Local filename hits can appear before project discovery releases the
    // foreground operation. Success rebuilds the page. On failure the same
    // buttons stay on screen and must become usable without another search.
    private Func<bool> BindSearchPicker(Button button, Asset item, string hint)
    {
        var source = route;
        var view = searchView;
        bool Current() => view != null && view == searchView && view.ProjectLookupFailed == null &&
            ReferenceEquals(source, route) &&
            !composingSearch && GlobalSearch.Text == source.Key &&
            button.DataContext is AssetRow row && ReferenceEquals(row.Item, item) && CurrentFileRow(row);
        if (view?.ProjectLookupFailed != null)
        {
            void Update()
            {
                bool ready = view.ProjectLookupFailed == null;
                var label = ready ? hint : "プロジェクトの確認中です。完了後に保存済みファイルを選べます。\n" + hint;
                button.IsEnabled = ready;
                AutomationProperties.SetName(button, label);
                ToolTipService.SetToolTip(button, label);
            }
            Update();
            button.Loaded += (_, _) =>
            {
                Update();
                if (view.ProjectLookupFailed != null) view.ProjectLookupFinished += Update;
            };
            button.Unloaded += (_, _) => view.ProjectLookupFinished -= Update;
        }
        return Current;
    }

    // Keep a shortcut above long file lists. An empty list of entries means
    // "the entire product" to DownloadStatusAction, never a failed file match.
    private Button? SearchSavedShortcut(LibrarySearch.Product match)
    {
        if (client.Host == null || route.Kind != Screen.Search) return null;
        var item = match.Asset;
        if (match.MatchedFiles.Length > 0) return AvatarSavedMatches(item, match);
        if (match.Variation || match.MatchedFolders.Length > 0) return null;
        if (item.FileDetails is [{ SharedName: false }] ||
            !ExplorerEntry.SavedUnity(item, UnityMenuName)) return null;
        if (MixedSavedShortcut(item, button => button.DataContext is AssetRow row &&
            ReferenceEquals(row.SearchMatch, match) && CurrentFileRow(row)) is { } shortcut) return shortcut;
        return DownloadStatusAction(item, []);
    }

    private void BindSearchEditBadge(FrameworkElement row, Border badge, string setId)
    {
        // Pinning or finishing an edit redraws the panel without rebuilding
        // the search. Listen only while this virtualized row is realized.
        void Update() => badge.Visibility = If(editingSetId == setId);
        Update();
        row.Loaded += (_, _) => { ProductPreviewChanged += Update; Update(); };
        row.Unloaded += (_, _) => ProductPreviewChanged -= Update;
    }

    private void RefreshSearchPreview()
    {
        if (searchView is not { } view) return;
        bool active = ProductPreviewActive;
        Highlight(view.Preview, active);
        // A pinned set row may share the product ID without sharing the
        // search hit's filename or edition. It is not a search selection.
        var id = active && panelProduct is { SetLocation: null } direct && direct.Source == route ? direct.Id : null;
        if (id == view.Selected?.Item.Id) return;
        view.Selected?.Mark(false);
        view.Selected = id == null ? null : view.Products.FirstOrDefault(r => r.Item.Id == id);
        view.Selected?.Mark(true);
        if (view.Selected?.SearchMatch is { } match && searchPositions.TryGetValue(route, out var position))
            position.Preview = LibrarySearch.AvatarScope.Capture(match);
    }

    private static bool KeepsSearchPreview(LibrarySearch.AvatarScope prior, LibrarySearch.Product match)
    {
        // A product preview may narrow to a file. A file or edition preview
        // must still identify the same selection after the search changes.
        if (prior.Id != match.Asset.Id || prior.CatalogOnly || match.Variation && !HasPanelFiles(match)) return false;
        if (prior.Files.Length == 0 && prior.Folders.Length == 0) return true;
        if (!HasPanelFiles(match) || prior.Resolve(match.Asset) == null) return false;
        if (prior.File != null || prior.Edition != null) return prior.Matches(match);
        return !match.MatchedFiles.Except(prior.Files).Any() && !match.MatchedFolders.Except(prior.Folders).Any();
    }

    // Both searches share a read per receiver and search session. Keep only
    // the enabled flag, never the connection configuration or a stale route.
    private sealed class SearchAvailability(MainPage page)
    {
        private readonly Dictionary<string, Task<bool?>> availability = new();
        private readonly DesktopHost? host = page.client.Host;
        public void Clear() => availability.Clear();

        private async Task<bool?> Enabled(string operation)
        {
            try
            {
                var status = await page.Request(operation);
                return status.TryGetProperty("enabled", out var enabled) ? enabled.GetBoolean() : null;
            }
            catch (Exception) { return null; }
        }

        public void Describe(FrameworkElement row, string? parent, Func<bool> current, Action<string> show)
        {
            if (host == null || parent is not ("agent" or "unity-bridge" or "extension")) return;
            bool Active() => row.IsLoaded && page.client.Host == host && current();
            row.Loaded += async (_, _) =>
            {
                if (!Active()) return;
                if (parent == "extension")
                {
                    if (!page.ExtensionEnabled) show("拡張機能の受信を開始すると表示されます。");
                    return;
                }
                bool agent = parent == "agent";
                string operation = agent ? "mcpStatus" : "editorStatus";
                if (!availability.TryGetValue(operation, out var status))
                    availability[operation] = status = Enabled(operation);
                if (await status != false || !Active()) return;
                show(agent ? "「AI エージェント連携」をオンにすると表示されます。"
                    : "「Unity の中から使う」をオンにすると表示されます。");
            };
        }
    }

    private static Grid SearchLocation(string title, string path, string? parent, SearchAvailability availability, Func<bool> current)
    {
        var info = new StackPanel { Spacing = 2 };
        info.Children.Add(Label(title));
        var where = Label(path, 12);
        where.Opacity = .72;
        info.Children.Add(where);
        var row = new Grid { Margin = new(0, 6, 0, 6) };
        row.Children.Add(info);
        ToolTipService.SetToolTip(row, $"{title}\n{path}");
        availability.Describe(row, parent, current, hint =>
        {
            where.TextWrapping = TextWrapping.Wrap;
            where.Text = $"{path}　{hint}";
            AutomationProperties.SetHelpText(row, where.Text);
            ToolTipService.SetToolTip(row, $"{title}\n{path}\n{hint}");
        });
        return row;
    }

    private SearchHit[] SearchLocations(LibrarySearch search, LibraryState state)
    {
        var destinations = new List<SearchHit>();
        var availability = new SearchAvailability(this);
        var view = searchView;
        bool Current() => view == searchView && route.Kind == Screen.Search && ReferenceEquals(state, workspace.State);
        void Location(string title, string path, string keywords, Action open, string? parent = null)
        {
            if (search.Matches($"{title} {path} {keywords}"))
                destinations.Add(new(title, $"{path}/{title}", open, () => SearchLocation(title, path, parent, availability, Current)));
        }
        void OpenPage(Screen screen, string? genre = null)
        {
            // Global search uses the same asset destinations as the genre
            // column. The root has its own selection and filters as well.
            if (screen == Screen.Assets) OpenAssetGenre(genre ?? "");
            else if (genre != null) Navigate(new(screen), () => workspace.ApplyFilters(genre));
            else Navigate(new(screen));
        }
        foreach (var (title, screen, keywords) in new[]
        {
            ("アバター", Screen.Avatars, "所持アバター アバター一覧 素体"), ("アセット", Screen.Assets, "商品 ライブラリ アセット一覧 ジャンル"),
            ("ワールド", Screen.Worlds, "素材 ワールド一覧 ジャンル"), ("マイセット", Screen.Sets, "ピン留め セット一覧 改変セット 汎用セット 派生フォルダ"),
            ("プロジェクト", Screen.Projects, "Unity ALCOM VCC プロジェクトを開く"), ("購入履歴", Screen.Purchases, "注文 ギフト 買った"),
            ("ログ", Screen.Log, "記録 分類記録 アセット更新記録"), ("インポート", Screen.Import, "読み込み 取り込み バックアップ コピー"),
            (IsTrial ? "ファイルの保存状況" : "ダウンロード", Screen.Downloads, "ファイル 保存状況 ダウンロード"), ("設定", Screen.Settings, "環境設定 オプション")
        }) Location(title, "メインメニュー", "サイドバー " + keywords, () => OpenPage(screen));
        foreach (var tab in Enum.GetValues<Panel>())
            Location(TabName(tab), "右パネル", tab switch
            {
                Panel.Files => "ファイル（右パネル） ファイル名 ダウンロード ファイルブラウザ ファイルタブ zip フォルダ 手元のファイルを見る",
                Panel.Sets => "セット（右パネル） 詳細 マイセット セットタブ 改変セット",
                _ => "詳細"
            }, () => OpenPanel(tab));
        if (client.Host != null)
        {
            foreach (var (key, title, path, keywords) in LibrarySearch.ImportLocations)
                Location(title, path, keywords, () => Navigate(new(Screen.Import, key)),
                    key == "import-pairing-code" ? "extension" : null);

            // These are navigation shortcuts only. Never start a read or reveal prices from search.
            if (IsTrial && state.TrialHistoryEnabled)
                Location("改変履歴", "メインメニュー",
                    "サイドバー ローカル履歴 タイムライン 2時点比較 アルバム バックアップ バックアップ先を変更 履歴を移動 保存先 復元 自動撮影",
                    () => Navigate(workspace.State.TrialHistoryEnabled ? new(Screen.History) : new(Screen.Settings, "unity-history")));
            Location("履歴", "購入履歴", "注文一覧",
                () => Navigate(new(Screen.Purchases)));
            Location("アバター別", "購入履歴", "集計 アバターごと", () => Navigate(new(Screen.Purchases, "summary")));
            Location("購入履歴を読み込む", "購入履歴", "注文の詳細", () => Navigate(new(Screen.Purchases, "read")));
            Location("金額を表示", "購入履歴", "価格 代金", () => Navigate(new(Screen.Purchases, "prices")));
            Location("購入履歴の検索と絞り込み", "購入履歴 › 履歴", "注文番号 ラベル 年",
                () => Navigate(new(Screen.Purchases), () => orders.FiltersOpen = true));
            Location("ラベルを管理", "購入履歴 › 履歴", "ラベル ギフト 贈ったギフト ギフト（贈った）",
                () => Navigate(new(Screen.Purchases, "labels")));
            Location("分類記録", "ログ", "分類の履歴 元に戻す Undo",
                () => Navigate(new(Screen.Log)));
            Location("未収録の名前", "ログ › 分類記録", "対応表に無い名前 Issue", () => Navigate(new(Screen.Log, "unresolved")));
            Location("アセット更新", "ログ", "アセット更新記録 更新の履歴",
                OpenAssetLog);
            Location("未確認の更新", "ログ › アセット更新", "確認済みにする 更新あり", () => Navigate(new(Screen.Log, "asset-pending")));
            Location("検出履歴", "ログ › アセット更新", "更新の履歴", () => Navigate(new(Screen.Log, "asset-history")));
        }
        var categories = new HashSet<string>();
        foreach (var setting in SettingIndex())
        {
            var category = setting.Category;
            var heading = category == "BOOTH" ? "BOOTH の読み込み方" : category;
            if (categories.Add(category) && LibrarySearch.SettingCategories.TryGetValue(category, out var keywords))
                Location(heading, "設定", keywords,
                    () => Navigate(new(Screen.Settings, category)));
            Location(setting.Title, $"設定 › {heading}", $"{setting.Note} {setting.Keywords} {setting.Command} {setting.Badge}",
                () => Navigate(new(Screen.Settings, setting.Key)), setting.Parent);
        }
        foreach (var (title, screen) in new[]
        {
            ("アセット", Screen.Assets), ("ワールド", Screen.Worlds)
        })
        {
            foreach (var (label, genre) in LibrarySearch.GenreLocations(state, screen == Screen.Worlds))
                Location(label, $"{title} › ジャンル", genre, () => OpenPage(screen, genre));
        }
        return destinations.OrderByDescending(d => Workspace.Fold(d.Title) == search.Query)
            .ThenByDescending(d => search.Terms.Count(Workspace.Fold(d.Title).Contains)).ToArray();
    }

    private void DestinationLoaded(object sender, RoutedEventArgs e)
    {
        if (sender is Grid body) BindDestination(body, body.DataContext as SearchHit);
    }

    private void DestinationChanged(FrameworkElement sender, DataContextChangedEventArgs e)
    {
        if (sender is Grid body && body.IsLoaded) BindDestination(body, e.NewValue as SearchHit);
    }

    private static void BindDestination(Grid body, SearchHit? hit)
    {
        if (ReferenceEquals(body.Tag, hit)) return;
        body.Tag = hit;
        body.Padding = hit is { Open: null } ? new(0, 3, 0, 3) : new(12, 5, 12, 5);
        body.Children.Clear();
        if (hit != null) body.Children.Add(hit.Draw());
        AutomationProperties.SetName(body, hit?.Title ?? "");
    }

    private FrameworkElement SearchResults(string query)
    {
        var search = new LibrarySearch(query);
        var state = workspace.State;
        var current = route;
        var source = client;
        var saved = searchPositions.GetValue(current, _ => new());
        var page = new Grid { RowSpacing = 12 };
        page.RowDefinitions.Add(new() { Height = GridLength.Auto });
        page.RowDefinitions.Add(new() { Height = new(1, GridUnitType.Star) });
        var preview = new Button { Content = "プレビュー", FontSize = 13, VerticalAlignment = VerticalAlignment.Center };
        preview.Click += ToggleDetails;
        ToolTipService.SetToolTip(preview, "商品のプレビューを切り替える");
        var heading = new StackPanel { Spacing = 5 };
        heading.Children.Add(Heading("検索", 28));
        var summary = Label("検索しています…", 14);
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        heading.Children.Add(summary);
        page.Children.Add(LibraryPages.Band(heading, preview, 300));
        var view = searchView = new SearchView(preview);
        if (search.Terms.Length == 0)
        {
            var extra = new List<string>();
            if (state.Sets.Length > 0) extra.Add($"マイセット {state.Sets.Length:N0} 件");
            if (state.Projects.Length > 0) extra.Add($"Unity プロジェクト {state.Projects.Length:N0} 件");
            summary.TextWrapping = TextWrapping.Wrap;
            summary.Text = $"アバター {state.Avatars.Length:N0} 件、アセット {state.Items.Length:N0} 件、ワールド {state.Worlds.Length:N0} 件から探せます。" +
                (extra.Count == 0 ? "" : string.Join("・", extra) + "や") + "画面・設定の項目も探せます。";
            return page;
        }
        // In-place edits replace the search route. Carry only the previous
        // selection, never an actionable file while the new lookup is pending.
        if (ProductPreviewActive && panelProduct is { Source.Kind: Screen.Search, Target: null, SetFiles: null, SetLocation: null, Avatar: null } prior &&
            prior.Source != current && searchPositions.TryGetValue(prior.Source, out var before) &&
            before.Preview is { } selection && selection.Id == prior.Id)
        {
            saved.Preview = selection;
            saved.PendingPreview = panelProduct = new PanelChoice(current, prior.Id, FileSearch: true);
            // The panel may be filtered more narrowly than the global search.
            // Preserve that filter, never its old preferred archive or edition.
            if (CapturePanelFiles() is { Tab: Panel.Preview, Products: [var product] } files && product == prior.Id &&
                (files.Query.Length != 0 || files.Scope != FileActionScope.All))
                RestorePanelFiles(files);
        }
        var list = new ListView
        {
            IsItemClickEnabled = true, SelectionMode = ListViewSelectionMode.None,
            ItemTemplateSelector = new SearchTemplates((DataTemplate)Resources["ProductCard"], (DataTemplate)Resources["SearchDestination"]),
            ItemContainerStyleSelector = new SearchStyles(WorldList.ItemContainerStyle, (Style)Resources["SearchGroup"]),
            Padding = new(2, 0, 14, 8)
        };
        foreach (var key in new[] { "ListViewItemBackgroundPointerOver", "ListViewItemBackgroundPressed" })
            list.Resources[key] = WorldList.Resources[key];
#if WINDOWS
        BrowseControls.KeepListHover(list);
#endif
        AutomationProperties.SetName(list, "検索結果");
        view.Results = list;
        // The saved snapshot does not contain project paths. Do not announce
        // an empty result before the live project listing replaces this page.
        bool pendingProjects = source.Host != null && projectSource != source;
        bool projectError = false;
        bool searchingText = true;
        int? total = null;
        void UpdateSummary()
        {
            if (total is not int count) return;
            if (searchingText)
            {
                summary.Text = count == 0 ? "商品説明とセットを検索しています…" :
                    $"「{query}」で {count:N0} 件見つかりました　商品説明とセットを検索中…";
                return;
            }
            summary.Text = count > 0 ? $"「{query}」で {count:N0} 件見つかりました" :
                pendingProjects ? "プロジェクトを検索しています…" :
                projectError ? "読み込んだ一覧には一致するものがありません。" :
                $"「{query}」に一致するものがありません。";
        }
        if (pendingProjects) view.ProjectLookupFailed = () =>
        {
            if (!Current() || projectError) return;
            pendingProjects = false;
            view.FinishProjectLookup();
            projectError = true;
            heading.Children.Add(Paragraph("プロジェクトの保存先を検索できません。プロジェクト一覧で「読み直す」を押してください。"));
            UpdateSummary();
        };
        Grid.SetRow(list, 1);
        page.Children.Add(list);
        static string? Key(object? data) => data switch
        {
            SearchHit hit => hit.Key, AssetRow row => "product/" + row.Item.Id, _ => null
        };
        list.GotFocus += (_, e) =>
        {
            if (e.OriginalSource is DependencyObject child && Ancestor<ListViewItem>(child) is { } item)
                saved.Focus = Key(item.Content);
        };
        list.ItemClick += (_, e) =>
        {
            if (!Current()) return;
            saved.Focus = Key(e.ClickedItem);
            if (e.ClickedItem is SearchHit hit) hit.Open?.Invoke();
            else if (e.ClickedItem is AssetRow row && ProductPreviewActive) ShowPanelProduct(row.Item);
        };
        list.PreviewKeyDown += (_, e) =>
        {
            if (Current()) SearchKeys(list, view.Products, e);
        };

        bool Current() => page.IsLoaded && searchView == view && ReferenceEquals(current, route) && ReferenceEquals(state, workspace.State)
            && ReferenceEquals(client, source);
        LibrarySearch.Result? displayed = null;
        bool restoring = false;
        async Task<(LibrarySearch.Result, bool)> Lookup(CancellationToken token)
        {
            var fullText = source.Host?.Send(new JsonObject { ["op"] = "searchProducts", ["query"] = search.Query }, token);
            // A returning row or a refined file selection may match only the full text.
            // Keep its scroll and edition until all scopes have been checked.
            bool returning = saved.Focus != null || saved.Offset > 0 || saved.PendingPreview != null;
            return await search.FindInStages(state, fullText, returning ? null : Present, token);
        }
        bool started = false;
        page.Loaded += async (_, _) =>
        {
            if (started) return;
            started = true;
            if (Scroller(list) is { } scroll)
                scroll.ViewChanged += (_, _) =>
                {
                    if (!restoring && Current()) saved.Offset = scroll.VerticalOffset;
                };
            LibrarySearch.Result found;
            bool partial;
            using var pending = new CancellationTokenSource();
            void Cancel(object s, RoutedEventArgs args) => pending.Cancel();
            page.Unloaded += Cancel;
            try { (found, partial) = await Lookup(pending.Token); }
            catch (OperationCanceledException) when (pending.IsCancellationRequested) { return; }
            finally { page.Unloaded -= Cancel; }
            if (!Current()) return;
            searchingText = false;
            if (partial)
            {
                heading.Children.Add(Paragraph("商品説明の全文とセットのフォルダー・指定ファイルを検索できません。読み込んだ一覧の結果を表示しています。"));
                heading.Children.Add(LiveButton("検索をやり直す", Refresh));
            }
            if (displayed != null && LibrarySearch.SameRows(displayed, found)) UpdateSummary();
            else Present(found);
        };

        void Present(LibrarySearch.Result found)
        {
            if (!Current()) return;
            bool updating = displayed != null;
            displayed = found;
            if (updating && Scroller(list) is { } scroll) saved.Offset = scroll.VerticalOffset;
            var previousRows = view.Products.ToDictionary(row => row.Item.Id);
            var locations = SearchLocations(search, state);
            var avatars = state.Avatars.Where(a => search.Matches(LibrarySearch.AvatarFields(a)))
                .Select(a => new SearchHit(a.Name, "avatar/" + a.Id, () => OpenAvatar(a), () => SearchAvatar(a))).ToArray();
            var sets = found.Sets.Select(s => new SearchHit(s.Value.Name, "set/" + s.Value.Id,
                () => OpenSetMatch(s), () => SearchSet(s))).ToArray();
            // Keep local paths out of copies and undetected snapshots, just like SearchProject.
            bool MatchesProject(UnityProject project) =>
                source.Host != null && projectSource == source && Path.IsPathFullyQualified(project.ProjectFolder)
                    ? search.Terms.All(ProjectBrowseModel.Index(project, Destinations.Avatars).Contains)
                    : search.Matches(string.Join("\n", [project.Name, "Unity", project.Version,
                        .. project.AvatarIds.Select(state.AvatarLabel)]));
            var projects = state.Projects.Where(MatchesProject)
                .Select(p => new SearchHit(p.Name, "project/" + p.Id, () => OpenProject(p.Id), () => SearchProject(p))).ToArray();
            AssetRow Row(LibrarySearch.Product m) => previousRows.TryGetValue(m.Asset.Id, out var priorRow)
                ? priorRow : new(m.Asset, false, explorerColumns, source.Host != null)
                { SearchMatch = m, Entries = ExplorerEntry.From(m) };
            var assets = found.Items.Select(Row).ToArray();
            var worlds = found.Worlds.Select(Row).ToArray();
            view.Products = [.. assets, .. worlds];
            bool resumingPreview = saved.PendingPreview != null && ReferenceEquals(panelProduct, saved.PendingPreview);
            saved.PendingPreview = null;
            if (resumingPreview)
            {
                panelProduct = ProductPreviewActive && saved.Preview is { } previous &&
                    view.Products.FirstOrDefault(r => r.Item.Id == previous.Id)?.SearchMatch is { } match &&
                    KeepsSearchPreview(previous, match)
                    ? new PanelChoice(current, previous.Id, HasPanelFiles(match)) : null;
            }
            SyncQuickActions();
            if (!updating && details && (resumingPreview || panelProduct is { FileSearch: true }) && panel is Panel.Preview or Panel.Files)
                DrawPanel();
            else RefreshSearchPreview();
            total = locations.Length + avatars.Length + sets.Length + projects.Length + view.Products.Length;
            UpdateSummary();
            void Display()
            {
                var entries = new List<object>();
                void Section(string name, object[] hits, int batch = int.MaxValue)
                {
                    if (hits.Length == 0) return;
                    string title = $"{name}　{hits.Length:N0}";
                    entries.Add(new SearchHit(title, "heading/" + name, null, () =>
                    {
                        var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
                        header.Children.Add(Heading(name, 20));
                        var countLabel = Label(hits.Length.ToString("N0"), 14);
                        countLabel.Foreground = SettingsBrush("MutedBrush");
                        header.Children.Add(countLabel);
                        return header;
                    }));
                    // The list is virtualized. One click reveals all remaining
                    // entries of this group, without expanding the other group.
                    int take = saved.Expanded.Contains(name) ? hits.Length : Math.Min(hits.Length, batch);
                    entries.AddRange(hits.Take(take));
                    if (take == hits.Length) return;
                    string more = $"{name}をさらに表示　残り {hits.Length - take:N0} 件";
                    void Expand()
                    {
                        if (!Current() || !saved.Expanded.Add(name)) return;
                        saved.Focus = Key(hits[take]);
                        saved.Offset = Scroller(list)?.VerticalOffset ?? 0;
                        Display();
                    }
                    entries.Add(new SearchHit(more, "more/" + name, Expand, () => FileLink(more, Expand)));
                }
                Section("画面と設定", locations, 8);
                Section("アバター", avatars);
                Section("マイセット", sets, 8);
                Section("プロジェクト", projects);
                Section("アセット", assets);
                Section("ワールド", worlds);
                var target = saved.Focus == null ? null : entries.FirstOrDefault(item => Key(item) == saved.Focus);
                bool keepListFocus = !updating || Ancestor<ListViewItem>(
                    FocusManager.GetFocusedElement(list.XamlRoot) as DependencyObject) is { } activeRow &&
                    list.IndexFromContainer(activeRow) >= 0;
                restoring = target != null || saved.Offset > 0;
                list.ItemsSource = entries;
                if (!restoring && enterSearchResults == null) return;
                DispatcherQueue.TryEnqueue(() =>
                {
                    if (!Current() || !ReferenceEquals(list.ItemsSource, entries)) return;
                    list.UpdateLayout();
                    if (restoring) Scroller(list)?.ChangeView(null, saved.Offset, null, true);
                    restoring = false;
                    if (FocusSearchResult(list) || !keepListFocus) return;
                    // Ctrl+K or a pointer click can put the user back in the
                    // search box while a previous result is still loading.
                    if (target == null || saved.Focus != Key(target) || composingSearch ||
                        GlobalSearch.FocusState != FocusState.Unfocused) return;
                    if (updating && list.ContainerFromItem(target) == null) list.ScrollIntoView(target);
                    list.UpdateLayout();
                    if (list.ContainerFromItem(target) is ListViewItem row) row.Focus(FocusState.Keyboard);
                });
            }
            Display();
        }
        // Discover once per live library. Until then, search only the fields
        // from the snapshot and keep project paths and launch commands hidden.
        return source.Host != null && projectSource != source ? DetectOnArrival(page) : page;
    }

    private bool FocusSearchResult(ListView list)
    {
        if (!ReferenceEquals(enterSearchResults, route) || route.Kind != Screen.Search ||
            searchView?.Results != list || !list.IsLoaded || composingSearch ||
            GlobalSearch.FocusState == FocusState.Unfocused || GlobalSearch.Text != route.Key) return false;
        var target = searchView.Selected ?? list.Items.FirstOrDefault(item =>
            item is AssetRow or SearchHit { Open: not null });
        if (target == null) return false;
        list.ScrollIntoView(target);
        list.UpdateLayout();
        return list.ContainerFromItem(target) is ListViewItem row && row.Focus(FocusState.Keyboard);
    }

    // Keyboard focus belongs to the ListViewItem. The right-click menu is
    // on its child row, which may have been recycled since the last search.
    private static MenuFlyout? SearchDestinationMenu(DependencyObject root, SearchHit hit)
    {
        if (root is Grid body && ReferenceEquals(body.Tag, hit))
            return body.Children.FirstOrDefault()?.ContextFlyout as MenuFlyout;
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(root); i++)
            if (SearchDestinationMenu(VisualTreeHelper.GetChild(root, i), hit) is { } menu) return menu;
        return null;
    }

    private void SearchKeys(ListView list, AssetRow[] products, KeyRoutedEventArgs e)
    {
        if (e.Handled || MultiKey() || Down(VirtualKey.Menu) || e.OriginalSource is not DependencyObject source ||
            Ancestor<ListViewItem>(source) is not { } container)
            return;
        var button = Ancestor<ButtonBase>(source);
        bool context = e.Key == VirtualKey.Application || Down(VirtualKey.Shift) && e.Key == VirtualKey.F10;
        if (context ? ChildOwnsContext(source, container) : button != null) return;
        if (e.Key == VirtualKey.Up && !Down(VirtualKey.Shift) &&
            ReferenceEquals(container.Content, list.Items.FirstOrDefault(item => item is AssetRow or SearchHit { Open: not null })))
        {
            e.Handled = GlobalSearch.Focus(FocusState.Keyboard);
            return;
        }
        if (container.Content is SearchHit hit)
        {
            if (!context || SearchDestinationMenu(container, hit) is not { } menu) return;
            e.Handled = true;
            menu.ShowAt(container);
            return;
        }
        if (container.Content is not AssetRow row) return;
        if (context)
            ShowProductMenu(container, row.Item);
        else if (e.Key == VirtualKey.Enter || e.Key == VirtualKey.Space && ProductPreviewActive)
            ShowPanelProduct(row.Item);
        else if (ProductPreviewActive && e.Key is VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right)
        {
            int index = Array.IndexOf(products, row) + (e.Key is VirtualKey.Down or VirtualKey.Right ? 1 : -1);
            if (index < 0 || index >= products.Length) return;
            var next = products[index];
            ShowPanelProduct(next.Item);
            list.ScrollIntoView(next);
            list.UpdateLayout();
            if (list.ContainerFromItem(next) is ListViewItem item) item.Focus(FocusState.Keyboard);
        }
        else return;
        e.Handled = true;
    }
}
