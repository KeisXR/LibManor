#if LIBMANOR_TRIAL_SMOKE
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

public sealed partial class MainPage
{
    // Measure independently of BrowseControls.CheckRowExit. Resolve the row's
    // current bounds in window coordinates after layout, not the exit event's
    // row-relative position. Only the in-flight probe owns the point.
    private static Func<bool?> ObserveExitAt(FrameworkElement region, Windows.Foundation.Point point)
    {
        var root = region.XamlRoot;
        return () =>
        {
            if (!region.IsLoaded || region.XamlRoot != root || root?.Content is not UIElement content)
                return false;
            var bounds = region.TransformToVisual(null).TransformBounds(
                new Windows.Foundation.Rect(0, 0, region.ActualWidth, region.ActualHeight));
            if (bounds.Width <= 0 || bounds.Height <= 0) return null;
            if (point.X < bounds.X || point.Y < bounds.Y ||
                point.X >= bounds.X + bounds.Width || point.Y >= bounds.Y + bounds.Height)
                return false;

            // A missing hit surface or a parent in place of a child is a
            // measurement gap, not proof that the pointer left the region.
            var first = VisualTreeHelper.FindElementsInHostCoordinates(point, content).FirstOrDefault();
            if (first == null) return null;
            for (DependencyObject? hit = first; hit != null; hit = VisualTreeHelper.GetParent(hit))
                if (hit == region) return true;
            for (var parent = VisualTreeHelper.GetParent(region); parent != null; parent = VisualTreeHelper.GetParent(parent))
                if (parent == first) return null;
            return false;
        };
    }

    private static Func<bool?> ObserveExit(FrameworkElement region, PointerRoutedEventArgs e) =>
        ObserveExitAt(region, e.GetCurrentPoint(null).Position);

    // Only in the isolated check build. Observe actual controls while a pointer
    // is over them. Retain only aggregate counts, never coordinates or content.
    private sealed class HoverCounter(string name)
    {
        internal const int WindowMs = 1500, LateMs = 300;
        private enum End { Complete, Left, Replaced, Interrupted }
        private int inputs, exits, frames, misses, unknown, shortVisits;
        private int lateFrames, lateMisses, completed, left, replaced, interrupted;
        private int exitFrames, exitMisses, gapFrames, gapMisses;
        internal string Label => $"{name}　入力 {inputs}・退出 {exits}・描画前に終了 {shortVisits}\n" +
            (frames == 0 ? $"未計測（判定外 {unknown}）" :
                $"{frames} フレーム・不一致 {misses}・判定外 {unknown}\n" +
                $"静止後　{lateFrames} フレーム・不一致 {lateMisses}") +
            $"\n退出通知後　領域内 {exitFrames}・不一致 {exitMisses} ／ 対象不明 {gapFrames}・不一致 {gapMisses}" +
            $"\n完了 {completed}・領域外 {left}・再割当／取外し {replaced}・中断 {interrupted}";

