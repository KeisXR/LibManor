using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
#if WINDOWS
using Microsoft.UI.Xaml.Media.Animation;
#endif

namespace LibManor;

public sealed partial class MainPage
{
    private bool maximized, chips;
    private Action? stopGenre;

    private void InitLayout()
    {
#if !WINDOWS
        TitleHeight.Height = new GridLength(52);
#endif
        InitFloating();
#if WINDOWS
        RailDivider.Loaded += (_, _) => TunePane();
#endif
        RailDivider.Bind(() => Rail.OpenPaneLength, v => { railWidth = Math.Clamp(v, 180, 360); Fit(); }, SavePreferences, 212);
        GenreDivider.Bind(() => GenreColumn.ActualWidth, v => { genreWidth = Math.Clamp(v, 160, 320); Fit(); }, SavePreferences, 200);
        InspectorGrip.Bind(() => Inspector.ActualWidth - 6, v => { prefs.PanelWidth = Math.Clamp(v, 240, 1600); Fit(); }, SavePreferences, 300, -1);
    }

#if WINDOWS
    // Preserve the native SplitView's clipping, bindings and selection behavior.
    // Only tune the two inline transitions when the installed template exposes them.
    private void TunePane()
    {
        if (Ancestor<SplitView>(RailDivider) is not { } split ||
            VisualTreeHelper.GetChildrenCount(split) == 0 ||
            VisualTreeHelper.GetChild(split, 0) is not FrameworkElement root) return;

        foreach (var group in VisualStateManager.GetVisualStateGroups(root))
        foreach (var transition in group.Transitions)
        {
            var timing = (transition.From, transition.To) switch
            {
                ("ClosedCompactLeft", "OpenInlineLeft") => PaneMotion.Open,
                ("OpenInlineLeft", "ClosedCompactLeft") => PaneMotion.Close,
                _ => default
            };
            if (timing == default || transition.Storyboard == null) continue;
            foreach (var animation in transition.Storyboard.Children.OfType<DoubleAnimationUsingKeyFrames>())
            foreach (var frame in animation.KeyFrames.OfType<SplineDoubleKeyFrame>())
            {
                // The content translation finishes 10 microseconds ahead of the clip in WinUI.
                var duration = TimeSpan.FromMilliseconds(timing.Milliseconds);
                if (animation.FillBehavior == FillBehavior.Stop) duration -= TimeSpan.FromTicks(100);
                frame.KeyTime = KeyTime.FromTimeSpan(duration);
                frame.KeySpline = new KeySpline
                {
                    ControlPoint1 = new(timing.X1, timing.Y1),
                    ControlPoint2 = new(timing.X2, 1)
                };
            }
        }
    }
#endif

    private void ToggleRail(object sender, RoutedEventArgs e)
    {
        if (!ready || Root.ActualWidth <= 860) return;
        railClosed = !railClosed;
        Fit(true);
        SchedulePreferences();
    }

    private void ToggleGenre(object sender, RoutedEventArgs e)
    {
        if (!ready) return;
        genreClosed = !genreClosed;
        Fit(true);
        SchedulePreferences();
    }

