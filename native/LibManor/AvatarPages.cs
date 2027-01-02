using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using Microsoft.UI.Input;
using Windows.System;
using Windows.UI.Core;

namespace LibManor;

internal static partial class LibraryPages
{
    internal static Func<Avatar, string[]> AvatarCounts(LibraryState state)
    {
        int genericCount = state.Items.Count(item => item.Coverage?.Generic == true);
        var byAvatar = state.Items.SelectMany(a => a.AvatarKeys, (a, key) => (key, a.Genre)).ToLookup(x => x.key, x => x.Genre);
        return avatar =>
        {
            var genres = byAvatar[state.KeyFor(avatar)];
            string[] counts = [$"衣装 {genres.Count(g => g == "衣装")}", $"髪 {genres.Count(g => g == "髪型")}",
                $"ギミック {genres.Count(g => g == "ギミック")}"];
            return genericCount > 0 ? [.. counts, $"汎用 {genericCount}"] : counts;
        };
    }

    public static FrameworkElement Avatars(LibraryState state, Action<Avatar> open, Func<Avatar, bool, MenuFlyout> menu,
        ViewState ui, Action import, Action assets)
    {
        var pos = ui.Avatars;
        var search = Search("名前で絞り込む", pos);
        AutomationProperties.SetName(search, "アバターを名前で絞り込む");
        var owned = new ToggleSwitch
        {
            IsOn = ui.OnlyOwned, OnContent = "持っているアバターだけ表示", OffContent = "持っているアバターだけ表示"
        };
        AutomationProperties.SetName(owned, "持っているアバターだけ表示");
        var body = new StackPanel { Spacing = 20 };
        var output = new StackPanel { Spacing = 12 };
        var page = Page(body, pos);
        var countsFor = AvatarCounts(state);
        var lookup = state.Avatars.ToDictionary(a => a.Id, a => Workspace.Fold(string.Join(" ", [a.Name, a.Body, .. a.Aliases])));
        var mode = Choices("表示のまとめ方", ["素体別", "一覧"], ui.Flat ? 1 : 0,
            index => { ui.Flat = index == 1; Filter(true); });
        var toolbar = Band(search, Strip(owned, mode), 490);
        var header = Band(Text("アバター", 20), toolbar, 755, 558);
        body.Children.Add(header);
        body.Children.Add(output);
        header.SizeChanged += (_, e) =>
        {
            if (e.NewSize.Width < 510) owned.OnContent = owned.OffContent = "所持のみ";
            else owned.OnContent = owned.OffContent = "持っているアバターだけ表示";
        };
        string Group(Avatar a) => ui.Flat ? "" : string.IsNullOrWhiteSpace(a.Body) ? "個別のアバター" : a.Body;
        FrameworkElement Portrait(Avatar a)
        {
            var summary = string.Join("   ", countsFor(a));
            var text = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
            var name = Text(a.Name, 15);
            text.Children.Add(name);
            var counts = Text(summary, 12, true);
            counts.TextWrapping = TextWrapping.Wrap;
            text.Children.Add(counts);
            var portrait = LocalPortrait(a, 56);
            var row = Line(portrait, text, false);
            row.Margin = new Thickness(10);
            var card = Card(a.Name, summary, row, () => open(a), pos, a.Id);
            card.Style = (Style)Application.Current.Resources["SurfaceButtonStyle"];
            BrowseControls.KeepRowHover(card, card);
            card.CornerRadius = new(7);
            card.ContextFlyout = menu(a, true);
            return card;
        }
        void Draw(bool animate)
        {
            var terms = Terms(pos);
            var data = state.Avatars.Where(a => (!ui.OnlyOwned || a.Owned) && terms.All(t => lookup[a.Id].Contains(t)))
                .GroupBy(a => a.Owned).OrderByDescending(g => g.Key)
                .SelectMany(group => group.GroupBy(Group).SelectMany(avatars => avatars)).ToArray();
            string empty = terms.Length > 0 ? "一致するアバターがありません。" :
                ui.OnlyOwned ? "持っているアバターがありません。所持の条件を外すと衣装の対応先も表示できます。" :
                "このライブラリにアバターがありません。";
            Results(output, pos, data, empty, slice =>
            {
                foreach (var group in slice.GroupBy(a => a.Owned))
                {
                    if (!ui.OnlyOwned) output.Children.Add(Text(group.Key ? "持っているアバター" : "衣装の対応先", 15));
                    if (!group.Key) output.Children.Add(Text("所持が登録されていないアバターです。", 14, true));
                    foreach (var section in group.GroupBy(Group))
                    {
                        if (section.Key.Length > 0) output.Children.Add(Text(section.Key, 12, true));
                        output.Children.Add(Tiles(section.Select(Portrait), 260, 10));
                    }
                }
            }, () => { Draw(true); page.ChangeView(null, 0, null, true); });
            if (terms.Length == 0 && pos.Offset == 0 && !state.Avatars.Any(a => a.Owned))
            {
                if (data.Length == 0) output.Children.Clear();
                var emptyOwned = new StackPanel { Spacing = 8 };
                if (!ui.OnlyOwned) emptyOwned.Children.Add(Text("持っているアバター", 15));
                bool noProducts = state.Items.Length + state.Worlds.Length == 0;
                var note = Text(noProducts ? "BOOTH の商品情報をまだ読み込んでいません。読み込んで分類すると、持っているアバターと対応する衣装がここに出ます。" :
                    "持っているアバター本体が見つかりませんでした。本体商品はアセット一覧から登録できます。", 14, true);
                note.TextWrapping = TextWrapping.Wrap;
                emptyOwned.Children.Add(note);
                emptyOwned.Children.Add(Link(noProducts ? "BOOTH から読み込む" : "アセットを見る", noProducts ? import : assets));
                output.Children.Insert(0, emptyOwned);
            }
            if (animate) Motion.Enter(output);
        }
        void Filter(bool animate)
        {
            pos.Reset();
            Draw(animate);
            page.ChangeView(null, 0, null, true);
        }
        search.WatchFilter(text => { if (text == pos.Query) return; pos.Query = text; Filter(false); });
        owned.Toggled += (_, _) => { ui.OnlyOwned = owned.IsOn; Filter(true); };
        Draw(false);
        return page;
    }