        internal Action Attach(FrameworkElement region, Control control)
        {
            long lastInput = 0;
            bool observing = false;
            Func<bool?>? verifyExit = null;
            bool afterExit = false;
            uint? owner = null;
            bool rendered = false;
            void Stop(End reason)
            {
                verifyExit = null;
                owner = null;
                if (!observing) return;
                observing = false;
                if (!rendered) shortVisits++;
                CompositionTarget.Rendering -= Observe;
                switch (reason)
                {
                    case End.Complete: completed++; break;
                    case End.Left: left++; break;
                    case End.Replaced: replaced++; break;
                    case End.Interrupted: interrupted++; break;
                }
            }
            void Moved(object sender, PointerRoutedEventArgs e)
            {
                if (owner != null && owner != e.Pointer.PointerId) return;
                if (e.Pointer.IsInContact || !control.IsEnabled ||
                    e.Pointer.PointerDeviceType == Microsoft.UI.Input.PointerDeviceType.Touch)
                {
                    Stop(End.Interrupted);
                    return;
                }
                inputs++;
                owner = e.Pointer.PointerId;
                lastInput = Environment.TickCount64;
                verifyExit = null;
                afterExit = false;
                if (!observing)
                {
                    observing = true;
                    rendered = false;
                    CompositionTarget.Rendering += Observe;
                }
            }
            void Observe(object? sender, object args)
            {
                if (!observing) return;
                if (!region.IsLoaded) { Stop(End.Replaced); return; }
                if (!control.IsEnabled) { Stop(End.Interrupted); return; }
                // Keep checking a missing surface for the rest of the bounded
                // visit. An actual sibling or an outside point ends it.
                if (verifyExit != null)
                {
                    var hit = verifyExit();
                    if (hit == false) { Stop(End.Left); return; }
                    if (hit == true) verifyExit = null;
                }
                rendered = true;
                long elapsed = Environment.TickCount64 - lastInput;
                bool? correct = null;
                if (VisualTreeHelper.GetChildrenCount(control) > 0)
                {
                    var root = VisualTreeHelper.GetChild(control, 0);
                    var palette = BrowseControls.SurfacePalette(control);
                    if (control is ListViewItem item && root is ListViewItemPresenter presenter)
                    {
                        var states = VisualStateManager.GetVisualStateGroups(presenter);
                        var state = states.FirstOrDefault(g => g.Name == "CommonStates")?.CurrentState?.Name;
                        if (state == null)
                            // The native presenter need not expose CommonStates.
                            // Both selected fills must agree and the template
                            // must let the presenter's selection show through.
                            correct = item.IsSelected
                                ? SelectedFills(item, presenter, palette)
                                : MatchesBackground(item, "SurfaceHoverColor", palette);
                        else
                            correct = state == "Normal" && !item.IsSelected
                                ? MatchesBackground(item, "SurfaceHoverColor", palette)
                                : (item.IsSelected ? state is "Selected" or "PointerOverSelected" : state == "PointerOver")
                                    && MatchesRowColor(item, presenter, state, palette);
                    }
                    else if (root is ContentPresenter { Background: SolidColorBrush fill } &&
                        palette["SurfaceHoverColor"] is Windows.UI.Color over)
                        correct = fill.Color == over && fill.Opacity == 1;
                }
                // Report ambiguous geometry separately. A background loss
                // during this interval must not inflate confirmed misses.
                if (verifyExit != null)
                {
                    gapFrames++;
                    if (correct == false) gapMisses++;
                }
                else if (correct == null) unknown++;
                else
                {
                    frames++;
                    if (correct == false) misses++;
                    if (afterExit)
                    {
                        exitFrames++;
                        if (correct == false) exitMisses++;
                    }
                    if (elapsed >= LateMs)
                    {
                        lateFrames++;
                        if (correct == false) lateMisses++;
                    }
                }
                // A fixed frame count can end before a tooltip appears, especially
                // on high-refresh displays. Detach once the stationary window ends.
                if (elapsed >= WindowMs) Stop(End.Complete);
            }
            region.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler(Moved), true);
            region.AddHandler(UIElement.PointerEnteredEvent, new PointerEventHandler(Moved), true);
            region.AddHandler(UIElement.PointerReleasedEvent, new PointerEventHandler(Moved), true);
            region.AddHandler(UIElement.PointerExitedEvent, new PointerEventHandler((_, e) =>
            {
                if (!observing || owner != e.Pointer.PointerId) return;
                exits++;
                afterExit = true;
                verifyExit = ObserveExit(region, e);
            }), true);
            region.AddHandler(UIElement.PointerCanceledEvent, new PointerEventHandler((_, _) => Stop(End.Interrupted)), true);
            region.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, _) => Stop(End.Interrupted)), true);
            region.Unloaded += (_, _) => Stop(End.Replaced);
            return () => Stop(End.Replaced);
        }
    }

    private static bool MatchesBackground(ListViewItem item, string brush, ResourceDictionary palette)
    {
        if (VisibleRowBackground(item, item.Background) is not SolidColorBrush { Opacity: 1 } actual) return false;
        return palette[brush] switch
        {
            Windows.UI.Color expected => actual.Color == expected,
            SolidColorBrush expected => actual.Color == expected.Color,
            _ => false
        };
    }

    private static bool SelectedFills(ListViewItem item, ListViewItemPresenter presenter, ResourceDictionary palette) =>
        VisibleRowBackground(item, null) == null &&
        MatchesRowColor(item, presenter, "Selected", palette) &&
        MatchesRowColor(item, presenter, "PointerOverSelected", palette);

    // The template grid is painted over the presenter. A stale hover fill can
    // hide a perfectly valid selection brush, even while the pointer is still.
    private static Brush? VisibleRowBackground(ListViewItem item, Brush? underneath)
    {
        var root = item.ContentTemplateRoot as Grid ?? item.Content as Grid;
        var front = root?.Background;
        return front is null or { Opacity: 0 } or SolidColorBrush { Color.A: 0 } ? underneath : front;
    }

    private static bool MatchesRowColor(ListViewItem item, ListViewItemPresenter presenter, string state,
        ResourceDictionary palette)
    {
        var brush = state switch
        {
            "PointerOver" => presenter.PointerOverBackground,
            "Pressed" => presenter.PressedBackground,
            "Selected" => presenter.SelectedBackground,
            "PointerOverSelected" => presenter.SelectedPointerOverBackground,
            _ => null
        };
        var key = state switch
        {
            "PointerOver" => "SurfaceHoverColor",
            "Pressed" => "SurfacePressedColor",
            _ => "SurfaceSelectedColor"
        };
        return VisibleRowBackground(item, brush) is SolidColorBrush { Opacity: 1 } fill &&
            palette[key] is Windows.UI.Color expected && fill.Color == expected;
    }
    private static readonly HoverCounter ProjectHover = new("プロジェクト");
    private readonly HoverCounter accountHover = new("接続欄"), assetHover = new("アセット");
    private int listSources, rowBindings;
    internal static void WatchProjectHover(Grid frame, Button button) => ProjectHover.Attach(frame, button);
    private void ObserveHover()
    {
        accountHover.Attach(ConnectionButton, ConnectionButton);
        Rows.RegisterPropertyChangedCallback(ItemsControl.ItemsSourceProperty, (sender, _) =>
        {
            if (Rows.ItemsSource != null) listSources++;
        });
        var observed = new System.Runtime.CompilerServices.ConditionalWeakTable<ListViewItem, Action>();
        Rows.ContainerContentChanging += (sender, args) =>
        {
            if (args.ItemContainer is not ListViewItem row || (!args.InRecycleQueue && args.Phase != 0)) return;
            if (!args.InRecycleQueue) rowBindings++;
            // End the old observation before the same control displays a different product.
            if (observed.TryGetValue(row, out var replaced)) replaced();
            else if (!args.InRecycleQueue) observed.Add(row, assetHover.Attach(row, row));
        };
    }

    // Simulate a popup still covering the row on its first hit test only.
    private static Func<bool?> ClosingOverlay()
    {
        int checks = 0;
        return () => ++checks > 1;
    }

    private static Func<bool?> SettlingLayout()
    {
        int checks = 0;
        return () => ++checks < 3 ? null : true;
    }

    // Exercise changes within the brush, without replacing Background. Only
    // touch the sample's private fill, never a shared or system resource.
    private static bool CheckHeldColor(FrameworkElement sample, Brush? value)
    {
        var palette = BrowseControls.SurfacePalette(sample);
        if (value is not SolidColorBrush brush || ReferenceEquals(brush, palette["SurfaceHoverBrush"]) ||
            palette["SurfaceHoverColor"] is not Windows.UI.Color expected || brush.Color != expected)
            return false;
        brush.Opacity = .5;
        brush.Color = Microsoft.UI.Colors.Transparent;
        return brush.Opacity == 1 && brush.Color == expected;
    }

    // The specimen uses identical templates, without sending pointer input
    // or changing the live controls. Observe the resolved brushes at render time.
    private static void CheckHoverFrames(Button sample, Button over, Button pressed, Button[] actions,
        ElementTheme theme, Button project, RowHover hover, TextBlock result, Action<int>? listFrame)
    {
        static Windows.UI.Color? Fill(Button target) =>
            VisualTreeHelper.GetChildrenCount(target) > 0 &&
            VisualTreeHelper.GetChild(target, 0) is ContentPresenter { Background: SolidColorBrush { Opacity: 1 } brush }
                ? brush.Color : null;
        var states = new[] { "Normal", "PointerOver", "Pressed", "PointerOver", "Normal" };
        const int hold = 12;
        int frame = -3, misses = 0, actionMisses = 0, projectMisses = 0, stale = 0, held = 0;
        Windows.UI.Color?[] resting = [];
        Windows.UI.Color? normal = null;
        Windows.UI.Color? hoverColor = null, pressedColor = null;
        var rowStates = new[] { "Normal", "PointerOver", "Normal", "PointerOver", "Normal" };
        var account = BrowseControls.KeepRowHover(sample, sample);
        void Stop()
        {
            CompositionTarget.Rendering -= Record;
            sample.Unloaded -= Unload;
        }
        void Unload(object sender, RoutedEventArgs args) => Stop();
        void Record(object? sender, object args)
        {
            if (frame < 0) { frame++; return; }
            listFrame?.Invoke(frame);
            if (frame == 0)
            {
                normal = Fill(sample);
                resting = actions.Select(Fill).ToArray();
                // Read the independent token rather than the button's own brush:
                // an already incorrect initial fill must also fail the check.
                if (Application.Current.Resources.ThemeDictionaries[theme == ElementTheme.Dark ? "Default" : "Light"]
                    is ResourceDictionary palette && palette["SurfaceSelectedColor"] is Windows.UI.Color selected)
                {
                    resting[1] = selected;
                    hoverColor = (Windows.UI.Color)palette["SurfaceHoverColor"];
                    pressedColor = (Windows.UI.Color)palette["SurfacePressedColor"];
                }
                else resting[1] = null;
            }
            int step = frame / hold;
            // Moving to a sibling returns the main button to Normal, but
            // does not leave the project frame. Exercise the production code.
            if (frame % hold == 0)
            {
                if (step is 1 or 2 or 3)
                {
                    if (step == 2) hover.Exit(1, SettlingLayout());
                    else hover.Enter(1);
                    if (step == 3) account.Exit(1, SettlingLayout());
                    else account.Enter(1);
                }
                else
                {
                    hover.Exit(1);
                    account.Exit(1);
                }
            }
            // A transient Normal after an internal exit must still look hot.
            // In the last step a late native hover must not relight either
            // surface once the pointer has already left its owner.
            if (frame % hold == 0 && (!VisualStateManager.GoToState(sample, step switch { 3 => "Normal", 4 => "PointerOver", _ => states[step] }, true) ||
                !VisualStateManager.GoToState(project, step == 4 ? "PointerOver" : rowStates[step], true) ||
                actions.Any(button => !VisualStateManager.GoToState(button, states[step], true))))
            {
                result.Text = "状態の切り替えに失敗しました";
                Stop();
                return;
            }
            var expected = step switch { 1 or 3 => hoverColor, 2 => pressedColor, _ => normal };
            var rowExpected = step is 1 or 2 or 3 ? hoverColor : normal;
            // Simulate a late style reset while the pointer is stationary.
            // Native PointerOver must not mask the fallback during this check.
            if (frame == 2 * hold + 5) project.ClearValue(Control.BackgroundProperty);
            if (frame == 3 * hold + 5) sample.ClearValue(Control.BackgroundProperty);
            if (frame == 2 * hold + 6 && CheckHeldColor(project, project.Background)) held++;
            if (frame == 3 * hold + 6 && CheckHeldColor(sample, sample.Background)) held++;
            if (step == 4 && (Fill(project) != normal || Fill(sample) != normal)) stale++;
            if (rowExpected == null || Fill(project) != rowExpected) projectMisses++;
            if (expected is not { A: 255 } || Fill(sample) != expected || normal == Fill(over)) misses++;
            for (int i = 0; i < actions.Length; i++)
            {
                var background = step == 2 ? Fill(pressed) : resting[i];
                if (background == null || Fill(actions[i]) != background) actionMisses++;
            }
            if (++frame < states.Length * hold) return;
            Stop();
            result.Text = $"接続欄　{frame} フレーム中、不一致 {misses} 件　ホバー {Fill(over)}\n" +
                $"行内操作　{actions.Length} 種 × {frame} フレーム中、不一致 {actionMisses} 件\n" +
                $"プロジェクト行 → 操作 → 行　{frame} フレーム中、不一致 {projectMisses} 件\n" +
                $"退出後の再点灯　{hold} フレーム中 {stale} 件・色と不透明度 {held}/2";
        }
        sample.Unloaded += Unload;
        CompositionTarget.Rendering += Record;
    }

    // The native container can return to Normal as an inline action takes
    // over. Check its template's fallback as well as its named state brushes.
    private Action<int> CheckListFrames(StackPanel samples)
    {
        var report = new TextBlock { Text = "アセット行を確認中…", FontSize = 12 };
        var list = new ListView { ItemContainerStyle = Rows.ItemContainerStyle,
            SelectionMode = ListViewSelectionMode.Extended, IsItemClickEnabled = true, Height = 88 };
        foreach (var resource in Rows.Resources) list.Resources[resource.Key] = resource.Value;
        ListViewItem AddRow(string label, out Button action)
        {
            action = new Button { Style = (Style)Resources["FileShortcutStyle"], Content = "Unity",
                HorizontalAlignment = HorizontalAlignment.Right, Margin = new Thickness(8, 0, 8, 0) };
            var content = new Grid { Style = (Style)Resources["RowHitSurface"] };
            content.Children.Add(new TextBlock { Text = label, Margin = new Thickness(10) });
            content.Children.Add(action);
            var item = new ListViewItem { Content = content };
            list.Items.Add(item);
            return item;
        }
        var row = AddRow("アセット行　行内操作中", out var action);
        var hover = BrowseControls.KeepItemHover(row);
        var reference = AddRow("比較用　同じ操作で背景を保持しない場合", out var otherAction);
        samples.Children.Add(list);
        samples.Children.Add(report);
        string[] states = ["Normal", "PointerOver", "Normal", "PointerOver", "Pressed",
            "Selected", "PointerOverSelected", "Selected", "Normal", "PointerOver"];
        const int hold = 6;
        int misses = 0, crossing = 0, baseline = 0, lostHits = 0, held = 0;
        void Record(int frame)
        {
            if (frame >= hold * states.Length) return;
            int step = frame / hold;
            string state = states[step];
            if (frame % hold == 0)
            {
                report.Text = $"アセット行　{state}　{frame} フレーム";
                if (step is 0 or 4 or 8 or 9) hover.Exit(1);
                else if (step == 2) hover.Exit(1, ClosingOverlay());
                else hover.Enter(1);
                row.IsSelected = step is 5 or 6 or 7;
                reference.IsSelected = row.IsSelected;
                if (!VisualStateManager.GoToState(row, state, true) ||
                    !VisualStateManager.GoToState(reference, state, true) ||
                    !VisualStateManager.GoToState(action, step is 2 or 7 ? "PointerOver" : "Normal", true) ||
                    !VisualStateManager.GoToState(otherAction, step is 2 or 7 ? "PointerOver" : "Normal", true))
                {
                    report.Text = $"アセット行　{state} に切り替えられません";
                    misses++;
                    return;
                }
            }
            var palette = BrowseControls.SurfacePalette(row);
            var expected = step == 2 ? "SurfaceHoverColor" : "PageBrush";
            if (frame == 2 * hold + 3) ((Grid)row.Content).ClearValue(Microsoft.UI.Xaml.Controls.Panel.BackgroundProperty);
            if (frame == 2 * hold + 4 && CheckHeldColor(row, ((Grid)row.Content).Background)) held++;
            bool Valid(ListViewItem item) => VisualTreeHelper.GetChildrenCount(item) > 0 &&
                VisualTreeHelper.GetChild(item, 0) is ListViewItemPresenter presenter &&
                (step == 9
                    ? presenter.PointerOverBackground is SolidColorBrush { Color.A: 0 } && MatchesBackground(item, "PageBrush", palette)
                    : item.IsSelected ? SelectedFills(item, presenter, palette)
                    : state == "Normal"
                    ? MatchesBackground(item, expected, palette)
                    : MatchesRowColor(item, presenter, state, palette) &&
                        (step is not (4 or 5 or 6 or 7) || ((Grid)item.Content).Background is SolidColorBrush { Color.A: 0 }));
            // Sample the same empty margin before and after each state change.
            // A null background makes the grid disappear from hit testing.
            var grid = (Grid)row.Content;
            var point = grid.TransformToVisual(null).TransformPoint(new Windows.Foundation.Point(5, grid.ActualHeight / 2));
            if (VisualTreeHelper.FindElementsInHostCoordinates(point, list).FirstOrDefault() != grid) lostHits++;
            if (!Valid(row)) { misses++; if (step == 2) crossing++; }
            if (!Valid(reference)) baseline++;
            if (frame + 1 < hold * states.Length) return;
            report.Text = $"アセット行　{frame + 1} フレーム中、不一致 {misses} 件（行内 {crossing} 件）・保持なし {baseline} 件\n" +
                $"行の余白で操作対象が変わったフレーム　{lostHits} 件・色と不透明度 {held}/1";
#if WINDOWS
            report.Text += "\nダイアログ内の行　判定範囲　一覧 " +
                (BrowseControls.HitRow(row, list, point) ? "内" : "外") + "・メイン画面 " +
                (BrowseControls.HitRow(row, XamlRoot.Content, point) ? "内" : "外");
#endif
            // Leave the boundary case on display for comparison after testing exit.
            hover.Enter(1);
            VisualStateManager.GoToState(action, "PointerOver", false);
            VisualStateManager.GoToState(otherAction, "PointerOver", false);
        }
        return Record;
    }

