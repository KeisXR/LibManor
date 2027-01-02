using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;
using Windows.UI.Core;

namespace LibManor;

public sealed partial class MainPage : Page
{
    private LibraryClient client = new();
    private Workspace workspace = new();
    private System.Collections.ObjectModel.ObservableCollection<AssetRow> rows = [];
    private bool ready, grid, details, railClosed, genreClosed;
    private bool working;
    private bool busy
    {
        get => working;
        set
        {
            working = value;
            if (!working)
            {
                _ = previewInstalls?.Resume();
                _ = avatarInstalls?.Resume();
                _ = visibleContents?.Resume();
                _ = visibleProjectCounts?.Resume();
            }
#if WINDOWS
            if (!working && trialImportPending && ready) DispatcherQueue.TryEnqueue(DispatchTrialImport);
#endif
            if (!working && pendingProjectArrival is { } resume)
            {
                pendingProjectArrival = null;
                DispatcherQueue.TryEnqueue(() => resume());
            }
            if (!working && pendingDownloadReturn is { } restore)
            {
                pendingDownloadReturn = null;
                DispatcherQueue.TryEnqueue(() => restore());
            }
        }
    }
    private double railWidth = 212, genreWidth = 200;
    private enum Panel { Preview, Files, Sets }
    private Panel panel;
    private readonly ExplorerColumns explorerColumns = new();
    private readonly FilterInput listInput, worldInput;
    private FilterInput ExplorerInput => WorldCards ? worldInput : listInput;
    private string[] PinnedGenres => workspace.State.PinnedGenres;

    public MainPage()
    {
        InitializeComponent();
        listInput = Search.WatchFilter(text => SearchChanged(Search, text));
        worldInput = WorldSearch.WatchFilter(text => SearchChanged(WorldSearch, text));
        BrowseControls.KeepRowHover(ConnectionButton, ConnectionButton);
        Rail.SizeChanged += (_, _) => FitRailRows();
        RailFooterItem.SizeChanged += (_, _) => FitRailRows();
        ToolTipService.SetToolTip(ConnectionButton, bridgeHint);
#if WINDOWS
        BrowseControls.KeepListHover(Rows);
        BrowseControls.KeepListHover(Tiles);
        BrowseControls.KeepListHover(WorldList);
#endif
#if LIBMANOR_TRIAL_SMOKE
        ObserveHover();
#endif
        if (IsTrial) ShowTrialWelcome(true);
        Loaded += async (_, _) => { if (!ready) await LoadLibrary(); };
        AutoShow.Click += (_, _) => SavePreferences();
#if !WINDOWS
        Background = (Brush)Application.Current.Resources["ShellBrush"];
#endif
        InitLayout();
        InitNotice();
        downloadCheckTimer.Tick += CheckDownloadChanges;
        Tiles.Loaded += (_, _) => FitTiles();
        Tiles.SizeChanged += (_, _) => FitTiles();
        Explorer.SizeChanged += (_, e) =>
        {
            ExplorerHeaderScroll.MaxHeight = ExplorerMeasure.HeaderLimit(e.NewSize.Height);
            FitColumns(e.NewSize.Width);
        };
        InitGlobalSearch();
        Root.AddHandler(UIElement.KeyDownEvent, new KeyEventHandler(OnKey), true);
        Inspector.PreviewKeyDown += FilePanelKey;
        InitExplorerPosition();
        Rows.PreviewKeyDown += ListKeys;
        Tiles.PreviewKeyDown += ListKeys;
        WorldList.PreviewKeyDown += ListKeys;
    }