    internal sealed record AvatarControls(Action Back, Action<string> Browse, MenuFlyout Menu, FrameworkElement? Add,
        FrameworkElement? Files, FrameworkElement? Info, FrameworkElement Sets,
        Action<string> OpenProject, Action AllProjects, Action<Avatar> OpenAvatar, MainPage.AvatarItemContext Items,
        HeroActions? Pictures, FrameworkElement? Merge);

    public static FrameworkElement AvatarDetail(LibraryState state, Avatar avatar, AvatarControls controls,
        ViewState ui, int heroHeight, bool itemsExpanded, Action<bool> saveExpanded)
    {
        if (!ui.Details.TryGetValue(avatar.Id, out var pos)) ui.Details[avatar.Id] = pos = new Position();
        var main = new StackPanel { Spacing = 16 };
        var body = new StackPanel { Spacing = 14 };
        var page = Page(main, pos);
        if (heroHeight > 0)
        {
            page.Padding = new Thickness(0, 0, 0, 24);
            body.Margin = new Thickness(28, 0, 28, 0);
        }
        var avatarKey = state.KeyFor(avatar);
        var matches = state.Items.Where(a => a.AvatarKeys.Contains(avatarKey) && a.Coverage?.Generic != true).ToArray();
        var genericItems = state.Items.Where(a => a.Coverage?.Generic == true).ToArray();
        var total = matches.Length + genericItems.Length;
        var nav = Link("アバター一覧へ戻る", controls.Back);
        nav.HorizontalAlignment = HorizontalAlignment.Left;
        var more = new Button { Flyout = controls.Menu };
        IconButton(more, avatar.Name + "の操作", "\uE712");
        var info = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        if (heroHeight > 0) info.Children.Add(Text("アバター", 12, true));
        var heading = Text(avatar.Name, 28);
        heading.IsTextSelectionEnabled = true;
        heading.TextWrapping = TextWrapping.Wrap;
        info.Children.Add(heading);
        info.Children.Add(Text(string.Join(" ・ ", new[] { avatar.Owned ? "所持アバター" : "所持未登録", avatar.Body }
            .Where(s => !string.IsNullOrWhiteSpace(s))), 14, true));
        var hero = AvatarHeader(avatar, heroHeight, info, heading, nav, more, controls, page);
        hero.ContextFlyout = controls.Menu;
        main.Children.Add(hero);
        main.Children.Add(body);

        var list = new StackPanel { Spacing = 12 };
        var items = new Expander
        {
            Header = $"対応アイテム　{total} 件", IsExpanded = itemsExpanded, Content = list,
            HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
        items.Expanding += (_, _) => saveExpanded?.Invoke(true);
        items.Collapsed += (_, _) => saveExpanded?.Invoke(false);

        // Reserve the remainder of the viewport after a jump or filter change.
        // Otherwise shrinking the list scrolls the controls out from under the pointer.
        bool keepTop = pos.Top > 0;
        void ResetItemFilter()
        {
            // Filtering leaves this section in place. A subsequent reload
            // needs its current offset even if no ViewChanged event fired.
            pos.Reset();
            pos.OtherOffset = null;
            pos.Top = page.VerticalOffset;
        }
        void FitItems() => list.MinHeight = keepTop ? Math.Max(0, page.ActualHeight - 76) : 0;
        page.SizeChanged += (_, _) => FitItems();
        void Jump()
        {
            keepTop = true;
            FitItems();
            items.IsExpanded = true;
            page.UpdateLayout();
            var y = items.TransformToVisual(main).TransformPoint(new Windows.Foundation.Point(0, 0)).Y;
            page.ChangeView(null, Math.Max(0, y - 2), null, true);
        }
        var toolbar = new CommandStrip { HorizontalAlignment = HorizontalAlignment.Right, Spacing = 8 };
        if (total > 0) toolbar.Children.Add(Link($"対応アイテムへ　{total} 件", Jump));
        if (controls.Add != null) toolbar.Children.Add(controls.Add);
        if (toolbar.Children.Count > 0) body.Children.Add(toolbar);
        if (controls.Files != null) body.Children.Add(controls.Files);
        void Related(string name, IEnumerable<(string Key, string Label, Action Open)> links, string empty)
        {
            var strip = new CommandStrip { Spacing = 6 };
            strip.Children.Add(Text(name, 14));
            foreach (var (key, label, action) in links)
            {
                var button = Link(label, action);
                pos.Track(button, key);
                strip.Children.Add(button);
            }
            if (strip.Children.Count == 1)
            {
                if (empty.Length == 0) return;
                strip.Children.Add(Text(empty, 13, true));
            }
            body.Children.Add(strip);
        }
        if (controls.Items.ProjectLinks(pos) is { } projects) body.Children.Add(projects);
        else
        {
            var projectLinks = state.Projects.Where(p => p.AvatarIds.Contains(avatar.Id))
                .Select(p => ("project:" + p.Id, p.Name, (Action)(() => controls.OpenProject(p.Id))));
            Related("Unity プロジェクト", projectLinks.Append(("projects", "プロジェクト一覧", controls.AllProjects)), "");
        }
        body.Children.Add(controls.Sets);
        if (!string.IsNullOrWhiteSpace(avatar.Body))
            Related($"同じ素体（{avatar.Body}）", state.Avatars.Where(a => a.Id != avatar.Id &&
                (state.Live ? a.BodyId == avatar.BodyId : a.Body == avatar.Body))
                .Select(a => ("avatar:" + a.Id, a.Name, (Action)(() => controls.OpenAvatar(a)))), "");

        var infoRows = new StackPanel { Spacing = 8 };
        var aliases = Text(avatar.Aliases.Length > 0 ? "別名　" + string.Join(" / ", avatar.Aliases) :
            "別名はまだ登録されていません。", 13, true);
        aliases.TextWrapping = TextWrapping.Wrap;
        infoRows.Children.Add(aliases);
        if (controls.Info != null) infoRows.Children.Add(controls.Info);
        Expander DetailSection(string key, Func<FrameworkElement> content, int? productCount = null)
        {
            var section = new Expander
            {
                Header = productCount == null ? key : $"{key}　{productCount} 件", HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            if (pos.ExpandedSections.Contains(key))
            {
                section.Content = content();
                section.IsExpanded = true;
            }
            section.Expanding += (_, _) =>
            {
                pos.ExpandedSections.Add(key);
                section.Content ??= content();
            };
            section.Collapsed += (_, _) =>
            {
                if (!section.IsExpanded) pos.ExpandedSections.Remove(key);
            };
            return section;
        }
        body.Children.Add(DetailSection("アバターの情報", () => infoRows));
        var unset = state.Items.Where(a => a.Coverage?.Unset.Contains(avatar.Id) == true).ToArray();
        if (total == 0)
            body.Children.Add(Text("このアバターに結び付いた衣装・髪・ギミックはまだありません。", 14, true));
        if (total > 0 || unset.Length > 0) body.Children.Add(items);
        var other = controls.Items.CanLoadOutfits ? OtherOutfitSection(controls.Items, pos, page) : null;
        if (other != null) body.Children.Add(other);
        if (controls.Merge != null) body.Children.Add(controls.Merge);
        if (total == 0 && unset.Length == 0) return page;
        var search = Search("商品・ショップ・ジャンル・版・ファイル名・フォルダー名で絞り込み", pos);
        AutomationProperties.SetName(search, "対応アイテムを絞り込む");
        var status = new ComboBox { MinWidth = 120, MaxWidth = 260 };
        foreach (var label in new[] { "すべて", "ローカル", "リモート", "未ダウンロード" }) status.Items.Add(label);
        string? pendingFilter = pos.Status == 4 ? pos.FilterProject : null;
        string? currentProject = null;
        if (pos.Status >= status.Items.Count) pos.Status = 0;
        status.SelectedIndex = pos.Status;
        AutomationProperties.SetName(status, "対応アイテムの状態");
        bool restoring = false;
        var chooser = controls.Items.ProjectChooser((id, project, checking) =>
        {
            if (checking && pos.Status == 4) pendingFilter = pos.FilterProject;
            if (pendingFilter != id) pendingFilter = null;
            restoring = true;
            if (status.Items.Count > 4)
            {
                if (status.SelectedIndex == 4) status.SelectedIndex = 0;
                status.Items.RemoveAt(4);
            }
            currentProject = project == null ? null : id;
            if (project != null)
            {
                status.Items.Add($"{project} に未導入");
                if (pendingFilter == id) status.SelectedIndex = 4;
            }
            if (!checking) pendingFilter = null;
            restoring = false;
        });
        if (chooser != null) list.Children.Add(chooser);
        var genres = new Grid();
        var output = new StackPanel { Spacing = 7 };
        var count = Text("", 13, true);
        var reset = new Button { Content = "条件を外す" };
        var note = Text("", 13, true);
        note.TextWrapping = TextWrapping.Wrap;
        var retry = new Button { Content = "再確認", Visibility = Visibility.Collapsed };
        var summary = Band(Line(count, note, false), retry, 450);
        list.Children.Add(genres);
        list.Children.Add(Band(search, Strip(status, reset), 600));
        list.Children.Add(summary);
        list.Children.Add(output);
        list.Children.Add(Link("アセットで見る", () => controls.Browse(pos.Genre)));

        var byGenre = matches.GroupBy(a => a.Genre).OrderBy(group => GenreIndex(group.Key)).ToArray();
        if (pos.Genre != "" && !byGenre.Any(g => g.Key == pos.Genre)) pos.Genre = "";
        var index = matches.Concat(genericItems).ToDictionary(a => a.Id, a => Workspace.Fold(
            string.Join("\n", a.Files.Concat(a.FolderNames).Concat(a.FileDetails.Select(f => f.EditionLabels))
                .Concat(a.Variations.Select(v => v.Name))
                .Prepend(MainPage.AvatarItemContext.ItemText(a)))));
        string[] rendered = [];
        int renderedIndex = -1;
        void AdditionalItems(string title, Asset[] products, string? explanation = null)
        {
            if (products.Length == 0) return;
            output.Children.Add(DetailSection(title, () =>
            {
                var rows = new StackPanel { Spacing = 7 };
                if (explanation != null)
                {
                    var help = Text(explanation, 13, true);
                    help.TextWrapping = TextWrapping.Wrap;
                    rows.Children.Add(help);
                }
                AppendProducts(rows, products, (true, title));
                return rows;
            }, products.Length));
        }
        void AppendProducts(StackPanel rows, Asset[] data, (bool Additional, string Group) key)
        {
            const int batch = 30;
            int shown = 0;
            var more = new Button();
            bool queued = false;
            void Schedule()
            {
                if (queued || !more.IsLoaded || !items.IsExpanded || shown >= data.Length) return;
                queued = more.DispatcherQueue.TryEnqueue(Microsoft.UI.Dispatching.DispatcherQueuePriority.Low, () =>
                {
                    queued = false;
                    if (!page.IsLoaded || !more.IsLoaded || !items.IsExpanded || shown >= data.Length ||
                        page.ViewportHeight <= 0 || more.ActualHeight <= 0) return;
                    double y = more.TransformToVisual(page).TransformPoint(new Windows.Foundation.Point()).Y;
                    if (y < -more.ActualHeight || y > page.ViewportHeight * 1.6) return;
                    // Build a small number of native controls ahead of the
                    // viewport. Keyboard users can still invoke the button.
                    pos.ItemLimits[key] = shown + 10;
                    Append(pos.ItemLimits[key]);
                });
            }
            void Scrolled(object? sender, ScrollViewerViewChangedEventArgs args) => Schedule();
            more.Loaded += (_, _) => { page.ViewChanged += Scrolled; Schedule(); };
            more.Unloaded += (_, _) => page.ViewChanged -= Scrolled;
            void Append(int limit)
            {
                int stop = Math.Min(data.Length, limit);
                if (shown == 0) rows.Children.Add(more);
                while (shown < stop) rows.Children.Insert(rows.Children.Count - 1, controls.Items.Card(data[shown++]));
                if (shown >= data.Length) { rows.Children.Remove(more); return; }
                more.Content = $"さらに表示　残り {data.Length - shown} 件";
                AutomationProperties.SetName(more, $"{key.Group}をさらに表示　残り {data.Length - shown} 件");
            }
            more.Click += (_, _) =>
            {
                int first = rows.Children.IndexOf(more);
                if (first < 0) return;
                pos.ItemLimits[key] = shown + batch;
                Append(pos.ItemLimits[key]);
                if (rows.Children[first] is FrameworkElement added)
                    added.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
            };
            Append(pos.ItemLimits.GetValueOrDefault(key, batch));
        }
        void CheckRemote()
        {
            controls.Items.StopChecking();
            note.Visibility = retry.Visibility = Visibility.Collapsed;
            if (pos.Status is not (2 or 3)) return;
            if (!state.RemoteConfigured && pos.Status == 2)
            {
                note.Text = "リモートの保存先が設定されていません。";
                note.Visibility = Visibility.Visible;
                return;
            }
            var terms = Terms(pos);
            var candidates = matches.Concat(genericItems).Where(a => terms.All(term => index[a.Id].Contains(term)));
            _ = controls.Items.CheckRemote(items, candidates, note, retry, () => Draw(false, false));
        }
        void Draw(bool animate, bool probe = true)
        {
            if (probe) CheckRemote();
            if (other != null) other.Visibility = pos.Genre == "" ? Visibility.Visible : Visibility.Collapsed;
            var terms = Terms(pos);
            controls.Items.FileSearch = terms.Length > 0 ? new LibrarySearch(pos.Query) : null;
            bool Matches(Asset a) => controls.Items.Matches(a, pos.Status) &&
                terms.All(term => index[a.Id].Contains(term));
            var generic = genericItems.Where(Matches).ToArray();
            var groups = byGenre.Select(g => (g.Key, Items: g.Where(Matches).ToArray())).ToArray();
            var visible = groups.Where(g => g.Items.Length > 0 || g.Key == pos.Genre).ToArray();
            var labels = visible.Select(g => $"{g.Key}  {g.Items.Length}")
                .Prepend($"すべて  {groups.Sum(g => g.Items.Length) + generic.Length}").ToArray();
            int current = 1 + Array.FindIndex(visible, g => g.Key == pos.Genre);
            // Keep the same focused tab and marker while changing only the list.
            if (current != renderedIndex || !rendered.SequenceEqual(labels))
            {
                rendered = labels;
                renderedIndex = current;
                genres.Children.Clear();
                genres.Children.Add(Choices("対応アイテムのジャンル", labels, current, selected =>
                {
                    renderedIndex = selected;
                    pos.Genre = selected == 0 ? "" : visible[selected - 1].Key;
                    ResetItemFilter();
                    Draw(true);
                    Jump();
                }));
            }
            var shown = visible.Where(g => pos.Genre == "" || g.Key == pos.Genre).SelectMany(g => g.Items).ToArray();
            int visibleCount = shown.Length + (pos.Genre == "" ? generic.Length : 0);
            count.Text = $"{total} 件中 {visibleCount} 件を表示";
            bool filtered = terms.Length > 0 || pos.Genre.Length > 0 || pos.Status > 0;
            if (filtered) keepTop = true;
            FitItems();
            reset.Visibility = count.Visibility = filtered ? Visibility.Visible : Visibility.Collapsed;
            summary.Visibility = count.Visibility;
            output.Children.Clear();
            foreach (var group in shown.GroupBy(a => a.Genre))
            {
                var icon = new FontIcon { FontSize = 16, Glyph = group.Key switch
                {
                    "衣装" => "\uE790", "髪型" => "\uE77B", "アクセサリ" => "\uE734",
                    "ギミック" => "\uE945", "シェーダー" => "\uE790", _ => "\uE8B7"
                }};
                var label = Strip(icon, Text(group.Key, 16), Text($"{group.Count()} 件", 13, true));
                label.Margin = new Thickness(0, 8, 0, 4);
                output.Children.Add(label);
                AppendProducts(output, group.ToArray(), (false, group.Key));
            }
            if (visibleCount == 0 && total > 0 && note.Visibility == Visibility.Collapsed)
                output.Children.Add(Text("条件に合う対応アイテムはありません。", 14, true));
            if (pos.Genre == "")
            {
                AdditionalItems("汎用", generic);
                AdditionalItems("対応版未設定", unset, "購入した対応版を判定できていません。商品の「購入した対応版」で設定すると上の一覧に移ります。");
            }
            if (animate) Motion.Enter(output);
        }
        items.Loaded += (_, _) => CheckRemote();
        items.Expanding += (_, _) => items.DispatcherQueue.TryEnqueue(CheckRemote);
        items.Unloaded += (_, _) => controls.Items.StopChecking();
        items.Collapsed += (_, _) => controls.Items.StopChecking();
        retry.Click += (_, _) =>
        {
            if (retry.Tag is string id) controls.Items.Retry(id);
            CheckRemote();
        };
        search.WatchFilter(text =>
        {
            if (pos.Query == text) return;
            pos.Query = text;
            ResetItemFilter();
            Draw(false);
        });
        reset.Click += (_, _) =>
        {
            pendingFilter = null;
            pos.FilterProject = null;
            ResetItemFilter();
            pos.Query = pos.Genre = "";
            pos.Status = 0;
            search.Text = "";
            status.SelectedIndex = 0;
            Draw(true);
        };
        status.SelectionChanged += (_, _) =>
        {
            if (status.SelectedIndex < 0 || pos.Status == status.SelectedIndex) return;
            if (!restoring) pendingFilter = null;
            pos.Status = status.SelectedIndex;
            pos.FilterProject = pos.Status == 4 ? currentProject : null;
            if (!restoring) ResetItemFilter();
            Draw(true);
        };
        page.KeyDown += (_, e) =>
        {
            if (e.Handled || e.Key != VirtualKey.F ||
                (InputKeyboardSource.GetKeyStateForCurrentThread(VirtualKey.Control) & CoreVirtualKeyStates.Down) == 0) return;
            Jump();
            search.Focus(FocusState.Keyboard);
            search.SelectAll();
            e.Handled = true;
        };
        Draw(false);
        return page;
    }

    internal static FrameworkElement LocalPortrait(Avatar avatar, int size)
    {
        if (avatar.Thumbnail == null || !Uri.TryCreate(avatar.Thumbnail, UriKind.Absolute, out var uri)
            || !uri.IsFile || uri.IsUnc) return Initial(avatar.Name, size);
        var image = new Image { Width = size, Height = size, Stretch = Stretch.UniformToFill };
        var frame = new Border { CornerRadius = new CornerRadius(8), Child = image };
        image.ImageFailed += (_, _) => frame.Child = Initial(avatar.Name, size);
        image.Source = new Microsoft.UI.Xaml.Media.Imaging.BitmapImage { DecodePixelWidth = size * 2, UriSource = uri };
        return frame;
    }

    private static int GenreIndex(string genre) => genre switch
    {
        "衣装" => 0, "靴・靴下" => 1, "髪型" => 2, "アクセサリ" => 3,
        "頭・耳・しっぽ" => 4, "メイク・肌テクスチャ" => 5, "アイテクスチャ" => 6,
        "表情・アニメーション" => 7, "ポーズ" => 8, "ギミック" => 9,
        "パーティクル・エフェクト" => 10, "シェーダー" => 11, "ツール・エディタ拡張" => 12, _ => 13
    };
}