#if WINDOWS
    // Model a stationary pointer across a template replacement without
    // injecting any mouse input. Probe the actual WinUI row on each render.
    private async Task<string> CheckRebindSize()
    {
        var row = new ListViewItem { MinWidth = 0, Width = 96, HorizontalAlignment = HorizontalAlignment.Left,
            Content = new Grid { Style = (Style)Resources["RowHitSurface"] } };
        var line = new Grid { Height = 34, Width = 360, Background = (Brush)BrowseControls.SurfacePalette(row)["PageBrush"],
            HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center };
        var report = new TextBlock { Margin = new Thickness(110, 0, 0, 0), VerticalAlignment = VerticalAlignment.Center,
            FontSize = 12, Text = "行の再配置を確認中…" };
        line.Children.Add(row);
        line.Children.Add(report);
        // Production lists live under XamlRoot.Content. A ContentDialog opens
        // in a separate popup tree, which is outside the production hit test.
        Grid.SetRow(line, 1);
        var pointer = new HoverTransfer<Windows.Foundation.Point>(BrowseControls.NextRowFrame, _ => default);
        var hover = BrowseControls.KeepItemHover(row, pointer);
        var result = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        int empty = 0, restored = 0, frame = -3, lostAt = -1;
        bool startedOver = false;
        void Measure(object? sender, object args)
        {
            if (result.Task.IsCompleted || ++frame < 0 || !row.IsLoaded) return;
            if (frame == 0)
            {
                pointer.Move(uint.MaxValue, row.TransformToVisual(null).TransformPoint(new Windows.Foundation.Point(20, 14)));
                startedOver = BrowseControls.HitRow(row, XamlRoot.Content, pointer.Position);
                hover.Enter(uint.MaxValue);
                row.Width = 0;
                return;
            }
            if (!hover.Active && lostAt < 0) lostAt = frame;
            if (row.ActualWidth == 0)
            {
                if (++empty == 1)
                {
                    row.Content = new Grid { Style = (Style)Resources["RowHitSurface"] };
                    hover.Rebind();
                }
                if (empty == 6) row.Width = 96;
            }
            else if (empty >= 6) restored++;
            if (frame < 50 && restored < 5) return;
            bool endedOver = BrowseControls.HitRow(row, XamlRoot.Content, pointer.Position);
            bool held = startedOver && endedOver && lostAt < 0 && restored >= 5 &&
                ((Grid)row.Content).Background is SolidColorBrush brush &&
                brush.Color == (Windows.UI.Color)BrowseControls.SurfacePalette(row)["SurfaceHoverColor"];
            result.TrySetResult($"再配置　幅 0 が {empty} フレーム・背景の復帰 " +
                (held ? "成功" : $"失敗　位置 {startedOver} → {endedOver}・解除 {lostAt}・復帰 {restored}"));
        }
        Root.Children.Add(line);
        try
        {
            CompositionTarget.Rendering += Measure;
            if (await Task.WhenAny(result.Task, Task.Delay(5000)) != result.Task) return "再配置　描画待ちで時間切れ";
            return await result.Task;
        }
        finally
        {
            CompositionTarget.Rendering -= Measure;
            hover.Reset();
            pointer.Forget();
            Root.Children.Remove(line);
        }
    }

    // Exercise real SizeChanged and template rendering, separately from the
    // physical mouse counters. Keep the surrounding dialog at a fixed size.
    private Action<int> CheckDelayedSize(StackPanel samples)
    {
        var button = new Button { Style = ConnectionButton.Style, Content = "接続欄",
            MinWidth = 0, IsTabStop = false, IsHitTestVisible = false, HorizontalAlignment = HorizontalAlignment.Stretch };
        var surface = new Grid { Width = 96, HorizontalAlignment = HorizontalAlignment.Left };
        surface.Children.Add(button);
        var status = new TextBlock { Text = "寸法の復帰を確認中…", FontSize = 12,
            VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(110, 0, 0, 0) };
        var line = new Grid { Height = 36 };
        line.Children.Add(surface);
        line.Children.Add(status);
        samples.Children.Add(line);
        int resets = 0, probes = 0, zero = 0, nested = 0;
        var hover = BrowseControls.KeepRowHover(surface, button, on => { if (!on) resets++; });
        Action? cancel = null;
        bool complete = false;
        void Next(int frame)
        {
            if (complete) return;
            if (frame == 50)
            {
                complete = true;
                status.Text = $"失敗　幅 {surface.ActualWidth}・幅 0 が {zero} 回・判定 {probes}・描画 {nested}";
                surface.Width = 96;
                return;
            }
            if (frame == 0)
            {
                cancel = BrowseControls.NextRowFrame(() =>
                {
                    nested++;
                    cancel = BrowseControls.NextRowFrame(() => nested++);
                });
                hover.Enter(uint.MaxValue);
                surface.Width = 0;
            }
            else if (surface.ActualWidth == 0)
            {
                if (++zero == 1) hover.Exit(uint.MaxValue, () =>
                {
                    probes++;
                    return surface.ActualWidth == 0 ? null : true;
                });
                if (zero >= 6 && probes > 0) surface.Width = 96;
            }
            else if (zero >= 6 && probes >= 2)
            {
                bool painted = VisualTreeHelper.GetChildrenCount(button) > 0 &&
                    VisualTreeHelper.GetChild(button, 0) is ContentPresenter { Background: SolidColorBrush fill } &&
                    fill.Color == (Windows.UI.Color)BrowseControls.SurfacePalette(button)["SurfaceHoverColor"];
                status.Text = $"幅 0 が {zero} フレーム・解除 {resets} 回・復帰 " +
                    (painted && hover.Active && resets == 0 ? "成功" : "失敗") + $"・描画 {nested}/2";
                complete = true;
            }
        }
        line.Unloaded += (_, _) => cancel?.Invoke();
        return frame =>
        {
            try { Next(frame); }
            catch (Exception error)
            {
                complete = true;
                status.Text = $"描画 {frame}・判定 {probes}・{error.GetType().Name}";
            }
        };
    }
