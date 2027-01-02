using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Automation.Peers;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed class ProductDraft(JsonElement item)
    {
        internal string Category = item.Text("category");
        internal string Genre = item.Flag("genreLocked") ? item.Text("genre") : "";
        internal bool Generic = item.Flag("isGeneric");
        internal readonly HashSet<string> Scope = SavedAvatarModel.Strings(item, "linkedAvatarIds").ToHashSet(StringComparer.Ordinal);
        internal string Mode = item.GetProperty("purchasedEditions").Text("mode");
        internal readonly HashSet<string> Editions = SavedAvatarModel.Strings(item.GetProperty("purchasedEditions"), "avatarIds")
            .ToHashSet(StringComparer.Ordinal);

        // The same diff drives save and discard. Supplying a field to the host
        // can pin its classification, even when the displayed value is unchanged.
        internal JsonObject Changes()
        {
            var changes = new JsonObject { ["boothId"] = item.Text("boothId") };
            bool changedCategory = Category != "" && Category != item.Text("category");
            if (changedCategory) changes["category"] = Category;
            string initialGenre = item.Flag("genreLocked") ? item.Text("genre") : "";
            if (Genre != "")
            {
                if (Genre != initialGenre || changedCategory) changes["genre"] = Genre;
            }
            else if (initialGenre != "" || changedCategory) changes["resetGenre"] = true;
            if (Generic != item.Flag("isGeneric")) changes["isGeneric"] = Generic;
            if (!Scope.SetEquals(SavedAvatarModel.Strings(item, "linkedAvatarIds")))
                changes["avatarIds"] = ProjectTransfer.Values(Scope);
            var initial = item.GetProperty("purchasedEditions");
            if (Mode != initial.Text("mode") || !Editions.SetEquals(SavedAvatarModel.Strings(initial, "avatarIds")))
                changes["purchasedEditions"] = new JsonObject { ["mode"] = Mode, ["avatarIds"] = ProjectTransfer.Values(Editions) };
            return changes;
        }
    }

    private static Grid ProductClassificationFields(JsonElement item, ProductDraft draft, Action changed)
    {
        var categories = item.Rows("categories").ToList();
        if (draft.Category == "") categories.Insert(0, default);
        var category = new ComboBox
        {
            Header = "カテゴリ", HorizontalAlignment = HorizontalAlignment.Stretch,
            ItemsSource = categories.Select(c => c.Text("key") == "" ? "未分類" : c.Text("label")).ToArray(),
            SelectedIndex = categories.FindIndex(c => c.Text("key") == draft.Category)
        };
        var genre = new ComboBox { Header = "ジャンル", HorizontalAlignment = HorizontalAlignment.Stretch };
        // As in genresForCategory, a body shares the asset genre list. Never
        // rewrite its saved genre merely because the category is "avatar".
        var bodyHint = InspectorNote("アバターのジャンルはアセットと共通です。ジャンルだけを変えても、カテゴリは「アバター」のままです。");
        bodyHint.Margin = new Thickness(0, 4, 0, 0);
        var values = new List<(string Key, string Label)>();
        bool updating = false;
        void DrawGenres()
        {
            updating = true;
            bodyHint.Visibility = If(draft.Category == "avatar");
            AutomationProperties.SetHelpText(genre, draft.Category == "avatar" ? bodyHint.Text : "");
            values.Clear();
            var current = categories[category.SelectedIndex].Rows("genres");
            string automatic = "自動";
            if (!item.Flag("genreLocked") && item.Text("genre") is { Length: > 0 } value && draft.Category == item.Text("category"))
            {
                string label = current.FirstOrDefault(g => g.Text("key") == value).Text("label");
                automatic = $"自動（いまは{(label == "" ? value : label)}）";
            }
            values.Add(("", automatic));
            values.AddRange(current.Select(g => (g.Text("key"), g.Text("label"))));
            if (!values.Any(g => g.Key == draft.Genre))
            {
                // Keep an older locked value until the user changes it. Only
                // changing categories can invalidate the current selection.
                if (draft.Category == item.Text("category") && draft.Genre == item.Text("genre"))
                    values.Add((draft.Genre, draft.Genre + "（現在のジャンル）"));
                else draft.Genre = "";
            }
            genre.ItemsSource = values.Select(g => g.Label).ToArray();
            genre.SelectedIndex = values.FindIndex(g => g.Key == draft.Genre);
            updating = false;
        }
        if (category.SelectedIndex < 0) throw new InvalidOperationException("商品のカテゴリを確認できません。");
        DrawGenres();
        category.SelectionChanged += (_, _) =>
        {
            if (category.SelectedIndex < 0) return;
            draft.Category = categories[category.SelectedIndex].Text("key");
            DrawGenres();
            changed();
        };
        genre.SelectionChanged += (_, _) =>
        {
            if (updating || genre.SelectedIndex < 0) return;
            draft.Genre = values[genre.SelectedIndex].Key;
            changed();
        };
        var row = BrowseControls.Line(BrowseControls.Star, BrowseControls.Star);
        row.RowDefinitions.Add(new() { Height = GridLength.Auto });
        row.RowDefinitions.Add(new() { Height = GridLength.Auto });
        row.RowDefinitions.Add(new() { Height = GridLength.Auto });
        BrowseControls.Place(row, category, 0);
        BrowseControls.Place(row, genre, 1);
        Grid.SetColumnSpan(bodyHint, 2);
        BrowseControls.Place(row, bodyHint, 0, 2);
        row.SizeChanged += (_, args) =>
        {
            bool compact = args.NewSize.Width < 425;
            row.RowSpacing = compact ? 8 : 0;
            Grid.SetColumnSpan(category, compact ? 2 : 1);
            Grid.SetColumnSpan(genre, compact ? 2 : 1);
            Grid.SetColumn(genre, compact ? 0 : 1);
            Grid.SetRow(genre, compact ? 1 : 0);
        };
        return row;
    }

    // Match avatarSearch.ts on Unicode code points. Only rank suggestions in
    // the picker. A close spelling never changes a link or edition on its own.
    private static double ProductAvatarScore(string query, string name)
    {
        if (name.Length == 0) return 0;
        if (name == query) return 1;
        if (name.StartsWith(query, StringComparison.Ordinal) || query.StartsWith(name, StringComparison.Ordinal)) return .92;
        if (name.Contains(query, StringComparison.Ordinal) || query.Contains(name, StringComparison.Ordinal)) return .75;
        var left = query.EnumerateRunes().ToArray();
        var right = name.EnumerateRunes().ToArray();
        if (left.Length < 2 || right.Length < 2) return 0;
        var counts = new Dictionary<(Rune, Rune), int>();
        for (int i = 1; i < right.Length; i++)
        {
            var pair = (right[i - 1], right[i]);
            counts[pair] = counts.GetValueOrDefault(pair) + 1;
        }
        int overlap = 0;
        for (int i = 1; i < left.Length; i++)
        {
            var pair = (left[i - 1], left[i]);
            if (counts.GetValueOrDefault(pair) == 0) continue;
            counts[pair]--;
            overlap++;
        }
        return Math.Min(.74, 2d * overlap / (left.Length + right.Length - 2));
    }

    private sealed record ProductAvatar(string Id, string Name, bool Owned, string[] Names);

    private static CheckBox ProductAvatarOption(ProductAvatar avatar, HashSet<string> selected, string note, Action changed)
    {
        var content = new StackPanel { Spacing = 2 };
        var label = Paragraph(avatar.Name);
        label.IsTextSelectionEnabled = false;
        content.Children.Add(label);
        if (note != "") content.Children.Add(InspectorNote(note));
        var option = new CheckBox
        {
            Content = content, IsChecked = selected.Contains(avatar.Id),
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        AutomationProperties.SetName(option, avatar.Name + (note.Length > 0 ? "　" + note : ""));
        option.Click += (_, _) =>
        {
            if (option.IsChecked == true) selected.Add(avatar.Id);
            else selected.Remove(avatar.Id);
            changed();
        };
        return option;
    }

    private static void ProductAvatarFields(StackPanel form, JsonElement knowledge, ProductDraft draft,
        ScrollViewer scope, ScrollViewer editions, Action changed)
    {
        var avatars = knowledge.Rows("avatars").Select(a =>
        {
            string name = a.Text("displayName");
            string[] names = SavedAvatarModel.Strings(a, "aliases").Prepend(name)
                .Select(n => n.Trim().ToLowerInvariant()).ToArray();
            return new ProductAvatar(a.Text("id"), name, a.Flag("owned"), names);
        }).ToArray();
        var index = avatars.Select(a => a.Id).ToHashSet(StringComparer.Ordinal);
        if (!draft.Scope.IsSubsetOf(index) || !draft.Editions.IsSubsetOf(index))
            throw new InvalidOperationException("アバターの対応表が変わりました。商品を読み直してください。");
        var count = InspectorHeading("", 15);
        AutomationProperties.SetLiveSetting(count, AutomationLiveSetting.Polite);
        form.Children.Add(count);
        form.Children.Add(InspectorNote("商品説明にある対応アバターを選びます。アバター詳細の一覧と件数に使います。変更すると固定され、自動分類では変わりません。"));
        var owned = new CheckBox { Content = "所持アバターのみ" };
        var selected = new CheckBox { Content = "選択済みのみ" };
        var filters = new CommandStrip { Spacing = 8 };
        filters.Children.Add(owned);
        filters.Children.Add(selected);
        form.Children.Add(filters);
        var query = new TextBox { PlaceholderText = "名前・別名で絞り込み" };
        var input = query.WatchFilter();
        AutomationProperties.SetName(query, "対応アバターを名前で探す");
        form.Children.Add(query);
        var options = new StackPanel();
        scope.Content = options;
        AutomationProperties.SetName(scope, "商品の対応範囲");
        form.Children.Add(scope);

        form.Children.Add(InspectorHeading("購入した対応版", 15));
        form.Children.Add(InspectorNote("アバターごとに分けて販売されている商品で、購入した版を選びます。アバター詳細での振り分けと購入履歴のアバター別集計に使います。"));
        string[] modes = ["auto", "specific", "all", "unknown"];
        var mode = new ComboBox
        {
            ItemsSource = new[] { "購入情報から判定", "個別の対応版を指定", "全対応版セット・1版で全アバター対応", "対応版未設定" },
            SelectedIndex = Array.IndexOf(modes, draft.Mode), HorizontalAlignment = HorizontalAlignment.Stretch
        };
        if (mode.SelectedIndex < 0) throw new InvalidOperationException("購入した対応版を確認できません。");
        AutomationProperties.SetName(mode, "購入した対応版");
        form.Children.Add(mode);
        var editionHint = InspectorNote("");
        AutomationProperties.SetLiveSetting(editionHint, AutomationLiveSetting.Polite);
        form.Children.Add(editionHint);
        var choices = new StackPanel();
        editions.Content = choices;
        AutomationProperties.SetName(editions, "購入した対応版のアバター");
        form.Children.Add(editions);
        form.Children.Add(InspectorNote("商品の対応範囲とは別に保存します。アバター本体の所持は変わりません。"));

        void EditionHint()
        {
            editionHint.Text = draft.Mode switch
            {
                "all" => "「商品の対応範囲」に含まれるすべてのアバターを対象にします。",
                "specific" when draft.Editions.Count > 0 => $"{draft.Editions.Count:N0} 件選択中",
                "specific" when draft.Scope.Count == 0 => "先に上の「商品の対応範囲」でアバターを選んでください。",
                "specific" => "購入した対応版を選んでください。",
                _ => ""
            };
            editionHint.Visibility = If(editionHint.Text != "");
        }
        void DrawEditions()
        {
            EditionHint();
            choices.Children.Clear();
            var candidates = avatars.Where(a => draft.Scope.Contains(a.Id) || draft.Editions.Contains(a.Id)).ToArray();
            editions.Visibility = If(draft.Mode == "specific" && candidates.Length > 0);
            if (draft.Mode != "specific") return;
            AppendBatch(choices, candidates, avatar =>
            {
                bool outside = !draft.Scope.Contains(avatar.Id);
                return ProductAvatarOption(avatar, draft.Editions, outside ? "対応範囲外です。選択を外すことをおすすめします。" : "", () =>
                {
                    if (outside) DrawEditions();
                    else EditionHint();
                    changed();
                });
            });
        }
        void Count() => count.Text = $"商品の対応範囲　{draft.Scope.Count:N0} 件選択中";
        void DrawScope()
        {
            Count();
            options.Children.Clear();
            if (scope.IsLoaded) scope.ChangeView(null, 0, null, true);
            string needle = input.Text.Trim().ToLowerInvariant();
            var visible = avatars.Where(a => (owned.IsChecked != true || a.Owned) &&
                (selected.IsChecked != true || draft.Scope.Contains(a.Id)));
            var matches = visible.Select(a => (Avatar: a, Score: needle == "" ? 1d : a.Names.Max(n => ProductAvatarScore(needle, n))))
                .Where(m => m.Score >= .30);
            if (needle != "") matches = matches.OrderByDescending(m => m.Score).ThenBy(m => m.Avatar.Name, BrowseControls.Names);
            var rows = matches.ToArray();
            if (rows.Length == 0) options.Children.Add(InspectorNote("一致するアバターがありません。"));
            AppendBatch(options, rows, row => ProductAvatarOption(row.Avatar, draft.Scope,
                row.Score < .75 ? "名前が似ている候補です。一致するか確認してください。" : "", () =>
                {
                    if (selected.IsChecked == true) DrawScope();
                    else Count();
                    DrawEditions();
                    changed();
                }));
        }
        mode.SelectionChanged += (_, _) =>
        {
            if (mode.SelectedIndex < 0 || modes[mode.SelectedIndex] == draft.Mode) return;
            draft.Mode = modes[mode.SelectedIndex];
            draft.Editions.Clear();
            DrawEditions();
            changed();
        };
        owned.Click += (_, _) => DrawScope();
        selected.Click += (_, _) => DrawScope();
        input.Changed += _ => DrawScope();
        query.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing || e.Key != Windows.System.VirtualKey.Escape || input.Text == "") return;
            e.Handled = true;
            query.Text = "";
        };
        DrawScope();
        DrawEditions();
    }

    private async Task EditProductClassification(Asset asset)
    {
        var owner = Host;
        while (owner == client.Host)
        {
            var item = await Request("product", asset.Id);
            if (owner != client.Host) return;
            if (item.Text("boothId") != asset.Id || item.Text("revision") == "" || item.Rows("categories").Length == 0)
                throw new InvalidOperationException("商品の分類を確認できません。一覧を読み直してください。");
            var knowledge = await Request("knowledge");
            if (owner != client.Host) return;
            var draft = new ProductDraft(item);
            var form = new StackPanel { Spacing = 10, Padding = new(0, 0, 12, 4) };
            var scroll = new ScrollViewer
            {
                Content = form, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                HorizontalScrollMode = ScrollMode.Disabled, HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled
            };
            var dialog = Prompt("分類を編集", scroll, "保存");
            dialog.DefaultButton = ContentDialogButton.None;
            bool canMarkOwned = CatalogDisplay.ShowOwnedAction(item);
            if (canMarkOwned) dialog.SecondaryButtonText = "所持アバターにする";
            const double width = 640;
            dialog.Resources["ContentDialogMaxWidth"] = width;
            bool reload = false;
            var error = new InfoBar
            {
                IsClosable = false, Severity = InfoBarSeverity.Error,
                ActionButton = LiveButton("読み直す", () => { reload = true; dialog.Hide(); })
            };
            form.Children.Add(error);
            var info = new StackPanel { Spacing = 3 };
            info.Children.Add(InspectorHeading(item.Text("title"), 16));
            info.Children.Add(InspectorNote(item.Text("shop") is { Length: > 0 } shop ? shop : "ショップ不明"));
            if (BoothProductUrl(asset) != null) info.Children.Add(FileLink("BOOTH を開く", () => OpenBoothProduct(asset)));
            form.Children.Add(LibraryPages.Line(AssetRow.Artwork(asset, 64), info, false));
            void Check()
            {
                bool missingEdition = draft.Mode == "specific" && draft.Editions.Count == 0;
                dialog.IsPrimaryButtonEnabled = !missingEdition && draft.Changes().Count > 1;
            }
            form.Children.Add(ProductClassificationFields(item, draft, Check));
            var generic = new CheckBox { Content = "汎用", IsChecked = draft.Generic };
            generic.Click += (_, _) => { draft.Generic = generic.IsChecked == true; Check(); };
            form.Children.Add(LibraryPages.Band(generic, InspectorNote("特定のアバターに依存せず、どのアバターにも使える商品"), 425, 310));
            static ScrollViewer Picker() => new()
            {
                VerticalScrollBarVisibility = ScrollBarVisibility.Auto, HorizontalContentAlignment = HorizontalAlignment.Stretch,
                BorderBrush = SettingsBrush("FieldBorderBrush"), BorderThickness = new(1), CornerRadius = new(6),
                Padding = new(8, 4, 14, 4)
            };
            var scope = Picker();
            var editions = Picker();
            ProductAvatarFields(form, knowledge, draft, scope, editions, Check);
            Check();

            void Fit()
            {
                scroll.Width = Math.Clamp(ActualWidth - 116, 252, width - 60);
                scroll.MaxHeight = Math.Clamp(ActualHeight - 225, 165, 780);
                scope.MaxHeight = editions.MaxHeight = Math.Clamp(ActualHeight * .25, 85, 200);
            }
            void Resize(object sender, SizeChangedEventArgs args) => Fit();
            Fit();
            scroll.Loaded += (_, _) =>
            {
                for (var node = VisualTreeHelper.GetParent(scroll); node != null; node = VisualTreeHelper.GetParent(node))
                {
                    if (node is not FrameworkElement { Name: "BackgroundElement" } background) continue;
                    background.MaxWidth = width;
                    break;
                }
                Fit();
                if (error.IsOpen) scroll.ChangeView(null, 0, null, true);
                SizeChanged += Resize;
            };
            scroll.Unloaded += (_, _) => SizeChanged -= Resize;
            while (owner == client.Host)
            {
                reload = false;
                var answer = await dialog.ShowAsync();
                if (owner != client.Host) return;
                var changes = draft.Changes();
                if (answer == ContentDialogResult.Secondary && canMarkOwned)
                {
                    // Ownership uses the saved product, never the editor draft.
                    // Keep the draft intact on cancellation and on a rejected registration.
                    string message = $"「{item.Text("title")}」を、持っているアバター本体として記録します。";
                    if (changes.Count > 1) message += "\n\n登録すると、この画面で保存していない変更は破棄されます。";
                    bool confirmed = await ConfirmLive("所持アバターにしますか？", message,
                        changes.Count > 1 ? "変更を破棄して登録" : "所持アバターにする");
                    if (owner != client.Host) return;
                    if (!confirmed) continue;
                    try { await Request("markOwnedAvatar", asset.Id); }
                    catch (InvalidOperationException ex)
                    {
                        error.Message = ex.Message;
                        error.IsOpen = true;
                        continue;
                    }
                    if (owner != client.Host) return;
                    await ReloadLive();
                    if (owner == client.Host) LiveMessage("所持アバターにしました。");
                    return;
                }
                if (answer != ContentDialogResult.Primary)
                {
                    if (changes.Count > 1 && !await ConfirmLive("保存していない変更があります",
                        reload ? "変更を捨てて商品を読み直しますか？" : "変更を捨てて閉じますか？", "変更を捨てる")) continue;
                    if (reload) break;
                    return;
                }
                if (!dialog.IsPrimaryButtonEnabled || changes.Count == 1) continue;
                try
                {
                    await Host.Send(new JsonObject
                    {
                        ["op"] = "productUpdate", ["revision"] = item.Text("revision"),
                        ["editClassification"] = true, ["update"] = changes
                    });
                }
                catch (InvalidOperationException ex)
                {
                    error.Message = ex.Message;
                    error.IsOpen = true;
                    continue;
                }
                if (owner != client.Host) return;
                await ReloadLive();
                if (owner == client.Host) LiveMessage("修正を保存しました。");
                return;
            }
        }
    }
}
