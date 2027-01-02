using Microsoft.UI.Input;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Xaml.Media.Imaging;
using Microsoft.UI.Xaml.Controls.Primitives;
using Windows.System;
using Windows.UI.Core;

namespace LibManor;

internal static partial class LibraryPages
{
    internal static string SetTargets(AssetSet set, Func<string, string> name)
    {
        if (set.AvatarIds.Length == 0) return "汎用";
        var label = string.Join("・", set.AvatarIds.Take(2).Select(name));
        return set.AvatarIds.Length <= 2 ? label : $"{label} ほか{set.AvatarIds.Length - 2}体";
    }

    public static FrameworkElement Sets(LibraryState state, Action<string> openSet, Action<string> togglePin,
        ViewState ui, Action<FrameworkElement, AssetSet> showMenu, Action<string?> create, Action? fromSaved, Action? fromEditor,
        bool list, Action<bool> saveMode, Action<FrameworkElement, AssetSet> bindDrop)
    {
        var pos = ui.Sets;
        var index = new SetBrowseIndex(state);
        var names = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
        var targets = state.Avatars.Select(a => a.Id).ToList();
        if (ui.SetTarget is not ("" or "*") && !names.ContainsKey(ui.SetTarget)) targets.Insert(0, ui.SetTarget);
        var search = Search("セット名・フォルダ名・商品名・ファイル名で検索", pos);
        var filter = new ComboBox
        {
            ItemsSource = new[] { "すべての対象", "汎用のみ" }.Concat(targets.Select(id => names.GetValueOrDefault(id, id))).ToArray(),
            MaxWidth = 220, SelectedIndex = ui.SetTarget switch
            {
                "" => 0, "*" => 1, _ => targets.IndexOf(ui.SetTarget) + 2
            }
        };
        AutomationProperties.SetName(filter, "対象アバター");
        var summary = Text("", 14, true);
        AutomationProperties.SetLiveSetting(summary, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        var output = new StackPanel { Spacing = 8 };
        var page = Page(output, pos);
        void Create() => create(ui.SetTab == 3 || ui.SetTarget is "" or "*" ? null : ui.SetTarget);
        var root = new Grid { RowSpacing = 16 };
        root.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        root.RowDefinitions.Add(new RowDefinition { Height = Star });
        Grid.SetRow(page, 1);
        root.Children.Add(page);
        var header = new StackPanel { Spacing = 12 };
        root.Children.Add(header);

        SelectorBar? tabs = null;
        string Target(AssetSet s) => SetTargets(s, id => names.GetValueOrDefault(id, id));

        FrameworkElement Tile(AssetSet s)
        {
            var details = $" ・ {s.Ids.Distinct().Count()}点" + (s.Folders.Length > 0 ? $" ・ フォルダ {s.Folders.Length}" : "")
                + (s.Tools.Length > 0 ? $" ・ 使用ツール {s.Tools.Length}件" : "")
                + (s.ReadOnly ? " ・ 閲覧のみ" : "");
            var target = Target(s);
            var allTargets = s.AvatarIds.Length <= 2 ? target :
                string.Join("・", s.AvatarIds.Select(id => names.GetValueOrDefault(id, id)));
            var pending = s.Pending;
            var updates = $"派生元の更新 {pending} 件";
            var cover = Cover(s, index.Products(s), list ? 44 : 208);
            var info = new StackPanel { Spacing = list ? 2 : 4, VerticalAlignment = VerticalAlignment.Center };
            var title = Text(s.Name);
            if (list) title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
            if (list && pending > 0)
            {
                var badge = new Border
                {
                    Background = Theme("ShellBrush"), CornerRadius = new(4), Padding = new(6, 1, 6, 1),
                    Child = Text(updates, 12, true)
                };
                var heading = Line(title, badge);
                heading.ColumnSpacing = 6;
                heading.HorizontalAlignment = HorizontalAlignment.Left;
                info.Children.Add(heading);
            }
            else info.Children.Add(title);
            info.Children.Add(Text(target + details, 12, true));
            FrameworkElement content;
            if (list)
            {
                content = Line(cover, info, false);
                content.Margin = new Thickness(12, 8, 88, 8);
            }
            else
            {
                info.Margin = new Thickness(12, 10, 48, 12);
                content = new StackPanel { Children = { new Viewbox { Child = cover, Stretch = Stretch.Uniform,
                    HorizontalAlignment = HorizontalAlignment.Stretch }, info } };
            }
            // The compact summary shows two names. Keep all targets available
            // in the tooltip and screen reader help in both layouts.
            var hint = allTargets + details + (pending > 0 ? "\n" + updates : "");
            var open = Card(s.Name, hint, content, () => openSet(s.Id), pos, s.Id);
            open.Style = (Style)Application.Current.Resources["SurfaceButtonStyle"];
            open.CornerRadius = new(10);
            var card = new Grid { Children = { open } };
            if (!list && pending > 0)
            {
                card.Children.Add(new Border
                {
                    IsHitTestVisible = false, CornerRadius = new(6), Background = Theme("PageBrush"),
                    Margin = new(8), Padding = new(8, 4, 8, 4), HorizontalAlignment = HorizontalAlignment.Left,
                    VerticalAlignment = VerticalAlignment.Top, Child = Text(updates, 12)
                });
            }
            var pin = Pin(s.Name, s.Pinned, () => togglePin(s.Id));
            pin.IsEnabled = !s.ReadOnly;
            pos.Track(pin, $"pin:{s.Id}");
            ToolTipService.SetToolTip(pin, s.Pinned ? "ピン留めを外す" : "ピン留め");
            AutomationProperties.SetName(pin, s.Name + (s.Pinned ? "のピン留めを外す" : "をピン留め"));
            var more = new Button();
            IconButton(more, s.Name + "の操作", "\uE712");
            more.Click += (_, _) => showMenu(more, s);
            pos.Track(more, $"more:{s.Id}");
            card.RightTapped += (_, e) => { e.Handled = true; showMenu(card, s); };
            card.KeyDown += (_, e) =>
            {
                static bool Down(VirtualKey key) =>
                    (InputKeyboardSource.GetKeyStateForCurrentThread(key) & CoreVirtualKeyStates.Down) != 0;
                if (e.Handled || Down(VirtualKey.Control) || Down(VirtualKey.Menu) ||
                    (e.Key != VirtualKey.Application && !(e.Key == VirtualKey.F10 && Down(VirtualKey.Shift)))) return;
                e.Handled = true;
                if (!e.KeyStatus.WasKeyDown) showMenu(card, s);
            };
            pin.HorizontalAlignment = more.HorizontalAlignment = HorizontalAlignment.Right;
            pin.VerticalAlignment = list ? VerticalAlignment.Center : VerticalAlignment.Top;
            more.VerticalAlignment = list ? VerticalAlignment.Center : VerticalAlignment.Bottom;
            pin.Margin = list ? new Thickness(0, 0, 46, 0) : new Thickness(0, 8, 8, 0);
            more.Margin = new Thickness(0, 0, 8, list ? 0 : 12);
            card.Children.Add(pin);
            card.Children.Add(more);
            if (!s.ReadOnly) bindDrop(card, s);
            BrowseControls.KeepRowHover(card, open);
            return card;
        }
        void Draw(bool animate)
        {
            var data = index.Filter(pos.Query, ui.SetTab, ui.SetTarget);
            summary.Text = data.Length == state.Sets.Length ? $"{data.Length}" : $"{data.Length} / {state.Sets.Length}";
            filter.Visibility = ui.SetTab == 3 ? Visibility.Collapsed : Visibility.Visible;
            var empty = state.Sets.Length == 0
                ? "まだマイセットがありません。よく使う衣装やギミックをまとめることができます。"
                : "該当するセットがありません。";
            if (data.Length == 0)
            {
                pos.Offset = 0;
                output.Children.Clear();
                var note = Text(empty, 14, true);
                note.TextWrapping = TextWrapping.Wrap;
                note.TextAlignment = TextAlignment.Center;
                var button = state.Sets.Length == 0 ? AccentButton("＋ 新規セット", Create) : Link("すべてに戻る", Reset);
                button.HorizontalAlignment = HorizontalAlignment.Center;
                output.Children.Add(new Border
                {
                    Padding = new(16,24,16,24), BorderThickness = new(1), BorderBrush = Theme("RuleBrush"), CornerRadius = new(10),
                    Child = new StackPanel { Spacing = 20, Children = { note, button } }
                });
            }
            else Results(output, pos, data, empty, slice =>
            {
                if (list) foreach (var s in slice) output.Children.Add(Tile(s));
                else output.Children.Add(Tiles(slice.Select(Tile), 196));
            }, () => { Draw(true); page.ChangeView(null, 0, null, true); });
            if (animate) Motion.Enter(output);
        }
        void Filter(bool animate)
        {
            pos.Reset();
            Draw(animate);
            page.ChangeView(null, 0, null, true);
        }
        var coverMode = new ToggleButton { IsChecked = !list };
        var listMode = new ToggleButton { IsChecked = list };
        IconButton(coverMode, "表紙で見る", "\uF0E2");
        IconButton(listMode, "リストで見る", "\uE8FD");
        void Switch(bool isList)
        {
            coverMode.IsChecked = !isList;
            listMode.IsChecked = isList;
            if (list == isList) return;
            list = isList;
            saveMode(list);
            Draw(true);
        }
        coverMode.Click += (_, _) => Switch(false);
        listMode.Click += (_, _) => Switch(true);
        var createButton = fromSaved == null ? AccentButton("＋ 新規セット", Create) : Link("＋ 新規セット", Create);
        AutomationProperties.SetName(createButton, "新規セット");
        var guide = new StackPanel { Spacing = 6, Visibility = Visibility.Collapsed };
        guide.Children.Add(Text("開いている Unity から連携して作成する", 16));
        var note = Text(fromEditor == null ? "編集中のアバターからの作成は Windows 試用版で利用できます。" :
            "この起動中の接続をオンにし、試用版のエディタ拡張を入れた Unity でアバターを右クリックします。LibManor →「このアバターからマイセットを作る…」を選ぶと、ここで商品を確認できます。", 13, true);
        note.TextWrapping = TextWrapping.Wrap;
        guide.Children.Add(note);
        if (fromEditor != null) guide.Children.Add(Link("接続設定・届いた候補を確認", fromEditor));
        var showGuide = new ToggleButton { Content = "Unity から作成" };
        showGuide.Click += (_, _) => guide.Visibility = showGuide.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
        var actions = new CommandStrip();
        if (fromSaved != null)
        {
            var saved = AccentButton("保存済みアバターから", () =>
            {
                guide.Visibility = Visibility.Collapsed;
                showGuide.IsChecked = false;
                fromSaved();
            });
            ToolTipService.SetToolTip(saved, "Unity を起動せず、シーンや Prefab から作成します");
            actions.Children.Add(saved);
        }
        actions.Children.Add(showGuide);
        actions.Children.Add(createButton);
        header.Children.Add(Band(Strip(Text("マイセット", 20), summary), actions, 620));
        header.Children.Add(guide);
        var switcher = Strip(coverMode, listMode);
        filter.MinWidth = 160;
        header.Children.Add(Band(search, Strip(filter, switcher), 430));
        tabs = Choices("マイセットの絞り込み",
            [$"すべて  {state.Sets.Length}", $"ピン留め  {state.Sets.Count(s => s.Pinned)}", "最近使った",
             $"汎用  {state.Sets.Count(s => s.AvatarIds.Length == 0)}"], ui.SetTab, selected =>
            {
                // Entering the generic tab clears the avatar, but keeps the
                // search text when switching back to All, Pinned or Recent.
                if (selected == 3)
                {
                    ui.SetTarget = "";
                    filter.SelectedIndex = 0;
                }
                ui.SetTab = selected;
                Filter(true);
            });
        header.Children.Add(tabs);
        void Reset()
        {
            ui.SetTarget = pos.Query = "";
            ui.SetTab = 0;
            if (tabs != null) tabs.SelectedItem = tabs.Items[0];
            search.Text = "";
            filter.SelectedIndex = 0;
            Filter(true);
        }
        filter.SelectionChanged += (_, _) =>
        {
            if (filter.SelectedIndex < 0) return;
            var target = filter.SelectedIndex switch { 0 => "", 1 => "*", _ => targets[filter.SelectedIndex - 2] };
            if (ui.SetTarget == target) return;
            ui.SetTarget = target;
            Filter(true);
        };
        search.WatchSetFilter(text => { if (text == pos.Query) return; pos.Query = text; Filter(false); });
        Draw(false);
        return root;
    }

    internal static Grid Cover(AssetSet set, IEnumerable<Asset> products, int size)
    {
        var square = new Grid { Width = size, Height = size, Background = Theme("ShellBrush"), CornerRadius = new CornerRadius(6) };
        if (Uri.TryCreate(set.CoverPath, UriKind.Absolute, out var uri) && uri.IsFile && !uri.IsUnc)
        {
            var image = new Image { Stretch = Stretch.UniformToFill };
            square.Children.Add(image);
            image.ImageFailed += (_, _) =>
            {
                square.Children.Clear();
                ProductCover(square, products, size);
            };
            image.Source = new BitmapImage { DecodePixelWidth = size * 2, UriSource = uri };
        }
        else ProductCover(square, products, size);
        return square;
    }

    private static void ProductCover(Grid square, IEnumerable<Asset> products, int size)
    {
        var items = products.Where(a => !string.IsNullOrEmpty(a.Thumbnail)).DistinctBy(a => a.Thumbnail).Take(4).ToArray();
        if (items.Length == 0) square.Children.Add(new FontIcon { Glyph = "\uE8B7", FontSize = size * .4, Opacity = .6 });
        for (int i = 0; i < items.Length; ++i)
        {
            int side = items.Length switch { 1 => size, 2 => size * 2 / 3, _ => size / 2 };
            bool tall = items.Length == 3 && i == 0;
            var frame = new Border
            {
                Width = side, Height = tall ? size : side, Child = AssetRow.Artwork(items[i], tall ? 0 : side),
                CornerRadius = new(items.Length == 2 ? side * .08 : 0),
                BorderThickness = new(items.Length == 2 && i == 1 ? 2 : 0), BorderBrush = Theme("PageBrush"),
                HorizontalAlignment = i == 0 || (items.Length == 4 && i == 2) ? HorizontalAlignment.Left : HorizontalAlignment.Right,
                VerticalAlignment = i == 0 || (items.Length > 2 && i == 1) ? VerticalAlignment.Top : VerticalAlignment.Bottom
            };
            square.Children.Add(frame);
        }
    }
}
