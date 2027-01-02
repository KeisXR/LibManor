using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using System.Text.Json;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private readonly DispatcherTimer searchDelay = new() { Interval = TimeSpan.FromMilliseconds(150) };
    private bool composingSearch;
    private string searchValue = "";
    private Route? enterSearchResults;

    private void InitGlobalSearch()
    {
        // As in App.tsx, never move the user away from an ongoing IME composition.
#if WINDOWS
        GlobalSearch.TextCompositionStarted += (_, _) => { composingSearch = true; searchDelay.Stop(); enterSearchResults = null; };
        GlobalSearch.TextCompositionEnded += (_, _) =>
        {
            if (!composingSearch) return;
            composingSearch = false;
            QueueGlobalSearch();
        };
#endif
        GlobalSearch.TextChanged += (_, _) => QueueGlobalSearch();
        GlobalSearch.LostFocus += (_, _) => enterSearchResults = null;
        GlobalSearch.PreviewKeyDown += (_, e) =>
        {
            if (e.Handled || composingSearch || e.Key != VirtualKey.Down || MultiKey() ||
                Down(VirtualKey.Menu) || Down(VirtualKey.Shift) || string.IsNullOrWhiteSpace(GlobalSearch.Text)) return;
            SearchNow();
            if (route.Kind != Screen.Search || route.Key != GlobalSearch.Text) return;
            e.Handled = true;
            enterSearchResults = route;
            if (searchView?.Results is { IsLoaded: true } list) FocusSearchResult(list);
        };
        AutomationProperties.SetHelpText(GlobalSearch, "↓ で検索結果へ、Ctrl+K で検索欄へ戻る");
        searchDelay.Tick += (_, _) => SearchNow();
    }

    private void LeaveSearch()
    {
        searchDelay.Stop();
        if (IsExplorer && ExplorerInput.Composing)
        {
            ExplorerInput.Restore(workspace.Query);
            ExplorerSearch.Text = workspace.Query;
        }
        if (composingSearch)
        {
            composingSearch = false;
            GlobalSearch.Text = searchValue;
        }
    }

    private void QueueGlobalSearch()
    {
        enterSearchResults = null;
        searchDelay.Stop();
        if (!ready || composingSearch || GlobalSearch.Text == searchValue) return;
        // Escape and the TextBox clear button should drop the old, actionable
        // results immediately. Empty searches don't need a host lookup.
        if (route.Kind == Screen.Search && string.IsNullOrWhiteSpace(GlobalSearch.Text)) SearchNow();
        else searchDelay.Start();
    }

    private void SyncGlobalSearch()
    {
        searchDelay.Stop();
        if (route.Kind != Screen.Search) return;
        searchValue = route.Key;
        if (GlobalSearch.Text != searchValue) GlobalSearch.Text = searchValue;
    }

    private void FindAll(object sender, KeyRoutedEventArgs e)
    {
        if (e.Key != VirtualKey.Enter || composingSearch) return;
        SearchNow();
        e.Handled = true;
    }

    private void SubmitGlobalSearch(object sender, RoutedEventArgs e)
    {
        SearchNow();
        GlobalSearch.Focus(FocusState.Programmatic);
    }

    private void SearchNow()
    {
        searchDelay.Stop();
        if (!ready || composingSearch) return;
        searchValue = GlobalSearch.Text;
        var next = new Route(Screen.Search, searchValue);
        if (route.Kind != Screen.Search) { Navigate(next); return; }
        if (next == route) return;
        // Search within one page. Back should go to the page before the query,
        // not step through every character typed.
        route = next;
        future.Clear();
        Refresh();
    }

    // Only the synchronous history capture needs the clicked row. Keeping
    // the row itself in navigation history would retain its recycled view.
    private (AssetRow Row, string Key)? openingAvatarLink;

    private void OpenRowAvatar(AssetRow row, Avatar avatar)
    {
        if (!CurrentFileRow(row)) return;
        if (!IsExplorer) { OpenAvatar(avatar); return; }
        openingAvatarLink = (row, workspace.State.KeyFor(avatar));
        try { OpenAvatar(avatar); }
        finally { openingAvatarLink = null; }
    }

    private void AvatarRow(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { DataContext: AssetRow row } && row.HasTarget &&
            workspace.State.Avatars.FirstOrDefault(a => workspace.State.KeyFor(a) == row.Item.AvatarKeys[0]) is { } avatar)
            OpenRowAvatar(row, avatar);
    }

    private void MoreAvatars(object sender, RoutedEventArgs e)
    {
        if (sender is not Button { DataContext: AssetRow { HasTarget: true } row } anchor ||
            !CurrentFileRow(row)) return;
        var state = workspace.State;
        var candidates = ExplorerLabels.OtherAvatars(state, row.Item);
        var originalFilter = workspace.Avatar;
        var body = new StackPanel { Width = 280, Spacing = 6 };
        body.Children.Add(InspectorHeading("ほかの対応アバター"));
        var query = new TextBox { PlaceholderText = "名前・別名で検索" };
        AutomationProperties.SetName(query, query.PlaceholderText);
        if (candidates.Length > 6) body.Children.Add(query);
        var options = new StackPanel { Spacing = 2 };
        var scroll = new ScrollViewer { Content = options, MaxHeight = 296, HorizontalContentAlignment = HorizontalAlignment.Stretch };
        body.Children.Add(scroll);
        var picker = new Flyout { Content = body };
        void Draw(string text)
        {
            options.Children.Clear();
            var search = new LibrarySearch(text);
            var matches = candidates.Where(a => search.Terms.Length == 0 ||
                search.Matches(LibrarySearch.AvatarNames(a))).ToArray();
            if (matches.Length == 0) options.Children.Add(InspectorNote("該当するアバターがありません。"));
            AppendBatch(options, matches, avatar =>
            {
                var button = FileLink(avatar.Name, () =>
                {
                    picker.Hide();
                    if (anchor.IsLoaded && anchor.DataContext == row && workspace.State == state && CurrentFileRow(row))
                        OpenRowAvatar(row, avatar);
                });
                button.HorizontalAlignment = HorizontalAlignment.Stretch;
                button.HorizontalContentAlignment = HorizontalAlignment.Left;
                button.Content = new TextBlock { Text = avatar.Name, TextTrimming = TextTrimming.CharacterEllipsis };
                AutomationProperties.SetName(button, avatar.Name + " の詳細を開く");
                ToolTipService.SetToolTip(button, avatar.Name);
                // Filtering an individual product link cannot reveal its neighbours.
                if (!IsExplorer || ProductLink) return button;
                var key = state.KeyFor(avatar);
                if (key.Length == 0) return button;
                var active = originalFilter == key;
                var action = active ? "解除" : "絞り込み";
                var hint = active ? avatar.Name + " の絞り込みを解除" : avatar.Name + " に対応する商品に絞り込む";
                var filter = FileLink(action, () =>
                {
                    picker.Hide();
                    if (!anchor.IsLoaded || anchor.DataContext != row || workspace.State != state ||
                        !CurrentFileRow(row) || !IsExplorer || ProductLink || workspace.Avatar != originalFilter) return;
                    Navigate(route, () => workspace.Avatar = active ? "" : key);
                });
                AutomationProperties.SetName(filter, hint);
                ToolTipService.SetToolTip(filter, hint);
                return InspectorLine(button, filter);
            });
            if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
        }
        query.WatchFilter(Draw);
        Draw("");
        picker.ShowAt(anchor);
    }

    private void BoothRow(object sender, RoutedEventArgs e)
    {
        if (sender is FrameworkElement { DataContext: AssetRow row }) OpenBoothProduct(row.Item);
    }

    private async void QuickAddRow(object sender, RoutedEventArgs e)
    {
        if (busy || sender is not FrameworkElement { DataContext: AssetRow row }) return;
        var set = workspace.State.Sets.FirstOrDefault(s => s.Id == editingSetId && !s.ReadOnly);
        if (set == null) return;
        if (set.IdsIn(editingFolderId).Contains(row.Item.Id))
            await RemoveSetEntries(set, [row.Item.Id], editingFolderId, quick: true);
        else await AddProductsToSet(set, editingFolderId, [row.Item]);
    }

    private void SyncQuickActions()
    {
        SyncAvatarQuickActions();
        SetEditingChanged?.Invoke();
        if (!IsExplorer && searchView == null) return;
        var set = workspace.State.Sets.FirstOrDefault(s => s.Id == editingSetId && !s.ReadOnly);
        var folder = set?.Folders.FirstOrDefault(f => f.Id == editingFolderId);
        if (editingFolderId != null && folder == null) set = null;
        var ids = set?.IdsIn(editingFolderId).ToHashSet();
        var name = folder == null ? set?.Name : $"{set?.Name} / {folder.Name}";
        explorerColumns.SetEditing(name != null);
        RowActionSpace.Width = explorerColumns.Actions;
        IEnumerable<AssetRow> visible = searchView != null ? searchView.Products : rows;
        foreach (var row in visible)
            row.SetEditor(name, ids?.Contains(row.Item.Id) == true);
    }

    private async Task QuickAddProduct(Asset item)
    {
        if (busy) return;
        if (workspace.State.Sets.FirstOrDefault(s => s.Id == editingSetId && !s.ReadOnly) is not { } set)
        {
            await AddItems([item]);
            return;
        }
        await AddProductsToSet(set, editingFolderId, [item]);
    }

    private void DownloadSelected(object sender, RoutedEventArgs e)
    {
        var ids = workspace.Selected.Where(workspace.NeedsDownload).Select(item => item.Id).ToHashSet();
        if (ids.Count == 0) return;
        if (client.Host == null) { Navigate(new(Screen.Import)); return; }
        LiveWork("ダウンロードするファイルを選択", () => ChooseDownloads(ids), compact: true);
    }

    private sealed record DownloadReturn(string[] Ids, string Text, bool MissingOnly,
        (string Id, DownloadChoices.Kind Group)[] Expanded, int Position, DownloadIdentity Anchor);

    private FrameworkElement WithDownloadReturn(FrameworkElement page)
    {
        if (!history.TryPeek(out var prior) ||
            route.Kind is not (Screen.Import or Screen.Settings) && !(route.Kind == Screen.Purchases && prior.FileReview != null) ||
            prior.Chooser == null && prior.JournalRow == null && prior.FileReview == null) return page;

        var layout = new Grid();
        layout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        layout.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        var back = FileLink(prior.JournalRow != null ? "← ダウンロード履歴に戻る" :
            prior.FileReview != null ? "← 配布ファイルに戻る" : "← ファイルの選択に戻る", () =>
        {
            if (history.TryPeek(out var top) && ReferenceEquals(prior, top)) Back();
        });
        back.Margin = route.Kind == Screen.Settings ? new Thickness(28, 12, 0, 0) : new Thickness(0, 0, 0, 8);
        layout.Children.Add(back);
        Grid.SetRow(page, 1);
        layout.Children.Add(page);
        return layout;
    }

    private Action? pendingDownloadReturn;

    private void QueueDownloadReturn(Action show)
    {
        var navigation = productNavigation;
        var owner = client.Host;
        void Resume()
        {
            if (!IsLoaded || !ready || owner == null || owner != client.Host || navigation != productNavigation) return;
            if (busy) { pendingDownloadReturn = Resume; return; }
            show();
        }
        DispatcherQueue.TryEnqueue(Resume);
    }

    private void ResumeDownloads(DownloadReturn chooser) =>
        QueueDownloadReturn(() =>
        {
            if (!IsExplorer || WorldCards) return;
            var ids = chooser.Ids.ToHashSet();
            if (!workspace.Selected.Any(item => ids.Contains(item.Id) && workspace.NeedsDownload(item)))
            {
                ShowError("選択した商品に未取得のファイルがなくなりました。保存状況を確認してください。");
                return;
            }
            LiveWork("ダウンロードするファイルを選択", () => ChooseDownloads(ids, chooser), compact: true);
        });

    private async Task ChooseDownloads(HashSet<string> ids, DownloadReturn? previous = null)
    {
        var owner = Host;
        var source = route;
        var navigation = productNavigation;
        bool Current() => owner == client.Host && source == route && navigation == productNavigation;
        DownloadIdentity? anchor = previous?.Anchor;
        int position = previous?.Position ?? 0;
        string feedback = "";
        string text = previous?.Text ?? "";
        bool missingOnly = previous?.MissingOnly ?? false;
        HashSet<(string Id, DownloadChoices.Kind Group)> expanded = [.. previous?.Expanded ?? []];
        void Setup(Route next, DownloadIdentity file)
        {
            if (Current()) Navigate(next, chooser: new([.. ids], text, missingOnly, [.. expanded], position, file));
        }
        // A new pass always reads fresh status and files. Only a click supplies an action.
        while (Current())
        {
            var missing = workspace.Selected.Where(item => ids.Contains(item.Id) && workspace.NeedsDownload(item)).ToArray();
            if (missing.Length == 0) return;
            var config = await Request("status");
            if (!Current()) return;
            var body = new StackPanel { Spacing = 16 };
            var content = new StackPanel { Spacing = 8 };
            if (feedback != "") content.Children.Add(Paragraph(feedback));
            var search = new TextBox { PlaceholderText = "商品名・ファイル名・版名で絞り込む", Text = text };
            AutomationProperties.SetName(search, "選択した商品のファイルを絞り込む");
            var reset = FileLink("条件をクリア");
            var only = new CheckBox { Content = "未取得のみ", IsChecked = missingOnly };
            var count = InspectorNote("");
            count.VerticalAlignment = VerticalAlignment.Center;
            var scroll = new ScrollViewer { Content = body };
            void Fit()
            {
                var size = XamlRoot?.Size;
                content.Width = Math.Clamp((size?.Width ?? ActualWidth) - 112, 240, 488);
                scroll.Height = Math.Clamp((size?.Height ?? ActualHeight) - 385, 110, 370);
            }
            void Resize(object sender, SizeChangedEventArgs e) => Fit();
            content.Loaded += (_, _) => { Fit(); Root.SizeChanged += Resize; };
            content.Unloaded += (_, _) => Root.SizeChanged -= Resize;
            Fit();
            content.Children.Add(LibraryPages.Line(search, reset));
            content.Children.Add(LibraryPages.Line(count, only));
            content.Children.Add(scroll);
            var dialog = new ContentDialog
            {
                Title = "ダウンロードするファイルを選択", XamlRoot = XamlRoot, CloseButtonText = "閉じる",
                Content = content
            };
            Func<Task>? selected = null;
            bool open = true, resume = false;
            dialog.Closing += (_, _) => open = false;
            // Keep dismissed rows out of the host queue when a share is slow.
            var gate = new System.Threading.SemaphoreSlim(1);
            var cache = new Dictionary<string, (JsonElement[] Files, DownloadChoices Choices)>();
            int generation = 0;
            var input = search.WatchFilter(value => { text = value; Draw(false); });
            search.KeyDown += (_, e) =>
            {
                if (!input.Composing && e.Key == VirtualKey.Escape && search.Text.Length != 0)
                {
                    e.Handled = true;
                    search.Text = "";
                }
            };
            only.Click += (_, _) => { missingOnly = only.IsChecked == true; Draw(false); };
            reset.Click += (_, _) =>
            {
                input.Restore("");
                search.Text = text = "";
                only.IsChecked = missingOnly = false;
                Draw(false);
                search.Focus(FocusState.Keyboard);
            };
            void Draw(bool returning)
            {
                if (!open || !Current()) return;
                int pass = ++generation;
                var query = new LibrarySearch(text);
                var matches = missing.Where(item => cache.TryGetValue(item.Id, out var value)
                    ? value.Choices.Filter(query, missingOnly).Length > 0
                    : DownloadChoices.MightMatch(item, query)).ToArray();
                var target = returning ? Array.FindIndex(matches, item => item.Id == anchor?.Id) : -1;
                if (returning && target < 0) target = Math.Min(position, matches.Length - 1);
                count.Text = query.Terms.Length == 0 && !missingOnly
                    ? $"対象 {missing.Length:N0} 商品　1 件ずつ確認します"
                    : $"表示 {matches.Length:N0} / {missing.Length:N0} 商品　1 件ずつ確認します";
                reset.IsEnabled = text.Length != 0 || missingOnly;
                body.Children.Clear();
                if (scroll.IsLoaded) scroll.ChangeView(null, 0, null, true);
                if (matches.Length == 0)
                    body.Children.Add(InspectorNote("条件に合うファイルはありません。"));
                int next = 0;
                AppendBatch(body, matches, item => BuildSection(item, next++, pass, query,
                    returning && matches[target] == item), initialCount: target + 1);
            }

            StackPanel BuildSection(Asset item, int visibleIndex, int pass, LibrarySearch query, bool restore)
            {
                var section = new StackPanel { Spacing = 8 };
                section.Children.Add(InspectorHeading(item.Title));
                var rows = new StackPanel { Spacing = 10 };
                section.Children.Add(rows);
                bool Active() => open && selected == null && Current() && section.IsLoaded && pass == generation;
                void Choose(string caption, Func<Task> run)
                {
                    if (!Active()) return;
                    selected = run;
                    position = visibleIndex;
                    dialog.Hide();
                }
                void Return(DownloadIdentity file, bool saved)
                {
                    anchor = file;
                    feedback = saved ? $"「{item.Title}」のファイルを 1 件保存しました。" : "";
                    resume = true;
                }
                void Restore(FrameworkElement row)
                {
                    if (anchor == null || !restore) return;
                    DispatcherQueue.TryEnqueue(() =>
                    {
                        if (Active() && row.IsLoaded)
                            row.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
                    });
                }
                async void Load()
                {
                    rows.Children.Clear();
                    rows.Children.Add(InspectorNote("ファイルを確認しています…"));
                    await gate.WaitAsync();
                    try
                    {
                        if (!Active()) return;
                        if (!cache.TryGetValue(item.Id, out var listing))
                        {
                            var files = (await FileChoices(item.Id, config)).EnumerateArray().ToArray();
                            if (!open || !Current()) return;
                            cache[item.Id] = listing = (files, new DownloadChoices(item, files));
                        }
                        if (!Active()) return;
                        rows.Children.Clear();
                        var groups = listing.Choices.Filter(query, missingOnly);
                        if (groups.Length == 0)
                            rows.Children.Add(InspectorNote(listing.Files.Length == 0 ? "ファイル情報がありません。" :
                                "条件に合うファイルはありません。"));
                        var match = default(JsonElement);
                        if (restore && anchor != null && anchor.Id == item.Id &&
                            anchor.Resolve(listing.Files, out match) == DownloadMatch.Changed)
                            rows.Children.Add(InspectorNote("元の版を確認できません。ファイルを選び直してください。"));
                        FrameworkElement destination = section;
                        foreach (var group in groups)
                        {
                            int index = Array.FindIndex(group.Rows, r => r.File.Equals(match));
                            var groupBody = new StackPanel { Spacing = 10 };
                            void Append()
                            {
                                if (groupBody.Children.Count > 0) return;
                                AppendBatch(groupBody, group.Rows, row =>
                                {
                                    var line = LiveFileLine(item.Id, item.Title, row.File, config,
                                        row.Bytes, Choose, returnToDownloads: Return, openSetup: Setup);
                                    if (row.IsNew) line.Children.Insert(0, InspectorNote("新着"));
                                    return line;
                                }, initialCount: index + 1);
                            }
                            var key = (item.Id, group.Group);
                            if (!group.Fold)
                            {
                                rows.Children.Add(groupBody);
                                Append();
                            }
                            else
                            {
                                var label = group.Group == DownloadChoices.Kind.Previous ? "以前のファイル" : "未ダウンロード";
                                var fold = new Expander
                                {
                                    Header = $"{label} {group.Rows.Length}件", Content = groupBody,
                                    HorizontalAlignment = HorizontalAlignment.Stretch,
                                    HorizontalContentAlignment = HorizontalAlignment.Stretch,
                                    IsExpanded = index >= 0 || query.Terms.Length > 0 || expanded.Contains(key)
                                };
                                if (fold.IsExpanded) Append();
                                fold.Expanding += (_, _) => { if (Active()) { expanded.Add(key); Append(); } };
                                fold.Collapsed += (_, _) => { if (Active()) expanded.Remove(key); };
                                rows.Children.Add(fold);
                            }
                            if (index >= 0) destination = (FrameworkElement)groupBody.Children[index];
                        }
                        Restore(destination);
                    }
                    catch (Exception)
                    {
                        if (!Active()) return;
                        rows.Children.Clear();
                        rows.Children.Add(InspectorNote("ファイル情報を取得できませんでした。"));
                        rows.Children.Add(LiveButton("再読み込み", Load));
                        Restore(section);
                    }
                    finally { gate.Release(); }
                }
                section.Loaded += (_, _) => Load();
                return section;
            }
            Draw(true);
            var progress = FileProgress.Visibility;
            FileProgress.Visibility = Visibility.Collapsed;
            try { await dialog.ShowAsync(); }
            finally
            {
                open = false;
                FileProgress.Visibility = progress;
            }
            if (!Current() || selected == null) return;
            await selected();
            if (!resume) return;
        }
    }
}
