using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Text;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private readonly List<Panel> tabs = [];
    private string? editingSetId;
    private (bool Open, Panel? Tab, bool AddedPreview) beforeEdit;

    private static string TabName(Panel tab) => tab switch
    {
        Panel.Preview => "プレビュー", Panel.Files => "ファイル", _ => "セット"
    };

    private void RestoreTabs()
    {
        // A set id belongs to one library, even when another library was copied from it.
        browsedSetId = null;
        panelSetQuery = "";
        beforeEdit = default;
        details = prefs.PanelOpen;
        tabs.Clear();
        foreach (string key in prefs.PanelTabs ?? [])
            if (Enum.TryParse<Panel>(key, out var value) && Enum.IsDefined(value) && !tabs.Contains(value)) tabs.Add(value);
        if (prefs.PanelTabs == null) tabs.Add(Panel.Preview);
        panel = Enum.TryParse<Panel>(prefs.LastTab, out var last) && tabs.Contains(last) ? last : tabs.FirstOrDefault();
        tabButtons.Clear();
        Tabs.Children.Clear();
    }

    private void ToggleDetails(object sender, RoutedEventArgs e)
    {
        if (!ready) return;
        if (ReferenceEquals(sender, PanelLauncher))
        {
            if (details) CloseDetails(sender, e);
            else if (tabs.Count > 0) OpenPanel(panel);
            else { details = true; Fit(); DrawPanel(); SchedulePreferences(); }
            return;
        }
        // AssetsPage closes the panel without discarding its tabs. The world
        // preview toggle instead hands off to another tab when one is open.
        if (!ProductPreviewActive) OpenPanel(Panel.Preview);
        else if (ReferenceEquals(sender, WorldPreview) && tabs.Count > 1)
            RemoveTab(Panel.Preview, focusTab: false);
        else CloseDetails(sender, e);
    }
    private void CloseDetails(object sender, RoutedEventArgs e)
    {
        pendingFileTabFocus = null;
        var position = CapturePosition();
        maximized = details = false;
        SchedulePreferences();
        ClearLargePreview();
        Fit(keepTiles: false);
        if (!IsExplorer) { PanelLauncher.Focus(FocusState.Programmatic); return; }
        bool fromToolbar = ReferenceEquals(sender, DetailsButton) || ReferenceEquals(sender, WorldPreview);
        bool returnToRow = !fromToolbar && position?.Anchor is { } anchor &&
            (position.Focus || workspace.SelectedIds is [var id] && id == anchor.Id);
        if (!fromToolbar && !returnToRow)
            (WorldCards ? WorldPreview : DetailsButton).Focus(FocusState.Programmatic);
        if (position != null) RestorePosition(position with { Focus = returnToRow });
    }
    private void MaximizeDetails(object sender, RoutedEventArgs e)
    {
        maximized = !maximized;
        Fit();
    }
    private void OpenPanel(Panel tab, bool draw = true)
    {
        bool save = !details || panel != tab || !tabs.Contains(tab);
        if (!tabs.Contains(tab)) tabs.Add(tab);
        panel = tab;
        details = true;
        Fit();
        if (draw) DrawPanel();
        if (save) SchedulePreferences();
    }

    // Only the tab strip can skip a redraw. A file or preview command may
    // target a different product even when its tab is already active.
    private void SelectPanelTab(Panel tab, bool tabsChanged = false)
    {
        if (!details || panel != tab || !tabs.Contains(tab)) OpenPanel(tab);
        else if (tabsChanged) RenderTabs();
    }

    private static void ActionItem(MenuFlyout menu, string text, Action action, bool enabled = true)
    {
        var item = new MenuFlyoutItem { Text = text, IsEnabled = enabled };
        item.Click += (_, _) => action();
        menu.Items.Add(item);
    }

    private void AddTab(object sender, RoutedEventArgs e)
    {
        var menu = new MenuFlyout();
        int? enterFiles = null;
        foreach (var tab in Enum.GetValues<Panel>())
            ActionItem(menu, TabName(tab) + (tabs.Contains(tab) ? "　表示中" : ""), () =>
            {
                bool adding = tab == Panel.Files && !tabs.Contains(tab);
                SelectPanelTab(tab);
                if (adding) enterFiles = panelRevision;
            });
        // MenuFlyout restores focus to its owner on dismissal. Wait for that
        // restoration before entering a newly added tab. Reopening a tab
        // must not scroll its current results back to the search field.
        menu.Closed += (_, _) => DispatcherQueue.TryEnqueue(() =>
        {
            if (enterFiles == panelRevision && IsLoaded && NewTab.IsLoaded) EnterFileTab();
        });
        menu.ShowAt(NewTab);
    }
    private void PanelHeaderMenu(object sender, RightTappedRoutedEventArgs e)
    {
        if (sender is not FrameworkElement anchor || e.OriginalSource is not DependencyObject source ||
            Ancestor<Button>(source) != null) return;
        e.Handled = true;
        var menu = new MenuFlyout();
        if (FloatButton.Visibility == Visibility.Visible)
            ActionItem(menu, isFloating ? "右側に戻す" : "ウィンドウとして浮かせる", () => ToggleFloating(anchor, e));
        ActionItem(menu, maximized ? "全面表示をやめる" : "全面表示", () => MaximizeDetails(anchor, e));
        if (!isFloating && !maximized)
            ActionItem(menu, "幅をリセット", () => { prefs.PanelWidth = 300; Fit(); SchedulePreferences(); });
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "右パネルを閉じる", () => CloseDetails(anchor, e));
        menu.ShowAt(anchor, e.GetPosition(anchor));
    }
    private void RemoveTab(Panel tab, bool focusTab = true)
    {
        int index = tabs.IndexOf(tab);
        if (index < 0) return;
        if (tab == Panel.Preview) beforeEdit.AddedPreview = false;
        tabs.RemoveAt(index);
        if (tabs.Count == 0)
        {
            panel = Panel.Preview;
            Fit();
            DrawPanel();
            NewTab.Focus(FocusState.Keyboard);
        }
        else if (panel == tab) OpenPanel(tabs[Math.Min(index, tabs.Count - 1)]);
        else RenderTabs();
        if (focusTab) FocusTab(panel);
        SavePreferences();
    }
    private void FocusTab(Panel tab)
    {
        if (tabButtons.TryGetValue(tab, out var entry)) entry.Button.Focus(FocusState.Keyboard);
    }
    private void MoveTab(Panel tab, int destination)
    {
        if (destination < 0 || destination >= tabs.Count || !tabs.Contains(tab) || tabs[destination] == tab) return;
        tabs.Remove(tab);
        tabs.Insert(destination, tab);
        RenderTabs();
        SavePreferences();
        FocusTab(tab);
    }

    private void TabInput(Button button, Panel tab)
    {
        var menu = new MenuFlyout();
        ActionItem(menu, "タブを閉じる", () => RemoveTab(tab));
        if (tabs.Count > 1)
            ActionItem(menu, "他のタブを閉じる", () =>
            {
                tabs.RemoveAll(t => t != tab);
                if (tab != Panel.Preview) beforeEdit.AddedPreview = false;
                SelectPanelTab(tab, tabsChanged: true);
                FocusTab(tab);
                SavePreferences();
            });
        menu.Items.Add(new MenuFlyoutSeparator());
        ActionItem(menu, "左へ移動", () => MoveTab(tab, tabs.IndexOf(tab) - 1), tabs[0] != tab);
        ActionItem(menu, "右へ移動", () => MoveTab(tab, tabs.IndexOf(tab) + 1), tabs[^1] != tab);
        button.ContextFlyout = menu;
        bool moved = false;
        uint? pointer = null;
        int press = 0;
        Windows.Foundation.Point start = default;
        Border? marker = null;
        int shownGap = -1;
        int Gap(PointerRoutedEventArgs e)
        {
            // Fixed tabs cannot be detached. Releasing outside the window cancels the drag.
            var p = e.GetCurrentPoint(Root).Position;
            if (!(p.X >= 0 && p.X <= Root.ActualWidth && p.Y >= 0 && p.Y <= Root.ActualHeight) ||
                !tabButtons.TryGetValue(tab, out var source) || source.Button != button) return -1;
            var x = e.GetCurrentPoint(Tabs).Position.X;
            for (int i = 0; i < tabs.Count; ++i)
            {
                var frame = tabButtons[tabs[i]].Frame;
                if (x < frame.TransformToVisual(Tabs).TransformPoint(default).X + frame.ActualWidth / 2) return i;
            }
            return tabs.Count;
        }
        void Mark(int gap)
        {
            if (shownGap == gap) return;
            shownGap = gap;
            if (marker != null) marker.Visibility = Visibility.Collapsed;
            if (gap < 0) return;
            marker = tabButtons[tabs[Math.Min(gap, tabs.Count - 1)]].Marker;
            marker.Background = (Brush)Application.Current.Resources["LibManorIndicator"];
            marker.HorizontalAlignment = gap == tabs.Count ? HorizontalAlignment.Right : HorizontalAlignment.Left;
            marker.Visibility = Visibility.Visible;
        }
        void End()
        {
            pointer = null;
            Mark(-1);
            button.Opacity = 1;
            // Suppress only the click from this drag, never a later keyboard or UIA invoke.
            if (moved)
            {
                int completed = press;
                DispatcherQueue.TryEnqueue(() => { if (completed == press) moved = false; });
            }
        }
        button.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, e) =>
        {
            var point = e.GetCurrentPoint(Root);
            if (pointer != null || !point.Properties.IsLeftButtonPressed) return;
            ++press;
            pointer = e.Pointer.PointerId;
            moved = false;
            start = point.Position;
        }), true);
        button.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler((_, e) =>
        {
            if (pointer != e.Pointer.PointerId) return;
            var point = e.GetCurrentPoint(Root);
            if (!point.Properties.IsLeftButtonPressed) { End(); return; }
            var dx = point.Position.X - start.X;
            var dy = point.Position.Y - start.Y;
            if (!moved && dx * dx + dy * dy < 6 * 6) return;
            moved = true;
            button.Opacity = .72;
            Mark(Gap(e));
        }), true);
        button.AddHandler(UIElement.PointerReleasedEvent, new PointerEventHandler((_, e) =>
        {
            if (pointer != e.Pointer.PointerId) return;
            int gap = moved ? Gap(e) : -1;
            End();
            // The marker refers to a gap before the source tab is removed.
            if (gap >= 0) MoveTab(tab, gap > tabs.IndexOf(tab) ? gap - 1 : gap);
        }), true);
        button.AddHandler(UIElement.PointerCanceledEvent, new PointerEventHandler((_, e) =>
        {
            if (pointer == e.Pointer.PointerId) End();
        }), true);
        button.AddHandler(UIElement.PointerCaptureLostEvent, new PointerEventHandler((_, e) =>
        {
            // Button can release capture before our handled-events-too PointerReleased.
            int captured = press;
            if (pointer == e.Pointer.PointerId)
                DispatcherQueue.TryEnqueue(() => { if (captured == press && pointer != null) End(); });
        }), true);
        button.Unloaded += (_, _) => End();
        button.PreviewKeyDown += (_, e) =>
        {
            if (tab == Panel.Files && panel == tab && e.Key == VirtualKey.Down &&
                !e.Handled && !MultiKey() && !Down(VirtualKey.Menu) && !Down(VirtualKey.Shift))
            {
                e.Handled = FocusFileTabSearch();
                return;
            }
            if (e.Key == VirtualKey.Escape && pointer != null)
            {
                e.Handled = moved;
                End();
                button.ReleasePointerCaptures();
                return;
            }
            if (e.Key is VirtualKey.Home or VirtualKey.End)
            {
                var next = e.Key == VirtualKey.Home ? tabs[0] : tabs[^1];
                SelectPanelTab(next);
                FocusTab(next);
                e.Handled = true;
                return;
            }
            if (e.Key is not (VirtualKey.Left or VirtualKey.Right)) return;
            int index = tabs.IndexOf(tab) + (e.Key == VirtualKey.Left ? -1 : 1);
            if (Down(VirtualKey.Menu)) MoveTab(tab, index);
            else
            {
                index = (index + tabs.Count) % tabs.Count;
                SelectPanelTab(tabs[index]);
                FocusTab(tabs[index]);
            }
            e.Handled = true;
        };
        button.Click += (_, _) => { if (!moved) SelectPanelTab(tab); };
    }
    private readonly Dictionary<Panel, (Grid Frame, Button Button, TextBlock Label, Button Close, Border Marker)> tabButtons = [];

    private void ScrollPanelTabs(object sender, PointerRoutedEventArgs e)
    {
        var wheel = e.GetCurrentPoint(TabScroll).Properties;
        if (wheel.IsHorizontalMouseWheel || TabScroll.ScrollableWidth <= 0) return;
        double offset = Math.Clamp(TabScroll.HorizontalOffset - wheel.MouseWheelDelta / 2.0, 0, TabScroll.ScrollableWidth);
        if (Math.Abs(offset - TabScroll.HorizontalOffset) < .5) return;
        TabScroll.ChangeView(offset, null, null, true);
        e.Handled = true;
    }

    private void RenderTabs()
    {
        if (!Tabs.Children.Cast<Grid>().Select(b => (Panel)b.Tag).SequenceEqual(tabs))
        {
            tabButtons.Clear();
            Tabs.Children.Clear();
            foreach (var tab in tabs)
            {
                var glyph = new FontIcon { FontSize = 15, Glyph = tab switch
                {
                    Panel.Preview => "\uEB9F", Panel.Files => "\uE8B7", _ => "\uE8B3"
                }};
                var label = new TextBlock { Text = TabName(tab), FontSize = 13, VerticalAlignment = VerticalAlignment.Center,
                    TextTrimming = TextTrimming.CharacterEllipsis };
                var content = new Grid { ColumnSpacing = 6 };
                content.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                content.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
                content.Children.Add(glyph);
                Grid.SetColumn(label, 1);
                content.Children.Add(label);
                var button = new Button
                {
                    Content = content, Style = (Style)Resources["Quiet"], MinWidth = 0,
                    HorizontalAlignment = HorizontalAlignment.Stretch, Height = 32,
                    HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                var close = new Button
                {
                    Style = (Style)Resources["Quiet"], MinWidth = 0, Width = 22, Height = 22,
                    Padding = new(0), Margin = new(0,0,3,0), CornerRadius = new(11),
                    Content = new FontIcon { FontSize = 10, Glyph = "\uE711" }
                };
                close.Click += (_, _) => RemoveTab(tab);
                AutomationProperties.SetName(close, TabName(tab) + "のタブを閉じる");
                ToolTipService.SetToolTip(close, "タブを閉じる");
                var frame = new Grid { Tag = tab, CornerRadius = new(6), BorderThickness = new(1) };
                bool hovered = false;
                void ShowClose() => close.Opacity = hovered || panel == tab || close.FocusState != FocusState.Unfocused ? 1 : 0;
                frame.PointerEntered += (_, _) => { hovered = true; ShowClose(); };
                frame.PointerExited += (_, _) => { hovered = false; ShowClose(); };
                close.GotFocus += (_, _) => ShowClose();
                close.LostFocus += (_, _) => ShowClose();
                frame.ColumnDefinitions.Add(new ColumnDefinition { Width = new(1, GridUnitType.Star) });
                frame.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
                frame.Children.Add(button);
                Grid.SetColumn(close, 1);
                frame.Children.Add(close);
                var marker = new Border
                {
                    Width = 2, Margin = new(0, 5, 0, 5), CornerRadius = new(1),
                    Visibility = Visibility.Collapsed, IsHitTestVisible = false
                };
                Grid.SetColumnSpan(marker, 2);
                frame.Children.Add(marker);
                if (tab == Panel.Files) FileNavigationHelp(button, "ファイル　↓ で絞り込み、Ctrl+L でパスを選択、右クリックでタブを操作");
                else ToolTipService.SetToolTip(button, TabName(tab) + "　右クリックでタブを操作");
                TabInput(button, tab);
                tabButtons.Add(tab, (frame, button, label, close, marker));
                Tabs.Children.Add(frame);
            }
        }
        // The tab frames survive changes to the editing folder and library data.
        if (tabButtons.TryGetValue(Panel.Sets, out var setsTab)) BindSetsTabDrop(setsTab.Frame);
        FitTabs(Inspector.Width);
        DispatcherQueue.TryEnqueue(() =>
        {
            if (!details || !tabButtons.TryGetValue(panel, out var active)) return;
            active.Frame.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
        });
    }

    private void FitTabs(double width)
    {
        if (!double.IsFinite(width) || width <= 0) return;
        double innerWidth = width - 10 - (isFloating ? 2 : maximized ? 0 : 6);
        var buttonSize = innerWidth <= 360 ? 28 : 32;
        foreach (var action in PanelActions.Children.Cast<Button>().Append(NewTab))
        {
            action.MinWidth = 0;
            action.Width = action.Height = buttonSize;
            action.Padding = new(0);
        }
        int actions = 3 + (FloatButton.Visibility == Visibility.Visible ? 1 : 0);
        double space = Math.Max(36, innerWidth - actions * buttonSize - 8 - (isFloating ? 24 : 0));
        TabScroll.MaxWidth = space;
        var compact = innerWidth < 400;
        double available = space - Math.Max(0, tabs.Count - 1) * 4;
        foreach (var (tab, controls) in tabButtons)
        {
            var (frame, button, label, close, _) = controls;
            bool active = panel == tab;
            bool iconOnly = compact && !active;
            double preferred = 59 + TabName(tab).Length * 13;
            double room = compact ? available - 36 * (tabs.Count - 1) : available / Math.Max(1, tabs.Count);
            frame.Width = iconOnly ? 36 : Math.Clamp(room, active ? 92 : 96, preferred);
            frame.Background = active ? (Brush)Application.Current.Resources["PageBrush"] : null;
            frame.BorderBrush = active ? (Brush)Application.Current.Resources["RuleBrush"] : null;
            AutomationProperties.SetName(button, TabName(tab) + (active ? "、選択中" : ""));
            button.IsTabStop = active;
            button.Padding = iconOnly ? new(9,0,0,0) : new(8,0,2,0);
            label.FontWeight = active ? FontWeights.SemiBold : FontWeights.Normal;
            label.Visibility = close.Visibility = If(!iconOnly);
            close.Opacity = active || close.FocusState != FocusState.Unfocused ? 1 : 0;
        }
    }

    private void BeginEditing(AssetSet set, string? folderId = null, bool stayOnPage = false)
    {
        if (set.ReadOnly) return;
        if (stayOnPage)
        {
            // A menu can outlive the library snapshot that supplied its target.
            if (!workspace.State.Sets.Contains(set) ||
                folderId != null && !set.Folders.Any(f => f.Id == folderId)) return;
            if (editingSetId == set.Id && editingFolderId == folderId)
            {
                PinEditor();
                return;
            }
            if (editingSetId == null) KeepVisibleSelection();
        }
        if (editingSetId == null) beforeEdit = (details, tabs.Count == 0 ? null : panel, false);
        editingSetId = set.Id;
        editingFolderId = folderId;
        editUndo = null;
        SyncSetIndicator();
        SyncQuickActions();
        editorPinned = true;
        editorCollapsed = false;
        // Panel commands reuse the current results, selection and scroll position.
        if (!stayOnPage)
        {
            if (set.AvatarIds is [var id] && workspace.State.Avatars.FirstOrDefault(a => a.Id == id) is { } avatar)
            {
                if (route == new Route(Screen.Avatar, id)) Refresh();
                else OpenAvatar(avatar);
            }
            else if (!IsExplorer || workspace.CurrentSet != null || workspace.IsWorld) Navigate(new(Screen.Assets));
        }
        PinEditor();
    }

    private void PinEditor()
    {
        editorPinned = true;
        editorCollapsed = false;
        // Keep the user's active non-set tab. A temporary preview is removed on finish.
        var upper = panel != Panel.Sets && tabs.Contains(panel) ? panel :
            tabs.Contains(Panel.Preview) || !tabs.Contains(Panel.Files) ? Panel.Preview : Panel.Files;
        if (!tabs.Contains(upper)) beforeEdit.AddedPreview = true;
        OpenPanel(upper);
    }

    private void RestorePanelAfterEdit()
    {
        if (beforeEdit.AddedPreview) tabs.Remove(Panel.Preview);
        if (beforeEdit.Tab is { } prior && tabs.Contains(prior)) panel = prior;
        else if (!tabs.Contains(panel)) panel = tabs.FirstOrDefault();
        details = beforeEdit.Open;
        if (!details) maximized = false;
        beforeEdit = default;
        SchedulePreferences();
    }

    private void EndEditing()
    {
        if (editingSetId == null) return;
        editingSetId = null;
        editingFolderId = null;
        RestorePanelAfterEdit();
        SyncSetIndicator();
        SyncQuickActions();
        if (details) { Fit(); DrawPanel(); }
        else CloseDetails(Editing, new RoutedEventArgs());
        if (route.Kind is Screen.Set or Screen.Avatar) Refresh();
    }
}
