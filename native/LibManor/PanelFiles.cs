using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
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
    // Never write paths to the settings or carry them over to another library.
    private Action? rememberFolderPosition;
    private Func<Asset[], bool>? keepFolderListing;
    private readonly ConditionalWeakTable<LibraryClient, FileSessionState> fileSessions = new();
    private FileSessionState FileSession => fileSessions.GetValue(client, _ => new());

    // The distribution list is a view, not a directory in the back/forward
    // stack. Keep only its filters and selection keys while browsing.
    private sealed record DistributionReturn(Route Page, PanelChoice? Choice, HashSet<FileSearchHit> Hits,
        FilePanelTarget? Target, PanelFilesReturn View);
    private readonly ConditionalWeakTable<LibraryClient, DistributionReturn> distributionReturns = new();

    private DistributionReturn? CaptureDistribution() =>
        CapturePanelFiles() is { Tab: Panel.Files } view
            ? new(route, panelProduct, FileHits(PanelSelection()), panelFile, view) : null;

    private void RememberDistribution(DistributionReturn? saved)
    {
        distributionReturns.Remove(client);
        if (saved != null) distributionReturns.Add(client, saved);
    }

    private void RestoreDistribution()
    {
        if (!distributionReturns.TryGetValue(client, out var saved)) return;
        distributionReturns.Remove(client);
        var current = PanelSelection();
        if (saved.Page != route || !ReferenceEquals(saved.Choice, panelProduct) ||
            !saved.View.Products.SequenceEqual(current.Select(item => item.Id)) ||
            !saved.Hits.SetEquals(FileHits(current))) return;
        panelFile = saved.Target;
        RestorePanelFiles(saved.View);
    }

    private Task BrowseSavedArchive(string product, JsonElement file, string? remoteRoot = null,
        ProjectImport? origin = null)
    {
        var previous = CaptureDistribution();
        var archiveOrigin = origin?.Narrow(file.Text("file"));
        ProjectPanelTarget? archiveTarget = null;
        // The row shortcut also works with the preview closed or showing a
        // different product. Bind both tabs to the archive that was opened.
        if (archiveOrigin != null && route.Kind == Screen.Project && route.Key == archiveOrigin.Project.Id &&
            workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == product) is { } item)
        {
            var target = ProjectPanelTarget.ForArchive(item, archiveOrigin, file);
            archiveOrigin = target.Resolve(route.Key, workspace.State.Projects, item)
                ?? throw new InvalidOperationException("プロジェクトまたは配布ファイルが変わりました。選び直してください。");
            panelProduct = new(route, product, false, target);
            archiveTarget = target;
            panelFile = null;
        }
        else if (route.Kind == Screen.Avatar &&
            workspace.State.Items.FirstOrDefault(a => a.Id == product) is { } card)
        {
            var scope = remoteRoot == null && file.Flag("sharedLocal")
                ? new LibrarySearch.AvatarScope(card.Id, null, [file.Text("file")], [], false, null, null)
                : LibrarySearch.AvatarScope.Archive(card, file.Text("file"), file.Text("variation"));
            if (scope.Resolve(card) == null)
                throw new InvalidOperationException("保存した版を確認できません。対応アイテムから選び直してください。");
            panelProduct = new(route, product, false) { Avatar = scope };
            panelFile = null;
        }
        return BrowseSavedFile(new(file.Text(remoteRoot == null ? "path" : "remotePath"), "")
        {
            Source = FilePanelSource.Capture(product, file, remoteRoot),
            Origin = archiveOrigin,
            ProjectTarget = archiveTarget
        }, previous);
    }

    private Task BrowseSavedFile(FilePlace place) => BrowseSavedFile(place, CaptureDistribution());

    private Task BrowseSavedFile(FilePlace place, DistributionReturn? previous)
    {
        RememberDistribution(previous);
        FileSession.Navigate(new(place));
        OpenPanel(Panel.Files);
        return Task.CompletedTask;
    }

    private Button FileLink(string text, Action? click = null)
    {
        var button = new Button { Content = text };
        if (click != null) button.Click += (_, _) => click();
        button.Style = (Style)Resources["Quiet"];
        button.FontSize = 13;
        button.Padding = new(6, 4, 6, 4);
        return button;
    }

    private HashSet<FileSearchHit> FileHits(Asset[] selected)
    {
        // A new search can select a different edition without changing the product.
        // Compare only the hits, so reordered rows or a status refresh keep the open place.
        var hits = new HashSet<FileSearchHit>();
        foreach (var item in selected)
        {
            if (PanelFileMatch(item) is not { } match) continue;
            foreach (var name in match.MatchedFiles)
                hits.Add(new(item.Id, name, false, match.MatchedEdition?.Variation));
            foreach (var name in match.MatchedFolders)
                hits.Add(new(item.Id, name, true, null));
        }
        return hits;
    }

    private void DrawFileBrowser(Asset[] selected, int revision)
    {
        var session = FileSession;
        var owner = Host;
        var history = session.History;
        var state = workspace.State;
        var hits = FileHits(selected);
        session.UpdateSelection(selected.Length > 0, hits, panelProduct?.Target, panelFile != null);
        var requested = session.Pending;

        var products = new StackPanel { Spacing = 10 };
        var folder = new StackPanel { Spacing = 8 };
        var status = InspectorNote("");
        status.Visibility = Visibility.Collapsed;
        var path = new TextBox { PlaceholderText = "フォルダ・書庫のパス", MinWidth = 0, Text = requested?.Target.DiskPath ?? history.Current?.DiskPath ?? "" };
        AutomationProperties.SetName(path, "表示するフォルダのパス");
        var bar = new Grid { ColumnSpacing = 2 };
        var places = new CommandStrip { Spacing = 3 };
        var nav = new StackPanel { Orientation = Orientation.Horizontal };
        Button Tool(string glyph, string text)
        {
            var button = FileLink(text);
            button.Content = new FontIcon { Glyph = glyph, FontSize = 14 };
            button.MinWidth = 0;
            button.Width = 26;
            button.Padding = new(0);
            ToolTipService.SetToolTip(button, text);
            AutomationProperties.SetName(button, text);
            return button;
        }
        var back = Tool("\uE72B", "戻る");
        var forward = Tool("\uE72A", "進む");
        var up = Tool("\uE74A", "上の階層へ");
        var move = FileLink("移動");
        var library = FileLink("ライブラリ");
        var remote = FileLink("リモート");
        var pick = FileLink("フォルダを選ぶ…");
        var reveal = FileLink("フォルダを表示");
        var refresh = FileLink("再読み込み");
        var productLink = FileLink("配布ファイル");
        var restore = FileLink("元の表示に戻す");
        var loading = false;
        bool failed = false;
        Button? priorRow = null;
        int navigation = 0;
        JsonElement listing = default;

        back.Click += (_, _) => Go(history.Back, -1);
        forward.Click += (_, _) => Go(history.Forward, 1);
        up.Click += (_, _) => Go(history.Current?.Parent(listing));
        move.Click += (_, _) => Submit();
        library.Click += (_, _) => Go(new(""));
        remote.Click += (_, _) => OpenRemote();
        pick.Click += (_, _) => Choose();
        reveal.Click += (_, _) => Reveal(history.Current!.DiskPath);
        refresh.Click += (_, _) => Go(history.Current ?? new(""), reload: true);
        productLink.Click += (_, _) => SwitchMode();
        restore.Click += (_, _) => RestorePath();
        nav.Children.Add(back);
        nav.Children.Add(forward);
        nav.Children.Add(up);
        bar.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        bar.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
        bar.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        bar.Children.Add(nav);
        Grid.SetColumn(path, 1);
        bar.Children.Add(path);
        Grid.SetColumn(move, 2);
        bar.Children.Add(move);
        places.Children.Add(library);
        places.Children.Add(remote);
        places.Children.Add(pick);
        places.Children.Add(reveal);
        places.Children.Add(refresh);
        productLink.Visibility = If(selected.Length > 0);
        places.Children.Add(productLink);
        Detail.Children.Add(bar);
        Detail.Children.Add(places);
        Detail.Children.Add(status);
        Detail.Children.Add(restore);
        var baseline = InspectorNote("");
        var clearBaseline = FileLink("比較を解除", () => session.Baseline = null);
        var comparison = LibraryPages.Band(baseline, clearBaseline, 300);
        void UpdateComparison()
        {
            comparison.Visibility = If(session.Baseline != null);
            baseline.Text = session.Baseline is { } item ? "比較元 ・ " + item.Label : "";
        }
        bar.Loaded += (_, _) => { session.BaselineChanged += UpdateComparison; UpdateComparison(); };
        bar.Unloaded += (_, _) => session.BaselineChanged -= UpdateComparison;
        UpdateComparison();
        Detail.Children.Add(comparison);
        Detail.Children.Add(folder);
        Detail.Children.Add(products);
        bool composing = false;
#if WINDOWS
        path.TextCompositionStarted += (_, _) => composing = true;
        path.TextCompositionEnded += (_, _) => composing = false;
#endif
        FileNavigationHelp(path, "パスを選択 (Ctrl+L)");
        FileNavigationHelp(back, "戻る (Alt+←)");
        FileNavigationHelp(forward, "進む (Alt+→)");
        FileNavigationHelp(up, "上の階層へ (Alt+↑)");
        fileTabNavigation = key =>
        {
            if (!Current() || composing || loading) return true;
            if (key == VirtualKey.F) return false;
            if (key == VirtualKey.L)
            {
                if (path.Focus(FocusState.Keyboard)) path.SelectAll();
                return true;
            }
            void NavigateWithKeys(FilePlace? target, int delta = 0)
            {
                if (target == null) return;
                // Keep repeated Alt+Left/Right in the folder history while
                // the rows reload. In the tab strip these keys reorder tabs.
                pendingFileTabFocus = DetailScroll.Focus(FocusState.Programmatic) ? DetailScroll : null;
                Go(target, delta);
            }
            if (key == VirtualKey.Left && back.IsEnabled) NavigateWithKeys(history.Back, -1);
            else if (key == VirtualKey.Right && forward.IsEnabled) NavigateWithKeys(history.Forward, 1);
            else if (key == VirtualKey.Up && up.IsEnabled) NavigateWithKeys(history.Current?.Parent(listing));
            return true;
        };
        path.KeyDown += (_, e) =>
        {
            if (composing || loading) return;
            if (e.Key == VirtualKey.Enter) { e.Handled = true; Submit(); }
            else if (e.Key == VirtualKey.Escape && (failed || path.Text != (history.Current?.DiskPath ?? "")))
            {
                e.Handled = true;
                RestorePath();
            }
        };
        Update();
        // A checkbox or an unrelated page change does not require another
        // disk/network read. Keep the existing controls, focus and scroll.
        if (panelProduct == null)
            keepFolderListing = next =>
            {
                if (!Current() || !ReferenceEquals(state, workspace.State) || loading || failed ||
                    panelProduct != null || panelFile != null || history.Current?.Origin != null ||
                    !session.CanKeepListing(FileHits(next))) return false;
                productLink.Visibility = If(next.Length > 0);
                return true;
            };
        if (session.ShowProducts) DrawFiles(selected, revision, host: products);
        else if (requested != null) Load(requested);
        else Load(new(history.Current ?? new("")));

        bool Current() => revision == panelRevision && details && panel == Panel.Files && client.Host == owner;
        void Submit() => Go(FilePlace.Submitted(path.Text, session.ShowProducts ? null : history.Current), reload: true);
        bool InListing(Button button)
        {
            DependencyObject? parent = button;
            var list = session.ShowProducts ? products : folder;
            while (parent != null && parent != list) parent = VisualTreeHelper.GetParent(parent);
            return parent == list;
        }
        void RestorePath()
        {
            if (loading || !Current()) return;
            if (failed && !session.ShowProducts && listing.ValueKind != JsonValueKind.Object)
            {
                Load(new(history.Current ?? new("")));
                return;
            }
            bool returning = failed;
            failed = false;
            path.Text = history.Current?.DiskPath ?? "";
            ShowStatus("");
            Update();
            // Focusing the path requests a second, asynchronous scroll to the
            // top in WinUI. Keep focus in the recovered viewport instead.
            double previousOffset = session.ShowProducts
                ? (distributionReturns.TryGetValue(client, out var distribution) ? distribution.View.Offset : 0)
                : history.Current == null ? 0 : history.Visit.Offset;
            var row = priorRow;
            priorRow = null;
            if (returning && previousOffset > 0)
            {
                DetailScroll.UpdateLayout();
                if (row == null || !row.IsLoaded || !InListing(row) || !row.Focus(FocusState.Keyboard))
                    DetailScroll.Focus(FocusState.Programmatic);
            }
            else
            {
                path.Focus(FocusState.Keyboard);
                path.Select(path.Text.Length, 0);
            }
            // A failed read hid the rows and collapsed the scroll range.
            // Reuse the original visit. Cancelling an unsubmitted edit keeps
            // the live scroll position instead of replaying its initial offset.
            if (!returning) return;
            if (session.ShowProducts)
            {
                if (!distributionReturns.TryGetValue(client, out var saved)) return;
                products.UpdateLayout();
                DetailScroll.ChangeView(null, saved.View.Offset, null, true);
            }
            else if (history.Current is { } place) RestoreFolderPosition(place);
        }
        void ShowStatus(string message)
        {
            status.Text = message;
            status.Visibility = If(message.Length != 0);
        }
        void Update()
        {
            var location = history.Current;
            back.IsEnabled = !loading && history.Back != null;
            forward.IsEnabled = !loading && history.Forward != null;
            up.IsEnabled = !loading && location?.Parent(listing) != null;
            reveal.Visibility = If(!failed && !session.ShowProducts && location is { InArchive: false } && location.Parent(listing) != null);
            refresh.Visibility = If(!failed && !session.ShowProducts);
            remote.Visibility = If(listing.ValueKind == JsonValueKind.Object
                ? listing.Text("remote") != "" : state.RemoteConfigured);
            productLink.Content = !session.ShowProducts ? "配布ファイル" :
                location?.InArchive == true ? "書庫に戻る" : location != null ? "フォルダに戻る" : "フォルダに移動";
            productLink.IsEnabled = move.IsEnabled = library.IsEnabled = remote.IsEnabled = pick.IsEnabled =
                reveal.IsEnabled = refresh.IsEnabled = !loading;
            path.IsReadOnly = loading;
            // Never leave the previous archive's actions under a failed path.
            restore.Visibility = If(failed && !loading && (session.ShowProducts || history.Current != null));
            folder.Visibility = If(!loading && !failed && !session.ShowProducts);
            products.Visibility = If(!loading && !failed && session.ShowProducts);
        }
        void SwitchMode()
        {
            if (session.ShowProducts) Go(history.Current ?? new(""));
            else
            {
                session.FollowProducts();
                // Selection can change while this folder remains on screen.
                RestoreDistribution();
                DrawPanel();
            }
        }
        async void OpenRemote()
        {
            if (!Current() || loading) return;
            if (listing.Text("remote") is { Length: > 0 } root)
            {
                Go(new(root));
                return;
            }
            // A distribution list (or a failed initial library read) has no
            // directory response. Resolve the configured root only on demand.
            int ticket = ++navigation;
            remote.IsEnabled = false;
            try
            {
                var config = await Request("status");
                if (!Current() || loading || ticket != navigation) return;
                if (config.Text("remote") is { Length: > 0 } configured) Go(new(configured));
                else ShowStatus("リモートライブラリが設定されていません。");
            }
            catch (Exception)
            {
                if (Current() && !loading && ticket == navigation)
                    ShowStatus("リモートライブラリの設定を確認できませんでした。");
            }
            finally
            {
                if (Current() && ticket == navigation) remote.IsEnabled = !loading;
            }
        }
        async void Choose()
        {
            try
            {
                var chosen = await PickImportPath(true);
                if (Current() && !string.IsNullOrEmpty(chosen)) Go(new(chosen));
            }
            catch (Exception) { if (Current()) ShowStatus("フォルダの選択画面を開けませんでした。"); }
        }
        async void Reveal(string diskPath)
        {
            try
            {
                await Host.Send(new JsonObject { ["op"] = "revealPath", ["path"] = diskPath });
                if (Current() && !loading) ShowStatus("");
            }
            catch (Exception error)
            {
                if (Current() && !loading)
                    ShowStatus(error is InvalidOperationException ? error.Message : "保存先を表示できませんでした。");
            }
        }
        async Task<FilePanelSource?> FindArchiveSource(string diskPath)
        {
            // Don't enumerate arbitrary parents outside the configured roots.
            var config = await Request("status");
            if (!Current() || !WithinInspectionRoots(diskPath, config) ||
                Path.GetDirectoryName(diskPath) is not { Length: > 0 } parent) return null;
            var directory = await owner.Send(new JsonObject { ["op"] = "directory", ["path"] = parent });
            if (!Current() || FilePanelSource.ArchiveHint(diskPath, directory) is not { } hint) return null;
            var files = hint.RemoteRoot == null ? await Request("files", hint.Product) : await FileChoices(hint.Product, directory);
            return FilePanelSource.FromHint(diskPath, hint, files);
        }
        void Go(FilePlace? target, int delta = 0, bool reload = false, string? localProduct = null)
        {
            if (target == null || loading || !Current()) return;
            navigation++;
            // Retrying a failed path must not replace the snapshot with the
            // scroll position of the error message.
            if (!failed)
            {
                if (session.ShowProducts) RememberDistribution(CaptureDistribution());
                rememberFolderPosition?.Invoke();
                priorRow = null;
                if (XamlRoot != null && FocusManager.GetFocusedElement(XamlRoot) is Button button &&
                    button.FocusState == FocusState.Keyboard && InListing(button))
                {
                    var y = button.TransformToVisual(DetailScroll).TransformPoint(default).Y;
                    if (y >= 0 && y < DetailScroll.ActualHeight) priorRow = button;
                }
            }
            rememberFolderPosition = null;
            var request = new FileNavigation(target, delta, reload, localProduct);
            session.Navigate(request);
            Load(request);
        }
        async void Load(FileNavigation request)
        {
            var (target, delta, reload, localProduct) = request;
            loading = true;
            Update();
            ShowStatus("読み込み中…");
            try
            {
                // A folder listing only supplies a local product hint. Bind a stamp
                // before reading an archive, never when clicking one of its entries.
                if (reload && target.Source is { } expected)
                {
                    // Keep the original edition, stamp and project. A replacement
                    // at the same path must be chosen explicitly from the product.
                    await ResolvePanelFile(expected.Product, target.DiskPath, expected);
                    if (!Current()) return;
                }
                else if (reload && target.CanLookUpArchive)
                {
                    try { target = target with { Source = await FindArchiveSource(target.DiskPath) }; }
                    catch (InvalidOperationException) { /* Missing registration leaves the archive read-only. */ }
                    if (!Current()) return;
                }
                else if (target.InArchive && localProduct != null)
                {
                    try
                    {
                        var files = await Request("files", localProduct);
                        var shared = FilePanelSource.SharedFromFolder(localProduct, target.DiskPath, files);
                        var file = FilePanelSource.Resolve(localProduct, target.DiskPath, files, shared);
                        target = target with { Source = shared ?? FilePanelSource.Capture(localProduct, file) };
                    }
                    catch (InvalidOperationException) { /* The archive can still be browsed. */ }
                    if (!Current()) return;
                }
                // Browsing inside one archive never sends entry names as disk paths.
                bool reuse = !reload && target.InArchive && listing.ValueKind == JsonValueKind.Object &&
                    history.Current is { InArchive: true } prior && prior.DiskPath == target.DiskPath &&
                    prior.Source == target.Source && prior.LibrarySource == target.LibrarySource;
                var next = reuse ? listing : await Host.Send(new JsonObject
                {
                    ["op"] = target.InArchive ? "zipEntries" : "directory", ["path"] = target.DiskPath
                });
                if (!Current()) return;
                if (next.Text("path").Length == 0) throw new InvalidOperationException("場所を確認できませんでした。");
                if (target.Source is { } bound && bound.DiskPath != next.Text("path"))
                    throw new InvalidOperationException("書庫の保存先が変わりました。商品からファイルを選び直してください。");
                var place = target with { DiskPath = next.Text("path") };
                if (target.InArchive && target.Source == null && target.Origin == null && target.ProjectTarget == null)
                {
                    var source = LibraryFileSource.Read(place.DiskPath, next, next);
                    // Empty, incomplete or unsupported archives remain readable.
                    // ImportEntries requires the listing to confirm this exact source.
                    if (source != null && target.LibrarySource != null && target.LibrarySource != source)
                        throw new InvalidOperationException("書庫または保存先が変わりました。フォルダから選び直してください。");
                    if (source != null && localProduct == null && target.DiskPath == place.DiskPath)
                        place = place with { LibrarySource = source };
                }
                JsonElement remoteFiles = default;
                if (!place.InArchive && FilePanelSource.RemoteProduct(next) is { Length: > 0 } product)
                {
                    // Resolve a product folder once, not once for every row.
                    try { remoteFiles = await FileChoices(product, next); }
                    catch (InvalidOperationException) { /* A stale remote remains read-only. */ }
                    if (!Current()) return;
                }
                var rows = FileChild.List(place, next, remoteFiles);
                priorRow = null;
                failed = false;
                listing = next;
                history.Commit(place, delta);
                session.Finish(request, success: true);
                panelFile = null;
                path.Text = place.DiskPath;
                path.Select(path.Text.Length, 0);
                ShowStatus("");
                folder.Children.Clear();
                DrawFolder(folder, history, place, rows, next, (nextPlace, id) => Go(nextPlace, localProduct: id), Reveal);
                RestoreFolderPosition(place);
            }
            catch (Exception error)
            {
                if (Current())
                {
                    session.Finish(request, success: false);
                    pendingFileTabFocus = null;
                    failed = true;
                    ShowStatus(error is InvalidOperationException ? error.Message : "この場所を読み込めませんでした。");
                    path.Select(path.Text.Length, 0);
                }
            }
            finally
            {
                loading = false;
                if (Current()) Update();
            }
        }
        void RestoreFolderPosition(FilePlace place)
        {
            // Restore only this location, after the new rows have a height.
            var visit = history.Visit;
            var offset = visit.Offset;
            int ticket = navigation;
            rememberFolderPosition = null;
            DetailScroll.ChangeView(null, 0, null, true);
            DispatcherQueue.TryEnqueue(() =>
            {
                if (!Current() || history.Current != place || history.Visit != visit || ticket != navigation ||
                    session.ShowProducts || failed || loading) return;
                if (offset > 0 && visit.Offset == offset)
                {
                    folder.UpdateLayout();
                    DetailScroll.ChangeView(null, offset, null, true);
                }
                rememberFolderPosition = () => visit.Offset = DetailScroll.VerticalOffset;
            });
        }
    }

    private void DrawFolder(StackPanel host, FileHistory history, FilePlace place, FileChild[] entries, JsonElement listing,
        Action<FilePlace, string?> go, Action<string> reveal)
    {
        // The host survives folder changes. Attach keys to this visit only.
        var folder = new StackPanel { Spacing = host.Spacing };
        host.Children.Add(folder);
        var crumbs = new CommandStrip { Spacing = 1 };
        AutomationProperties.SetName(crumbs, "現在の場所");
        var trail = place.Breadcrumbs().ToArray();
        int start = FilePlace.RootCrumb(trail, listing);
        if (start > 0)
        {
            var parents = FileLink("…");
            const string parentLabel = "上のフォルダを選ぶ";
            AutomationProperties.SetName(parents, parentLabel);
            ToolTipService.SetToolTip(parents, parentLabel);
            var menu = new MenuFlyout();
            foreach (var (name, target) in trail.Take(start)) ActionItem(menu, name, () => go(target, null));
            parents.Flyout = menu;
            crumbs.Children.Add(parents);
        }
        Button? currentCrumb = null;
        foreach (var (name, target) in trail.Skip(start))
        {
            if (crumbs.Children.Count > 0) crumbs.Children.Add(Label("›"));
            var crumb = FileLink(name);
            if (target == place)
            {
                currentCrumb = crumb;
                Highlight(crumb, true);
            }
            else crumb.Click += (_, _) => go(target, null);
            crumbs.Children.Add(crumb);
        }
        folder.Children.Add(crumbs);
        var visit = history.Visit;
        var query = new TextBox { Text = visit.Filter, PlaceholderText = "この中を絞り込む" };
        var input = query.WatchFilter();
        AutomationProperties.SetName(query, "フォルダ内を絞り込む");
        RegisterFileTabSearch(query, input, visit.Offset > 0);
        // A product link is a navigation hint, never permission to import a file.
        // A body or excluded product may be absent from the asset and world lists.
        static string? KnownProduct(JsonElement label)
        {
            string id = label.Text("boothId");
            return id.Length is > 0 and <= 20 && id.All(char.IsAsciiDigit) ? id : null;
        }
        var importEntries = place.ImportEntries(listing);
        bool originCurrent = place.CanUseOrigin(panelProduct?.Target);
        if (!originCurrent) importEntries.Clear();
        bool insideLibrary = listing.Flag("insideLibrary");
        bool UnityRow(FileChild row) => place.HasUnityAction(row, insideLibrary, importEntries);
        var rowButtons = new List<Button>();
        int nestedEnd = 0;
        MoreRows? moreNested = null, moreChildren = null;
        ToggleButton? unityOnly = null;
        if (visit.UnityOnly || (place.InArchive ? importEntries.Count > 0 : entries.Any(UnityRow)))
        {
            unityOnly = new ToggleButton
            {
                Content = "Unity 対応のみ", IsChecked = visit.UnityOnly,
                FontSize = 12, Padding = new(8, 4, 8, 4), VerticalAlignment = VerticalAlignment.Center
            };
            ToolTipService.SetToolTip(unityOnly, place.InArchive
                ? "この階層と下の階層にある Unity 対応ファイルを表示します。"
                : "このフォルダで「Unityで開く」を使えるファイルを表示します。");
            folder.Children.Add(InspectorLine(query, unityOnly));
        }
        else folder.Children.Add(query);
        BindFileKeys(folder, query, input, rowButtons, () => moreChildren, () => (moreNested, nestedEnd));
        if (place.InArchive && importEntries.Count > 0)
        {
            const string scope = "この中と下の階層の Unity 対応ファイルを検索";
            query.PlaceholderText = "書庫内を検索";
            AutomationProperties.SetName(query, scope);
            ToolTipService.SetToolTip(query, scope + "\n" + AutomationProperties.GetHelpText(query));
        }
        // Only index sizes when a deeper result is actually shown. Different
        // directories often contain packages with identical filenames.
        Dictionary<string, long?>? nestedSizes = null;
        FrameworkElement NestedImport(string entry)
        {
            var target = place.ContainingFolder(entry);
            var label = InspectionDisplay.Label(entry);
            var link = FileLink(label, () => go(target, null));
            nestedSizes ??= listing.Rows("entries").Where(row => importEntries.Contains(row.Text("path")))
                .ToDictionary(row => row.Text("path"), FileChild.SizeOf, StringComparer.Ordinal);
            var name = entry[(entry.LastIndexOf('/') + 1)..];
            link.HorizontalAlignment = HorizontalAlignment.Stretch;
            link.HorizontalContentAlignment = HorizontalAlignment.Stretch;
            link.Content = FileEntryLabel(name, "file", nestedSizes.GetValueOrDefault(entry), parent: target.Inner);
            AutomationProperties.SetName(link, label + " のフォルダを表示");
            ToolTipService.SetToolTip(link, label + "\n書庫内のフォルダを表示");
            var menu = new MenuFlyout();
            var open = BrowseUnityButton(place.Source?.Product, place.DiskPath, place.Source, entry, menu,
                place.Origin, place.LibrarySource);
            // Expanding the nested batch inserts rows above existing children.
            rowButtons.Insert(nestedEnd++, open);
            ActionItem(menu, "フォルダを開く", () => go(target, null));
            ArchiveCopyCommands(menu, entry);
            var line = FolderActionBand(link, new CommandStrip { Children = { open } });
            return FileRowMenu(line, menu);
        }
        var projectLinks = new StackPanel { Spacing = 3 };
        Button? archiveAction = null;
        var archiveCount = InspectorNote("");
        string[]? resultPaths = null;
        string[]? CurrentResults()
        {
            if (!query.IsLoaded || input.Composing || input.Text != query.Text || history.Visit != visit)
                throw new InvalidOperationException("検索結果の表示後にもう一度選んでください。");
            return resultPaths;
        }
        if (place.InArchive)
        {
            var heading = new StackPanel { Spacing = 2 };
            heading.Children.Add(InspectorNote("圧縮ファイルの中身（展開していません）"));
            if (place.Source is { } source)
            {
                var product = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == source.Product);
                var edition = source.EditionLabel;
                var caption = string.Join("　", new[] { product?.Title, edition }.Where(s => !string.IsNullOrWhiteSpace(s)));
                if (caption.Length > 0) heading.Children.Add(InspectorNote(InspectionDisplay.Label(caption)));
            }
            if (place.Inner is { Length: > 0 } inner)
                heading.Children.Add(InspectorNote("圧縮ファイル内　" + InspectionDisplay.Label(inner)));
            if (!originCurrent)
                heading.Children.Add(InspectorNote("元のプロジェクトから書庫を開き直すと Unity に渡せます。"));
            else if (place.Origin is { } origin)
            {
                heading.Children.Add(InspectorNote("渡す先　" + InspectionDisplay.Label(origin.Project.Name)));
                if (origin.Hit is { Packages.Length: > 0 })
                {
                    heading.Children.Add(InspectorNote(importEntries.Count == 0
                        ? "一致したパッケージを確認できません。プロジェクトを調べ直してください。"
                        : "検索に一致したパッケージだけを Unity に渡せます。"));
                    if (place.Inner == "")
                    {
                        foreach (var entry in importEntries.Order(StringComparer.Ordinal).Take(2))
                        {
                            var label = InspectionDisplay.Label(entry);
                            if (place.ContainingFolder(entry) == place)
                            {
                                var note = InspectorNote(label);
                                ToolTipService.SetToolTip(note, label);
                                projectLinks.Children.Add(note);
                            }
                            else projectLinks.Children.Add(NestedImport(entry));
                        }
                        if (importEntries.Count > 2)
                            projectLinks.Children.Add(InspectorNote($"ほか {importEntries.Count - 2:N0} 件"));
                        heading.Children.Add(projectLinks);
                    }
                }
            }
            var actions = new CommandStrip { Spacing = 4, HorizontalAlignment = HorizontalAlignment.Right };
            bool inRoots = WithinInspectionRoots(place.DiskPath, listing);
            if (inRoots) actions.Children.Add(InspectionButton(place.DiskPath));
            if (importEntries.Count > 0)
            {
                var archive = place.Source;
                if (archive?.RemoteRoot != null || place.LibrarySource?.Remote == true)
                    heading.Children.Add(InspectorNote("リモート・読み取りのみ"));
                // Keep the toolbar width constant as the number of hits changes.
                heading.Children.Add(archiveCount);
                archiveAction = BrowseUnityButton(archive?.Product, place.DiskPath, archive, origin: place.Origin,
                    librarySource: place.LibrarySource, results: CurrentResults);
                actions.Children.Add(archiveAction);
            }
            else if (listing.Flag("truncated"))
                heading.Children.Add(InspectorNote("一覧が不完全なため、ここから Unity に渡せません。"));
            else if (place.Source == null && inRoots)
                heading.Children.Add(InspectorNote("Unity に渡せるファイルを確認できません。閲覧のみ可能です。"));
            actions.Children.Add(FileLink("圧縮ファイルの保存先を開く", () => reveal(place.DiskPath)));
            folder.Children.Add(FolderActionBand(heading, actions, header: true));
        }
        else
        {
            string location = listing.Flag("insideLibrary") ? "ライブラリの中" :
                WithinInspectionRoots(place.DiskPath, listing) ? "リモート" : "ライブラリの外";
            folder.Children.Add(InspectorNote(location + "・読み取りのみ"));
            if (listing.TryGetProperty("label", out var label) && label.Text("title") is { Length: > 0 } title)
            {
                string text = (label.Flag("adult") ? "R-18　" : "") + $"（{InspectionDisplay.Label(title)}）";
                if (KnownProduct(label) is { } id)
                {
                    var link = FileLink(text, () => OpenProduct(id));
                    link.Content = InspectorNote(text);
                    AutomationProperties.SetName(link, text + "の商品画面を開く");
                    folder.Children.Add(link);
                }
                else folder.Children.Add(InspectorNote(text));
            }
        }
        if (listing.Flag("truncated")) folder.Children.Add(InspectorNote("項目が多いため、先頭の一部だけを表示しています。"));
        bool inspectable = !place.InArchive && (listing.Flag("insideLibrary") || WithinInspectionRoots(place.DiskPath, listing));
        var targets = Array.Empty<string>();
        var bulk = FileLink("", () =>
        {
            var visible = targets;
            LiveWork("一括検査", () => InspectVisibleFiles(visible), compact:true);
        });
        folder.Children.Add(bulk);
        var rows = new StackPanel { Spacing = 5 };
        AutomationProperties.SetName(rows, place.InArchive ? "圧縮ファイルの中身" : "フォルダの中身");
        folder.Children.Add(rows);
        // Only individually named project links are candidates. Never include
        // the toolbar button, which can open an entire archive or result set.
        var projectButtons = rowButtons.ToArray();
        // FilesTab clears its filter when the current breadcrumb is opened
        // again. Reuse this exact listing, including the project's ZIP scope.
        void ClearFilters()
        {
            if (!query.IsLoaded || history.Visit != visit || input.Composing || query.Text != input.Text) return;
            input.Restore("");
            query.Text = "";
            visit.SetFilter("");
            visit.SetUnityOnly(false);
            if (unityOnly != null) unityOnly.IsChecked = false;
            Filter();
            query.Focus(FocusState.Keyboard);
        }
        if (currentCrumb != null) currentCrumb.Click += (_, _) =>
        {
            if (visit.UnityOnly || query.Text.Length > 0) ClearFilters();
            else go(place, null);
        };
        void Filter()
        {
            var search = new LibrarySearch(input.Text);
            var matches = search.Terms.Length == 0 ? entries : entries.Where(row =>
                search.Matches(row.Name + "\n" + row.Label.Text("title"))).ToArray();
            if (visit.UnityOnly) matches = matches.Where(UnityRow).ToArray();
            targets = inspectable ? matches.Where(row => row.Kind is "file" or "archive" && CanInspectFile(row.Name))
                .Select(row => Path.Combine(place.DiskPath, row.Name)).ToArray() : [];
            bulk.Content = $"表示中の {targets.Length:N0} ファイルを静的検査";
            bulk.Visibility = If(targets.Length > 1);
            moreNested = moreChildren = null;
            rowButtons.Clear();
            rows.Children.Clear();
            var nested = place.NestedImports(importEntries, search, visit.UnityOnly);
            bool filtered = visit.UnityOnly || search.Terms.Length > 0;
            if (currentCrumb != null)
            {
                string help = visit.UnityOnly || input.Text.Length > 0 ? "この場所の絞り込みを解除" : "現在の場所";
                AutomationProperties.SetHelpText(currentCrumb, help);
                ToolTipService.SetToolTip(currentCrumb, help);
            }
            if (archiveAction != null)
            {
                resultPaths = filtered ? place.FilteredImports(importEntries, matches, nested) : null;
                string scope = resultPaths == null ? $"書庫内 {importEntries.Count:N0} 件" : $"検索結果 {resultPaths.Length:N0} 件";
                archiveCount.Text = "Unity 対応　" + scope;
                archiveAction.IsEnabled = resultPaths is not [];
                string hint = (resultPaths?.Length ?? importEntries.Count) > 1 ? "から選んでUnityで開く" : "をUnityで開く";
                AutomationProperties.SetName(archiveAction, InspectionDisplay.Label(Path.GetFileName(place.DiskPath)) + "　" + scope + hint);
                ToolTipService.SetToolTip(archiveAction, resultPaths is [] ? "Unity に渡せる検索結果がありません。" : scope + hint);
            }
            projectLinks.Visibility = If(!filtered);
            if (!filtered) rowButtons.AddRange(projectButtons);
            nestedEnd = rowButtons.Count;
            // A library root often consists entirely of folders. Keep the
            // existing Unity shortcut order whenever a match exists, even
            // if the first one is beyond the current batch of child rows.
            Action<Button>? registerFolder = nestedEnd == 0 && nested.Length == 0 && !matches.Any(UnityRow)
                ? rowButtons.Add : null;
            if (nested.Length > 0)
            {
                rows.Children.Add(InspectorNote($"下の階層の Unity 対応ファイル　{nested.Length:N0} 件"));
                moreNested = AppendBatch(rows, nested, NestedImport, visit.NestedCount, count => visit.NestedCount = count);
                if (matches.Length > 0) rows.Children.Add(InspectorNote("この階層"));
            }
            if (matches.Length == 0 && nested.Length == 0)
            {
                rows.Children.Add(InspectorNote(filtered ? "条件に合う項目はありません。" :
                    place.InArchive ? "中身がありません。" : "このフォルダは空です。"));
                if (filtered)
                {
                    var reset = FileLink("条件をクリア", ClearFilters);
                    rows.Children.Add(reset);
                    rowButtons.Add(reset);
                }
            }
            else if (matches.Length > 0) moreChildren = AppendBatch(rows, matches, entry => FolderEntry(place, entry, go, reveal,
                listing.Flag("insideLibrary"), importEntries, inspectable, KnownProduct(entry.Label), registerFolder, rowButtons.Add),
                visit.ChildCount, count => visit.ChildCount = count);
        }
        input.Changed += value =>
        {
            if (history.Visit != visit || !query.IsLoaded) return;
            visit.SetFilter(value);
            Filter();
        };
        if (unityOnly != null) unityOnly.Click += (_, _) =>
        {
            if (!query.IsLoaded || history.Visit != visit || input.Composing)
            {
                unityOnly.IsChecked = visit.UnityOnly;
                return;
            }
            visit.SetUnityOnly(unityOnly.IsChecked == true);
            Filter();
        };
        query.KeyDown += (_, e) =>
        {
            if (e.Handled || e.Key != VirtualKey.Escape || input.Composing || query.Text != input.Text ||
                MultiKey() || Down(VirtualKey.Shift) || Down(VirtualKey.Menu)) return;
            if (query.Text.Length > 0) query.Text = "";
            else if (visit.UnityOnly) ClearFilters();
            else FocusTab(Panel.Files);
            e.Handled = true;
        };
        Filter();
    }

    private static FrameworkElement FolderActionBand(FrameworkElement main, CommandStrip actions, bool header = false)
    {
        if (actions.Children.Count == 0) return main;
        foreach (Button button in actions.Children)
        {
            button.FontSize = 12;
            button.MinHeight = 26;
            button.MinWidth = 0;
            button.Padding = new(6, 3, 6, 3);
        }
        // Keep the file name readable. On narrow panels the whole strip moves
        // below it and the buttons can wrap again as inspection results arrive.
        return LibraryPages.Band(main, actions, header ? 710 : 160 + 90 * actions.Children.Count);
    }

    private static FrameworkElement FileRowMenu(FrameworkElement line, MenuFlyout menu)
    {
        // Include the gap between the name and the buttons in the right-click target.
        if (line is Grid grid && grid.Background == null)
            grid.Background = new Microsoft.UI.Xaml.Media.SolidColorBrush(Microsoft.UI.Colors.Transparent);
        line.ContextFlyout = menu;
        line.KeyDown += (_, e) =>
        {
            if (e.Handled || !ProductMenuKey(e) || e.OriginalSource is not DependencyObject source ||
                ChildOwnsContext(source, line)) return;
            e.Handled = true;
            menu.ShowAt(source as FrameworkElement ?? line);
        };
        return line;
    }

    private void ArchiveCopyCommands(MenuFlyout menu, string entry)
    {
        if (menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
        var name = entry[(entry.LastIndexOf('/') + 1)..];
        ActionItem(menu, "名前をコピー", () => CopyLibraryText("名前", name));
        ActionItem(menu, "書庫内パスをコピー", () => CopyLibraryText("書庫内パス", entry));
    }

    private async Task<JsonElement> ResolvePanelFile(string id, string path, FilePanelSource? expected)
    {
        var owner = Host;
        string? remote = expected?.RemoteRoot;
        var choices = remote == null ? await Request("files", id) : await owner.Send(new JsonObject
            { ["op"] = "remoteFiles", ["id"] = id, ["remote"] = remote });
        // Only a linked local directory row has no previously bound source.
        expected ??= FilePanelSource.SharedFromFolder(id, path, choices);
        return FilePanelSource.Resolve(id, path, choices, expected);
    }

    private Button BrowseUnityButton(string? id, string path, FilePanelSource? expected, string? entryName = null,
        MenuFlyout? menu = null, ProjectImport? origin = null, LibraryFileSource? librarySource = null,
        Func<string[]?>? results = null)
    {
        var destination = panelProduct?.Target;
        var button = FileLink("Unityで開く");
        var owner = Host;
        var revision = panelRevision;
        bool Current() => client.Host == owner && revision == panelRevision && details && panel == Panel.Files &&
            button.IsLoaded && button.IsEnabled;
        // The open folder is the source picker. Keep its query, batches and
        // scroll position, even when the command came from a row menu.
        void ReturnToRow(ImportNavigation result)
        {
            if (result != ImportNavigation.Back) return;
            DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
            {
                if (!busy && Current() && button.Focus(FocusState.Keyboard))
                    button.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
            });
        }
        void Open() => LiveWork("Unityで開く", async () =>
        {
            if (!Current()) return;
            var matches = results?.Invoke();
            if (matches is []) return;
            // Use the same explicit single-entry path as the row button.
            var selected = matches is [var only] ? only : entryName;
            var subset = matches is { Length: > 1 } ? matches : null;
            if (librarySource != null && expected == null && id == null && origin == null)
            {
                ReturnToRow(await UnityImport(null, path, librarySource.Stamp, selected,
                    allowDirect: !librarySource.Remote && matches == null && entryName == null,
                    sourceLabel: (librarySource.Remote ? "リモート　" : "") + InspectionDisplay.Label(Path.GetFileName(path)),
                    canChooseSource: true, librarySource: librarySource, archiveMatches: subset));
                return;
            }
            if (string.IsNullOrEmpty(id) || librarySource != null)
                throw new InvalidOperationException("ファイルタブで保存先を確認して選び直してください。");
            string? remote = expected?.RemoteRoot;
            if (expected == null && (entryName != null || origin != null || results != null))
                throw new InvalidOperationException("書庫の保存先を確認できません。フォルダから開き直してください。");
            var match = await ResolvePanelFile(id, path, expected);
            if (!Current()) return;
            if (origin != null && (destination == null || !ReferenceEquals(destination, panelProduct?.Target) ||
                route.Kind != Screen.Project || route.Key != origin.Project.Id))
                throw new InvalidOperationException("渡す先が変わりました。元のプロジェクトから書庫を開き直してください。");
            var title = workspace.State.Items.Concat(workspace.State.Worlds).FirstOrDefault(a => a.Id == id)?.Title
                ?? match.Text("file");
            ReturnToRow(await UnityImport(id, path, match.Text(remote == null ? "stamp" : "remoteStamp"), selected,
                sourceLabel: (remote == null ? "" : "リモート　") + SourceName(match),
                remoteSource: remote == null ? null : ProjectTransfer.RemoteSelection(match, remote),
                canChooseSource: true, origin: origin, edition: FileEdition.From(title, match), archiveMatches: subset));
        }, compact: true);
        if (menu != null) ActionItem(menu, "Unityで開く", Open);
        button.Click += (_, _) => Open();
        button.Style = (Style)Resources["FileShortcutStyle"];
        AutomationProperties.SetName(button, InspectionDisplay.Label(entryName ?? Path.GetFileName(path)) + "をUnityで開く");
        ToolTipService.SetToolTip(button, UnityFileHint(entryName ?? path));
        return button;
    }

    // Same cube outline as FilesTab's package glyph. A folder or link ending
    // in .unitypackage keeps its own icon and never becomes an import action.
    private static FrameworkElement FileEntryIcon(string kind, bool package)
    {
        if (package)
            return new Microsoft.UI.Xaml.Shapes.Polyline
            {
                Width = 15, Height = 15, VerticalAlignment = VerticalAlignment.Top, Margin = new(0, 2, 0, 0),
                Stroke = SettingsBrush("MutedBrush"), StrokeThickness = 1.4,
                StrokeLineJoin = Microsoft.UI.Xaml.Media.PenLineJoin.Round,
                Points = new Microsoft.UI.Xaml.Media.PointCollection
                {
                    new(2, 4.5), new(7.5, 1.5), new(13, 4.5), new(13, 10.5), new(7.5, 13.5),
                    new(2, 10.5), new(2, 4.5), new(7.5, 7.5), new(7.5, 13.5), new(7.5, 7.5), new(13, 4.5)
                }
            };
        var glyph = kind switch { "dir" => "\uE8B7", "link" => "\uE71B", "archive" => "\uF012", _ => "\uE7C3" };
        return new FontIcon { Glyph = glyph, FontSize = 15, VerticalAlignment = VerticalAlignment.Top, Margin = new(0, 2, 0, 0) };
    }

    // Match FilesTab's name line. Let the note shrink first, leaving room
    // for the filename and keeping the age badge out of the ellipsis.
    private static FrameworkElement FileEntryHeading(TextBlock filename, string note, bool adult)
    {
        if (note.Length == 0 && !adult) return filename;
        filename.VerticalAlignment = VerticalAlignment.Top;
        FrameworkElement heading = filename;
        if (note.Length > 0)
        {
            var product = InspectorNote(note);
            product.TextWrapping = TextWrapping.NoWrap;
            product.TextTrimming = TextTrimming.CharacterEllipsis;
            ToolTipService.SetToolTip(product, note);
            var names = LibraryPages.Line(filename, product, stretchLeft: false);
            names.ColumnSpacing = 0;
            names.SizeChanged += (_, args) =>
            {
                double width = args.NewSize.Width;
                filename.MaxWidth = width - Math.Min(width * 0.4, 4 * product.FontSize);
            };
            heading = names;
        }
        if (!adult) return heading;
        var badge = CardBadge("R-18");
        badge.VerticalAlignment = VerticalAlignment.Top;
        if (badge.Child is TextBlock label &&
            Application.Current.Resources.TryGetValue("SystemFillColorCriticalBrush", out var color) &&
            color is Brush brush) label.Foreground = brush;
        var line = LibraryPages.Line(heading, badge);
        line.ColumnSpacing = 4;
        return line;
    }

    private static Grid FileEntryLabel(string name, string kind, long? size, string note = "", bool adult = false,
        string? parent = null)
    {
        bool package = kind == "file" && name.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase);
        var info = kind switch
        {
            "dir" => "フォルダ", "link" => "リンク（たどりません）", "archive" => Path.GetExtension(name)[1..],
            _ when package => "Unity パッケージ",
            _ => "ファイル"
        };
        if (size is long bytes) info += "・" + FormatSize(bytes);
        var displayName = InspectionDisplay.Label(name);
        // Let a narrow column wrap before the suffix, not in the middle
        // of "unitypackage". Keep the break out of speech and file actions.
        int suffix = package ? displayName.LastIndexOf('.') : -1;
        var filename = Label(suffix > 0 ? displayName.Insert(suffix, "\u200B") : displayName, 13);
        AutomationProperties.SetName(filename, displayName);
        filename.TextWrapping = TextWrapping.Wrap;
        var details = new StackPanel { Spacing = 2 };
        details.Children.Add(FileEntryHeading(filename, note, adult));
        var meta = InspectorNote(info);
        meta.FontSize = 12;
        details.Children.Add(meta);
        if (!string.IsNullOrEmpty(parent))
        {
            var location = InspectorNote("›　" + InspectionDisplay.Label(parent));
            location.FontSize = 12;
            details.Children.Add(location);
        }
        return LibraryPages.Line(FileEntryIcon(kind, package), details, stretchLeft: false);
    }

    private FrameworkElement FolderEntry(FilePlace place, FileChild entry, Action<FilePlace, string?> go, Action<string> reveal,
        bool insideLibrary, HashSet<string> importEntries, bool inspectable, string? knownProduct,
        Action<Button>? registerFolder, Action<Button> registerUnity)
    {
        string name = InspectionDisplay.Label(entry.Name);
        string title = InspectionDisplay.Label(entry.Label.Text("title"));
        string note = title.Length == 0 || title == name ? "" : $"（{title}）";
        var main = FileEntryLabel(entry.Name, entry.Kind, entry.Size, note, entry.Label.Flag("adult"));
        FrameworkElement content = main;
        var commands = new CommandStrip { Spacing = 4, HorizontalAlignment = HorizontalAlignment.Right };
        var menu = new MenuFlyout();
        string product = entry.UnityProduct;
        bool linked = entry.LinkedForUnity(insideLibrary);
        if (entry.Opens is { } target)
        {
            void Open() => go(entry.RemoteSource == null ? target : target with { Source = entry.RemoteSource },
                insideLibrary && linked && target.InArchive ? product : null);
            var open = InspectorRow(main, name + note);
            open.Click += (_, _) => Open();
            registerFolder?.Invoke(open);
            content = open;
            ActionItem(menu, place.InArchive ? "フォルダを開く" : entry.Kind == "archive" ? "中身を見る" : "開く", Open);
        }
        else
        {
            main.Margin = new(6, 5, 6, 5);
            ToolTipService.SetToolTip(main, name + note);
        }
        if (!place.InArchive)
        {
            var path = Path.Combine(place.DiskPath, entry.Name);
            if (entry.Kind != "link")
            {
                // FilesTab puts Unity first in the menu but after product and inspection on the row.
                var unity = linked || entry.LibrarySource != null
                    ? BrowseUnityButton(linked ? product : null, path, entry.RemoteSource,
                        menu: menu, librarySource: entry.LibrarySource)
                    : null;
                bool canInspect = inspectable && entry.Kind is "file" or "archive" && CanInspectFile(entry.Name);
                if (canInspect)
                    ActionItem(menu, "静的検査の詳細を見る", () => LiveWork("静的検査", () => InspectSavedFile(path), compact: true));
                if (knownProduct is { } id)
                {
                    void ShowProduct() => OpenProduct(id);
                    var show = FileLink("商品を開く", ShowProduct);
                    AutomationProperties.SetName(show, (title.Length > 0 ? title : name) + "の商品を開く");
                    commands.Children.Add(show);
                    ActionItem(menu, "商品を開く", ShowProduct);
                }
                if (canInspect) commands.Children.Add(InspectionButton(path));
                if (unity != null)
                {
                    commands.Children.Add(unity);
                    registerUnity(unity);
                }
                var showFolder = FileLink("保存先を開く", () => reveal(path));
                showFolder.HorizontalAlignment = HorizontalAlignment.Right;
                AutomationProperties.SetName(showFolder, name + "の保存先を開く");
                commands.Children.Add(showFolder);
                ActionItem(menu, "保存先フォルダを開く", () => reveal(path));
            }
            if (menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "ファイル名をコピー", () => CopyLibraryText("ファイル名", entry.Name));
            ActionItem(menu, "フルパスをコピー", () => CopyLibraryText("フルパス", path));
        }
        else
        {
            var inner = place.Inner == "" ? entry.Name : place.Inner + "/" + entry.Name;
            if (entry.Kind == "file" && importEntries.Contains(inner))
            {
                var unity = BrowseUnityButton(place.Source?.Product, place.DiskPath, place.Source, inner, menu,
                    place.Origin, place.LibrarySource);
                commands.Children.Add(unity);
                registerUnity(unity);
            }
            ArchiveCopyCommands(menu, inner);
        }
        var line = FolderActionBand(content, commands);
        return FileRowMenu(line, menu);
    }
}
