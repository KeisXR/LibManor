using System.Globalization;
using Microsoft.UI.Text;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Documents;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;
using Windows.UI;

namespace LibManor;

internal static class BrowseControls
{
    internal static readonly CultureInfo Japanese = CultureInfo.GetCultureInfo("ja-JP");
    internal static readonly StringComparer Names = StringComparer.Create(Japanese, CompareOptions.NumericOrdering);
    internal static readonly GridLength Star = new(1, GridUnitType.Star);
    internal static SolidColorBrush Ink(byte opacity) => new(Color.FromArgb(opacity, 128, 128, 128));

    // Match the template's ThemeResource even when the window and the control
    // use different themes. Application.Resources alone resolves the wrong
    // palette when the button returns to Normal under a sibling action.
#if WINDOWS
    private static readonly Windows.UI.ViewManagement.AccessibilitySettings Accessibility = new();
#endif
    internal static ResourceDictionary SurfacePalette(FrameworkElement element)
    {
        var resources = Application.Current.Resources;
        string key = element.ActualTheme == ElementTheme.Light ? "Light" : "Default";
#if WINDOWS
        if (Accessibility.HighContrast) key = "HighContrast";
#endif
        return resources.ThemeDictionaries[key] as ResourceDictionary ?? resources;
    }

    // Freeze the control's own theme color for this visit. A shared theme
    // brush can change in place without raising BackgroundProperty. Do not
    // change that resource or other controls that are using it.
    private sealed class HoverFill : IDisposable
    {
        internal readonly SolidColorBrush Brush;
        private readonly Color expected;
        private readonly long colorToken, opacityToken;
        private bool watching;

        internal HoverFill(FrameworkElement surface)
        {
            var palette = SurfacePalette(surface);
#if WINDOWS
            // Preserve live system color changes in a contrast theme.
            if (Accessibility.HighContrast)
            {
                Brush = (SolidColorBrush)palette["SurfaceHoverBrush"];
                return;
            }
#endif
            expected = (Color)palette["SurfaceHoverColor"];
            Brush = new SolidColorBrush(expected);
            watching = true;
            colorToken = Brush.RegisterPropertyChangedCallback(SolidColorBrush.ColorProperty, Restore);
            opacityToken = Brush.RegisterPropertyChangedCallback(SolidColorBrush.OpacityProperty, Restore);
        }

        private void Restore(DependencyObject sender, DependencyProperty property)
        {
            if (!watching) return;
            if (Brush.Color != expected) Brush.Color = expected;
            if (Brush.Opacity != 1) Brush.Opacity = 1;
        }

