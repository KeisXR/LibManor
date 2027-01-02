using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private bool ProductPreviewActive => details && panel == Panel.Preview && tabs.Contains(Panel.Preview);

    // Materialize the file controls only for realized containers. WinUI can
    // recycle a visible template without raising another Loaded event.
    private void CardBodyLoaded(object sender, RoutedEventArgs e)
    {
        if (sender is Border body) BindCardBody(body, body.DataContext as AssetRow);
    }

    private void CardBodyChanged(FrameworkElement sender, DataContextChangedEventArgs e)
    {
        if (sender is Border body && body.IsLoaded) BindCardBody(body, e.NewValue as AssetRow);
    }

    private void CardBodyResized(object sender, SizeChangedEventArgs e)
    {
        double indent = e.NewSize.Width >= 460 ? 52 : 0;
        if (sender is Border body && body.Padding.Left != indent) body.Padding = new(indent, 0, 0, 0);
    }

    private void BindCardBody(Border body, AssetRow? row)
    {
        if (ReferenceEquals(body.Tag, row)) return;
        body.Tag = row;
        body.Child = null;
        if (row == null) return;
        var item = row.Item;
        var content = new StackPanel { Spacing = 6 };
        var badges = new CommandStrip { Spacing = 5 };
        if (row.SearchMatch is { } match && SearchSavedShortcut(match) is { } shortcut)
            badges.Children.Add(shortcut);
        // Keep a single saved world edition as easy to reach as the multi-file
        // picker. Both stay local even if a remote edition becomes available.
        else if (WorldCards && row.SearchMatch == null && row.Entries.Length == 0 && client.Host != null)
        {
            bool CurrentWorldCard() => WorldCards && ReferenceEquals(body.Tag, row) && CurrentFileRow(row);
            var saved = ExplorerLabels.LocalShortcut.Read(item, UnityMenuName);
            if (saved.File != null)
                badges.Children.Add(LocalCardShortcut(item, saved, _ => CurrentWorldCard()));
            else if (saved.Choices is { } choices)
                badges.Children.Add(SavedPickerButton(item, $"保存済み {choices.Count:N0} 件からUnityで開く…", choices.Hint,
                    () => ExplorerShortcut.ForSavedPicker(item, UnityMenuName, choices), CurrentWorldCard));
        }
        if (row.SearchMatch?.Description == true) badges.Children.Add(CardBadge("商品説明に一致"));
        if (row.SearchMatch?.Variation == true) badges.Children.Add(CardBadge("版名に一致"));
        if (item.Manual) badges.Children.Add(CardBadge("手動"));
        if (item.Unpublished) badges.Children.Add(CardBadge("非公開"));
        if (item.IsFree) badges.Children.Add(CardBadge("無料"));
        if (item.IsAdult) badges.Children.Add(CardBadge("R-18"));
        if (item.Coverage?.Generic == true) badges.Children.Add(CardBadge("汎用"));
        if (item.Coverage?.Unset.Length > 0) badges.Children.Add(CardBadge("対応版未設定"));
        foreach (var variation in item.Variations)
            badges.Children.Add(CardBadge(variation.Name + (variation.Owned ? "" : "　未購入"), !variation.Owned));
        if (item.DescriptionSnippet.Length > 0 && !item.IsAdult)
        {
            var description = InspectorNote(item.DescriptionSnippet);
            description.Visibility = Visibility.Collapsed;
            description.IsTextSelectionEnabled = true;
            var toggle = FileLink("説明を表示");
            toggle.Padding = new(6, 1, 6, 1);
            toggle.MinHeight = 22;
            toggle.Click += (_, _) =>
            {
                bool show = description.Visibility != Visibility.Visible;
                description.Visibility = If(show);
                toggle.Content = show ? "説明を閉じる" : "説明を表示";
            };
            badges.Children.Add(toggle);
            content.Children.Add(description);
        }
        if (badges.Children.Count > 0) content.Children.Insert(0, badges);
        AddCardAvatars(content, item);
        if (row.SearchMatch is { Variation: true, MatchedFiles.Length: 0, MatchedFolders.Length: 0 })
        {
            // A BOOTH edition label alone does not identify a downloadable.
            // Let the user deliberately expand the full product on this card.
            content.Children.Add(InspectorNote("版名に一致しました。該当する配布ファイルは特定できません。"));
            var all = new Expander
            {
                Header = "商品の全ファイルを見る", HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            all.Expanding += (_, _) => all.Content ??= CardFiles(item, null);
            content.Children.Add(all);
        }
        else content.Children.Add(CardFiles(item, row.SearchMatch));
        body.Child = content;
    }

    private static Border CardBadge(string text, bool muted = false)
    {
        var label = Label(text, 12);
        if (muted) label.Foreground = SettingsBrush("MutedBrush");
        var chip = new Border { Child = label, Padding = new(7, 2, 7, 2),
            CornerRadius = new(5), Background = muted ? null : SettingsBrush("ControlFillColorSecondaryBrush") };
        ToolTipService.SetToolTip(chip, text);
        return chip;
    }

    private void AddCardAvatars(StackPanel content, Asset item)
    {
        var keys = item.Coverage?.Linked ?? item.Avatars;
        if (keys.Length == 0) return;
        var avatars = new CommandStrip { Spacing = 5 };
        AutomationProperties.SetName(avatars, "対応アバター");
        void Add(string key)
        {
            var avatar = workspace.State.Avatars.FirstOrDefault(a => workspace.State.KeyFor(a) == key);
            if (avatar == null) { avatars.Children.Add(CardBadge(key)); return; }
            var link = LiveButton(avatar.Name, () => OpenAvatar(avatar));
            link.FontSize = 12;
            link.CornerRadius = new(14);
            link.Padding = new(9, 2, 9, 2);
            avatars.Children.Add(link);
        }
        foreach (var key in keys.Take(6)) Add(key);
        if (keys.Length > 6)
        {
            var more = FileLink($"+{keys.Length - 6}");
            more.Click += (_, _) =>
            {
                avatars.Children.Remove(more);
                foreach (var key in keys.Skip(6)) Add(key);
            };
            avatars.Children.Add(more);
        }
        content.Children.Add(avatars);
    }
}