#endif

    private void HoverSamples(MenuFlyout menu) =>
        ActionItem(menu, "ホバーの配色見本", async () =>
        {
            var samples = new StackPanel { Spacing = 12, Width = 430 };
#if WINDOWS
            // Test the live navigation rail after the menu's dismiss layer is
            // gone, before the dialog installs its own blocking layer.
            await Task.Delay(300);
            if (!ConnectionButton.IsLoaded) return;
            var center = ConnectionButton.TransformToVisual(null).TransformPoint(
                new Windows.Foundation.Point(ConnectionButton.ActualWidth / 2, ConnectionButton.ActualHeight / 2));
            var content = XamlRoot.Content;
            bool inside = BrowseControls.HitRow(ConnectionButton, content, center);
            bool outside = BrowseControls.HitRow(ConnectionButton, content, new Windows.Foundation.Point(1, 1));
            samples.Children.Add(Paragraph($"接続欄の位置判定　中央 {(inside ? "内" : "外")}・左上 {(outside ? "内" : "外")}", 13));
            // Supply a parent-first result to the same resolver as ProbeRow.
            // Use the real rail hierarchy and keep this separate from pointer counts.
            bool? TestStack(params DependencyObject[] stack) =>
                RowHover.ResolveHit(ConnectionButton, stack, VisualTreeHelper.GetParent);
            bool stacked = TestStack(RailFoot) == null && TestStack(RailFoot, BridgeTitle) == true &&
                TestStack(RailFoot, RailVersion, BridgeTitle) == false && TestStack(RailVersion, ConnectionButton) == false;
            samples.Children.Add(Paragraph($"接続欄の親・子・隣接要素の判定見本　{(stacked ? "成功" : "失敗")}", 13));
            DependencyObject? Front(params DependencyObject[] stack) =>
                RowHover.FrontHit(stack, VisualTreeHelper.GetParent);
            bool replacement = Front(RailFoot, ConnectionButton, BridgeTitle) == BridgeTitle &&
                Front(BridgeTitle, ConnectionButton, RailFoot) == BridgeTitle &&
                Front(RailFoot, RailVersion, BridgeTitle) == RailVersion;
            samples.Children.Add(Paragraph($"行の再配置時の親子・隣接判定　{(replacement ? "成功" : "失敗")}", 13));
            var checkSize = CheckDelayedSize(samples);
            samples.Children.Add(Paragraph(await CheckRebindSize(), 13));
            if (!IsLoaded) return;
            if (!inside)
                samples.Children.Add(Paragraph("対象　" + string.Join("・", VisualTreeHelper.FindElementsInHostCoordinates(center, content)
                    .Take(5).Select(element => element.GetType().Name)), 12));
#endif
            var listFrame = CheckListFrames(samples);
#if WINDOWS
            listFrame += checkSize;
#endif
            foreach (var theme in new[] { ElementTheme.Dark, ElementTheme.Light })
            {
                var group = new StackPanel { RequestedTheme = theme, Spacing = 6, Padding = new Thickness(12) };
                group.Background = new SolidColorBrush(theme == ElementTheme.Dark ? Windows.UI.Color.FromArgb(255, 24, 24, 27) : Microsoft.UI.Colors.White);
                var labels = new[] { "通常", "ホバー", "押下" };
                var states = new[] { "Normal", "PointerOver", "Pressed" };
                var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
                group.Children.Add(Paragraph(theme == ElementTheme.Dark ? "ダーク" : "ライト", 15));
                foreach (var index in Enumerable.Range(0, labels.Length))
                {
                    var button = new Button { Content = labels[index], Width = 125, Height = 52,
                        Style = ConnectionButton.Style, CornerRadius = ConnectionButton.CornerRadius,
                        HorizontalContentAlignment = HorizontalAlignment.Center,
                        VerticalContentAlignment = VerticalAlignment.Center, IsHitTestVisible = false };
                    button.Loaded += (_, _) =>
                    {
                        if (index == 1) BrowseControls.KeepRowHover(button, button).Enter(1);
                        if (!VisualStateManager.GoToState(button, states[index], false)) button.Content = "未対応";
                    };
                    line.Children.Add(button);
                }
                group.Children.Add(line);
                var actions = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 6, IsHitTestVisible = false };
                foreach (var (label, key) in new[] { ("保存済み", "FileStatusAction"), ("Unity", "FileShortcutStyle"),
                    ("詳細", "RowAction"), ("導入済みアセット", "ProjectActionStyle") })
                    actions.Children.Add(new Button { Content = label, Padding = new Thickness(6, 2, 6, 2),
                        Style = (Style)(key == "ProjectActionStyle" ? Application.Current.Resources[key] : Resources[key]) });
                group.Children.Add(actions);
                var frame = new Grid { IsHitTestVisible = false };
                var project = new Button { Content = "プロジェクト行", Style = ConnectionButton.Style,
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Left,
                    Padding = new Thickness(8, 5, 8, 5) };
                frame.Children.Add(project);
                frame.Children.Add(new Button { Style = actions.Children.OfType<Button>().Last().Style,
                    Content = "導入済みアセット", HorizontalAlignment = HorizontalAlignment.Right });
                var hover = BrowseControls.KeepRowHover(frame, project);
                group.Children.Add(frame);
                var result = new TextBlock { Text = "背景色を確認中…", FontSize = 12 };
                group.Children.Add(result);
                group.Loaded += (_, _) => CheckHoverFrames((Button)line.Children[0], (Button)line.Children[1],
                    (Button)line.Children[2], actions.Children.Cast<Button>().ToArray(), theme, project, hover, result,
                    theme == ElementTheme.Dark ? listFrame : null);
                samples.Children.Add(group);
            }
            samples.Children.Add(Paragraph($"アセット一覧　表示元の設定 {listSources} 回・行の割り当て {rowBindings} 回", 13));
            samples.Children.Add(Paragraph("この起動中のポインター入力（背景色・行の表示状態）", 13));
            samples.Children.Add(Paragraph($"最後の入力から {HoverCounter.WindowMs} ms 計測。静止後は {HoverCounter.LateMs} ms 以降の内数です。", 12));
            samples.Children.Add(Paragraph(string.Join("\n\n", accountHover.Label, ProjectHover.Label, assetHover.Label), 13));
            await new ContentDialog { XamlRoot = XamlRoot, Title = "ホバーの配色見本",
                Content = new ScrollViewer { Content = samples, MaxHeight = 560 }, CloseButtonText = "閉じる" }.ShowAsync();
        });
}
#endif
