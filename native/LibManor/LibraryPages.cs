using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Controls.Primitives;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

internal static partial class LibraryPages
{

    // This belongs to one window. Refreshes after pinning replace LibraryState.
    internal sealed class ViewState
    {
        internal readonly Position Avatars = new(), Sets = new();
        internal ActivityView Downloads = new();
        internal readonly Dictionary<string, Position> Details = new(), SetPositions = new();
        internal string? SetProduct;
        internal string? SetProductFolder;
        internal readonly HashSet<(string Set, string Folder, bool Panel)> CollapsedSetFolders = new();
        internal bool OnlyOwned, Flat;
        internal int SetTab;
        internal string SetTarget = "";
    }

    internal sealed class Position
    {
        public string Query = "", Genre = "", FocusKey = "";
        public int Status, Offset;
        public double Top;
        // Avatar details restore the height of each group before restoring Top.
        internal readonly HashSet<string> ExpandedSections = new();
        internal readonly Dictionary<(bool Additional, string Group), int> ItemLimits = new();
        internal string OtherQuery = "";
        internal int OtherLimit = 30;
        internal double? OtherOffset;
        internal string? FilterProject;
        public void Reset()
        {
            Top = Offset = 0;
            FocusKey = "";
            ItemLimits.Clear();
        }
        public void Track(Control control, string key)
        {
            control.GotFocus += (_, _) => FocusKey = key;
            if (key != FocusKey) return;
            control.Loaded += (_, _) => control.DispatcherQueue.TryEnqueue(() =>
            {
                if (control.IsLoaded && FocusKey == key) control.Focus(FocusState.Programmatic);
            });
        }
    }

    private static Brush Theme(string key) => (Brush)Application.Current.Resources[key];
    private static readonly GridLength Star = new(1, GridUnitType.Star);
    private const int PageSize = 48;

    private static TextBlock Text(string value, double size = 14, bool muted = false) =>
        new()
        {
            Text = value, FontSize = size, Opacity = muted ? .71 : 1,
            FontWeight = size >= 15 ? Microsoft.UI.Text.FontWeights.SemiBold : Microsoft.UI.Text.FontWeights.Normal,
            VerticalAlignment = VerticalAlignment.Center, TextTrimming = TextTrimming.CharacterEllipsis
        };

    internal static Button Link(string title, Action click)
    {
        var button = new Button { Content = title, VerticalAlignment = VerticalAlignment.Center };
        button.Click += (_, _) => click();
        AutomationProperties.SetName(button, title);
        return button;
    }