        public void Dispose()
        {
            if (!watching) return;
            watching = false;
            Brush.UnregisterPropertyChangedCallback(SolidColorBrush.ColorProperty, colorToken);
            Brush.UnregisterPropertyChangedCallback(SolidColorBrush.OpacityProperty, opacityToken);
        }
    }

#if WINDOWS
    // Project pages and virtualized lists both replace hovered rows. Descendant
    // exits (e.g. crossing a button) do not mean the pointer left the list.
    internal static void WatchHoverBoundary(FrameworkElement host,
        HoverTransfer<Windows.Foundation.Point> pointer, Func<bool>? current = null)
    {
        bool IsCurrent() => current == null || current();
        host.RegisterPropertyChangedCallback(UIElement.VisibilityProperty, (_, _) =>
        {
            if (IsCurrent() && host.Visibility != Visibility.Visible) pointer.Forget();
        });
        host.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler((_, e) =>
        {
            // A row can be waiting for its template after transfer has ended.
            // A move over a gap must invalidate that position too.
            if (pointer.HasPosition && IsCurrent())
                pointer.CheckMove(e.Pointer.PointerId, e.GetCurrentPoint(null).Position);
        }), true);
        host.AddHandler(UIElement.PointerExitedEvent, new PointerEventHandler((_, e) =>
        {
            if (IsCurrent() && host.IsLoaded && RowBounds(host, e) == false) pointer.Forget(e.Pointer.PointerId);
        }), true);
        void Cancel(object sender, PointerRoutedEventArgs e)
        {
            if (IsCurrent()) pointer.Forget(e.Pointer.PointerId);
        }
        host.AddHandler(UIElement.PointerCanceledEvent, new PointerEventHandler(Cancel), true);
        host.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler(Cancel), true);
    }

    // Install once per virtualized container. A recycled item must not
    // transfer its hover to a different product or leave it on the old root.
    internal static void KeepListHover(ListViewBase list)
    {
        // WinUI can still report PointerOver for the old container as the
        // mouse enters a child or a recycled row. Only the content grid paints
        // the unselected hover. Leave selection, press and focus to WinUI.
        var key = list is GridView ? "GridViewItemBackgroundPointerOver" : "ListViewItemBackgroundPointerOver";
        list.Resources[key] = new SolidColorBrush(Microsoft.UI.Colors.Transparent);
        var tracked = new System.Runtime.CompilerServices.ConditionalWeakTable<SelectorItem, RowHover>();
        (RowHover? Row, bool Realizing) HitReplacement(Windows.Foundation.Point point)
        {
            if (!list.IsLoaded || !list.IsEnabled || list.XamlRoot?.Content is not UIElement content) return default;
            // Only the topmost visual counts. Never look through a popup or
            // restore a highlight in a different list after navigation.
            var hit = RowHover.FrontHit<DependencyObject>(
                VisualTreeHelper.FindElementsInHostCoordinates(point, content), VisualTreeHelper.GetParent);
            SelectorItem? item = null;
            for (; hit != null && hit is not ListViewBase; hit = VisualTreeHelper.GetParent(hit))
                if (hit is SelectorItem candidate) item = candidate;
            if (hit != list) return default;
            // The panel can be laid out one frame before the replacement
            // container exists. Only a pending recycle can reach this probe.
            if (item == null) return (null, list.Items.Count != 0);
            if (!item.IsEnabled) return default;
            if (!tracked.TryGetValue(item, out var target)) return (null, true);
            if (!item.IsLoaded) return (target, true);
            return list.IndexFromContainer(item) >= 0 ? (target, false) : (null, true);
        }
        var pointer = new HoverTransfer<Windows.Foundation.Point>(NextRowFrame, HitReplacement);
        WatchHoverBoundary(list, pointer);
        list.Unloaded += (_, _) => pointer.Forget();
        RowHover Create(SelectorItem row) => KeepItemHover(row, pointer);
        list.ContainerContentChanging += (_, args) =>
        {
            if (args.ItemContainer is not SelectorItem item) return;
            if (args.InRecycleQueue)
            {
                if (tracked.TryGetValue(item, out var hover))
                {
                    pointer.Recycle(hover);
                    hover.Reset();
                }
            }
            else if (args.Phase == 0)
                tracked.GetValue(item, Create).Rebind();
        };
    }

    internal static RowHover KeepItemHover(SelectorItem item, HoverTransfer<Windows.Foundation.Point>? pointer = null)
    {
        // The native presenter can keep the old resting fill even after
        // item.Background changes. Paint only the unselected content surface.
        Grid? painted = null;
        RowHover? hover = null;
        HoverFill? fill = null;
        long? watching = null;
        // Reapplying a template can replace its grid without recycling the
        // container or moving the pointer. Rebind checks the hit after layout.
        void Removed(object sender, RoutedEventArgs args)
        {
            if (ReferenceEquals(sender, painted) && item.IsLoaded && !item.IsSelected) hover?.Rebind();
        }
        void Paint(bool active)
        {
            var root = active && !item.IsSelected ? item.ContentTemplateRoot as Grid ?? item.Content as Grid : null;
            if (painted != root)
            {
                if (painted != null) painted.Unloaded -= Removed;
                if (watching is long token) painted?.UnregisterPropertyChangedCallback(Panel.BackgroundProperty, token);
                watching = null;
                painted?.ClearValue(Panel.BackgroundProperty);
                if (root != null) root.Unloaded += Removed;
            }
            painted = root;
            fill?.Dispose();
            fill = null;
            if (root == null) return;
            fill = new HoverFill(item);
            root.Background = fill.Brush;
            // A template can restore its resting brush without routing a
            // pointer move. Watch only the current unselected content root.
            watching ??= root.RegisterPropertyChangedCallback(Panel.BackgroundProperty, (sender, _) =>
            {
                if (sender == painted && painted != null && !item.IsSelected && fill != null &&
                    painted.Background != fill.Brush) painted.Background = fill.Brush;
            });
        }
        void CheckSurface()
        {
            if (item.IsSelected) return;
            var root = item.ContentTemplateRoot as Grid ?? item.Content as Grid;
            if (root != painted || root?.Background != fill?.Brush) Paint(true);
        }
        hover = WatchRowHover(item, item, Paint, pointer, CheckSurface);
        item.RegisterPropertyChangedCallback(SelectorItem.IsSelectedProperty, (_, _) => Paint(hover.Active));
        item.AddHandler(UIElement.PointerPressedEvent, new PointerEventHandler((_, e) =>
        {
            // Pressing a shortcut only presses that button, not the whole row.
            for (var child = e.OriginalSource as DependencyObject; child != null && child != item;
                child = VisualTreeHelper.GetParent(child))
                if (child is ButtonBase) return;
            hover.Reset();
        }), true);
        return hover;
    }

    // LayoutUpdated is window-wide. Listen only while the hovered container
    // is missing its template, and detach before touching the new background.
    private static Action? WaitForTemplate(SelectorItem item, Action ready)
    {
        bool Missing() => item.ContentTemplateRoot == null && item.Content is not Grid;
        if (!Missing()) return null;
        bool pending = true;
        void Cancel()
        {
            if (!pending) return;
            pending = false;
            item.LayoutUpdated -= Updated;
        }
        void Updated(object? sender, object args)
        {
            if (!pending || Missing()) return;
            Cancel();
            ready();
        }
        item.LayoutUpdated += Updated;
        return Cancel;
    }