    private static Visibility If(bool value) => value ? Visibility.Visible : Visibility.Collapsed;
    private static bool Down(VirtualKey key) =>
        (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;

    private async Task LoadLibrary()
    {
        if (busy) return;
        busy = true;
        try
        {
            if (client.Host == null && (IsTrial || Environment.GetCommandLineArgs().Contains("--live")))
                client = CreateLiveClient();
            if (IsTrial && !await TrialReady()) return;
            var state = await client.LoadAsync();
            if (IsTrial) ShowTrialWelcome(false);
            workspace.Update(state);
            if (client.Host != null && state.Items.Length == 0 && state.Worlds.Length == 0)
                SetSource(new(Screen.Import));
            LoadPreferences();
            ready = true;
#if WINDOWS
            if (Presence != null && prefs.BackgroundMode && !Presence.SetBackground(true))
                LiveMessage("通知領域にアイコンを表示できません。ウィンドウを閉じると終了します。", InfoBarSeverity.Warning);
#endif
            Fit();
            Refresh();
            DiscoverPinnedProjects();
            if (client.Host != null && !(IsTrial && ResumeSetup()))
            {
                if (IsTrial && ShowTrialOpening()) startupRefreshPending = true;
                else OfferRefresh(onStartup: true);
            }
            else if (IsTrial && trialSourceNotice != null)
                OfferTrialSourceRecheck(trialSourceNotice);
#if WINDOWS
            if (IsTrial && prefs.CheckTrialOnStartup) StartTrialBuildCheck();
#endif
        }
        catch (Exception e)
        {
            if (IsTrial) TrialFailed(e);
            else { EmptyText.Text = e.Message; Retry.Visibility = Visibility.Visible; }
        }
        finally { busy = false; }
    }

    private bool HasAssetFilters => workspace.Query != "" || workspace.Avatar != "" || workspace.Scope != AssetScope.All;

    private async void TryAgain(object sender, RoutedEventArgs e)
    {
        if (!ready) await LoadLibrary();
        else if (route.Kind == Screen.Assets && HasAssetFilters) ClearFilters(sender, e);
        else if (route.Kind == Screen.Assets) Home(sender, e);
        else { workspace.ResetFilters(); Refresh(null); }
    }

    private void Refresh() => Refresh(CapturePosition());

    private void Refresh(ExplorerPosition? position, double? loadedOffset = null, PanelChoice? restoredSetRow = null)
    {
        if (!ready) return;
        SyncSetIndicator();
        StopPositioning();
        pendingPageOffset = loadedOffset;
        if (openPending && !liveJob) DispatcherQueue.TryEnqueue(OpenFromExtension);
        Fit(keepTiles: false);
        Previous.IsEnabled = history.Count > 0;
        Next.IsEnabled = future.Count > 0;
        Navigation();
        Explorer.Visibility = If(IsExplorer);
        if (!WorldCards) WorldList.ItemsSource = null;
        PageHost.Visibility = If(!IsExplorer);
        searchView = null;
        PageHost.Children.Clear();
        if (!IsExplorer)
        {
            PageHost.Margin = route.Kind switch
            {
                Screen.Settings => new Thickness(0),
                Screen.Avatar when prefs.AvatarHeroHeight > 0 => new Thickness(1, 1, 0, 12),
                Screen.Avatars => new Thickness(32, 48, 20, 12),
                Screen.Projects or Screen.Sets => new Thickness(32, 36, 20, 12),
                _ => new Thickness(28, 22, 28, 12)
            };
            PageHost.Children.Add(WithDownloadReturn(BuildPage()));
            DrawPanel();
            return;
        }
        var set = workspace.CurrentSet;
        var genre = workspace.Genre;
        Breadcrumb.Text = set != null ? "マイセット" : workspace.IsWorld ? "ワールド" : "アセット";
        Trail.Text = string.Concat(new[] { set?.ReadOnly == true ? set.Name + "（閲覧のみ）" : set?.Name, genre, workspace.State.AvatarLabel(workspace.Avatar) }
            .Where(title => !string.IsNullOrEmpty(title)).Select(title => $" ›  {title}"));
        SubPath.Visibility = If(Trail.Text.Length != 0);
        SubPath.IsHitTestVisible = SubPath.IsTabStop = workspace.Avatar != "";
        ToolTipService.SetToolTip(SubPath, workspace.Avatar == "" ? Trail.Text : "対応アバターの絞り込みを解除");


        UpdateFilters();
        bool pinned = PinnedGenres.Contains(genre);
        Pin.Visibility = If(!workspace.IsWorld);
        PinText.Text = pinned ? "固定解除" : "固定";
        Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(Pin, PinText.Text);
        ToolTipService.SetToolTip(Pin, genre.Length == 0 ? "よく使う項目の編集" : genre + "の固定を切り替え");
        Highlight(Pin, pinned);
        if (!ExplorerInput.Composing || ExplorerInput.Text != workspace.Query)
        {
            ExplorerInput.Restore(workspace.Query);
            if (ExplorerSearch.Text != workspace.Query) ExplorerSearch.Text = workspace.Query;
        }
        UpdateSort();
        DisplayRows(position, restoredSetRow: restoredSetRow);
    }

    private void DisplayRows(ExplorerPosition? position = null, bool filtering = false, PanelChoice? restoredSetRow = null)
    {
        StopPositioning();
        pendingPreview = null;
        settledTiles = null;
        bool cards = WorldCards;
        AssetRow Create(Asset item, ExplorerEntry[] entries) =>
            new(item, !cards && grid, explorerColumns, client.Host != null, workspace.State.RemoteConfigured)
            {
                Entries = entries, LinkCue = If(ProductLink && item.Id == route.Key)
            };
        ExplorerHeading.Visibility = ExplorerBar.Visibility = ExplorerFooter.Visibility = If(!cards);
        WorldHeading.Visibility = WorldList.Visibility = If(cards);
        WorldBrowse.Visibility = If(workspace.IsWorld && !cards);
        Rows.Visibility = If(!cards && !grid);
        Tiles.Visibility = If(!cards && grid);
        bool retained;
        syncingSelection = true;
        try
        {
            retained = rows is ExplorerRows<AssetRow> current && ActiveList.ItemsSource == current &&
                current.TryRefresh(workspace, client.Host, row => row.Entries, Create);
            if (!retained)
            {
                rows = new ExplorerRows<AssetRow>(workspace, client.Host, Create);
                Rows.ItemsSource = !cards && !grid ? rows : null;
                Tiles.ItemsSource = !cards && grid ? rows : null;
                WorldList.ItemsSource = cards ? rows : null;
            }
            else if (workspace.State.RemoteConfigured) QueueRemoteItems();
        }
        finally { syncingSelection = false; }
        SyncQuickActions();
        ColumnLabels.Visibility = If(!grid);
        FitTiles();
        Highlight(ListMode, !grid);
        Highlight(GridMode, grid);
        All.Content = grid ? "すべて選択" : "商品名";
        Empty.Visibility = If(rows.Count == 0);
        var filtered = workspace.Genre != "" || HasAssetFilters;
        bool noProducts = workspace.Source.Length == 0;
        EmptyText.Text = noProducts ? $"{Breadcrumb.Text}の商品はまだありません。" :
            filtered ? "条件に合う商品はありません。" : "商品が登録されていません";
        EmptyImport.Visibility = If(noProducts);
        ColumnBar.Visibility = If(!cards && rows.Count > 0);
        if (cards) DrawWorldHeading();
        Retry.Content = route.Kind == Screen.Assets && !HasAssetFilters ? "すべてのアセットを表示" : "条件をクリア";
        Retry.Visibility = If(filtered && !noProducts);
        UpdateSelection(restoredSetRow: restoredSetRow);
        if (!retained || !filtering) RestorePosition(position);
    }

    private bool syncingSelection;
    private ExplorerGesture? pendingGesture;

    private bool CollectGesture(AssetRow? clicked, AssetRow? changed)
    {
        bool toggle = MultiKey(), range = Down(VirtualKey.Shift);
        if (pendingGesture == null && !toggle && !range) return false;
        pendingPreview = null;
        var gesture = pendingGesture ?? new ExplorerGesture(toggle, range);
        if (clicked != null) gesture.Clicked = clicked.Item.Id;
        if (changed != null) gesture.Changed = changed.Item.Id;
        if (pendingGesture != null) return true;
        pendingGesture = gesture;
        var list = ActiveList;
        // Wait until the presenter has finished changing SelectedItems.
        // A refresh, route change or intervening selection cancels this work.
        if (DispatcherQueue.TryEnqueue(() =>
        {
            if (pendingGesture != gesture) return;
            pendingGesture = null;
            if (!ready || !IsLoaded || !IsExplorer || ActiveList != list || WorldCards) return;
            cursor = gesture.Clicked ?? gesture.Changed ?? cursor;
            gesture.Apply(workspace, list.SelectedItems.OfType<AssetRow>().Select(r => r.Item.Id));
            UpdateSelection(fromList: gesture.Clicked == null);
        })) return true;
        pendingGesture = null;
        return false;
    }

    private void AssetSelectionChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!ready || syncingSelection || !ReferenceEquals(sender, ActiveList) || !IsExplorer) return;
        if (CollectGesture(null, e.AddedItems.OfType<AssetRow>().FirstOrDefault() ??
            e.RemovedItems.OfType<AssetRow>().FirstOrDefault())) return;
        workspace.RestoreSelection(ActiveList.SelectedItems.OfType<AssetRow>().Select(r => r.Item.Id));
        UpdateSelection(fromList: true);
        if (ActiveList.SelectedItems.Count == 1 && e.AddedItems.Count == 1 && e.AddedItems[0] is AssetRow selected)
            QueuePreview(selected);
    }

    private void UpdateSelection(bool fromList = false, PanelChoice? restoredSetRow = null)
    {
        pendingGesture = null;
        // Only Back/Forward may restore an independent set preview. A fresh
        // list selection or filter always returns the panel to the list.
        panelProduct = restoredSetRow;
        var selected = workspace.Selected;
        if (IsTrial && IsExplorer && !ProductLink && (prefs.LastWorld != workspace.IsWorld ||
            prefs.WorldManagement != regularWorldManagement ||
            prefs.LastSet != null || !(prefs.Selection ?? []).SequenceEqual(selected.Select(a => a.Id))))
        {
            // Remember the regular list before a card click or checkbox can
            // be followed by a product link during the deferred save.
            prefs.LastSet = null;
            prefs.LastWorld = workspace.IsWorld;
            prefs.WorldManagement = regularWorldManagement;
            prefs.Selection = selected.Select(a => a.Id).ToArray();
            SchedulePreferences();
        }
        if (WorldCards)
        {
            SelectionBar.Visibility = Visibility.Collapsed;
            SyncWorldSelection();
            DrawPanel();
            return;
        }
        if (!fromList)
        {
            // History, check boxes and list/grid switches restore the same selected IDs.
            syncingSelection = true;
            try
            {
                var list = ActiveList;
                var current = list.SelectedItems.OfType<AssetRow>().ToHashSet();
                foreach (var item in current)
                    if (!workspace.IsSelected(item.Item.Id)) list.SelectedItems.Remove(item);
                foreach (var item in rows)
                    if (workspace.IsSelected(item.Item.Id) && !current.Contains(item)) list.SelectedItems.Add(item);
            }
            finally { syncingSelection = false; }
        }
        foreach (var row in rows) row.Mark(workspace.IsSelected(row.Item.Id));
        All.IsEnabled = rows.Count > 0;
        All.IsChecked = selected.Length == 0 ? false : selected.Length == rows.Count ? true : null;
        bool active = selected.Length > 0;
        if (active && SelectionBar.Visibility == Visibility.Collapsed) KeepVisibleSelection();
        SelectionBar.Visibility = If(active);
        DownloadSelection.IsEnabled = selected.Any(workspace.NeedsDownload);
        SelectionCount.Text = $"{selected.Length}件選択";
        Names.Text = string.Join("、", selected.Select(a => a.Title));
        ToolTipService.SetToolTip(Names, Names.Text);
        var matched = rows.Sum(r => r.Entries.Length);
        Counts.Text = $"{rows.Count} 件";
        SelectedCounts.Text = $"選択 {selected.Length}件";
        SavedCounts.Text = $"保存済み {rows.Count(r => r.Item.Saved)}件";
        MatchCounts.Text = matched == 0 ? "" : $"一致したファイル・フォルダー {matched}件";
        MatchCounts.Visibility = If(matched > 0);
        DrawPanel();
        RememberTiles();
    }

    private void SearchChanged(TextBox field, string text)
    {
        if (!ready || !IsExplorer || field != ExplorerSearch || text == workspace.Query) return;
        workspace.Query = text;
        DisplayRows(filtering: true);
    }
    private void UpdateSort() => SortBy.SelectedIndex = (int)workspace.Sort;
    private void SortChanged(object sender, SelectionChangedEventArgs e)
    {
        if (!ready || SortBy.SelectedIndex < 0 || (int)workspace.Sort == SortBy.SelectedIndex) return;
        var position = CapturePosition();
        workspace.Sort = (AssetSort)SortBy.SelectedIndex;
        SavePreferences();
        DisplayRows(position);
        FadeList();
    }
    private void SwitchMode(object sender, RoutedEventArgs e)
    {
        if (!ready) return;
        if (grid == ReferenceEquals(sender, GridMode)) return;
        var position = CapturePosition();
        grid = ReferenceEquals(sender, GridMode);
        SavePreferences();
        DisplayRows(position);
        FadeList();
    }
    private void Choose(object sender, ItemClickEventArgs e)
    {
        if (!ready || syncingSelection || !ReferenceEquals(sender, ActiveList) || !IsExplorer) return;
        if (e.ClickedItem is AssetRow row && !CollectGesture(row, null)) QueuePreview(row);
    }

    private AssetRow? pendingPreview;
    private void QueuePreview(AssetRow row)
    {
        cursor = row.Item.Id;
        if (MultiKey() || Down(VirtualKey.Shift) || pendingPreview == row) return;
        // ItemClick and SelectionChanged describe the same gesture. Automation and keyboard
        // selection can also reach the list via SelectionChanged alone.
        pendingPreview = row;
        var list = ActiveList;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (pendingPreview != row) return;
            pendingPreview = null;
            if (list == ActiveList && IsExplorer && rows.Contains(row) && list.SelectedItems.Count == 1 &&
                workspace.IsSelected(row.Item.Id)) SelectProduct(row.Item.Id, false, false);
        });
    }

    private void CheckItem(object sender, RoutedEventArgs e)
    {
        if (sender is not CheckBox { DataContext: AssetRow row } box) return;
        cursor = row.Item.Id;
        workspace.Select(row.Item.Id, true, Down(VirtualKey.Shift));
        box.IsChecked = workspace.IsSelected(row.Item.Id);
        UpdateSelection();
    }
    private void SelectAll(object sender, RoutedEventArgs e)
    {
        workspace.SelectAll(workspace.Selected.Length != rows.Count);
        UpdateSelection();
    }
    private void Clear(object sender, RoutedEventArgs e) { workspace.ClearSelection(); UpdateSelection(); }
}
