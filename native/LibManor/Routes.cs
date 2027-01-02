using System.Text.Json;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

public sealed partial class MainPage
{
    private enum Screen { Assets, Worlds, Set, Avatars, Avatar, Sets, Projects, Project, Search, Settings, Downloads, Purchases, Log, Import, History }
    private sealed record Route(Screen Kind, string Key = "");
    private LibraryPages.ViewState libraryView = new();
    private readonly Dictionary<(Route, string), Entry> browseStates = new();
    private Route route = new(Screen.Assets);
    private bool IsExplorer => route.Kind is Screen.Assets or Screen.Worlds;
    private bool ProductLink => IsExplorer && route.Key.Length > 0;
    private FilePanelTarget? panelFile;
    private sealed record Entry(Route Route, string Genre, string Avatar, string Query, AssetScope Scope,
        AssetSort Sort, string[] Selected, string? SelectionAnchor, ExplorerPosition? Position,
        double Offset, bool Details, Panel Tab, FilePanelTarget? File, bool ManageWorlds,
        PanelChoice? Product, ProjectStep? Project, OrderFilter? Orders,
        ActivityView? Downloads)
    {
        public DownloadReturn? Chooser { get; init; }
        public DownloadIdentity? JournalRow { get; init; }
        public FileReviewReturn? FileReview { get; init; }
        public PanelFilesReturn? PanelResume { get; init; }
        public ClassificationView? Classification { get; init; }
        public ManagedStep? Managed { get; init; }
        public string? SetFolder { get; init; }
        public Dictionary<string, LibrarySearch.SetFiles>? CheckedFiles { get; init; }
    }
    private readonly Stack<Entry> history = new(), future = new();
    private long productNavigation;

    // Never retain the import form, JSON, files, permissions or responses in history.
    private sealed record ManagedStep(string Query, int Filter, int Limit, string? Product);

    private ManagedStep? CaptureManagedStep() =>
        route.Kind == Screen.Import && importView is { Manage: true, First: false } view &&
        ReferenceEquals(view.Owner, route) && view.Expanded.Contains("import-exclusions")
            ? new(view.Query, view.Filter, view.ManagedLimit, view.ManagedProduct) : null;

    // Only store filters and selection. A scan callback, a permission or a
    // previous scan result must never be resurrected by Back or Forward.
    private sealed record ProjectStep(ProjectPages.Section Tab, SavedView? Avatar, ContentsStep? Contents,
        bool TrialHistory, TrialHistoryView.Position? Album);
    private sealed record ContentsStep(string Query, string Filter, Dictionary<string, int> Limits, HashSet<string> Expanded,
        bool SuggestionsOpen, string SuggestionQuery, int SuggestionLimit);

    private ProjectStep? CaptureProjectStep()
    {
        if (route.Kind != Screen.Project) return null;
        var tab = ProjectPages.CurrentTab(client, route.Key);
        SavedView? saved = null;
        ContentsStep? contents = null;
        if (tab == ProjectPages.Section.Avatars && savedViews.TryGetValue(client, out var avatars)
            && avatars.TryGetValue(route.Key, out var avatar)) saved = avatar with { };
        if (tab == ProjectPages.Section.Contents && contentsOptions.TryGetValue(client, out var options)
            && options.TryGetValue(route.Key, out var view))
            contents = new(view.Query, view.Filter, new(view.Limits), new(view.Expanded),
                view.SuggestionsOpen, view.SuggestionQuery, view.SuggestionLimit);
        bool trial = tab == ProjectPages.Section.History && trialHistoryProject == route.Key;
        return new(tab, saved, contents, trial, trial ? activeHistory?.CapturePosition(route.Key) : null);
    }

    private void RestoreProjectStep(string id, ProjectStep step)
    {
        ProjectPages.RestoreTab(client, id, step.Tab);
        if (step.Tab == ProjectPages.Section.History)
        {
            trialHistoryProject = step.TrialHistory ? id : null;
            pendingHistoryPosition = step.Album;
        }
        if (step.Avatar is { } avatar) savedViews.GetOrCreateValue(client)[id] = avatar;
        if (step.Contents is not { } saved) return;
        var options = contentsOptions.GetOrCreateValue(client);
        if (!options.TryGetValue(id, out var view)) options[id] = view = new();
        (view.Query, view.Filter) = (saved.Query, saved.Filter);
        view.Limits.Clear();
        foreach (var pair in saved.Limits) view.Limits.Add(pair.Key, pair.Value);
        view.Expanded.Clear();
        view.Expanded.UnionWith(saved.Expanded);
        (view.SuggestionsOpen, view.SuggestionQuery, view.SuggestionLimit) =
            (saved.SuggestionsOpen, saved.SuggestionQuery, saved.SuggestionLimit);
    }