#endif

    // Keep the surface hot across sibling buttons and transient internal exits.
    // The template still owns press, keyboard focus and disabled states.
    internal static RowHover KeepRowHover(FrameworkElement frame, Button surface, Action<bool>? changed = null,
        HoverTransfer<Windows.Foundation.Point>? pointer = null)
    {
        HoverFill? fill = null;
        long? watching = null;
        void RestoreFill()
        {
            if (fill != null && surface.IsEnabled && surface.Background != fill.Brush) surface.Background = fill.Brush;
        }
        return WatchRowHover(frame, surface, active =>
        {
            fill?.Dispose();
            fill = null;
            if (active)
            {
                fill = new HoverFill(surface);
                surface.Background = fill.Brush;
                watching ??= surface.RegisterPropertyChangedCallback(Control.BackgroundProperty, (_, _) => RestoreFill());
            }
            else
            {
                if (watching is long token) surface.UnregisterPropertyChangedCallback(Control.BackgroundProperty, token);
                watching = null;
                surface.ClearValue(Control.BackgroundProperty);
            }
            changed?.Invoke(active);
        }, pointer, checkSurface: RestoreFill);
    }

    internal static Func<bool?>? CheckRowExit(FrameworkElement frame, PointerRoutedEventArgs e)
    {
#if WINDOWS
        var root = frame.XamlRoot;
        if (root == null || (frame.IsLoaded && RowBounds(frame, e) == false)) return null;
        var point = e.GetCurrentPoint(null).Position;
        return () =>
        {
            if (frame.XamlRoot != root || root.Content is not UIElement content) return false;
            if (!frame.IsLoaded || frame.ActualWidth <= 0 || frame.ActualHeight <= 0) return null;
            return ProbeRow(frame, content, point);
        };
#else
        if (!frame.IsLoaded || !Inside(frame, e)) return null;
        return static () => false;
#endif
    }