    internal static Grid Line(UIElement content, FrameworkElement end, bool stretchLeft = true)
    {
        var row = new Grid { ColumnSpacing = 10 };
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = stretchLeft ? Star : GridLength.Auto });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = stretchLeft ? GridLength.Auto : Star });
        row.Children.Add(content);
        Grid.SetColumn(end, 1);
        row.Children.Add(end);
        return row;
    }


    // Use the same order when the TS toolbar wraps below its heading on narrow windows.
    internal static Grid Band(FrameworkElement first, FrameworkElement last, double breakAt, double? wideActions = null)
    {
        var row = Line(first, last);
        row.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        row.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        row.SizeChanged += (_, e) =>
        {
            bool wrap = e.NewSize.Width < breakAt;
            row.RowSpacing = wrap ? 8 : 0;
            Grid.SetColumnSpan(first, wrap ? 2 : 1);
            Grid.SetRow(last, wrap ? 1 : 0);
            Grid.SetColumn(last, wrap ? 0 : 1);
            Grid.SetColumnSpan(last, wrap ? 2 : 1);
            if (wideActions.HasValue) last.Width = wrap ? double.NaN : wideActions.Value;
        };
        return row;
    }

    internal static Button AccentButton(string label, Action onClick)
    {
        var button = Link(label, onClick);
        button.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
        return button;
    }

    internal static StackPanel Strip(params FrameworkElement[] items)
    {
        var panel = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 8 };
        foreach (var item in items) panel.Children.Add(item);
        return panel;
    }

    internal static ScrollViewer Page(StackPanel body, Position position)
    {
        var page = new ScrollViewer
        {
            Content = body, Padding = new Thickness(0, 0, 12, 24),
            HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        bool active = false;
        double top = position.Top;
        page.Loaded += (_, _) => page.DispatcherQueue.TryEnqueue(() =>
        {
            if (!page.IsLoaded) return;
            if (top > 0)
            {
                page.UpdateLayout();
                page.ChangeView(null, top, null, true);
            }
            active = true;
        });
        page.ViewChanged += (_, _) =>
        {
            if (active && page.IsLoaded) position.Top = page.VerticalOffset;
        };
        return page;
    }

    private static string[] Terms(Position p) =>
        Workspace.Fold(p.Query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);

    private static TextBox Search(string placeholder, Position position)
    {
        var search = new TextBox { PlaceholderText = placeholder, Text = position.Query,
            Style = (Style)Application.Current.Resources["SearchField"], Height = 32, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(search, placeholder);
        return search;
    }

    private static Border Initial(string title, int size) => new()
    {
        Width = size, Height = size, CornerRadius = new CornerRadius(6),
        Background = Theme("ArtworkBrush"),
        Child = new TextBlock
        {
            Text = ExplorerLabels.ArtworkInitial(title), FontSize = size <= 64 ? 18 : size * .43,
            Foreground = Theme("MutedBrush"),
            HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center
        }
    };


    internal static void IconButton(ButtonBase button, string hint, string glyph)
    {
        button.Content = new FontIcon { Glyph = glyph, FontSize = 16 };
        button.Width = button.Height = 32;
        button.Padding = new Thickness(0);
        AutomationProperties.SetName(button, hint);
        ToolTipService.SetToolTip(button, hint);
    }

    private static ToggleButton Pin(string name, bool pinned, Action toggle)
    {
        var hint = pinned ? $"{name} の固定を解除" : $"{name} をよく使う項目に固定";
        var pin = new ToggleButton { IsChecked = pinned };
        IconButton(pin, hint, pinned ? "\uE77A" : "\uE840");
        pin.Click += (_, _) => toggle();
        return pin;
    }

    private static Button Card(string name, string meta, FrameworkElement content, Action open,
        Position position, string key)
    {
        var button = Link(name, open);
        button.Content = content;
        button.Padding = new Thickness(0);
        button.HorizontalAlignment = button.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        button.VerticalAlignment = VerticalAlignment.Stretch;
        AutomationProperties.SetHelpText(button, meta);
        ToolTipService.SetToolTip(button, $"{name}\n{meta}");
        position.Track(button, key);
        return button;
    }

    internal static SelectorBar Choices(string name, string[] labels, int selected, Action<int> change)
    {
        var bar = new SelectorBar { VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(bar, name);
        foreach (var label in labels) bar.Items.Add(new SelectorBarItem { Text = label });
        bar.SelectedItem = bar.Items[selected];
        bar.SelectionChanged += (_, _) =>
        {
            if (bar.SelectedItem == null) return;
            int index = bar.Items.IndexOf(bar.SelectedItem);
            if (index < 0 || index == selected) return;
            selected = index;
            change(index);
        };
        return bar;
    }

    internal static Grid Tiles(IEnumerable<FrameworkElement> cards, int minWidth, int gap = 12)
    {
        var grid = new Grid { RowSpacing = gap, ColumnSpacing = gap };
        foreach (var card in cards) grid.Children.Add(card);
        void Reflow(double width)
        {
            int columns = Math.Max(1, (int)((width + gap) / (minWidth + gap)));
            if (grid.ColumnDefinitions.Count == columns) return;
            grid.ColumnDefinitions.Clear();
            grid.RowDefinitions.Clear();
            for (int col = 0; col < columns; col++) grid.ColumnDefinitions.Add(new ColumnDefinition { Width = Star });
            for (int i = 0; i < grid.Children.Count; i++)
            {
                if (i % columns == 0) grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
                var child = (FrameworkElement)grid.Children[i];
                Grid.SetRow(child, i / columns);
                Grid.SetColumn(child, i % columns);
            }
        }
        Reflow(0);
        grid.SizeChanged += (_, e) => Reflow(e.NewSize.Width);
        return grid;
    }

    // Keep the number of live controls and decoded thumbnails bounded.
    private static void Results<T>(StackPanel output, Position position, T[] data, string empty,
        Action<T[]> draw, Action redraw)
    {
        output.Children.Clear();
        if (position.Offset >= data.Length) position.Offset = Math.Max(0, data.Length - 1) / PageSize * PageSize;
        int offset = position.Offset;
        if (data.Length == 0)
        {
            var note = Text(empty, 14, true);
            note.TextWrapping = TextWrapping.Wrap;
            output.Children.Add(note);
            return;
        }
        draw(data.Skip(offset).Take(PageSize).ToArray());
        if (data.Length <= PageSize) return;
        void Move(int start)
        {
            position.Reset();
            position.Offset = start;
            redraw();
        }
        var prev = Link("前へ", () => Move(offset - PageSize));
        var next = Link("次へ", () => Move(offset + PageSize));
        prev.IsEnabled = offset > 0;
        next.IsEnabled = offset + PageSize < data.Length;
        var pager = Strip(prev, Text($"{offset + 1} – {Math.Min(offset + PageSize, data.Length)} / {data.Length}"), next);
        pager.HorizontalAlignment = HorizontalAlignment.Center;
        output.Children.Add(pager);
    }
}