    private void Fit(bool animate = false, bool keepTiles = true)
    {
        double width = Root.ActualWidth;
        if (width <= 0) return;
        var position = keepTiles && grid && !WorldCards && !maximized && pendingFocus == null
            ? CapturePosition() : null;
        var layout = ShellLayout.Fit(width, railWidth, genreWidth, railClosed, genreClosed,
            IsExplorer, details, prefs.PanelWidth, maximized, floating);
        Brand.Visibility = If(width > 840);
        MainToggle.Visibility = If(width > 860 && TrialWelcome.Visibility != Visibility.Visible && !InRecovery);
        ToolTipService.SetToolTip(MainToggle, railClosed ? "サイドバーを開く" : "サイドバーを閉じる");
        GenreBox.Visibility = GenreDivider.Visibility = If(layout.Genre > 0);
        NarrowGenres.Visibility = If(layout.Chips);
        CompactGenres.Visibility = If(layout.CanCollapse);
        bool genreIcons = layout.Genre == 52;
        bool railIcons = layout.Left == 60;
        Scopes.Visibility = ScopeDivider.Visibility = If(!genreIcons && !workspace.IsWorld && !ProductLink);
        if (!railIcons) Rail.OpenPaneLength = layout.Left;
        Rail.IsPaneOpen = !railIcons;
        FitRail(railIcons);
        if (chips != layout.Chips)
        {
            chips = layout.Chips;
            Navigation();
        }
        RailDivider.IsHitTestVisible = RailDivider.IsTabStop = !railIcons;
        GenreDivider.IsHitTestVisible = GenreDivider.IsTabStop = !genreIcons;

        GenreGap.Width = new(layout.Genre == 0 ? 0 : 6);
        double g = GenreColumn.Width.Value;
        stopGenre?.Invoke();
        stopGenre = null;
        var timing = g < layout.Genre ? PaneMotion.Open : PaneMotion.Close;
        void Widths(double progress)
        {
            double size = progress == 1 ? layout.Genre : Math.Round(g + (layout.Genre - g) * timing.Progress(progress));
            if (GenreColumn.Width.Value != size) GenreColumn.Width = new(size);
            ShowGenreText(size);
        }
        if (animate && g > 0 && layout.Genre > 0 && g != layout.Genre)
            stopGenre = Motion.Run(timing.Milliseconds, Widths);
        else Widths(1);

        double panelWidth = layout.Panel + (maximized ? 0 : 6);
        InspectorColumn.Width = new(details && !layout.Overlay ? panelWidth : 0);
        // Keep messages above the actual content column. A maximized panel
        // covers Stage and must still leave its cancel and retry buttons reachable.
        var left = width - layout.List - InspectorColumn.Width.Value;
        Banners.Margin = new Thickness(Math.Max(0, left) + 24, 16, InspectorColumn.Width.Value + 24, 0);
        Inspector.Visibility = If(details);
        InspectorGrip.Visibility = If(!layout.Overlay);
        ExpandIcon.Glyph = maximized ? "\uE73F" : "\uE740";
        if (details) PlaceInspector(layout.Overlay && !maximized, panelWidth);
        Highlight(DetailsButton, ProductPreviewActive);
        if (WorldCards) RefreshWorldPreview();
        RefreshSearchPreview();
        ProductPreviewChanged?.Invoke();
        PanelLauncher.Visibility = If(!details && TrialWelcome.Visibility != Visibility.Visible);
        PanelLabel.Visibility = If(width > 940);
        FitColumns(layout.List - 36);
        if (position?.Anchor != null) RestorePosition(position);
    }

    private void FitColumns(double available)
    {
        if (available <= 0) return;
        var measure = ExplorerMeasure.Fit(available);
        explorerColumns.Apply(measure);
        Breadcrumb.FontSize = available > 540 ? 22 : 18;
        WorldManageLabel.Visibility = If(available > 540);
        Trail.FontSize = available > 540 ? 18 : 15;
        TargetLabel.Visibility = explorerColumns.ShowTarget;
        TargetLabel.Width = measure.Target;
        ShopLabel.Visibility = explorerColumns.ShowShop;
        ShopLabel.Width = measure.Shop;
        StatusLabel.Width = measure.Status;
        RowActionSpace.Width = explorerColumns.Actions;
        FilterText.Visibility = PinText.Visibility = If(available > 510);
        SearchColumn.Width = new GridLength(available <= 540 ? .42 : .36, GridUnitType.Star);
        PathColumn.Width = new GridLength(available <= 540 ? .58 : .64, GridUnitType.Star);
        bool stack = available <= 390;
        Grid.SetColumnSpan(ExplorerPath, stack ? 2 : 1);
        Grid.SetRow(ExplorerQuery, stack ? 1 : 0);
        Grid.SetColumn(ExplorerQuery, stack ? 0 : 1);
        Grid.SetColumnSpan(ExplorerQuery, stack ? 2 : 1);
        ExplorerHeading.RowSpacing = stack ? 4 : 0;
        Grid.SetColumnSpan(TargetAvatar, stack ? 2 : 1);
        Grid.SetRow(ClearFilterButton, stack ? 1 : 0);
        Grid.SetColumn(ClearFilterButton, stack ? 0 : 2);
        Grid.SetColumnSpan(ClearFilterButton, stack ? 3 : 1);
        ClearFilterButton.HorizontalAlignment = stack ? HorizontalAlignment.Right : HorizontalAlignment.Stretch;
        double pad = available <= 540 ? 4 : available <= 730 ? 6 : 9;
        foreach (var button in new[] { ImportButton, ListMode, GridMode, Filters, Pin, DetailsButton })
            button.Padding = new Thickness(pad, 4, pad, 4);
        FitTiles();
    }

    private void FitTiles()
    {
        if (!grid || Tiles.ItemsPanelRoot is not ItemsWrapGrid wrap || explorerColumns.CardWidth < 1) return;
        wrap.ItemWidth = explorerColumns.CardWidth + 12;
        // Card chrome 20, title 38, three metadata rows 60, gaps 30,
        // actions 30 and 12px between tracks.
        wrap.ItemHeight = explorerColumns.ArtHeight + 190;
    }

    private static void Highlight(Control button, bool selected)
    {
        if (selected) button.Background = (Brush)Application.Current.Resources["SelectedBrush"];
        else button.ClearValue(BackgroundProperty);
    }
}