#if WINDOWS
    // Listen outside the row only while its hit surface is missing. A real
    // move away, a press or a window exit invalidates the captured point.
    private static Action? WaitForRowSize(FrameworkElement frame, uint id, Windows.Foundation.Point point,
        Action ready, Action abandoned)
    {
        if (!frame.IsLoaded || frame.Visibility != Visibility.Visible ||
            (frame.ActualWidth > 0 && frame.ActualHeight > 0) ||
            frame.XamlRoot?.Content is not FrameworkElement root) return null;
        bool pending = true;
        PointerEventHandler move = (_, e) =>
        {
            if (pending && e.Pointer.PointerId == id && !e.GetCurrentPoint(null).Position.Equals(point)) abandoned();
        };
        PointerEventHandler leave = (_, e) =>
        {
            if (pending && e.Pointer.PointerId == id && !Inside(root, e)) abandoned();
        };
        PointerEventHandler cancel = (_, e) =>
        {
            if (pending && e.Pointer.PointerId == id) abandoned();
        };
        void Cancel()
        {
            if (!pending) return;
            pending = false;
            frame.SizeChanged -= Sized;
            root.RemoveHandler(UIElement.PointerMovedEvent, move);
            root.RemoveHandler(UIElement.PointerExitedEvent, leave);
            root.RemoveHandler(UIElement.PointerCanceledEvent, cancel);
            root.RemoveHandler(UIElement.PointerPressedEvent, cancel);
        }
        void Sized(object sender, SizeChangedEventArgs args)
        {
            if (!pending || args.NewSize.Width <= 0 || args.NewSize.Height <= 0) return;
            Cancel();
            ready();
        }
        frame.SizeChanged += Sized;
        root.AddHandler(UIElement.PointerMovedEvent, move, true);
        root.AddHandler(UIElement.PointerExitedEvent, leave, true);
        root.AddHandler(UIElement.PointerCanceledEvent, cancel, true);
        root.AddHandler(UIElement.PointerPressedEvent, cancel, true);
        return Cancel;
    }

    internal static bool HitRow(FrameworkElement frame, UIElement content, Windows.Foundation.Point point) =>
        ProbeRow(frame, content, point) == true;

    // null means the row has no hit surface yet. A sibling, another row
    // or a covering popup is a definite miss, even in the same rectangle.
    private static bool? ProbeRow(FrameworkElement frame, UIElement content, Windows.Foundation.Point point)
    {
        // Scope the query to the window so that an obscured or scrolled-away
        // row cannot retain the highlight based on its rectangle alone.
        var hits = VisualTreeHelper.FindElementsInHostCoordinates(point, content);
        return RowHover.ResolveHit<DependencyObject>(frame, hits, VisualTreeHelper.GetParent);
    }
#endif

    private static bool? RowBounds(FrameworkElement frame, PointerRoutedEventArgs e)
    {
        var point = e.GetCurrentPoint(frame).Position;
        return RowHover.Contains(frame.ActualWidth, frame.ActualHeight, point.X, point.Y);
    }

    internal static bool Inside(FrameworkElement frame, PointerRoutedEventArgs e) => RowBounds(frame, e) == true;

    // The caller also cancels on unload, recycle or superseding input. An
    // already-dispatched callback must not run after being unsubscribed.
    internal static Action NextRowFrame(Action work)
    {
        bool pending = true;
        void Cancel()
        {
            if (!pending) return;
            pending = false;
            CompositionTarget.Rendering -= Render;
        }
        void Render(object? sender, object args)
        {
            if (!pending) return;
            Cancel();
            work();
        }
        CompositionTarget.Rendering += Render;
        return Cancel;
    }

    private static RowHover WatchRowHover(FrameworkElement frame, Control surface, Action<bool> paint,
        HoverTransfer<Windows.Foundation.Point>? pointer = null, Action? checkSurface = null)
    {
        bool AfterInput(Action done) =>
            frame.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () => done());
