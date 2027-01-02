using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // The settings list includes disabled products and successful checks too.
    // Opening, filtering and paging use the status already read by the settings page.
    private Action<JsonElement[]> AssetUpdateList(StackPanel panel, CommandStrip commands)
    {
        const int pageSize = 50;
        var owner = client;
        JsonElement[] rows = [];
        int page = 0, generation = 0;
        bool expanded = false;
        var toggle = new Button { Content = "一覧を表示", Visibility = Visibility.Collapsed };
        commands.Children.Add(toggle);
        var section = new StackPanel { Spacing = 8, Visibility = Visibility.Collapsed };
        panel.Children.Add(section);
        var search = new TextBox { PlaceholderText = "確認対象の商品名・BOOTH ID" };
        AutomationProperties.SetName(search, "確認対象の商品を絞り込む");
        var input = search.WatchFilter();
        var filter = new ComboBox { ItemsSource = new[] { "すべての結果", "更新あり", "確認失敗" }, SelectedIndex = 0 };
        AutomationProperties.SetName(filter, "確認結果で絞り込む");
        section.Children.Add(LibraryPages.Band(search, filter, 380));
        var summary = InspectorNote("");
        summary.VerticalAlignment = VerticalAlignment.Center;
        AutomationProperties.SetLiveSetting(summary, AutomationLiveSetting.Polite);
        var previous = new Button { Content = "前の50件" };
        var next = new Button { Content = "次の50件" };
        var pages = new CommandStrip { Spacing = 6, Children = { previous, next } };
        section.Children.Add(LibraryPages.Band(summary, pages, 370));
        var results = new StackPanel { Spacing = 6, Margin = new Thickness(0, 0, 14, 0) };
        var scroll = new ScrollViewer { Content = results, MaxHeight = 420, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        AutomationProperties.SetName(scroll, "アセットの更新確認結果");
        section.Children.Add(scroll);

        void Draw(bool resetScroll)
        {
            int current = ++generation;
            toggle.Visibility = If(rows.Length > 0);
            toggle.Content = expanded ? "一覧を閉じる" : "一覧を表示";
            section.Visibility = If(expanded && rows.Length > 0);
            results.Children.Clear();
            if (section.Visibility != Visibility.Visible) return;
            var query = Workspace.Fold(input.Text.Trim());
            // A failed check may retain a previous candidate. It belongs in both filters.
            var matches = rows.Where(row =>
                (query.Length == 0 || Workspace.Fold(row.Text("title") + " " + row.Text("boothId")).Contains(query, StringComparison.Ordinal)) &&
                (filter.SelectedIndex switch
                {
                    1 => row.Rows("changes").Length > 0,
                    2 => row.Text("error").Length > 0,
                    _ => true
                })).ToArray();
            int last = Math.Max(0, (matches.Length - 1) / pageSize);
            if (page > last) resetScroll = true;
            page = Math.Clamp(page, 0, last);
            previous.IsEnabled = page > 0;
            next.IsEnabled = page < last;
            pages.Visibility = If(last > 0);
            summary.Text = $"{matches.Length:N0} 件" + (last > 0 ? $"　{page + 1:N0} / {last + 1:N0} ページ" : "");
            if (matches.Length == 0) results.Children.Add(InspectorNote("条件に一致する商品はありません。"));
            foreach (var row in matches.Skip(page * pageSize).Take(pageSize))
                results.Children.Add(AssetUpdateResult(row, () => current == generation && section.IsLoaded &&
                    owner == client && assetOwner == client.Host && !input.Composing && search.Text == input.Text));
            if (resetScroll && scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
        }
        toggle.Click += (_, _) => { expanded = !expanded; Draw(false); };
        input.Changed += _ => { page = 0; Draw(true); };
        filter.SelectionChanged += (_, _) => { page = 0; Draw(true); };
        previous.Click += (_, _) => { page--; Draw(true); };
        next.Click += (_, _) => { page++; Draw(true); };
        return snapshot => { rows = snapshot; Draw(false); };
    }

    private FrameworkElement AssetUpdateResult(JsonElement row, Func<bool> current)
    {
        string id = row.Text("boothId");
        string title = row.Text("title") is { Length: > 0 } name ? name : $"商品 ID　{id}";
        bool enabled = row.Flag("enabled");
        bool checking = checkingAssets || assetStatus.Flag("running");
        var changes = row.Rows("changes");
        string detail = string.Join("・", changes.Select(c => c.GetString()));
        string error = row.Text("error");
        string time = ImportTime(row.Text("checkedAt"));
        var card = new StackPanel { Spacing = 4 };
        var heading = InspectorHeading(title);
        heading.MaxLines = 2;
        heading.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTipService.SetToolTip(heading, title);
        var target = new ToggleSwitch { IsOn = enabled, OnContent = "対象", OffContent = "対象外", IsEnabled = !checking };
        AutomationProperties.SetName(target, title + " の更新を確認する");
        card.Children.Add(LibraryPages.Band(heading, target, 350));
        card.Children.Add(Paragraph(error.Length > 0 ? "確認失敗　" + error :
            changes.Length > 0 ? "更新あり　" + detail : time.Length > 0 ? "比較できる公開情報に変更なし" : "未確認", 13));
        if (error.Length > 0 && changes.Length > 0) card.Children.Add(Paragraph("前回の更新　" + detail, 13));
        card.Children.Add(InspectorNote($"最終確認　{(time.Length == 0 ? "未確認" : time)}　　BOOTH ID　{id}"));
        bool CanChange() => current() && !busy && !checkingAssets && !assetStatus.Flag("running");
        target.Toggled += (_, _) =>
        {
            if (target.IsOn == enabled) return;
            target.IsOn = enabled;
            if (!CanChange()) return;
            LiveWork("確認対象を変更", () => ChangeUpdateTargets(new JsonObject
                { ["boothId"] = id, ["enabled"] = !enabled }), compact: true);
        };
        var buttons = new CommandStrip { Spacing = 6 };
        if (id.Length is > 0 and <= 20 && id.All(char.IsAsciiDigit))
        {
            var open = LiveButton("BOOTH で確認", () =>
            {
                if (current()) LiveWork("BOOTH で確認", () => OpenUpdateLink($"https://booth.pm/ja/items/{id}"), compact: true);
            });
            AutomationProperties.SetName(open, title + " を BOOTH で確認");
            buttons.Children.Add(open);
        }
        if (changes.Length > 0)
        {
            bool candidate = enabled && row.Text("candidateKey").Length > 0;
            var acknowledge = LiveButton("確認済みにする", () =>
            {
                if (!candidate || !CanChange()) return;
                var patch = new JsonObject { ["boothId"] = id, ["acknowledge"] = true };
                LiveWork("確認済みにする", () => ChangeUpdateTargets(patch, observed: row), compact: true);
            });
            acknowledge.IsEnabled = candidate && !checking;
            AutomationProperties.SetName(acknowledge, title + " を確認済みにする");
            buttons.Children.Add(acknowledge);
        }
        if (buttons.Children.Count > 0) card.Children.Add(buttons);
        return new Border { Padding = new Thickness(12, 8, 12, 8), CornerRadius = new(8), Child = card,
            BorderBrush = (Brush)Application.Current.Resources["RuleBrush"], BorderThickness = new Thickness(1) };
    }
}