    // Tab changes and saved-avatar selection replace the body in place.
    private void RememberProjectStep()
    {
        if (!ready || route.Kind != Screen.Project) return;
        history.Push(Capture());
        future.Clear();
        Previous.IsEnabled = true;
        Next.IsEnabled = false;
        pendingPageOffset = null;
        CurrentScroll()?.ChangeView(null, 0, null, true);
    }

    private double? pendingPageOffset;

    private void RestoreLoadedPageOffset(FrameworkElement page)
    {
        if (!page.IsLoaded || pendingPageOffset is not double offset) return;
        pendingPageOffset = null;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!page.IsLoaded) return;
            page.UpdateLayout();
            CurrentScroll()?.ChangeView(null, offset, null, true);
        });
    }

    private static ScrollViewer? Scroller(DependencyObject obj)
    {
        if (obj is ScrollViewer viewer) return viewer;
        for (int i = 0; i < VisualTreeHelper.GetChildrenCount(obj); i++)
            if (Scroller(VisualTreeHelper.GetChild(obj, i)) is { } child) return child;
        return null;
    }
    private ScrollViewer? CurrentScroll() => Scroller(IsExplorer ? ActiveList : PageHost);
    private Entry Capture() => new(route, workspace.Genre, workspace.Avatar, workspace.Query, workspace.Scope, workspace.Sort, IsExplorer || route.Kind == Screen.Set ? workspace.SelectedIds : [],
        workspace.SelectionAnchor, CapturePosition(), IsExplorer ? 0 : CurrentScroll()?.VerticalOffset ?? 0,
        details, panel, panelFile, manageWorlds, panelProduct, CaptureProjectStep(),
        route.Kind == Screen.Purchases ? orders with { } : null,
        route.Kind == Screen.Downloads ? libraryView.Downloads.Snapshot() : null)
        { SetFolder = SelectedSetFolder, CheckedFiles = route.Kind == Screen.Set ? checkedSetFiles : null,
            Classification = classificationView?.Snapshot(), Managed = CaptureManagedStep(),
            PanelResume = CapturePanelFiles() };

    private void SetSource(Route next)
    {
        if (next.Kind != Screen.Settings)
        {
            folderDrafts = null;
            heroGuideOpen = false;
        }
        pendingRecordTarget = null;
        pendingHistoryPosition = null;
        RestorePanelFiles(null);
        route = next;
        classificationView = null;
        selectedSetSection = null;
        checkedSetFiles = new();
        panelFile = null;
        panelProduct = null;
        switch (route.Kind)
        {
            case Screen.Assets or Screen.Worlds when ProductLink:
                workspace.OpenProductLink(route.Key, route.Kind == Screen.Worlds);
                break;
            case Screen.Assets: workspace.OpenLibrary(); break;
            case Screen.Worlds: workspace.OpenWorlds(); break;
            case Screen.Set: workspace.OpenSet(route.Key); break;
            case Screen.Purchases: orders.Summary = route.Key == "summary"; break;
        }
        SyncGlobalSearch();
    }

    // React keeps assets.<genre> and scope.asset:<genre> independently.
    // Sort and grid mode are shared across the entire asset list.
    private void OpenAssetGenre(string name)
    {
        var target = new Route(Screen.Assets);
        if (route == target && workspace.Genre == name) return;
        browseStates.TryGetValue((target, name), out var saved);
        Navigate(target, () =>
        {
            workspace.ApplyFilters(name, saved?.Avatar ?? "", saved?.Query ?? "", saved?.Scope ?? AssetScope.All);
            workspace.RestoreSelection(saved?.Selected ?? [], saved?.SelectionAnchor);
        }, saved?.Position);
    }

    private void SwitchGenre(string name)
    {
        if (route.Kind == Screen.Assets) { OpenAssetGenre(name); return; }
        if (ProductLink)
        {
            var target = new Route(Screen.Worlds);
            browseStates.TryGetValue((target, name), out var normal);
            if (normal?.ManageWorlds != regularWorldManagement) normal = null;
            Navigate(target, () =>
            {
                if (workspace.Genre == name) return;
                workspace.ApplyFilters(name, normal?.Avatar ?? "", normal?.Query ?? "", normal?.Scope ?? AssetScope.All);
                workspace.RestoreSelection(normal?.Selected ?? [], normal?.SelectionAnchor);
            }, normal?.Position);
            return;
        }
        if (workspace.Genre == name) return;
        browseStates.TryGetValue((route, name), out var saved);
        if (WorldCards || saved?.Avatar != workspace.Avatar) saved = null;
        Navigate(route, () =>
        {
            workspace.Genre = name;
            workspace.Query = saved?.Query ?? "";
            workspace.RestoreSelection(saved?.Selected ?? [], saved?.SelectionAnchor);
        }, saved?.Scope == workspace.Scope ? saved.Position : null);
    }

    private void Navigate(Route next, Action? configure = null, ExplorerPosition? position = null,
        DownloadReturn? chooser = null, DownloadIdentity? journalRow = null, FileReviewReturn? fileReview = null)
    {
        if (!ready || next == route && configure == null && fileReview == null) return;
        productNavigation++;
        LeaveSearch();
        var previous = Capture();
        if (IsExplorer) browseStates[(route, previous.Genre)] = previous;
        // Only the Back entry owns this one-shot return, never the genre cache.
        if (journalRow != null) previous = previous with { JournalRow = journalRow };
        if (fileReview != null) previous = previous with { FileReview = fileReview };
        if (chooser != null) previous = previous with { Chooser = chooser };
        history.Push(previous);
        maximized = false;
        if (next != route) filtersOpen = false;
        future.Clear();
        if (next != route) SetSource(next);
        else if (fileReview != null && next.Kind == Screen.Import) importView?.Go(next.Key);
        pendingRecordTarget = next.Kind is Screen.Purchases or Screen.Log ? next.Key : null;
        configure?.Invoke();
        if (IsExplorer && configure == null)
            position = browseStates.GetValueOrDefault((route, workspace.Genre))?.Position;
        Refresh(position);
        if (IsExplorer)
        {
            if (previous.Route != route) EnterPage();
            else if (previous.Genre != workspace.Genre || previous.Scope != workspace.Scope || previous.Avatar != workspace.Avatar) FadeList();
        }
        else if (previous.Route != route) EnterPage();
    }

    private void Restore(Stack<Entry> from, Stack<Entry> to)
    {
        while (from.TryPeek(out var pending) &&
            (pending.Route.Kind == Screen.Set && !workspace.State.Sets.Any(s => s.Id == pending.Route.Key)
             || pending.Route.Kind == Screen.Avatar && !workspace.State.Avatars.Any(a => a.Id == pending.Route.Key)))
            from.Pop();
        if (!from.TryPop(out var entry))
        {
            Previous.IsEnabled = history.Count > 0;
            Next.IsEnabled = future.Count > 0;
            return;
        }
        productNavigation++;
        maximized = false;
        filtersOpen = false;
        LeaveSearch();
        var previous = Capture();
        to.Push(previous);
        if (IsExplorer) browseStates[(route, previous.Genre)] = previous;
        SetSource(entry.Route);
        RestoreSetSection(entry.SetFolder);
        checkedSetFiles = entry.CheckedFiles ?? new();
        if (entry.Orders is { } filter) orders = filter;
        classificationView = entry.Classification;
        if (entry.Managed is { } managed && client.Host != null)
        {
            importView = new ImportView(route, false)
            {
                Query = managed.Query, Filter = managed.Filter, ManagedLimit = managed.Limit,
                ManagedProduct = managed.Product
            };
            importView.Go("import-exclusions");
        }
        if (entry.Downloads is { } inventory) libraryView.Downloads = inventory.Snapshot();
        if (entry.Project is { } step) RestoreProjectStep(entry.Route.Key, step);
        if (route.Kind == Screen.Worlds) manageWorlds = entry.ManageWorlds;
        if (route.Kind == Screen.Search && searchPositions.TryGetValue(route, out var search))
            search.Offset = entry.Offset;
        if (IsExplorer || route.Kind == Screen.Set)
        {
            // The asset sort is shared across genres, including Back/Forward.
            // Restoring each field separately would re-filter the same long
            // list several times and temporarily combine unrelated filters.
            if (route.Kind != Screen.Assets) workspace.Sort = entry.Sort;
            workspace.ApplyFilters(entry.Genre, entry.Avatar, entry.Query, entry.Scope);
            workspace.RestoreSelection(entry.Selected, entry.SelectionAnchor);
        }
        details = entry.Details;
        panelFile = entry.File;
        panelProduct = entry.Product;
        if (tabs.Contains(entry.Tab)) panel = entry.Tab;
        if (previous.Details != details || previous.Tab != panel) SchedulePreferences();
        bool deferred = client.Host != null && (entry.Orders != null || route.Kind == Screen.History ||
            entry.Project?.Tab is ProjectPages.Section.Contents or ProjectPages.Section.Avatars or ProjectPages.Section.History);
        RestorePanelFiles(entry.PanelResume);
        Refresh(entry.Position, deferred && entry.Offset > 0 ? entry.Offset : null,
            restoredSetRow: entry.Product?.SetLocation != null ? entry.Product : null);
        if (previous.Route != route) EnterPage();
        else if (IsExplorer) FadeList();
        if (from == history && IsExplorer && !WorldCards && entry.Chooser is { } chooser)
            ResumeDownloads(chooser);
        else if (from == history && entry.JournalRow is { } targetDownload)
            QueueDownloadReturn(() => ShowDownloads(targetDownload));
        else if (from == history && entry.FileReview is { } review)
            QueueDownloadReturn(() => ResumeFileReview(review));
        if (IsExplorer || deferred || entry.Downloads != null || entry.Classification != null) return;
        var target = PageHost.Children.FirstOrDefault();
        DispatcherQueue.TryEnqueue(() =>
        {
            if (route == entry.Route && target == PageHost.Children.FirstOrDefault())
                CurrentScroll()?.ChangeView(null, entry.Offset, null, true);
        });
    }
    private void GoBack(object sender, RoutedEventArgs e) => Restore(history, future);
    private void GoForward(object sender, RoutedEventArgs e) => Restore(future, history);
    private void Back() => Restore(history, future);
    private void OpenSet(string id) => Navigate(new(Screen.Set, id));
    private void OpenSetMatch(LibrarySearch.Set match)
    {
        if (match.MemberId is not { } id) { OpenSet(match.Value.Id); return; }
        Navigate(new(Screen.Set, match.Value.Id), () =>
        {
            workspace.ResetFilters();
            workspace.Select(id);
            libraryView.SetProduct = id;
            libraryView.SetProductFolder = null;
        });
    }
    private void OpenAvatar(Avatar a) => Navigate(new(Screen.Avatar, a.Id));
    private void OpenProject(string id) => Navigate(new(Screen.Project, id));

    // Project tab changes add entries without changing the project route.
    // The page's return button should still lead to the list we came from.
    private bool FromHistoryOverview => route.Kind == Screen.Project && IsTrial && client.Host != null &&
        workspace.State.TrialHistoryEnabled &&
        history.FirstOrDefault(entry => entry.Route != route)?.Route.Kind == Screen.History;

    private void ReturnToHistoryOverview()
    {
        if (!FromHistoryOverview) { Navigate(new(Screen.Projects)); return; }
        // Restore the list position and keep intervening tabs for Forward.
        var steps = new List<Entry>();
        while (history.TryPeek(out var entry) && entry.Route == route) steps.Add(history.Pop());
        Back();
        foreach (var step in steps) future.Push(step);
    }
    private void Home(object sender, RoutedEventArgs e)
    {
        if (workspace.CurrentSet != null) Navigate(new(Screen.Sets));
        else if (ProductLink) Navigate(new(route.Kind));
        else Navigate(route, workspace.ResetFilters);
    }
    private void ClearAvatar(object sender, RoutedEventArgs e) => Navigate(route, () => workspace.Avatar = "");
    // Like productNavigation.ts, ask the library for the destination. Some links
    // originate inside a Unity review, where LiveWork is already in progress.
    private async void OpenProduct(string id)
    {
        id = id.Trim();
        if (id.Length == 0) return;
        var state = workspace.State;
        var host = client.Host;
        if (host == null)
        {
            if (state.Items.Any(a => a.Id == id)) OpenCatalogProduct(id, Screen.Assets);
            else if (state.Worlds.Any(a => a.Id == id)) OpenCatalogProduct(id, Screen.Worlds);
            else if (state.Avatars.FirstOrDefault(a => a.BodyId == id) is { } avatar) OpenAvatar(avatar);
            return;
        }
        var request = ++productNavigation;
        var location = route;
        bool Current() => IsLoaded && host == client.Host && request == productNavigation &&
            location == route && ReferenceEquals(state, workspace.State);
        try
        {
            var link = await Request("productLink", id);
            if (Current()) OpenLinkedProduct(id, link);
        }
        catch (Exception error)
        {
            if (Current()) LiveMessage(error is InvalidOperationException ? error.Message :
                "商品の移動先を確認できませんでした。", InfoBarSeverity.Error);
        }
    }

    private void OpenLinkedProduct(string id, JsonElement link)
    {
        var destination = PurchaseDisplay.Destination(workspace.State, id, link);
        if (destination.Body is { } avatar) OpenAvatar(avatar);
        else if (destination.Item != null) OpenCatalogProduct(id, destination.World ? Screen.Worlds : Screen.Assets);
        else ManagePurchasedProduct(id);
    }

    private void OpenCatalogProduct(string id, Screen target)
    {
        var destination = new Route(target, id);
        browseStates.TryGetValue((destination, ""), out var saved);
        Navigate(destination, () =>
        {
            panelProduct = null;
            panelFile = null;
            filtersOpen = false;
            if (target == Screen.Worlds) manageWorlds = false;
            // A remembered query must never hide the requested product.
            workspace.ApplyFilters("", saved?.Avatar ?? "", saved?.Query ?? "");
            if (!workspace.Visible.Any(item => item.Id == id)) workspace.ResetFilters();
            if (!WorldCards || ProductPreviewActive) workspace.Select(id);
            else workspace.ClearSelection();
            workspace.Visit(id);
            SchedulePreferences();
        });
        if (workspace.Visible.Any(item => item.Id == id)) FocusRow(id, center: true);
    }
    private FrameworkElement BuildPage()
    {
        var state = workspace.State;
        var projectOwner = client;
        return route.Kind switch
        {
            Screen.Avatars => LibraryPages.Avatars(state, OpenAvatar, AvatarMenu, libraryView,
                () => Navigate(new(Screen.Import)), () => Navigate(new(Screen.Assets))),
            Screen.Avatar when state.Avatars.FirstOrDefault(a => a.Id == route.Key) is { } avatar =>
                AvatarPage(avatar),
            Screen.Sets => LibraryPages.Sets(state, OpenSet, async id => await Change(() => client.PinAsync(id)),
                libraryView, ShowSetMenu, CreateSetFromPage, client.Host == null ? null : PickSavedProject,
                IsTrial && client.Host != null ? () => LiveWork("Unity から作成", () => EditorSettings()) : null,
                prefs.SetList, value => { prefs.SetList = value; SchedulePreferences(); }, (card, set) => BindSetDrop(card, set)),
            Screen.Set when workspace.CurrentSet is { } set => SetDetailPage(set),
            Screen.Projects or Screen.Project => ProjectPages.Browse(state,
                route.Kind == Screen.Project ? route.Key : null, OpenProject, () => Navigate(new(Screen.Projects)), OpenAvatar,
                p => TogglePin(prefs.Projects, p.Id), p => prefs.Projects.Contains(p.Id), prefs.ProjectCards,
                value => { prefs.ProjectCards = value; SavePreferences(); }, client.Host == null ? null : ProjectActions, client,
                RememberProjectStep, projectOwner.Host == null || projectSource != projectOwner ? null :
                    (project, linkedAvatar) => ChangeProjectLink(projectOwner, project, linkedAvatar, false),
                ProjectHistoryLinks(projectOwner, state), FromHistoryOverview ? ReturnToHistoryOverview : null),
            Screen.History when IsTrial && client.Host != null => HistoryOverview(),
            Screen.Search => SearchResults(route.Key),
            Screen.Settings => PreferencesPage(),
            Screen.Import => ImportPage(),
            Screen.Purchases when client.Host != null => PurchasePage(),
            Screen.Log when client.Host != null => LiveLogPage(),
            Screen.Purchases or Screen.Log => ActivityPages.Records(state, route.Kind == Screen.Purchases, OpenProduct),
            Screen.Downloads => ActivityPages.Downloads(state, OpenProduct, libraryView.Downloads, client.Host == null ? null :
                IsTrial ? Operation("未照合を整理", UnlinkedFiles) :
                LiveLine(Operation("整理待ちのダウンロード", StagedDownloads), Operation("未照合を整理", UnlinkedFiles)),
                fileAction: client.Host == null ? null : DownloadStatusAction,
                fileRows: client.Host == null ? null : DownloadFileRows),
            _ => Label("項目が見つかりません。")
        };
    }
}