#if WINDOWS
        var item = frame as SelectorItem;
        Windows.Foundation.Point position = default;
        // A transferred row may never have seen Enter itself. Once its owner
        // leaves, a late template must not restore using a stale local point.
        bool? StillOverItem() => frame.IsLoaded && pointer is not { HasPosition: false } &&
            frame.XamlRoot?.Content is UIElement content
            ? ProbeRow(frame, content, pointer == null ? position : pointer.Position) : false;
        Action WaitForLoad(Action ready)
        {
            void Loaded(object sender, RoutedEventArgs args)
            {
                frame.Loaded -= Loaded;
                ready();
            }
            frame.Loaded += Loaded;
            return () => frame.Loaded -= Loaded;
        }
        var hover = new RowHover(paint, AfterInput, NextRowFrame, item == null ? null : StillOverItem,
            item == null ? null : ready => WaitForTemplate(item, ready), checkSurface,
            (id, ready, abandoned) => WaitForRowSize(frame, id,
                item != null && pointer is { HasPosition: true } ? pointer.Position : position, ready, abandoned),
            WaitForLoad);
#else
        var hover = new RowHover(paint, AfterInput);
#endif
        bool Detached(PointerRoutedEventArgs e)
        {
            if (pointer == null || (frame.IsLoaded && frame.XamlRoot != null)) return false;
            // Frame-relative coordinates are no longer reliable here. A real
            // exit or a cancelled visit must not hand off the old position.
            pointer.ExitDetached(hover, e.Pointer.PointerId, e.GetCurrentPoint(null).Position);
            return true;
        }
        void Enter(object sender, PointerRoutedEventArgs e)
        {
            if (e.Pointer.IsInContact || !surface.IsEnabled ||
                e.Pointer.PointerDeviceType == Microsoft.UI.Input.PointerDeviceType.Touch) return;
            if (Detached(e)) return;
            // A captured release may be routed through this row even outside it.
            if (!Inside(frame, e))
            {
#if WINDOWS
                if (hover.Owner == e.Pointer.PointerId) position = e.GetCurrentPoint(null).Position;
#endif
                if (hover.Active) hover.Exit(e.Pointer.PointerId, CheckRowExit(frame, e));
                return;
            }
            if (!hover.Enter(e.Pointer.PointerId)) return;
#if WINDOWS
            // Keep a point for the connection button as well as recycled rows.
            position = e.GetCurrentPoint(null).Position;
            pointer?.Move(e.Pointer.PointerId, position);
            if (item != null && item.ContentTemplateRoot == null && item.Content is not Grid) hover.Rebind();
#endif
        }
        // A Button or SelectorItem can handle the boundary event before this
        // observer runs. There may be no subsequent move (e.g. a stationary
        // pointer over a changing layout), so observe handled events throughout.
        frame.AddHandler(UIElement.PointerEnteredEvent, new PointerEventHandler(Enter), true);
        frame.AddHandler(UIElement.PointerMovedEvent, new PointerEventHandler(Enter), true);
        frame.AddHandler(UIElement.PointerReleasedEvent, new PointerEventHandler(Enter), true);
        frame.AddHandler(UIElement.PointerExitedEvent, new PointerEventHandler((_, e) =>
        {
#if WINDOWS
            if (hover.Owner == e.Pointer.PointerId) position = e.GetCurrentPoint(null).Position;
#endif
            if (!Detached(e)) hover.Exit(e.Pointer.PointerId, CheckRowExit(frame, e));
        }), true);
        frame.AddHandler(UIElement.PointerCanceledEvent, new PointerEventHandler((_, e) =>
        {
            // The detached row may no longer bubble this event to its list.
            pointer?.Forget(e.Pointer.PointerId);
            hover.Exit(e.Pointer.PointerId);
        }), true);
        surface.IsEnabledChanged += (_, _) => { if (!surface.IsEnabled) hover.Reset(); };
        frame.Unloaded += (_, _) =>
        {
            pointer?.Recycle(hover);
            hover.Reset();
        };
        surface.ActualThemeChanged += (_, _) => { if (hover.Active) paint(true); };
        return hover;
    }

    internal static Grid Line(params GridLength[] widths)
    {
        var grid = new Grid { ColumnSpacing = 10 };
        foreach (var width in widths) grid.ColumnDefinitions.Add(new ColumnDefinition { Width = width });
        return grid;
    }

    internal static void Place(Grid grid, FrameworkElement child, int column, int row = 0)
    {
        Grid.SetColumn(child, column);
        Grid.SetRow(child, row);
        grid.Children.Add(child);
    }

    internal static TextBlock Text(string value, double size = 14) => new()
    {
        Text = value, FontSize = size, Opacity = size < 14 ? .71 : 1,
        FontWeight = size >= 15 ? FontWeights.SemiBold : FontWeights.Normal,
        TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center
    };

    // Match in the original string so half-width kana with a voiced mark stays one highlight.
    internal static TextBlock Matched(string text, string[] terms, double size)
    {
        var label = Text(text, size);
        label.MaxLines = 2;
        label.TextTrimming = TextTrimming.CharacterEllipsis;
        if (terms.Length == 0) return label;
        const CompareOptions options = CompareOptions.IgnoreCase | CompareOptions.IgnoreKanaType | CompareOptions.IgnoreWidth;
        var ranges = new List<(int Start, int End)>();
        foreach (var term in terms)
        {
            for (var pos = 0; pos < text.Length;)
            {
                var match = Japanese.CompareInfo.IndexOf(text.AsSpan(pos), term.AsSpan(), options, out var length);
                if (match < 0 || length == 0) break;
                ranges.Add((pos + match, pos + match + length));
                pos += match + length;
            }
        }
        if (ranges.Count == 0) return label;
        label.Text = "";
        var offset = 0;
        foreach (var (start, end) in ranges.Order())
        {
            if (end <= offset) continue;
            if (start > offset) label.Inlines.Add(new Run { Text = text[offset..start] });
            label.Inlines.Add(new Run
            {
                Text = text[Math.Max(start, offset)..end], FontWeight = FontWeights.Bold,
                TextDecorations = Windows.UI.Text.TextDecorations.Underline
            });
            offset = end;
        }
        if (offset < text.Length) label.Inlines.Add(new Run { Text = text[offset..] });
        return label;
    }

    internal static Button Command(string name, Action action, string? glyph = null)
    {
        var button = new Button { Content = name, VerticalAlignment = VerticalAlignment.Center };
        if (glyph != null) button.Content = IconLabel(glyph, name);
        AutomationProperties.SetName(button, name);
        button.Click += (_, _) => action();
        return button;
    }

    internal static FontIcon Icon(string glyph, double size = 14) => new() { Glyph = glyph, FontSize = size };

    internal static StackPanel IconLabel(string glyph, string name)
    {
        var line = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        line.Children.Add(Icon(glyph));
        line.Children.Add(Text(name));
        return line;
    }

    // SelectorBar owns focus, pointer states and the separate straight selection indicator.
    // Programmatic restoration must not trigger a second navigation or clear the search.
    internal sealed class Choices
    {
        public SelectorBar Panel { get; } = new() { HorizontalAlignment = HorizontalAlignment.Left };
        public event Action<int>? Changed;
        private int current;

        public Choices(string name, string[] labels, bool tabs, int selected, Action<int>? select = null, string[]? icons = null)
        {
            AutomationProperties.SetName(Panel, name);
            for (var i = 0; i < labels.Length; i++)
            {
                var item = new SelectorBarItem { Text = labels[i], FontSize = tabs ? 14 : 13 };
                if (icons != null) item.Icon = Icon(icons[i]);
                AutomationProperties.SetName(item, labels[i]);
                Panel.Items.Add(item);
            }
            Mark(selected);
            Changed += select;
            Panel.SelectionChanged += (_, _) =>
            {
                if (Panel.SelectedItem == null) return;
                var next = Panel.Items.IndexOf(Panel.SelectedItem);
                if (next < 0 || next == current) return;
                current = next;
                Changed?.Invoke(next);
            };
        }

        public void Mark(int index)
        {
            current = index;
            Panel.SelectedItem = Panel.Items[index];
        }
    }
}
