using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private static TextBlock Label(string title, double size = 14) =>
        new() { Text = title, FontSize = size, VerticalAlignment = VerticalAlignment.Center,
                TextTrimming = TextTrimming.CharacterEllipsis };

    private LibraryState? shownLibrary;
    private string[] avatarPins = [];
    private (string Id, string Name)[] projectPins = [];
    private readonly Dictionary<Route, NavigationViewItem> destinations = new();
    private readonly Dictionary<string, NavigationViewItem> genrePins = new();
    private readonly Dictionary<string, ListViewItem> genreItems = new();
    private readonly Dictionary<AssetScope, ListViewItem> scopeItems = new();
    private Asset[]? shownSource;
    private string shownAvatar = "";
    private bool shownChips;
    private readonly List<NavigationViewItem> railHeadings = [];
    private readonly List<(NavigationViewItem Item, FontIcon Compact, Grid Expanded, TextBlock Label)> railGraphics = [];
    private bool? compactGraphics;
    private NavigationViewItem? footerSettings;
    private sealed record FooterCommand(Button Button, TextBlock Label, InfoBadge Badge, ProgressBar Progress);

    // Commands open a flyout or start a check. Invoking a non-selecting
    // NavigationViewItem can re-invoke the selected parent of a detail page.
    // Use an actual button inside a passive host, like the connection footer.
    private FooterCommand CommandEntry(string text, string glyph, Action run)
    {
        var grid = new Grid { IsHitTestVisible = false };
        grid.ColumnDefinitions.Add(new() { Width = new(18) });
        grid.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
        var icon = Application.Current.Resources.TryGetValue("Nav." + text, out var data) &&
            data is DataTemplate template && template.LoadContent() is UIElement vector
            ? vector : new FontIcon { Glyph = glyph, FontSize = 16 };
        var iconHost = new Border { Width = 18, HorizontalAlignment = HorizontalAlignment.Left, Child = icon };
        grid.Children.Add(iconHost);
        var label = Label(text, 14);
        label.Margin = new Thickness(10, 0, 0, 0);
        Grid.SetColumn(label, 1);
        grid.Children.Add(label);
        var progress = new ProgressBar { Height = 3, VerticalAlignment = VerticalAlignment.Bottom, Visibility = Visibility.Collapsed };
        Grid.SetColumnSpan(progress, 2);
        grid.Children.Add(progress);
        var badge = new InfoBadge { HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top,
            Visibility = Visibility.Collapsed };
        Grid.SetColumnSpan(badge, 2);
        grid.Children.Add(badge);
        var button = new Button
        {
            Style = (Style)Application.Current.Resources["SurfaceButtonStyle"], Content = grid, MinWidth = 0, Height = 34,
            VerticalContentAlignment = VerticalAlignment.Stretch,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch,
            CornerRadius = new(8), Margin = new(8, 1, 8, 1)
        };
        BrowseControls.KeepRowHover(button, button);
        AutomationProperties.SetName(button, text);
        button.Click += (_, _) => run();
        var host = new NavigationViewItem
        {
            Template = (ControlTemplate)Resources["FooterTemplate"], Content = button,
            SelectsOnInvoked = false, IsTabStop = false, MinHeight = 0
        };
        Rail.FooterMenuItems.Insert(Rail.FooterMenuItems.IndexOf(RailFooterItem), host);
        return new(button, label, badge, progress);
    }

    // Let a short window accommodate the extra history entry before the
    // menu starts scrolling. Keep the footer and compact icon targets intact.
    private void FitRailRows()
    {
        int entries = Rail.MenuItems.Count - railHeadings.Count;
        if (entries <= 0 || Rail.ActualHeight <= 0) return;
        double room = Rail.ActualHeight - RailFooterItem.ActualHeight -
            36 * (Rail.FooterMenuItems.Count - 1) - 39 * railHeadings.Count - 32;
        double height = compactGraphics == true ? 36 : Math.Clamp(Math.Floor(room / entries), 32, 36);
        foreach (var (item, _, _, _) in railGraphics)
            if (item != footerSettings && item.Height != height) item.Height = height;
    }

    // Only the inline unpin buttons are direct controls in these grids.
    // Do not take focus from a page, a dialog or a command in the footer.
    private NavigationViewItem? KeyboardUnpinItem() =>
        XamlRoot != null && FocusManager.GetFocusedElement(XamlRoot) is Button { FocusState: FocusState.Keyboard } button
            ? railGraphics.FirstOrDefault(row => row.Expanded.Children.Contains(button)).Item : null;

    private void FitRail(bool compact)
    {
        if (compactGraphics == compact) return;
        if (compact) KeyboardUnpinItem()?.Focus(FocusState.Keyboard);
        compactGraphics = compact;
        foreach (var command in new[] { updateCommand, downloadCommand })
        {
            if (command == null) continue;
            command.Label.Visibility = If(!compact);
            command.Button.Padding = compact ? new Thickness(10, 1, 1, 1) : new Thickness(10, 4, 4, 4);
        }
        foreach (var heading in railHeadings) heading.Visibility = If(!compact);
        foreach (var (item, glyph, expanded, label) in railGraphics)
        {
            item.Icon = compact ? glyph : null;
            item.Content = compact ? label.Text : expanded;
        }
        RailVersion.Visibility = BridgeLabels.Visibility = If(!compact);
        // Keep the status on the icon when there is no room for the labels.
        // Both modes use the same button and a single pointer target.
        ConnectionButton.Padding = new Thickness(compact ? 4 : 7);
        ConnectionButton.MinHeight = compact ? 44 : 52;
        FitTrialUpdateBadge(compact);
        ConnectionButton.CornerRadius = new CornerRadius(compact ? 22 : 10);
        BridgeContent.ColumnSpacing = compact ? 0 : 8;
        BridgeContent.HorizontalAlignment = compact ? HorizontalAlignment.Center : HorizontalAlignment.Stretch;
        Grid.SetColumn(BridgeBadge, compact ? 1 : 0);
        BridgeBadge.HorizontalAlignment = compact ? HorizontalAlignment.Right : HorizontalAlignment.Center;
        BridgeBadge.VerticalAlignment = compact ? VerticalAlignment.Top : VerticalAlignment.Center;
        BridgeBadge.Margin = compact ? new Thickness(0, -2, -2, 0) : new Thickness(-2, 0, -2, 0);
        FitRailRows();
        ShowAssetCount();
        UpdateDownloadCount();
    }

    private void OpenConnection(object sender, RoutedEventArgs e) => ShowConnectionSettings();

    private void ShowConnectionSettings()
    {
        // The tabs change in place, so the route key alone does not tell us
        // whether the pairing controls are still in view. Keep the drafts.
        if (route.Kind == Screen.Import && boothPanel is { IsLoaded: true, Tag: ImportPageContext context })
        {
            context.OpenPairing = true;
            if (!busy) RefreshBooth(); // LiveWork refreshes this panel when it finishes.
            return;
        }
        Navigate(new(Screen.Import, "import-pairing-code"));
    }

    private void UpdateRailSummary()
    {
        var state = workspace.State;
        var version = typeof(DesktopHost).Assembly.GetName().Version!.ToString(3);
        RailVersion.Text = $"v{version}  ·  ライブラリ {state.Items.Length + state.Worlds.Length:N0} 商品";
        ToolTipService.SetToolTip(RailVersion, RailVersion.Text);
        ConnectionButton.Visibility = If(client.Host != null);
        ObserveAssetUpdates();
        if (route.Kind != Screen.Import || !ExtensionEnabled) RefreshBridge();
    }

    private readonly ToolTip bridgeHint = new() { IsHitTestVisible = false };

    private void ShowBridge(bool? connected, bool paired)
    {
        // An import-page update also supersedes a pending sidebar read.
        bridgeRevision++;
        bool listening = ExtensionEnabled;
        if (!listening) connected = false;
        var fill = (Brush)Application.Current.Resources[connected == true ? "GoodBrush" : "MutedBrush"];
        if (BridgeDot.Fill != fill) BridgeDot.Fill = fill;
        var title = connected switch { true => "拡張接続中", false => "拡張未接続", null => "拡張の状態不明" };
        var detail = !listening ? "受信停止中" :
            connected == true ? "Chrome / Edge" : connected == null ? "接続の設定を開く" :
            paired ? "ブラウザを開くと接続" : "ペアリングを設定";
        var hint = title + (connected.HasValue ? "　" + detail : "") + "（「BOOTH の読み込み方」を開く）";
        // Do not recreate a tooltip under a stationary pointer on each poll.
        if (BridgeTitle.Text == title && BridgeDetail.Text == detail &&
            AutomationProperties.GetName(ConnectionButton) == hint) return;
        BridgeDot.Visibility = If(connected.HasValue);
        BridgeUnknown.Visibility = If(!connected.HasValue);
        BridgeTitle.Text = title;
        BridgeDetail.Text = detail;
        bridgeHint.Content = hint;
        AutomationProperties.SetName(ConnectionButton, hint);
    }

    private int bridgeRevision;

    private static Task<JsonElement> ReadConnectionOnly(DesktopHost owner) =>
        owner.Send(new JsonObject { ["op"] = "status", ["connectionOnly"] = true });

    // Only retry the read-only local status request. Never restart a stopped
    // listener or send a second request for an abandoned view.
    private async Task<JsonElement> ReadBridgeStatus(Func<bool> current, bool connectionOnly = false)
    {
        var owner = Host;
        Task<JsonElement> Read() => connectionOnly ? ReadConnectionOnly(owner) : Request("status");
        try { return await Read(); }
        catch (InvalidOperationException)
        {
            await Task.Yield();
            if (!current() || owner != client.Host || !owner.Listening) throw;
            return await Read();
        }
    }

    private async void RefreshBridge()
    {
        var revision = ++bridgeRevision;
        var host = client.Host;
        bool Current() => host == client.Host && revision == bridgeRevision;
        if (!ExtensionEnabled || host == null) { ShowBridge(false, false); return; }
        try
        {
            var status = await ReadBridgeStatus(Current, connectionOnly: true);
            if (!Current()) return;
            var info = status.GetProperty("integration");
            ShowBridge(ExtensionEnabled && status.Flag("listening") && info.Flag("extensionBridgeConnected"), info.Flag("paired"));
        }
        catch (Exception)
        {
            if (Current()) ShowBridge(null, false);
        }
    }
    private readonly List<(TextBlock Text, double Opacity)> genreLabels = [];

    private bool selectingRailParent;

    private void RailInvoked(NavigationView sender, NavigationViewItemInvokedEventArgs e)
    {
        // Selecting a deep link's parent during Refresh must not push a second
        // route without the anchor or its download return. User reselects still work.
        if (selectingRailParent) return;
        if (ready && e.InvokedItemContainer is NavigationViewItem { Tag: Action action }) action();
    }

    // Keep the full name at rest. The button lives in the expanded content
    // only, leaving the compact icon's hit target and context menu intact.
    private void AddRailUnpin(NavigationViewItem item, Grid content, TextBlock label, Action remove)
    {
        var button = new Button
        {
            Style = (Style)Resources["RowAction"], HorizontalAlignment = HorizontalAlignment.Right,
            VerticalAlignment = VerticalAlignment.Center, Padding = new(0), Width = 26, Height = 26,
            Content = new FontIcon { Glyph = "\uE711", FontSize = 11 }, Opacity = 0, IsHitTestVisible = false
        };
        AutomationProperties.SetName(button, label.Text + " の固定を解除");
        ToolTipService.SetToolTip(button, "固定を解除");
        Grid.SetColumn(button, 1);
        content.Children.Add(button);

        bool Expanded() => compactGraphics != true && content.IsLoaded && ReferenceEquals(item.Content, content);
        bool over = false;
        void Update()
        {
            bool show = Expanded() && (over || item.FocusState == FocusState.Keyboard || button.FocusState == FocusState.Keyboard);
            if (show == button.IsHitTestVisible) return;
            label.Margin = new Thickness(0, 0, show ? 30 : 0, 0);
            button.Opacity = show ? 1 : 0;
            button.IsHitTestVisible = show;
        }
        // A new hit surface under the pointer can send an exit from the label
        // before the button receives its enter. Verify internal exits after
        // input, while real exits and cancelled drags release the row at once.
        var hover = new RowHover(active => { over = active; Update(); },
            done => item.DispatcherQueue.TryEnqueue(() => done()), BrowseControls.NextRowFrame);
        void Track(object sender, PointerRoutedEventArgs e)
        {
            if (!Expanded() || e.Pointer.IsInContact ||
                e.Pointer.PointerDeviceType == Microsoft.UI.Input.PointerDeviceType.Touch) return;
            if (BrowseControls.Inside(item, e)) hover.Enter(e.Pointer.PointerId);
            else hover.Exit(e.Pointer.PointerId);
        }
        item.AddHandler(UIElement.PointerEnteredEvent, new PointerEventHandler(Track), true);
        item.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler(Track), true);
        item.AddHandler(UIElement.PointerReleasedEvent, new PointerEventHandler(Track), true);
        item.AddHandler(UIElement.PointerExitedEvent, new PointerEventHandler((_, e) =>
        {
            if (hover.Owner == e.Pointer.PointerId) hover.Exit(e.Pointer.PointerId, BrowseControls.CheckRowExit(item, e));
        }), true);
        item.AddHandler(UIElement.PointerCanceledEvent, new PointerEventHandler((_, e) => hover.Exit(e.Pointer.PointerId)), true);
        item.GotFocus += (_, _) => Update();
        // Focus can move from the item to its own button in the same key press.
        item.LostFocus += (_, _) => item.DispatcherQueue.TryEnqueue(() => Update());
        content.Loaded += (_, _) => Update();
        content.Unloaded += (_, _) => { hover.Reset(); Update(); };
        button.Tapped += (_, e) => e.Handled = true;
        button.Click += (_, _) =>
        {
            // A removed row must never toggle a pin back on, even during a
            // library refresh or a second invocation from accessibility tools.
            if (busy || !ready || !button.IsLoaded || !Expanded() || !Rail.MenuItems.Contains(item)) return;
            remove();
        };
    }

    private void BuildRail()
    {
        var state = workspace.State;
        // Keep native item containers alive through navigation, including back/forward and reselect.
        var resolved = client.Discovery.Pinned(prefs.Projects, state.Projects);
        if (shownLibrary == state && avatarPins.SequenceEqual(prefs.Avatars) && projectPins.SequenceEqual(resolved)) return;
        bool restorePinFocus = KeyboardUnpinItem() != null;
        shownLibrary = state;
        avatarPins = prefs.Avatars.ToArray();
        projectPins = resolved;
        // The footer is independent of pins and library rows. Detaching the
        // connection button here would reset its hover and keyboard focus.
        bool rebuildFooter = footerSettings == null || (updateCommand != null) != (client.Host != null);
        destinations.Clear();
        genrePins.Clear();
        Rail.MenuItems.Clear();
        if (rebuildFooter)
        {
            while (Rail.FooterMenuItems.Count > 1) Rail.FooterMenuItems.RemoveAt(0);
        }
        railHeadings.Clear();
        railGraphics.RemoveAll(g => !Rail.FooterMenuItems.Contains(g.Item));
        compactGraphics = null;
        void Section(string text, bool addAvatar = false)
        {
            var header = new Grid { Height = 26 };
            var caption = Label(text, 12);
            caption.Foreground = (Brush)Application.Current.Resources["MutedBrush"];
            header.Children.Add(caption);
            if (addAvatar)
            {
                var add = new Button
                {
                    Style = (Style)Resources["Quiet"], HorizontalAlignment = HorizontalAlignment.Right,
                    Content = new FontIcon { Glyph = "\uE710", FontSize = 13 }, Width = 28, Height = 26, Padding = new Thickness(0)
                };
                AutomationProperties.SetName(add, "よく使うアバターを追加");
                ToolTipService.SetToolTip(add, "よく使うアバターを追加");
                add.Click += (_, _) => PickAvatars();
                // Rebuilding removes the old focused button. As in the React
                // sidebar, keep keyboard navigation in the favorites section.
                if (restorePinFocus)
                    DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
                    {
                        if (Rail.IsPaneOpen && add.IsLoaded) add.Focus(FocusState.Keyboard);
                    });
                header.Children.Add(add);
            }
            var heading = new NavigationViewItem
            {
                Template = (ControlTemplate)Resources["PinsHeading"], Content = header,
                SelectsOnInvoked = false, IsTabStop = false, MinHeight = 0,
                Margin = new Thickness(0, railHeadings.Count == 0 ? 6 : 9, 0, 0)
            };
            railHeadings.Add(heading);
            Rail.MenuItems.Add(heading);
        }
        NavigationViewItem Entry(string text, string glyph, Route? target, Action? action = null,
                   Action? unpin = null, AssetSet? set = null, bool footer = false)
        {
            var item = new NavigationViewItem
            {
                Height = 36, MinHeight = 0, HorizontalContentAlignment = HorizontalAlignment.Stretch, Margin = new(4,0,4,0),
                SelectsOnInvoked = target != null, Tag = action ?? new Action(() => Navigate(target!))
            };
            var content = new Grid { ColumnSpacing = 10 };
            content.ColumnDefinitions.Add(new() { Width = new(18) });
            content.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
            var icon = Application.Current.Resources.TryGetValue("Nav." + text, out var data) &&
                data is DataTemplate template && template.LoadContent() is UIElement vector
                ? vector : new FontIcon { Glyph = glyph, FontSize = 16 };
            content.Children.Add(icon);
            var label = Label(text, text is "固定項目を編集" or "アバターを追加" ? 12 : 14);
            Grid.SetColumn(label, 1);
            content.Children.Add(label);
            if (set is { Pinned: true, ReadOnly: false })
                unpin = async () => await Change(() => client.PinAsync(set.Id));
            if (unpin != null) AddRailUnpin(item, content, label, unpin);
            railGraphics.Add((item, new FontIcon { Glyph = glyph, FontSize = 17 }, content, label));
            if (target != null) destinations[target] = item;
            if (target?.Kind == Screen.Avatars)
            {
                var count = Label(state.Avatars.Count(a => a.Owned).ToString(), 12);
                count.HorizontalAlignment = HorizontalAlignment.Right;
                Grid.SetColumn(count, 1);
                content.Children.Add(count);
            }
            AutomationProperties.SetName(item, text);
            ToolTipService.SetToolTip(item, text);
            if (set != null)
            {
                BindSetDrop(item, set);
                item.RightTapped += (_, e) => { e.Handled = true; ShowSetMenu(item, set); };
            }
            else
            {
                var menu = new MenuFlyout();
                if (unpin != null) ActionItem(menu, "固定を解除", unpin);
                switch (target?.Kind)
                {
                    case Screen.Avatar:
                        ActionItem(menu, "アバターを追加…", PickAvatars);
                        break;
                    case Screen.Assets:
                        ActionItem(menu, "すべてのアセット", () => BrowseAssets(""));
                        ActionItem(menu, "未分類のアセットを開く", () => BrowseAssets("未分類"));
                        ActionItem(menu, "無料配布のアセットを開く", () => BrowseAssets("無料"));
                        break;
                    case Screen.Purchases when client.Host != null:
                        ActionItem(menu, "購入履歴を開く", () => Navigate(new(Screen.Purchases)));
                        ActionItem(menu, "アバター別集計を開く", () => Navigate(new(Screen.Purchases, "summary")));
                        break;
                    case Screen.Log when client.Host != null:
                        ActionItem(menu, "分類記録を開く", () => Navigate(new(Screen.Log)));
                        ActionItem(menu, "アセット更新を開く", OpenAssetLog);
                        break;
                    case Screen.Settings:
                        ActionItem(menu, "ライブラリの設定", () => Navigate(new(Screen.Settings, "library")));
                        if (client.Host == null) break;
                        ActionItem(menu, "BOOTH 連携設定", () => Navigate(new(Screen.Settings, "extension")));
                        ActionItem(menu, "Unity 連携設定", () => Navigate(new(Screen.Settings, "unity-editor")));
                        ActionItem(menu, "アセットの更新設定", OpenAssetSettings);
                        break;
                }
                if (menu.Items.Count > 0) item.ContextFlyout = menu;
            }
            if (footer) Rail.FooterMenuItems.Insert(Rail.FooterMenuItems.IndexOf(RailFooterItem), item);
            else Rail.MenuItems.Add(item);
            return item;
        }
        Section("ライブラリ");
        Entry("アバター", "\uE77B", new(Screen.Avatars));
        Entry("アセット", "\uF158", new(Screen.Assets), () =>
        {
            if (route.Kind == Screen.Assets && !ProductLink) BrowseAssets("");
            else Navigate(new(Screen.Assets));
        });
        Entry("ワールド", "\uE774", new(Screen.Worlds));
        Entry("マイセット", "\uE8F1", new(Screen.Sets));
        Section("よく使う項目", addAvatar: true);
        foreach (var id in prefs.Avatars)
            if (state.Avatars.FirstOrDefault(a => a.Id == id) is { } a)
                Entry(a.Name, "\uE77B", new(Screen.Avatar, id), () => OpenAvatar(a), () => TogglePin(prefs.Avatars, id));
        foreach (var set in SetBrowseIndex.BrowseOrder(state.Sets.Where(s => s.Pinned)))
            Entry(set.Name, "\uE8B3", new(Screen.Set, set.Id), () => OpenSet(set.Id), set: set);
        foreach (var (id, name) in projectPins)
            Entry(name, "\uE8DA", new(Screen.Project, id), () => OpenProjectPin(id), () => TogglePin(prefs.Projects, id));
        foreach (var genre in PinnedGenres)
        {
            var item = Entry(genre == "未分類" ? "ジャンル未設定" : genre, GenreGlyph(genre), null,
                () => OpenAssetGenre(genre), async () => await Change(() => client.PinGenreAsync(genre)));
            item.SelectsOnInvoked = true;
            genrePins[genre] = item;
        }
        if (!state.Avatars.Any(a => a.Owned && avatarPins.Contains(a.Id))) Entry("アバターを追加", "\uE710", null, PickAvatars);
        Entry("固定項目を編集", "\uE70F", null, ManagePins);
        Section("作業・記録");
        Entry("プロジェクト", "\uE8DA", new(Screen.Projects));
        if (IsTrial && client.Host != null && state.TrialHistoryEnabled)
            Entry("改変履歴", "\uE81C", new(Screen.History));
        Entry("購入履歴", "\uE7BF", new(Screen.Purchases));
        Entry("ログ", "\uE9D5", new(Screen.Log), () => Navigate(new(Screen.Log, pendingUpdates > 0 ? "updates" : "")));
        Section("管理");
        Entry("インポート", "\uE8B5", new(Screen.Import));
        if (rebuildFooter)
        {
            updateCommand = client.Host == null ? null : CommandEntry("更新を確認", "\uE72C", AssetCheckClicked);
            if (updateCommand != null) PrepareAssetButton(updateCommand.Button);
            downloadCommand = CommandEntry("ダウンロード", "\uE896", ShowDownloads);
            footerSettings = Entry("設定", "\uE713", new(Screen.Settings), footer: true);
        }
        else destinations[new(Screen.Settings)] = footerSettings!;
        FitRail(!Rail.IsPaneOpen);
        UpdateRailSummary();
    }

    private void BrowseAssets(string genre)
    {
        if (route.Kind == Screen.Assets && !ProductLink && workspace.Genre == genre && workspace.Avatar.Length == 0
            && workspace.Scope == AssetScope.All && workspace.Query.Length == 0) return;
        Navigate(new(Screen.Assets), () =>
        {
            workspace.ResetFilters();
            workspace.Genre = genre;
        });
    }

    private bool syncingGenres;
    private ListViewItem? pendingGenre;

    private void GenreSelected(object sender, SelectionChangedEventArgs e)
    {
        if (!syncingGenres && sender is ListView { SelectedItem: ListViewItem item }) QueueGenre(item);
    }

    private void GenreInvoked(object sender, ItemClickEventArgs e)
    {
        // A second click on the active scope clears it. WinUI can report the item's content.
        if (e.ClickedItem is FrameworkElement element &&
            (element as ListViewItem ?? Ancestor<ListViewItem>(element)) is { } item) QueueGenre(item);
    }

    private void QueueGenre(ListViewItem item)
    {
        if (pendingGenre == item || item.Tag is not Action action) return;
        pendingGenre = item;
        var source = workspace.Source;
        DispatcherQueue.TryEnqueue(() =>
        {
            if (pendingGenre != item) return;
            pendingGenre = null;
            if (IsExplorer && source == workspace.Source) action();
        });
    }

    private static string GenreGlyph(string genre) => genre switch
    {
        "衣装" => "\uE790", "髪型" => "\uE77B", "アクセサリ" => "\uE734", "ギミック" => "\uE945",
        "ワールド本体" => "\uE774", "シェーダー" => "\uE790", "家具・小物" => "\uE80F", _ => "\uE8B7"
    };

    private Grid GenreLine(string title, string glyph, int? count, bool temporary = false)
    {
        var line = new Grid();
        line.ColumnDefinitions.Add(new() { Width = new GridLength(20) });
        line.ColumnDefinitions.Add(new() { Width = new GridLength(1, GridUnitType.Star) });
        line.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
        if (Application.Current.Resources.TryGetValue("Nav." + title, out var value) &&
            value is DataTemplate template && template.LoadContent() is UIElement icon)
            line.Children.Add(icon);
        else line.Children.Add(new FontIcon { Glyph = glyph, FontSize = 16 });
        var label = Label(title, 13);
        label.Margin = new Thickness(8, 0, 0, 0);
        if (temporary) label.Visibility = If(genreOpacity > 0);
        else genreLabels.Add((label, 1));
        Grid.SetColumn(label, 1);
        line.Children.Add(label);
        if (count != null)
        {
            var number = Label(count.Value.ToString(), 12);
            genreLabels.Add((number, .7));
            Grid.SetColumn(number, 2);
            line.Children.Add(number);
        }
        if (count == 0) line.Opacity = .8;
        return line;
    }

    private ListViewItem GenreLink(ListView parent, string title, string glyph, Action action, int? count = null)
    {
        var item = new ListViewItem
        {
            Content = GenreLine(title, glyph, count), Tag = action, MinHeight = 0, Height = count.HasValue ? 29 : 32,
            Padding = new Thickness(8, 0, 8, 0),
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(item, title);
        ToolTipService.SetToolTip(item, title);
        bool canMove = count.HasValue && title is not ("すべて" or "未分類" or "無料") && workspace.CurrentSet == null;
        if (canMove) GenreDrop(item, title, workspace.IsWorld);
        parent.Items.Add(item);
        if (chips && count.HasValue)
        {
            var chip = new Microsoft.UI.Xaml.Controls.Primitives.ToggleButton { Content = $"{title}  {count}", Tag = title };
            chip.Click += (_, _) => { action(); SelectGenre(); };
            if (canMove) GenreDrop(chip, title, workspace.IsWorld);
            Chips.Children.Add(chip);
        }
        return item;
    }

    private void PickAvatars() => ShowPinEditor(EditAvatarPins);

    private async Task EditAvatarPins()
    {
        var owner = client;
        var pins = new List<string>(prefs.Avatars);
        var search = new TextBox { PlaceholderText = "アバター名で検索" };
        AutomationProperties.SetName(search, "アバター名で検索");
        var list = new StackPanel();
        var empty = Label(workspace.State.Avatars.Any(a => a.Owned) ? "該当するアバターがありません" : "所持アバターはまだありません。");
        var choices = workspace.State.Avatars.Where(a => a.Owned).Select(a =>
        {
            var item = new CheckBox { Content = a.Name, IsChecked = pins.Contains(a.Id) };
            item.Click += (_, _) =>
            {
                pins.Remove(a.Id);
                if (item.IsChecked == true) pins.Add(a.Id);
            };
            list.Children.Add(item);
            return item;
        }).ToArray();
        list.Children.Add(empty);
        void Filter()
        {
            var term = Workspace.Fold(search.Text.Trim());
            foreach (var item in choices)
                item.Visibility = If(Workspace.Fold((string)item.Content).Contains(term));
            empty.Visibility = If(choices.All(item => item.Visibility == Visibility.Collapsed));
        }
        search.TextChanged += (_, _) => Filter();
        Filter();
        var content = new StackPanel { Spacing = 8, MinWidth = 280 };
        content.Children.Add(search);
        content.Children.Add(new ScrollViewer { MaxHeight = 300, Content = list });
        var dialog = new ContentDialog
        {
            XamlRoot = XamlRoot, Title = "よく使うアバター", Content = content,
            PrimaryButtonText = "保存", CloseButtonText = "キャンセル"
        };
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return;
        if (owner == client && TrySavePins(pins, prefs.Projects)) Refresh();
    }

    private void Navigation()
    {
        if (genreDrag != null && !CurrentGenreDrag()) ClearProductDrag();
        BuildRail();
        var key = route.Kind switch
        {
            Screen.Avatar => Screen.Avatars,
            Screen.Set => Screen.Sets,
            Screen.Project when FromHistoryOverview => Screen.History,
            Screen.Project => Screen.Projects,
            _ => route.Kind
        };
        // Genre locations share the Assets route. A product detail link may
        // still carry the previous list filter, but is not itself a genre.
        var current = route.Kind == Screen.Assets && !ProductLink ? genrePins.GetValueOrDefault(workspace.Genre) : null;
        current ??= destinations.GetValueOrDefault(route) ?? destinations.GetValueOrDefault(new(key));
        if (!ReferenceEquals(Rail.SelectedItem, current))
        {
            selectingRailParent = true;
            try { Rail.SelectedItem = current; }
            finally { selectingRailParent = false; }
        }
        foreach (var (item, _, _, label) in railGraphics)
        {
            if (!item.SelectsOnInvoked) continue;
            bool selected = item == current;
            if (selected) item.Background = (Brush)Application.Current.Resources["SelectedBrush"];
            else item.ClearValue(BackgroundProperty);
            label.FontWeight = selected ? Microsoft.UI.Text.FontWeights.SemiBold : Microsoft.UI.Text.FontWeights.Normal;
        }
        if (!IsExplorer) return;
        // An asset avatar filter belongs to its own genre. Other genres and
        // their chips remain available even when no current row matches.
        var countAvatar = workspace.IsWorld ? workspace.Avatar : "";
        if (shownSource != workspace.Source || shownChips != chips || shownAvatar != countAvatar ||
            workspace.Genre.Length > 0 && !genreItems.ContainsKey(workspace.Genre) ||
            workspace.Genre != "未分類" && genreItems.ContainsKey("未分類") && !workspace.Source.Any(a => a.Genre == "未分類"))
        {
            shownSource = workspace.Source;
            shownAvatar = countAvatar;
            shownChips = chips;
            BuildGenres(countAvatar);
        }
        SelectGenre();
    }

    private void SelectGenre()
    {
        syncingGenres = true;
        try
        {
            Scopes.SelectedItem = scopeItems.GetValueOrDefault(workspace.Scope);
            Genres.SelectedItem = genreItems.GetValueOrDefault(workspace.Genre);
        }
        finally { syncingGenres = false; }
        foreach (var chip in Chips.Children.OfType<Microsoft.UI.Xaml.Controls.Primitives.ToggleButton>())
        {
            var genre = (string)chip.Tag;
            chip.IsChecked = genre == workspace.Genre || genre == "すべて" && workspace.Genre == "";
            if (chip.IsChecked == true && chip.IsLoaded) chip.StartBringIntoView();
        }
    }

    // Keep the ListView containers and their native focus/selection across width changes.
    private double genreOpacity = -1;
    private void ShowGenreText(double width, bool force = false)
    {
        var opacity = Math.Clamp((width - 98) / 58, 0, 1);
        if (!force && opacity == genreOpacity) return;
        genreOpacity = opacity;
        GenreTitle.Visibility = If(opacity > 0);
        GenreTitle.Opacity = opacity;
        foreach (var (label, strength) in genreLabels)
        {
            label.Visibility = If(opacity > 0);
            label.Opacity = strength * opacity;
        }
    }

    private void BuildGenres(string countAvatar)
    {
        genreLabels.Clear();
        Chips.Children.Clear();
        Scopes.Items.Clear();
        Genres.Items.Clear();
        scopeItems.Clear();
        genreItems.Clear();
        var items = countAvatar == "" ? workspace.Source :
            workspace.Source.Where(a => a.AvatarKeys.Contains(countAvatar)).ToArray();
        void StateLink(string title, string glyph, AssetScope scope) =>
            scopeItems[scope] = GenreLink(Scopes, title, glyph, () => ApplyScope(workspace.Scope == scope ? 0 : (int)scope));
        StateLink("最近見た項目", "\uE823", AssetScope.Recent);
        StateLink("未取得", "\uE896", AssetScope.Missing);
        StateLink("保存済み", "\uE73E", AssetScope.Saved);
        StateLink("更新あり", "\uE895", AssetScope.Updated);
        StateLink("手動分類", "\uE70F", AssetScope.Manual);
        genreItems[""] = GenreLink(Genres, "すべて", "\uE71D", () => SwitchGenre(""), items.Length);
        var counts = items.GroupBy(a => a.Genre).ToDictionary(group => group.Key, group => group.Count());
        var order = workspace.IsWorld ? workspace.State.WorldGenres : workspace.State.AssetGenres;
        var keys = order.Append("無料").Concat(counts.Keys);
        if (workspace.Genre == "未分類") keys = keys.Append("未分類");
        foreach (var genre in keys.Distinct())
        {
            var icon = GenreGlyph(genre);
            genreItems[genre] = GenreLink(Genres, genre, icon, () => SwitchGenre(genre), counts.GetValueOrDefault(genre));
        }
        ShowGenreText(GenreColumn.Width.Value, true);
        if (CurrentGenreDrag()) ShowOtherGenres();
    }
}
