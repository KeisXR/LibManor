using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record ExplorerPosition(ExplorerAnchor? Anchor, double Offset, string? Cursor, bool Focus,
        string? AvatarKey = null);
    private DispatcherTimer? positionTimer;
    private ExplorerPosition? pendingPosition;
    private string? pendingFocus;
    private ScrollViewer? tileScroll;
    private ExplorerPosition? settledTiles;
    private double measuredRootWidth;

    private void InitExplorerPosition()
    {
        const string searchHelp = "↓ で選択中の 1 件または先頭の検索結果へ移動、Ctrl+F で検索欄へ戻る";
        foreach (var field in new[] { Search, WorldSearch })
        {
            AutomationProperties.SetHelpText(field, searchHelp);
            ToolTipService.SetToolTip(field, searchHelp);
            field.PreviewKeyDown += FocusExplorerResult;
        }
        Tiles.SizeChanged += (_, _) =>
        {
            var scroll = Scroller(Tiles);
            if (tileScroll == scroll) return;
            if (tileScroll != null) tileScroll.ViewChanged -= TileViewChanged;
            tileScroll = scroll;
            if (scroll != null) scroll.ViewChanged += TileViewChanged;
        };
        Explorer.AddHandler(UIElement.PointerWheelChangedEvent,
            new PointerEventHandler((_, _) => StopPositioning()), true);
        Explorer.AddHandler(UIElement.PointerPressedEvent,
            new PointerEventHandler((_, _) => StopPositioning()), true);
        Root.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler(RememberProductPress), true);
        Root.PreviewKeyDown += (_, e) =>
        {
            // Arrow repeats may arrive while the target container is still unrealized.
            if (pendingFocus == null || e.Key is not (VirtualKey.Up or VirtualKey.Down or VirtualKey.Left or VirtualKey.Right))
                StopPositioning();
        };
        Unloaded += (_, _) => StopPositioning();
    }

    // Use the same entry point as the tab stop on AssetsPage. The toolbar
    // stays reachable with Tab. Moving focus must not invoke the row or
    // narrow a multi-selection, especially while composing Japanese text.
    private void FocusExplorerResult(object sender, KeyRoutedEventArgs e)
    {
        if (e.Handled || e.Key != VirtualKey.Down || !ready || InRecovery || !IsExplorer || maximized ||
            !ReferenceEquals(sender, ExplorerSearch) || ExplorerSearch.FocusState == FocusState.Unfocused ||
            MultiKey() || Down(VirtualKey.Shift) || Down(VirtualKey.Menu) || ExplorerInput.Composing ||
            ExplorerSearch.Text != workspace.Query || rows.Count == 0 || ActiveList.ItemsSource != rows) return;
        e.Handled = true;
        FocusRow(workspace.SelectedIds is [var only] ? only : rows[0].Item.Id);
    }

    private void TileViewChanged(object? sender, ScrollViewerViewChangedEventArgs e)
    {
        if (e.IsIntermediate || positionTimer != null || Root.ActualWidth != measuredRootWidth) return;
        // FirstVisibleIndex can still refer to the previous frame on ViewChanged.
        DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, RememberTiles);
    }

    private void RememberTiles()
    {
        if (positionTimer != null || !IsExplorer || ActiveList != Tiles ||
            Root.ActualWidth != measuredRootWidth || Tiles.Visibility != Visibility.Visible) return;
        if (CapturePosition() is { Anchor: not null } position) settledTiles = position;
    }

    private void Resize(object sender, SizeChangedEventArgs e)
    {
        measuredRootWidth = e.NewSize.Width;
        if (!ready) return;
        // SizeChanged is raised after arrange. At this point the wrap grid can
        // already have twice as many columns as the one the reader last saw.
        var before = IsExplorer && ActiveList == Tiles && e.PreviousSize.Width != e.NewSize.Width
            ? pendingPosition ?? settledTiles : null;
        Fit(keepTiles: before == null);
        if (before != null && !maximized && (pendingFocus == null || pendingPosition != null))
            RestorePosition(before);
    }

    private void StopPositioning()
    {
        positionTimer?.Stop();
        positionTimer = null;
        pendingPosition = null;
        pendingFocus = null;
    }

    private ExplorerPosition? CapturePosition()
    {
        if (!ready || !IsExplorer || rows.Count == 0) return null;
        if (openingAvatarLink == null && pendingPosition != null) return pendingPosition;
        var list = ActiveList;
        if (!list.IsLoaded || list.ItemsPanelRoot is not { } panel || Scroller(list) is not { } scroll)
            return null;
        var viewport = scroll.ViewportHeight;
        ExplorerAnchor? anchor = null;
        int priority = -1;
        bool focus = false;
        // Visit only realized containers. A checked item outside the viewport must
        // not pull a reader back to a different part of the catalogue.
        foreach (var index in VisibleIndices(list, panel))
        {
            if (index < 0 || index >= rows.Count) continue;
            if (list.ContainerFromIndex(index) is not Control { ActualHeight: > 0 } container) continue;
            var row = rows[index];
            double y = container.TransformToVisual(scroll).TransformPoint(default).Y;
            double height = container.ActualHeight;
            if (y >= viewport || y + height <= 0) continue;
            // A link inside an unselected product has its own focus. Keep the
            // product selection and the range cursor independent of that link.
            if (openingAvatarLink is { } link && ReferenceEquals(link.Row, row))
                return new(new(row.Item.Id, index, y, height, viewport), scroll.VerticalOffset, cursor, true, link.Key);
            bool fully = y >= -1 && y + height <= viewport + 1;
            bool keyboard = container.FocusState == FocusState.Keyboard;
            int rank = keyboard ? 5 : workspace.IsSelected(row.Item.Id) ? (cursor == row.Item.Id ? 4 : 3)
                : fully ? 2 : y <= 0 ? 1 : 0;
            if (rank < priority || rank == priority && anchor != null && index >= anchor.Index) continue;
            priority = rank;
            anchor = new(row.Item.Id, index, y, height, viewport);
            focus = keyboard;
        }
        return new(anchor, scroll.VerticalOffset, cursor, focus);
    }

    private static IEnumerable<int> VisibleIndices(ListViewBase list, Microsoft.UI.Xaml.Controls.Panel panel)
    {
#if WINDOWS
        var (first, last) = panel switch
        {
            ItemsStackPanel stack => (stack.FirstVisibleIndex, stack.LastVisibleIndex),
            ItemsWrapGrid wrap => (wrap.FirstVisibleIndex, wrap.LastVisibleIndex),
            _ => (-1, -1)
        };
        if (first >= 0 && last >= first)
        {
            for (int i = first; i <= last; ++i) yield return i;
            yield break;
        }
#endif
        // Uno doesn't implement the WinUI panel's visible index properties.
        foreach (var child in panel.Children)
            if (child is ListViewItem or GridViewItem) yield return list.IndexFromContainer(child);
    }

    // Capture before an extra toolbar takes height away from the results.
    // Do not scroll to an offscreen check or take focus from the filters.
    private void KeepVisibleSelection()
    {
        if (positionTimer != null || CapturePosition() is not { Anchor: { } anchor } position ||
            !workspace.IsSelected(anchor.Id)) return;
        PositionList(anchor.Index, position with { Focus = false }, focus: false);
    }

    private void RestorePosition(ExplorerPosition? position)
    {
        cursor = position?.Cursor is { } id && rows.Any(row => row.Item.Id == id) ? id : null;
        if (rows.Count == 0) return;
        if (position == null)
        {
            settledTiles = null;
            CurrentScroll()?.ChangeView(null, 0, null, true);
            return;
        }
        var anchor = position.Anchor;
        int index = anchor?.Resolve(rows.Count, i => rows[i].Item.Id) ?? -1;
        PositionList(index, position, position.Focus && index >= 0 && rows[index].Item.Id == anchor?.Id);
    }

    private static bool FocusAvatarLink(Control container, AssetRow row, string? key)
    {
        if (string.IsNullOrEmpty(key) || !row.HasTarget || !row.Item.AvatarKeys.Contains(key)) return false;
        // The order of linked avatars may have changed while the page was away.
        // Only visit the one realized product, after its template has been laid out.
        bool first = row.Item.AvatarKeys[0] == key;
        bool TryFocus(DependencyObject element)
        {
            if (element is FrameworkElement { Visibility: Visibility.Collapsed }) return false;
            if (element is Button button)
                return button.IsEnabled && button.IsTabStop && button.ActualWidth > 0 &&
                    ReferenceEquals(button.DataContext, row) &&
                    (first ? button.Name is "RowAvatarLink" or "TileAvatarLink"
                           : AutomationProperties.GetName(button) == row.MoreTargetHint) &&
                    button.Focus(FocusState.Keyboard);
            for (int i = 0; i < VisualTreeHelper.GetChildrenCount(element); i++)
                if (TryFocus(VisualTreeHelper.GetChild(element, i))) return true;
            return false;
        }
        return TryFocus(container);
    }

    private void FocusRow(string? id, bool center = false)
    {
        if (rows.Count == 0) { ExplorerSearch.Focus(FocusState.Keyboard); return; }
        int index = -1;
        for (int i = 0; i < rows.Count; i++)
            if (rows[i].Item.Id == id) { index = i; break; }
        if (index < 0) index = CapturePosition()?.Anchor?.Index ?? 0;
        index = Math.Clamp(index, 0, rows.Count - 1);
        cursor = rows[index].Item.Id;
        PositionList(index, null, focus: true, center);
    }

    // A new view may have neither an extent nor a container yet. Ask WinUI to
    // realize the item, then correct using the measured row, including variable
    // height world cards. As in viewState.ts, abandon a stale request on input.
    private void PositionList(int index, ExplorerPosition? position, bool focus, bool center = false)
    {
        StopPositioning();
        var list = ActiveList;
        var source = rows;
        var item = index >= 0 ? source[index] : null;
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(50) };
        var deadline = Environment.TickCount64 + 2000;
        positionTimer = timer;
        pendingPosition = position;
        pendingFocus = focus ? item?.Item.Id : null;
        if (list == Tiles && position != null) settledTiles = position;
        long nextRequest = 0;
        bool aligned = false;
        void Apply()
        {
            if (timer != positionTimer) return;
            if (!IsExplorer || list != ActiveList || rows != source || Environment.TickCount64 >= deadline)
            {
                StopPositioning();
                return;
            }
            if (!list.IsLoaded || list.ActualHeight < 1 || Scroller(list) is not { ViewportHeight: > 0 } scroll) return;
            if (item == null)
            {
                double offset = position?.Offset ?? 0;
                scroll.ChangeView(null, Math.Min(offset, scroll.ScrollableHeight), null, true);
                if (scroll.ScrollableHeight >= offset) StopPositioning();
                return;
            }
            var container = list.ContainerFromIndex(index) as Control;
            double top = container?.TransformToVisual(scroll).TransformPoint(default).Y ?? 0;
            double height = container?.ActualHeight ?? 0, viewport = scroll.ViewportHeight;
            // A focused, virtualized item can retain a container parked outside
            // the layout. Never use its transform as a scroll delta. First bring
            // the new grid track into view, then measure the real container.
            if (container == null || height <= 0 || top >= viewport || top + height <= 0)
            {
                aligned = false;
                if (Environment.TickCount64 >= nextRequest)
                {
#if WINDOWS
                    if (list == Tiles && Tiles.ItemsPanelRoot is ItemsWrapGrid { ItemHeight: > 0 } wrap &&
                        explorerColumns.Columns > 0 && scroll.ScrollableHeight > 0)
                    {
                        double track = index / explorerColumns.Columns * wrap.ItemHeight + Tiles.Padding.Top;
                        double at = position?.Anchor?.TargetTop(wrap.ItemHeight, viewport) ??
                            (center ? (viewport - wrap.ItemHeight) / 2 :
                             track < scroll.VerticalOffset ? 0 : viewport - wrap.ItemHeight);
                        scroll.ChangeView(null, Math.Clamp(track - at, 0, scroll.ScrollableHeight), null, true);
                    }
                    else
#endif
                        list.ScrollIntoView(item);
                    nextRequest = Environment.TickCount64 + 200;
                }
                return;
            }
            double target = position?.Anchor?.TargetTop(height, viewport)
                ?? (center ? Math.Max(0, (viewport - height) / 2) : Math.Clamp(top, 0, Math.Max(0, viewport - height)));
            double offsetNow = scroll.VerticalOffset;
            double next = Math.Clamp(offsetNow + top - target, 0, scroll.ScrollableHeight);
            if (Math.Abs(next - offsetNow) > 1)
            {
                aligned = false;
                scroll.ChangeView(null, next, null, true);
                return;
            }
            // Closing the inspector changes the tile width, then WinUI reflows
            // the columns on the next layout pass. The old row may still be
            // perfectly aligned in the first pass. Never delay simple arrows.
            if (position != null && !aligned) { aligned = true; return; }
            StopPositioning();
            if (focus && !FocusAvatarLink(container, item, position?.AvatarKey)) container.Focus(FocusState.Keyboard);
            if (list == Tiles && rows == source)
                settledTiles = new(new(item.Item.Id, index, top, height, viewport), offsetNow, cursor, focus);
        }
        timer.Tick += (_, _) => Apply();
        timer.Start();
        DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, Apply);
    }
}
