using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;
using Windows.System;
using System.Text.Json;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record PanelChoice(Route Source, string Id, bool FileSearch, ProjectPanelTarget? Target = null)
    {
        internal LibrarySearch.AvatarScope? Avatar { get; init; }
        internal LibrarySearch.SetFiles? SetFiles { get; init; }
        internal (string SetId, string? FolderId)? SetLocation { get; init; }
    }
    private PanelChoice? panelProduct;
    private int panelRevision;
    private event Action? ProductPreviewChanged;

    // History keeps the visible filters and position, never a file row, grant or action.
    private sealed record PanelFilesReturn(Panel Tab, string[] Products, string Query, FileActionScope Scope,
        int FileCount, int FolderCount, double Offset);
    private PanelFilesReturn? pendingPanelFiles;
    private Func<PanelFilesReturn?>? panelFilesSnapshot;

    private PanelFilesReturn? CapturePanelFiles() => panelFilesSnapshot?.Invoke();

    private void RestorePanelFiles(PanelFilesReturn? saved)
    {
        panelFilesSnapshot = null;
        pendingPanelFiles = details && saved?.Tab == panel ? saved : null;
    }

    private void BindPreviewSelection(Button button, Func<bool> matches)
    {
        bool marked = false;
        void Update()
        {
            bool selected = ProductPreviewActive && matches();
            if (selected == marked) return;
            marked = selected;
            Highlight(button, selected);
            AutomationProperties.SetItemStatus(button, selected ? "プレビューで表示中" : "");
        }
        button.Loaded += (_, _) => { ProductPreviewChanged += Update; Update(); };
        button.Unloaded += (_, _) => ProductPreviewChanged -= Update;
    }

    private ProjectImport? PanelProject(Asset item) =>
        route.Kind == Screen.Project && panelProduct?.Source == route
            ? panelProduct.Target?.Resolve(route.Key, workspace.State.Projects, item) : null;

    // A checked row and a title click are different selections. An explicit
    // preview from the pinned editor wins, even if the same product is checked
    // under another folder on the page.
    private LibrarySearch.SetFiles? PanelSetFiles(Asset item)
    {
        if (panelProduct != null)
            return panelProduct.Source == route && panelProduct.Id == item.Id ? panelProduct.SetFiles : null;
        return route.Kind == Screen.Set && workspace.IsSelected(item.Id)
            ? checkedSetFiles.GetValueOrDefault(item.Id) : null;
    }

    // Use the same match as the row, including edition labels, multiple names
    // and folders. A title or description hit still previews the whole product.
    private LibrarySearch.Product? PanelFileMatch(Asset item) => route.Kind switch
    {
        _ when panelProduct?.Source == route && panelProduct.SetFiles is { } set => set.Resolve(workspace.State.Sets, item),
        // A pinned set with no recorded filename shows the whole product.
        // Do not borrow a matching edition from the underlying asset or search page.
        _ when panelProduct?.Source == route && panelProduct.SetLocation != null && panelProduct.Id == item.Id => null,
        Screen.Set => PanelSetFiles(item)?.Resolve(workspace.State.Sets, item),
        Screen.Assets => workspace.MatchFor(item),
        Screen.Avatar when panelProduct?.Source == route => panelProduct.Avatar?.Resolve(item),
        Screen.Project => PanelProject(item)?.PanelMatch(item),
        Screen.Search => searchView?.Products.FirstOrDefault(row => ReferenceEquals(row.Item, item))?.SearchMatch,
        _ => null
    };

    private static bool HasPanelFiles(LibrarySearch.Product? match) =>
        match is { MatchedFiles.Length: > 0 } or { MatchedFolders.Length: > 0 };

    private Asset[] PanelSelection()
    {
        if (panelProduct is { } direct && route == direct.Source &&
            workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == direct.Id) is { } item)
        {
            // Search results are asynchronous. Do not loosen a scoped preview
            // to every edition while reloading a library or after a lost hit.
            if (direct.FileSearch && !HasPanelFiles(PanelFileMatch(item))) return [];
            return [item];
        }
        return IsExplorer || route.Kind == Screen.Set ? workspace.Selected : [];
    }

    // Avatars, projects and search publish their selection without leaving the current page.
    private void ShowAvatarProduct(Asset item, LibrarySearch.Product? match, Panel tab = Panel.Preview)
    {
        if (route.Kind != Screen.Avatar) return;
        if (tab == Panel.Files && client.Host != null) FileSession.FollowProducts();
        panelProduct = new(route, item.Id, false) { Avatar = LibrarySearch.AvatarScope.Capture(match) };
        panelFile = null;
        OpenPanel(tab);
    }

    private void ShowPanelProduct(Asset item, Panel tab = Panel.Preview, string? file = null, FilePanelTarget? target = null,
        ProjectImport? project = null)
    {
        if (tab == Panel.Files && client.Host != null) FileSession.FollowProducts();
        panelFile = target ?? (file == null ? null : new(item.Id, file));
        if (panelProduct == null && file == null && project == null && route.Kind == Screen.Set &&
            workspace.IsSelected(item.Id) && selectedSetSection is { } section)
        {
            panelProduct = new(route, item.Id, false) { SetLocation = section, SetFiles = PanelSetFiles(item) };
            OpenPanel(tab);
            return;
        }
        if (tab == Panel.Files && file == null && project == null && panelProduct?.Source == route &&
            panelProduct.SetLocation != null && panelProduct.Id == item.Id)
        {
            OpenPanel(tab);
            return;
        }
        if (IsExplorer && workspace.Visible.Any(a => a.Id == item.Id))
        {
            workspace.Select(item.Id);
            cursor = item.Id;
            bool reordered = workspace.Visit(item.Id);
            OpenPanel(tab, false);
            if (reordered)
            {
                DisplayRows();
                cursor = item.Id;
            }
            else UpdateSelection();
        }
        else
        {
            var avatar = route.Kind == Screen.Avatar && panelProduct?.Source == route && panelProduct.Id == item.Id
                ? panelProduct.Avatar : null;
            panelProduct = new(route, item.Id, route.Kind == Screen.Search && HasPanelFiles(PanelFileMatch(item)),
                project == null ? null : ProjectPanelTarget.Capture(item, project)) { Avatar = avatar };
            OpenPanel(tab);
        }
    }

    private void DrawPanel()
    {
        panelFilesSnapshot = null;
        if (!details || pendingPanelFiles?.Tab != panel) pendingPanelFiles = null;
        ClearLargePreview();
        if (WorldCards) RefreshWorldPreview();
        if (panelProduct is { } previous && previous.Source != route) panelProduct = null;
        RefreshSearchPreview();
        ProductPreviewChanged?.Invoke();
        if (!details) { panelRevision++; return; }
        if (isFloating) PlaceFloat();
        RenderTabs();
        var selected = PanelSelection();
        RenderEditor(selected);
        if (!details) { panelRevision++; return; }
        var staleCheck = panelProduct == null && route.Kind == Screen.Set &&
            selected.Any(item => PanelSetFiles(item) is { } files && files.Resolve(workspace.State.Sets, item) == null);
        // A history entry with no file restriction must not expose every
        // edition if the row was removed or is now restricted.
        if (panelProduct is { SetLocation: { } location, SetFiles: null } unassigned)
            staleCheck = !workspace.State.Sets.Any(set => set.Id == location.SetId &&
                set.IdsIn(location.FolderId).Contains(unassigned.Id) &&
                set.FilesFor(location.FolderId, unassigned.Id).Length == 0);
        if (pendingPanelFiles is { } saved)
        {
            // Search draws once before the scoped product is available, then again with fresh hits.
            bool wait = selected.Length == 0 && route.Kind == Screen.Search && panelProduct is { FileSearch: true } hit
                && saved.Products is [var id] && id == hit.Id;
            if (staleCheck || saved.Tab != panel || !wait && !saved.Products.SequenceEqual(selected.Select(item => item.Id)))
                pendingPanelFiles = null;
            else if (!wait && panel == Panel.Files && client.Host != null)
                FileSession.FollowProducts();
        }
        if (!staleCheck && panel == Panel.Files && tabs.Contains(panel) && keepFolderListing?.Invoke(selected) == true) return;
        ResetFileTabKeys();
        keepFolderListing = null;
        rememberFolderPosition?.Invoke();
        rememberFolderPosition = null;
        var revision = ++panelRevision;
        Detail.Children.Clear();
        Detail.MaxWidth = 760;
        DetailScroll.ChangeView(null, 0, null, true);
        if (panelFile is { } target && (panel == Panel.Preview || selected.Length != 1 || selected[0].Id != target.Id)) panelFile = null;
        if (panelProduct?.Target != null && (selected is not [var bound] || PanelProject(bound) == null))
        {
            Detail.Children.Add(InspectorNote("プロジェクトまたは配布ファイルが変わりました。プロジェクトの一覧から選び直してください。"));
            return;
        }
        if (tabs.Count == 0)
        {
            Detail.Children.Add(InspectorNote("タブがありません。"));
            foreach (var tab in Enum.GetValues<Panel>())
                Detail.Children.Add(LiveButton(TabName(tab) + "を開く", () => OpenPanel(tab)));
            return;
        }
        if (panel == Panel.Sets)
        {
            DrawSets(selected);
            return;
        }
        if (staleCheck)
        {
            Detail.Children.Add(InspectorNote("セットの使用ファイルが変わりました。「ファイル指定」を確認し、商品を選び直してください。"));
            return;
        }
        if (panelProduct?.SetFiles is { } entry &&
            (selected is not [var member] || entry.Resolve(workspace.State.Sets, member) == null))
        {
            Detail.Children.Add(InspectorNote("セットの使用ファイルが変わりました。セット内の商品を選び直してください。"));
            if (workspace.State.Sets.Any(s => s.Id == entry.SetId))
                Detail.Children.Add(LiveButton("セットを開く", () => OpenSet(entry.SetId)));
            return;
        }
        if (panelProduct?.Avatar is { } avatar &&
            (selected is not [var card] || avatar.Resolve(card) == null || panel == Panel.Files && avatar.CatalogOnly))
        {
            Detail.Children.Add(InspectorNote(avatar.CatalogOnly
                ? "版名に一致しました。該当する配布ファイルは特定できません。"
                : "選んだ配布ファイルが変わりました。対応アイテムから選び直してください。"));
            if (selected is [var product])
                Detail.Children.Add(LiveButton("商品の全ファイルを見る", () => ShowAvatarProduct(product, null, Panel.Files)));
            return;
        }
        if (panel == Panel.Files && client.Host != null)
        {
            DrawFileBrowser(selected, revision);
            return;
        }
        if (selected.Length == 0)
        {
            Detail.Children.Add(InspectorNote(panel == Panel.Files ? "商品を選ぶと、ここにファイルを表示します。" :
                IsExplorer ? "商品を選ぶと、ここに画像を表示します。" :
                "アバター詳細・アセット・ワールド・検索・プロジェクト詳細で商品を選ぶと、ここに画像を表示します。"));
            return;
        }
        if (panel == Panel.Files)
        {
            DrawFiles(selected, revision);
            return;
        }
        if (selected.Length == 1)
        {
            DrawPreview(selected[0], revision);
            return;
        }
        bool showFiles = client.Host != null && (IsExplorer || route.Kind == Screen.Set);
        var products = new StackPanel { Spacing = 4 };
        if (showFiles && selected.Length > 3)
            Detail.Children.Add(new Expander
            {
                Header = $"{selected.Length}件選択中", Content = products,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
            });
        else
        {
            Detail.Children.Add(InspectorHeading($"{selected.Length}件選択中", 16));
            Detail.Children.Add(products);
        }
        AppendBatch(products, selected, item =>
        {
            var line = new Grid { ColumnSpacing = 8 };
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            line.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
            line.Children.Add(AssetRow.Artwork(item, 32));
            var title = Label(item.Title);
            Grid.SetColumn(title, 1);
            line.Children.Add(title);
            var row = InspectorRow(line, item.Title);
            row.Click += (_, _) => ShowPanelProduct(item);
            if (IsExplorer) row.RightTapped += (_, e) => { e.Handled = true; ShowProductMenu(row, item); };
            return row;
        });
        if (showFiles)
        {
            Detail.Children.Add(InspectorHeading("ファイルと保存状態"));
            DrawFiles(selected, revision, inline: true);
        }
    }

    private static TextBlock InspectorNote(string text) => new()
    {
        Text = text, FontSize = 13, TextWrapping = TextWrapping.Wrap,
        Foreground = (Brush)Application.Current.Resources["TextFillColorSecondaryBrush"]
    };

    private static TextBlock InspectorHeading(string text, double size = 14)
    {
        var label = Paragraph(text, size);
        label.FontWeight = FontWeights.SemiBold;
        return label;
    }

    private static Grid InspectorLine(UIElement main, FrameworkElement action)
    {
        var grid = new Grid { ColumnSpacing = 6 };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.Children.Add(main);
        Grid.SetColumn(action, 1);
        grid.Children.Add(action);
        return grid;
    }

    private Button InspectorRow(UIElement content, string name)
    {
        var row = new Button
        {
            Content = content, Style = (Style)Resources["Quiet"], Padding = new(6, 5, 6, 5),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(row, name);
        ToolTipService.SetToolTip(row, name);
        return row;
    }

    // The panel already has a ScrollViewer. Keep the initial visual tree small for large selections.
    // Keyboard navigation can extend this exact batch without invoking a
    // command button or re-creating the already focused rows.
    private sealed record MoreRows(Button Button, Action Append);

    private static MoreRows? AppendBatch<T>(StackPanel host, T[] rows, Func<T, UIElement> draw, int initialCount = 40,
        Action<int>? onCount = null)
    {
        int next = 0;
        var more = new Button { HorizontalAlignment = HorizontalAlignment.Stretch };
        void Append()
        {
            // Keep later sections below this batch when expanding in place.
            int at = next == 0 ? host.Children.Count : host.Children.IndexOf(more);
            if (at < 0) return;
            if (next > 0) host.Children.RemoveAt(at);
            int end = Math.Min(rows.Length, next + (next == 0 ? Math.Max(40, initialCount) : 40));
            while (next < end) host.Children.Insert(at++, draw(rows[next++]));
            onCount?.Invoke(next);
            if (next == rows.Length) return;
            more.Content = $"さらに {Math.Min(40, rows.Length - next)} 件を表示";
            host.Children.Insert(at, more);
        }
        more.Click += (_, _) => Append();
        Append();
        return next < rows.Length ? new MoreRows(more, Append) : null;
    }

    private static string? BoothProductUrl(Asset item) =>
        item.Id.Length is > 0 and <= 20 && item.Id.All(char.IsAsciiDigit)
            ? $"https://booth.pm/ja/items/{item.Id}" : null;

    private async void OpenBoothProduct(Asset item)
    {
        if (BoothProductUrl(item) is not { } url) return;
        try
        {
            if (await Windows.System.Launcher.LaunchUriAsync(new Uri(url))) return;
        }
        catch (Exception) { }
        LiveMessage("商品ページを開けませんでした。プレビューを右クリックして BOOTH URL をコピーしてください。", InfoBarSeverity.Error);
    }

    private Button BoothButton(Asset item)
    {
        var button = LiveButton("BOOTH", () => OpenBoothProduct(item));
        button.IsEnabled = BoothProductUrl(item) != null;
        ToolTipService.SetToolTip(button, "BOOTH で開く");
        return button;
    }

    private Action PanelFilesAction(Asset item) =>
        () => ShowPanelProduct(item, Panel.Files, target: PreviewTarget(item), project: PanelProject(item));

    private Button PanelFilesButton(Asset item, string text = "ファイルタブで見る") =>
        LiveButton(text, PanelFilesAction(item));

    private FilePanelTarget? PreviewTarget(Asset item) =>
        panel == Panel.Preview && panelFile is { Preview: true } target && target.Id == item.Id ? target : null;

    private static Grid PreviewFact(string name, FrameworkElement value)
    {
        var line = new Grid { ColumnSpacing = 8 };
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = new(80) });
        line.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
        var caption = InspectorNote(name);
        caption.Margin = new(0,2,0,0);
        line.Children.Add(caption);
        Grid.SetColumn(value, 1);
        line.Children.Add(value);
        return line;
    }

    private void DrawPreview(Asset item, int revision)
    {
        var match = PanelFileMatch(item);
        var project = PanelProject(item);
        int matchCount = match == null ? 0 : match.MatchedFiles.Length + match.MatchedFolders.Length;
        bool scoped = matchCount > 0;
        var info = new StackPanel { Spacing = 12 };
        var frame = PreviewArt(info, item, revision);
        void ResizePreview()
        {
            if (info.ActualWidth > 0 && Root.ActualHeight > 0)
                frame.Height = Math.Min(info.ActualWidth, Math.Min(maximized ? 720 : 360, Root.ActualHeight * (maximized ? .64 : .48)));
        }
        info.SizeChanged += (_, _) => ResizePreview();
        PreviewTitle(info, item);
        var facts = new StackPanel { Spacing = 8 };
        facts.Children.Add(PreviewFact("ショップ", Paragraph(item.Shop.Length > 0 ? item.Shop : "未設定", 15)));
        facts.Children.Add(PreviewFact("ジャンル", Paragraph(item.Genre.Length > 0 ? item.Genre : "未設定", 15)));
        // The presence badge refers to the whole product, even for a search
        // result restricted to a missing edition with saved siblings.
        var status = Paragraph(scoped ? "商品全体　" + item.Status : item.Status, 12);
        status.Foreground = (Brush)Application.Current.Resources[item.Saved ? "GoodBrush" : "MutedBrush"];
        var presence = new CommandStrip { Spacing = 5 };
        presence.Children.Add(new Border
        {
            Child = status, Padding = new(6,2,6,2), CornerRadius = new(5),
            HorizontalAlignment = HorizontalAlignment.Left, Background = (Brush)Application.Current.Resources["ArtworkBrush"]
        });
        if (scoped) presence.Children.Add(InspectorNote($"{matchCount} 件一致"));
        facts.Children.Add(PreviewFact("ファイル", presence));
        info.Children.Add(facts);
        Detail.Children.Add(info);
        info.ContextFlyout = project != null ? ProjectContextMenu(default, item, project, () => OpenProduct(item.Id), true)
            : ProductMenu(item, () => ShowPanelProduct(item), fileMatch: match);

        bool explorerDetails = route.Kind == Screen.Assets;
        if (explorerDetails)
        {
            Detail.Children.Add(InspectorHeading("対応アバター"));
            var linked = item.Coverage?.Linked ?? item.Avatars;
            var chips = new CommandStrip { Spacing = 6 };
            foreach (var key in linked.Concat(item.Coverage?.Inherited ?? []).Distinct())
            {
                var avatar = workspace.State.Avatars.FirstOrDefault(a => workspace.State.KeyFor(a) == key);
                var suffix = item.Coverage?.Inherited.Contains(key) == true ? "（共通素体）"
                    : item.Coverage?.Unset.Contains(key) == true ? "（対応版未設定）"
                    : item.Coverage?.Eligible.Contains(key) == false ? "（購入版の対象外）" : "";
                var name = (avatar?.Name ?? key) + suffix;
                var link = new Button { Content = Label(name, 13), Padding = new(10,3,10,3), CornerRadius = new(16), IsEnabled = avatar != null };
                ToolTipService.SetToolTip(link, name);
                if (avatar != null) link.Click += (_, _) => OpenAvatar(avatar);
                chips.Children.Add(link);
            }
            Detail.Children.Add(chips.Children.Count == 0 ? InspectorNote(item.Coverage?.Generic == true ? "汎用" : "未登録") : chips);
        }
        if (explorerDetails || scoped || project != null)
        {
            Detail.Children.Add(InspectorHeading(PanelSetFiles(item) != null ? "セットで使うファイル" :
                scoped ? "一致したファイル・フォルダー" : "ファイルと保存状態"));
            DrawFiles([item], revision, inline: true);
        }
        var actions = new CommandStrip { Spacing = 6 };
        actions.Children.Add(BoothButton(item));
        Action? files = null;
        string filesLabel = "ファイルタブで見る";
        if (panelProduct?.Avatar is { CatalogOnly: true })
        {
            Detail.Children.Add(InspectorNote("版名に一致しました。該当する配布ファイルは特定できません。"));
            filesLabel = "商品の全ファイルを見る";
            files = () => ShowAvatarProduct(item, null, Panel.Files);
        }
        else if (scoped || item.Saved || item.FolderNames.Length > 0 || workspace.State.RemoteConfigured && item.Files.Length > 0)
            files = PreviewFilesAction(item);
        else if (item.Files.Length > 0)
        {
            filesLabel = "配布ファイル";
            files = PanelFilesAction(item);
        }
        if (files != null) actions.Children.Add(LiveButton(filesLabel, files));
        frame.ContextFlyout = PreviewImageMenu(item, files, filesLabel, revision);
        Detail.Children.Add(actions);
        if (client.Host != null) LoadPreviewProjects(item, facts, revision);
    }

    private Action? hidePendingInstalls;

    private void LoadPreviewProjects(Asset item, StackPanel facts, int revision)
    {
        var source = client;
        var holds = source.Discovery.Deliveries;
        Grid? fact = null;
        (string Id, string Name, bool Partial)[] shown = [];
        bool Current() => details && revision == panelRevision && client == source && client.Host != null;
        void Show((string Id, string Name, bool Partial)[] places)
        {
            if (!Current() || shown.SequenceEqual(places)) return;
            shown = places;
            if (fact != null) facts.Children.Remove(fact);
            fact = null;
            if (places.Length == 0) return;
            var projects = new CommandStrip { Spacing = 6 };
            foreach (var place in places)
            {
                string id = place.Id;
                var name = place.Name + (place.Partial ? "（一部導入済み）" : "");
                var link = new HyperlinkButton { Content = Label(name, 14), Padding = new(0) };
                void Open() => LiveWork("プロジェクトを開く", async () =>
                {
                    if (!Current() || !shown.Contains(place)) return;
                    await UpdateProjects(await Request("projects"));
                    if (client == source) OpenProject(id);
                });
                link.Click += (_, _) => Open();
                var menu = new MenuFlyout();
                ActionItem(menu, "プロジェクトを開く", Open);
                ActionItem(menu, "プロジェクト名をコピー", () => CopyLibraryText("プロジェクト名", place.Name));
                link.ContextFlyout = menu;
                projects.Children.Add(link);
            }
            // Installs refer to the product, not necessarily the selected edition.
            fact = PreviewFact(route.Kind == Screen.Project ? "商品の導入先" : "プロジェクト", projects);
            ToolTipService.SetToolTip(fact, "この商品のいずれかの版を導入したプロジェクトです。");
            facts.Children.Add(fact);
        }
        hidePendingInstalls = () => Show(shown.Where(p => !holds.Pending(p.Id)).ToArray());
        previewInstalls = new(() => busy, async latest =>
        {
            if (!Current()) return;
            try
            {
                var places = await Request("installs", item.Id);
                if (!latest() || !Current()) return;
                Show(holds.VisibleInstalls(places).Select(p =>
                    (p.Text("projectId"), p.Text("name"), p.Text("verdict") == "partial")).ToArray());
            }
            catch (Exception) { if (latest()) Show([]); }
        });
        _ = previewInstalls.Changed();
    }

    private static AssetFile[] FilesOf(Asset item) => item.FileDetails.Length > 0 ? item.FileDetails :
        item.Files.Select(name => new AssetFile { Name = name }).ToArray();

    private static string FileStatusText(string status, long? bytes) =>
        bytes is long size ? status + "\u2002" + FormatSize(size) : status;

    private static StackPanel FileLine(AssetFile file)
    {
        var line = new StackPanel { Spacing = 2 };
        line.Children.Add(Paragraph(file.Name));
        line.Children.Add(InspectorNote(FileStatusText(file.Status, file.Bytes)));
        return line;
    }

    private FrameworkElement SelectedFileLine(SelectedFile row, bool first, Action<Button> registerUnity)
    {
        var item = row.Item;
        var line = new StackPanel { Spacing = 4 };
        if (first)
        {
            var all = FileLink("詳細", () => ShowPanelProduct(item, Panel.Files));
            ToolTipService.SetToolTip(all, "この商品のファイルを表示");
            AutomationProperties.SetName(all, item.Title + " のファイルを表示");
            line.Children.Add(InspectorLine(InspectorHeading(item.Title), all));
        }
        if (row.File is not { } file)
        {
            line.Children.Add(FileActionFolder(item, row.Name, (title, run) => LiveWork(title, run)));
            return line;
        }
        bool direct = row.Direct(UnityMenuName);
        var text = direct ? "Unityで開く" : row.Shared || file.Status == "一部あり" ? "版を確認" : "ファイルを確認";
        var button = FileLink(text, () =>
        {
            if (file.IsEdition) OpenEdition(item, file, direct);
            else if (direct) RunFileShortcut(item, row.Name, true, source: FileMenuSource.Local, directMatch: file);
            else RunFileShortcut(item, row.Name, false);
        });
        if (direct)
        {
            button.Style = (Style)Resources["FileShortcutStyle"];
            registerUnity(button);
        }
        button.FontSize = 12;
        button.VerticalAlignment = VerticalAlignment.Center;
        var hint = string.Join("　", new[] { item.Title, row.Name, file.EditionLabels, text }
            .Where(s => !string.IsNullOrWhiteSpace(s)).Select(s => InspectionDisplay.Label(s)));
        AutomationProperties.SetName(button, hint);
        ToolTipService.SetToolTip(button, hint);

        var caption = new StackPanel { Spacing = 2 };
        caption.Children.Add(Paragraph(InspectionDisplay.Label(row.Name), 13));
        // Keep the status and size together even beside the button on a narrow panel.
        var meta = new CommandStrip { Spacing = 6 };
        void Fact(string value, bool good = false)
        {
            var label = InspectorNote(value);
            label.FontSize = 12;
            if (good) label.Foreground = SettingsBrush("GoodBrush");
            meta.Children.Add(label);
        }
        if (file.IsNew) Fact("新しいファイル", true);
        if (file.EditionLabels.Length > 0) Fact(InspectionDisplay.Label(file.EditionLabels));
        if (row.Shared) Fact("複数の版");
        else Fact(FileStatusText(file.Status, file.Bytes), file.Status == "保存済み");
        caption.Children.Add(meta);
        line.Children.Add(new Border { Child = LibraryPages.Band(caption, button, 232), Padding = new(0, 6, 0, 0),
            BorderThickness = new(0, 1, 0, 0), BorderBrush = SettingsBrush("RuleBrush") });
        return line;
    }

    private void DrawFiles(Asset[] selected, int revision, bool inline = false, StackPanel? host = null)
    {
        host ??= Detail;
        var resume = pendingPanelFiles;
        pendingPanelFiles = null;
        var single = selected.Length == 1 ? selected[0] : null;
        var project = single != null ? PanelProject(single) : null;
        var initial = !inline && panelFile?.Id == single?.Id ? panelFile : null;
        var setFiles = single == null ? null : PanelSetFiles(single);
        var scope = single != null && (setFiles != null || initial == null || initial.Preview) ? ExplorerEntry.From(PanelFileMatch(single)) : [];
        var names = scope.Where(e => !e.Folder).Select(e => e.Name).ToHashSet(StringComparer.Ordinal);
        // A whole product includes its registered folders. A pinned download,
        // project or file selection must never pick up a same-named folder.
        var folders = single != null && scope.Length == 0 && project == null && setFiles == null &&
            (initial == null || initial is { Preview: true, Download: null, Preferred: null }) &&
            panelProduct?.Avatar is not { CatalogOnly: true }
            ? single.FolderNames : scope.Where(e => e.Folder).Select(e => e.Name).ToArray();
        var multiple = client.Host != null && selected.Length > 1;
        var selection = multiple ? selected.SelectMany(item => SelectedFile.From(item, PanelFileMatch(item))).ToArray() : [];
        var files = multiple ? [] : selected.SelectMany(item => FilesOf(item).Where(file => scope.Length == 0 || names.Contains(file.Name))
            .Select(file => (item, file))).ToArray();
        var filter = new TextBox { PlaceholderText = "商品名・ファイル名・版名で絞り込み" };
        if (resume != null) filter.Text = resume.Query;
        else if (initial != null && (initial.Preview || initial.Download != null || files.Any(pair => pair.file.Name == initial.Name)))
            filter.Text = initial.Name;
        var input = filter.WatchFilter();
        AutomationProperties.SetName(filter, filter.PlaceholderText);
        var result = new StackPanel { Spacing = 12 };
        var unityButtons = new List<Button>();
        MoreRows? moreFiles = null;
        var owner = client.Host;
        var live = single != null && owner != null;
        var status = resume?.Scope ?? initial?.Scope ?? FileActionScope.All;
        var tab = panel;
        int fileCount = resume?.FileCount ?? 0, folderCount = resume?.FolderCount ?? 0;
        double? restoreOffset = resume?.Offset;
        if (!inline && panel == Panel.Files) RegisterFileTabSearch(filter, input, restoreOffset > 0);
        bool Visible() => details && panel == tab && revision == panelRevision && client.Host == owner &&
            (inline || owner == null || FileSession is { ShowProducts: true, Pending: null });
        panelFilesSnapshot = () => Visible()
            ? new(tab, selected.Select(item => item.Id).ToArray(), input.Text, status,
                fileCount, folderCount, restoreOffset ?? DetailScroll.VerticalOffset)
            : null;
        void RefreshFiles()
        {
            if (!Visible()) return;
            RestorePanelFiles(CapturePanelFiles());
            DrawPanel();
        }
        void Refilter()
        {
            restoreOffset = null;
            fileCount = folderCount = 0;
            Apply();
        }
        var choices = new CommandStrip { Spacing = 4, Visibility = Visibility.Collapsed };
        var buttons = new Dictionary<FileActionScope, ToggleButton>();
        JsonElement[]? checkedFiles = live && scope.Length > 0 && names.Count == 0 ? [] : null;
        JsonElement config = default;
        string? missing = null;
        string? error = null;
        bool probing = false;
        void SetScope(FileActionScope next)
        {
            foreach (var (key, button) in buttons) button.IsChecked = key == next;
            if (status == next) return;
            status = next;
            if (!inline && panelFile != null) panelFile = panelFile with { Scope = next };
            Refilter();
        }
        void ClearFileFilters()
        {
            if (!Visible() || input.Composing || input.Text != filter.Text) return;
            // Release a download-history pin only on explicit input. Keep the
            // selected products, set scope and verified rows of this panel.
            panelFile = null;
            input.Restore("");
            filter.Text = "";
            if (status == FileActionScope.All) Refilter();
            else SetScope(FileActionScope.All);
            if (filter.Visibility == Visibility.Visible) filter.Focus(FocusState.Keyboard);
        }
        void AddScope(string text, FileActionScope key)
        {
            var button = new ToggleButton
            {
                Content = text, FontSize = 12, MinWidth = 0, MinHeight = 26,
                Padding = new(7, 3, 7, 3), IsChecked = key == status
            };
            AutomationProperties.SetName(button, text + "のファイル");
            button.Click += (_, _) => SetScope(key);
            buttons.Add(key, button);
            choices.Children.Add(button);
        }
        void Apply(int initialCount = 40)
        {
            // A late remote response can replace the provisional local rows.
            moreFiles = null;
            unityButtons.Clear();
            result.Children.Clear();
            if (fileCount > 0) initialCount = fileCount;
            void Shown(int count) => fileCount = probing ? Math.Max(fileCount, count) : count;
            // Load may complete while a different IME candidate is on screen.
            var query = new LibrarySearch(input.Text);
            if (inline && single != null && revision == panelRevision)
                panelFile = query.Terms.Length > 0 || status != FileActionScope.All
                    ? new(single.Id, input.Text, status, Preview: true) : null;
            bool Matches(string name) => query.Terms.Length == 0 || query.Matches(single?.Title + "\n" + name);
            // Keep the controls in place while the share probe fills in the other editions.
            bool many = (probing || checkedFiles == null ? Math.Max(files.Length, selection.Length) : checkedFiles.Length)
                + folders.Length > 1;
            filter.Visibility = If(!inline || many || input.Text.Length > 0 || status != FileActionScope.All);
            choices.Visibility = If(status != FileActionScope.All || many);
            if (error != null)
            {
                result.Children.Add(InspectorNote(error));
                result.Children.Add(LiveButton("再読み込み", RefreshFiles));
                if (checkedFiles == null) return;
            }
            if (probing) result.Children.Add(InspectorNote("保存済みを先に表示しています。リモートを確認中…"));
            if (live && checkedFiles == null)
            {
                result.Children.Add(InspectorNote("ファイルを確認しています…"));
                return;
            }
            if (panelFile?.Download == null && (checkedFiles?.Length ?? files.Length) == 0 && selection.Length == 0 && folders.Length == 0)
            {
                if (missing != null && single != null)
                {
                    MissingFileActions(result, single.Id, single.Title, missing, config, (label, run) => LiveWork(label, run));
                    return;
                }
                result.Children.Add(InspectorNote("ファイル情報がまだありません。BOOTH のライブラリを取り込み直すか、保存先をスキャンしてください。"));
                if (client.Host != null) result.Children.Add(LiveButton("インポートを開く", () => Navigate(new(Screen.Import))));
                return;
            }
            var places = status == FileActionScope.All ? folders.Where(Matches).ToArray() : [];
            void Count(int matches)
            {
                int count = matches + places.Length;
                if (count == 0 && probing) return;
                if (!inline || multiple || count == 0 || input.Text.Length > 0 || status != FileActionScope.All)
                    result.Children.Add(InspectorNote(count == 0 ? "該当するファイルはありません。" : $"{count} 件"));
                if (count == 0 && (input.Text.Length > 0 || status != FileActionScope.All))
                    result.Children.Add(FileLink("条件をクリア", ClearFileFilters));
            }
            if (multiple)
            {
                var matches = selection.Where(row => row.Matches(query))
                    .Where(row => FileActionFilter.InScope(row, status, UnityMenuName)).ToArray();
                Count(matches.Length);
                Asset? previous = null;
                moreFiles = AppendBatch(result, matches, row =>
                {
                    bool first = previous != row.Item;
                    previous = row.Item;
                    return SelectedFileLine(row, first, unityButtons.Add);
                }, initialCount, Shown);
            }
            else if (checkedFiles != null && single != null)
            {
                var matches = checkedFiles.Where(f => FileActionFilter.Matches(f, query, status, single.Title)).ToArray();
                if (inline && panelFile is { Preview: true } preview && revision == panelRevision &&
                    !probing && error == null && places.Length == 0 && matches is [var unique])
                    panelFile = preview with { Preferred = FileEdition.From(single.Title, unique) };
                if (!inline && panelFile is { Download: not null } download)
                {
                    if (download.DownloadRow(checkedFiles) is not { } current)
                    {
                        if (!probing)
                        {
                            result.Children.Add(InspectorNote("履歴にある版を特定できません。絞り込みを解除して選び直してください。"));
                            result.Children.Add(FileLink("条件をクリア", ClearFileFilters));
                        }
                        return;
                    }
                    matches = FileActionFilter.InScope(current, status) ? [current] : [];
                }
                Count(matches.Length);
                var sizes = single.FileDetails.GroupBy(f => f.Name).Where(g => g.Count() == 1)
                    .ToDictionary(g => g.Key, g => g.Single().Bytes);
                moreFiles = AppendBatch(result, matches, file => LiveFileLine(single.Id, single.Title, file, config,
                    sizes.GetValueOrDefault(file.Text("file")), (title, run) =>
                    {
                        if (revision == panelRevision && client.Host == owner) LiveWork(title, run);
                    }, origin: project?.Narrow(file.Text("file")), registerUnity: unityButtons.Add), initialCount, Shown);
            }
            else
            {
                var matches = files.Where(pair => query.Terms.Length == 0 ||
                    query.Matches(pair.item.Title + "\n" + pair.file.Name + "\n" + pair.file.EditionLabels)).ToArray();
                Count(matches.Length);
                Asset? previous = null;
                AppendBatch(result, matches, pair =>
                {
                    var line = FileLine(pair.file);
                    if (selected.Length > 1 && previous != pair.item)
                        line.Children.Insert(0, InspectorHeading(pair.item.Title));
                    previous = pair.item;
                    return line;
                }, initialCount, Shown);
            }
            if (single != null && places.Length > 0)
                AppendBatch(result, places, name => live
                    ? FileActionFolder(single, name, (title, run) => LiveWork(title, run))
                    : Paragraph(name + "（登録フォルダ）"), folderCount, count => folderCount = count);
            // A provisional local-only batch can be much shorter than the final list.
            if (probing || restoreOffset == null) return;
            if (restoreOffset == 0) { restoreOffset = null; return; }
            void Position()
            {
                DispatcherQueue.TryEnqueue(() =>
                {
                    if (!Visible() || !result.IsLoaded || restoreOffset is not double offset) return;
                    result.UpdateLayout();
                    DetailScroll.ChangeView(null, offset, null, true);
                    restoreOffset = null;
                });
            }
            if (result.IsLoaded) Position();
            else result.Loaded += (_, _) => Position();
        }
        if (!inline)
        {
            var header = new StackPanel { Spacing = 4 };
            header.Children.Add(InspectorHeading(single?.Title ?? $"{selected.Length}件選択中", 15));
            header.Children.Add(InspectorNote(setFiles != null ? "セットで使うファイル" :
                scope.Length > 0 ? "一致したファイル・フォルダー" : "配布ファイルと保存状況"));
            var refresh = LiveButton("再読み込み", RefreshFiles);
            refresh.Content = new FontIcon { Glyph = "\uE72C", FontSize = 14 };
            refresh.Style = (Style)Resources["Quiet"];
            ToolTipService.SetToolTip(refresh, "再読み込み");
            AutomationProperties.SetName(refresh, "再読み込み");
            host.Children.Add(InspectorLine(header, refresh));
        }
        if (project != null)
        {
            host.Children.Add(InspectorNote("渡す先　" + InspectionDisplay.Label(project.Project.Name)));
            if (project.Hit is { Packages.Length: > 0 } hit)
                host.Children.Add(InspectorNote("対象のパッケージ　" + string.Join("、", hit.Packages.Select(InspectionDisplay.Label))));
        }
        input.Changed += text =>
        {
            if (revision != panelRevision) return;
            if (!inline && panelFile is { } prior && prior.Name != text) panelFile = null;
            Refilter();
        };
        filter.KeyDown += (_, e) =>
        {
            if (input.Composing || e.Key != VirtualKey.Escape) return;
            if (filter.Text.Length > 0) filter.Text = "";
            else if (status != FileActionScope.All) SetScope(FileActionScope.All);
            else FocusTab(panel);
            e.Handled = true;
        };
        var fileList = new StackPanel { Spacing = host.Spacing };
        if (live || multiple) BindFileKeys(fileList, filter, input, unityButtons, () => moreFiles);
        fileList.Children.Add(filter);
        if (live || multiple)
        {
            AutomationProperties.SetName(choices, "配布ファイルの状態");
            AddScope("すべて", FileActionScope.All);
            AddScope("保存済み", FileActionScope.Local);
            AddScope("Unity 対応", FileActionScope.Unity);
            AddScope("未取得", FileActionScope.Missing);
            fileList.Children.Add(choices);
            if (multiple && workspace.State.RemoteConfigured)
                fileList.Children.Add(InspectorNote("「Unity 対応」「未取得」は手元の保存状況で絞り込みます。リモートも確認するには商品を1件選んでください。"));
        }
        fileList.Children.Add(result);
        host.Children.Add(fileList);
        Apply();
        if (live && checkedFiles == null) _ = Load();
        async Task Load()
        {
            bool Current() => details && revision == panelRevision && client.Host == owner;
            try
            {
                // Do not queue filesystem probes for every row during keyboard navigation.
                await Task.Delay(160);
                if (!Current()) return;
                config = await Request("status");
                if (!Current()) return;
                // Never infer a missing file from an unprobed remote. Show only
                // verified local rows while waiting for the complete response.
                if (single!.Saved && config.Text("remote") != "")
                {
                    var local = await FileChoices(single.Id, default);
                    if (!Current()) return;
                    var rows = ExplorerEntry.ForStatus(local.EnumerateArray().ToArray(), single.FolderNames, scope).Files;
                    if (rows.Length > 0 && !rows.Any(f => f.Flag("copyAllowed")))
                    {
                        checkedFiles = rows;
                        Apply();
                        return;
                    }
                    var saved = rows.Where(f => FileActionFilter.InScope(f, FileActionScope.Local)).ToArray();
                    if (saved.Length > 0)
                    {
                        checkedFiles = saved;
                        probing = true;
                        Apply();
                        // Let the first local action run before the host's serial share probe.
                        await Task.Delay(300);
                        if (!Current()) return;
                    }
                }
                var available = await FileChoices(single!.Id, config);
                if (!Current()) return;
                var resolved = available.EnumerateArray().ToArray();
                // A stale scoped match must invalidate the provisional rows.
                checkedFiles = null;
                checkedFiles = scope.Length == 0 ? resolved : ExplorerEntry.ForStatus(resolved, single.FolderNames, scope).Files;
                if (checkedFiles.Length == 0 && folders.Length == 0) missing = await FileCheckKind(single.Id, config);
            }
            catch (Exception ex)
            {
                error = ex is InvalidOperationException ? ex.Message : "ファイルの状態を確認できませんでした。";
            }
            probing = false;
            if (Current()) Apply(result.Children.Count);
        }
    }

    // Keep the number and its unit together in wrapping file rows and dialogs.
    private static string FormatSize(long bytes) => bytes switch
    {
        >= 1073741824 => $"{bytes / 1073741824d:0.##}\u00A0GB",
        >= 1048576 => $"{bytes / 1048576d:0.##}\u00A0MB",
        >= 1024 => $"{bytes / 1024d:0.##}\u00A0KB",
        _ => $"{bytes}\u00A0B"
    };

    private async Task<LibraryState?> Change(Func<Task<LibraryState>> perform)
    {
        if (busy) return null;
        busy = true;
        try
        {
            var state = await perform();
            if (state.ChangedId != null) editUndo = null;
            workspace.Update(state);
            if (route.Kind == Screen.Set && workspace.CurrentSet == null) SetSource(new(Screen.Sets));
            Refresh();
            return state;
        }
        catch (Exception ex)
        {
            LiveMessage(ex.Message, InfoBarSeverity.Error);
            return null;
        }
        finally { busy = false; ResumeNotices(); }
    }
    private async void PinCurrent(object sender, RoutedEventArgs e)
    {
        if (workspace.CurrentSet == null && workspace.Genre.Length == 0) { ManagePins(); return; }
        if (workspace.CurrentSet?.ReadOnly == true) return;
        if (workspace.CurrentSet is { } set) await Change(() => client.PinAsync(set.Id));
        else if (workspace.Genre.Length > 0) await Change(() => client.PinGenreAsync(workspace.Genre));
    }
    private void PreviewRow(object sender, RoutedEventArgs e)
    {
        if (sender is not Button { DataContext: AssetRow row }) return;
        if (row.SearchMatch != null) ShowPanelProduct(row.Item);
        else SelectProduct(row.Item.Id, false, false, force: true);
    }
    private async void AddToSet(object sender, RoutedEventArgs e) => await AddItems(workspace.Selected, preferEditing: true);
}
