using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;
using Windows.System;

namespace LibManor;

public sealed partial class MainPage
{
    private ClassificationView? classificationView;

    private void OpenClassificationLog(string id)
    {
        if (client.Host == null || id.Length == 0 || classificationView is { Exact: true } current && current.Query == id) return;
        Navigate(new(Screen.Log, "product-log"), () => classificationView = ClassificationView.Product(id));
    }

    private FrameworkElement ClassificationLogPage()
    {
        var owner = Host;
        // A refresh may build this page before the old page is unloaded.
        var view = classificationView = classificationView?.Snapshot() ?? new();
        var products = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(p => p.Id);
        var page = new Grid { RowSpacing = 12 };
        page.RowDefinitions.Add(new() { Height = GridLength.Auto });
        page.RowDefinitions.Add(new() { Height = new(1, GridUnitType.Star) });
        var heading = new StackPanel { Spacing = 8 };
        var search = new TextBox { Text = view.Query, Header = "商品で絞り込む", PlaceholderText = "商品名・商品 ID" };
        heading.Children.Add(LibraryPages.Band(Paragraph("分類記録", 22), LogActions(search), 460));
        heading.Children.Add(InspectorNote("実行ごとに分類の変更前後を確認できます。違っていた変更は 1 件ずつ元に戻せます。"));
        heading.Children.Add(search);
        page.Children.Add(heading);
        var list = new StackPanel { Spacing = 8, Padding = new Thickness(0, 0, 14, 24) };
        var scroll = new ScrollViewer { Content = list };
        Grid.SetRow(scroll, 1);
        page.Children.Add(scroll);
        var input = search.WatchFilter();
        int interaction = 0;
        page.PreviewKeyDown += (_, _) => interaction++;
        page.AddHandler(UIElement.PointerPressedEvent,
            new Microsoft.UI.Xaml.Input.PointerEventHandler((_, _) => interaction++), true);
        bool restoring = true;
        Control? anchor = null;
        scroll.ViewChanged += (_, _) =>
        {
            if (!restoring && scroll.IsLoaded) view.Scroll = scroll.VerticalOffset;
        };
        CancellationTokenSource? pending = null;

        UIElement Entry(JsonElement entry)
        {
            string id = entry.Text("boothId");
            long key = entry.Number("id");
            void Open()
            {
                view.ReturnEntry = key;
                view.ReturnToFilter = false;
                OpenProduct(id);
            }
            void Narrow()
            {
                if (view.Exact) return;
                view.ReturnEntry = key;
                view.ReturnToFilter = true;
                OpenClassificationLog(id);
            }
            return ClassificationLogEntry(entry, products.GetValueOrDefault(id), Open, Narrow, view.Exact,
                input.Text.Trim() != "", (button, filter) =>
                {
                    if (key == view.ReturnEntry && filter == view.ReturnToFilter) anchor = button;
                });
        }

        Expander Run(JsonElement run, CancellationToken token, List<Task> loading)
        {
            long runId = run.Number("id");
            long total = run.Number("changedCount");
            int position = view.Expanded.GetValueOrDefault(runId);
            if (position >= total) position = 0;
            var entries = new StackPanel { Spacing = 12 };
            var section = new Expander
            {
                Header = InspectorNote($"{ClassificationDisplay.Run(run)}　{total:N0} 件"),
                Content = entries, HorizontalAlignment = HorizontalAlignment.Stretch,
                HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            async Task Read(int start)
            {
                if (token.IsCancellationRequested || owner != client.Host) return;
                position = start;
                view.Expanded[runId] = start;
                entries.Children.Clear();
                entries.Children.Add(InspectorNote("変更された商品を読み込んでいます…"));
                try
                {
                    var response = await owner.Send(new JsonObject {
                        ["op"] = "entries", ["run"] = run.Number("id"), ["offset"] = start
                    }, token);
                    if (token.IsCancellationRequested || owner != client.Host) return;
                    var rows = response.EnumerateArray().ToArray();
                    entries.Children.Clear();
                    if (rows.Length == 0) entries.Children.Add(InspectorNote("変更された商品はありません。"));
                    foreach (var row in rows) entries.Children.Add(Entry(row));
                    ClassificationPager(entries, start, rows.Length, total, offset =>
                    {
                        section.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
                        _ = Read(offset);
                    });
                }
                catch (Exception)
                {
                    if (token.IsCancellationRequested || owner != client.Host) return;
                    ClassificationRetry(entries, () => _ = Read(start));
                }
            }
            if (view.Expanded.ContainsKey(runId))
            {
                section.IsExpanded = true;
                loading.Add(Read(position));
            }
            section.Expanding += (_, _) =>
            {
                view.Expanded[runId] = position;
                if (entries.Children.Count == 0) _ = Read(position);
            };
            section.Collapsed += (_, _) => view.Expanded.Remove(runId);
            return section;
        }

        void Stop()
        {
            pending?.Cancel();
            pending?.Dispose();
            pending = null;
        }
        async void Load(int offset, bool debounce = false)
        {
            Stop();
            if (!page.IsLoaded || owner != client.Host) return;
            restoring = true;
            anchor = null;
            pending = new CancellationTokenSource();
            var token = pending.Token;
            int started = interaction;
            string query = input.Text.Trim();
            try
            {
                if (debounce && query != "") await Task.Delay(200, token);
                if (token.IsCancellationRequested || owner != client.Host) return;
                scroll.ChangeView(null, 0, null, true);
                list.Children.Clear();
                list.Children.Add(InspectorNote("分類記録を読み込んでいます…"));
                var result = await owner.Send(query == ""
                    ? new JsonObject { ["op"] = "runs", ["offset"] = offset }
                    : new JsonObject { ["op"] = "entrySearch", ["query"] = query }, token);
                if (token.IsCancellationRequested || owner != client.Host) return;
                list.Children.Clear();
                if (query == "")
                {
                    var runs = result.Rows("runs");
                    if (runs.Length == 0) list.Children.Add(InspectorNote("まだ記録はありません。分類が商品を変更すると、ここに残ります。"));
                    var loading = new List<Task>();
                    foreach (var run in runs) list.Children.Add(Run(run, token, loading));
                    ClassificationPager(list, offset, runs.Length, result.Number("total"), start =>
                    {
                        view.Move(start);
                        Load(start);
                    });
                    await Task.WhenAll(loading);
                }
                else
                {
                    var matches = result.EnumerateArray().Where(e => view.Includes(e.Text("boothId"))).ToArray();
                    list.Children.Add(InspectorNote(matches.Length == 0 ? "条件に一致する分類記録はありません。" :
                        $"検索結果　{matches.Length:N0} 件（最大 200 件）"));
                    AppendBatch(list, matches, Entry, view.Rendered, count => view.Rendered = count);
                }
                if (token.IsCancellationRequested || owner != client.Host || !page.IsLoaded) return;
                var target = anchor;
                var restore = view.Scroll;
                // Expander content can load after the first layout pass, even
                // if the host already returned the complete entry page.
                if (target is { IsLoaded: false }) target.Loaded += Ready;
                else QueueRestore();
                void Ready(object sender, RoutedEventArgs args)
                {
                    ((Control)sender).Loaded -= Ready;
                    QueueRestore();
                }
                void QueueRestore() => DispatcherQueue.TryEnqueue(() =>
                {
                    if (token.IsCancellationRequested || !page.IsLoaded || view != classificationView) return;
                    view.ReturnEntry = null;
                    if (started == interaction)
                    {
                        page.UpdateLayout();
                        if (target is { IsLoaded: true, IsEnabled: true } && search.FocusState == FocusState.Unfocused)
                            target.Focus(FocusState.Keyboard);
                        scroll.ChangeView(null, restore, null, true);
                    }
                    restoring = false;
                    view.Scroll = scroll.VerticalOffset;
                });
            }
            catch (Exception)
            {
                if (token.IsCancellationRequested || owner != client.Host) return;
                ClassificationRetry(list, () => Load(offset));
            }
        }
        input.Changed += text =>
        {
            view.Edit(text);
            Load(view.Offset, debounce: true);
        };
        page.KeyDown += (_, e) =>
        {
            if (e.Handled || input.Composing) return;
            if (e.Key == VirtualKey.F && Down(VirtualKey.Control))
            {
                search.Focus(FocusState.Keyboard);
                search.SelectAll();
                e.Handled = true;
            }
            else if (e.Key == VirtualKey.Escape && search.FocusState != FocusState.Unfocused && input.Text != "")
            {
                search.Text = "";
                e.Handled = true;
            }
        };
        page.Loaded += (_, _) => Load(view.Offset);
        page.Unloaded += (_, _) => Stop();
        return page;
    }

    private void ClassificationRetry(StackPanel list, Action retry)
    {
        list.Children.Clear();
        list.Children.Add(InspectorNote("分類記録を読み込めませんでした。"));
        list.Children.Add(LiveButton("もう一度読み込む", retry));
    }

    private void ClassificationPager(StackPanel list, int start, int count, long total, Action<int> move)
    {
        const int size = 50; // runs and entries use the same page size in the desktop host.
        if (start == 0 && count >= total) return;
        var row = new CommandStrip { Spacing = 8 };
        var back = LiveButton("前のページ", () => move(Math.Max(0, start - size)));
        back.IsEnabled = start > 0;
        row.Children.Add(back);
        row.Children.Add(InspectorNote(count == 0 ? "このページに記録はありません。" : $"{start + 1:N0} ～ {start + count:N0} / {total:N0} 件"));
        var next = LiveButton("次のページ", () => move(start + size));
        next.IsEnabled = count == size && start + count < total;
        row.Children.Add(next);
        list.Children.Add(row);
    }

    private FrameworkElement ClassificationLogEntry(JsonElement entry, Asset? product, Action openProduct,
        Action narrow, bool exact, bool showRun, Action<Control, bool> register)
    {
        string id = entry.Text("boothId");
        string title = entry.Text("title") is { Length: > 0 } name ? name : "商品情報なし";
        var info = new StackPanel { Spacing = 4 };
        var heading = InspectorHeading(title, 15);
        if (product != null)
        {
            var open = FileLink(title, openProduct);
            register(open, false);
            open.Content = heading;
            heading.IsTextSelectionEnabled = false;
            AutomationProperties.SetName(open, title + " を開く");
            info.Children.Add(open);
        }
        else info.Children.Add(heading);
        if (showRun) info.Children.Add(InspectorNote(ClassificationDisplay.Run(entry)));
        var changes = Paragraph(ClassificationDisplay.Changes(entry), 13);
        changes.IsTextSelectionEnabled = false;
        info.Children.Add(changes);
        var reason = entry.Flag("undone") ? "取り消し済み" : entry.Text("undoBlocked");
        if (reason != "") info.Children.Add(InspectorNote(reason));
        void Details() => LiveWork("分類記録の詳細", () => ShowEntry(entry, filtered: exact), compact: true);
        var actions = new CommandStrip { Spacing = 6 };
        var filter = FileLink(id, narrow);
        AutomationProperties.SetName(filter, $"商品 ID {id} で絞り込む");
        if (exact) actions.Children.Add(InspectorNote(id));
        else
        {
            register(filter, true);
            actions.Children.Add(filter);
        }
        var detail = LiveButton(reason == "" ? "元に戻す…" : "詳細", Details);
        AutomationProperties.SetName(detail, $"{title} の{detail.Content}");
        actions.Children.Add(detail);
        var row = LibraryPages.Band(info, actions, 570);
        var menu = new MenuFlyout();
        menu.Opening += (_, _) =>
        {
            if (menu.Items.Count > 0) return;
            ActionItem(menu, "詳細を表示", Details);
            ActionItem(menu, "元に戻す…", Details, reason == "");
            var names = entry.Rows("unresolvedNames").Select(n => n.GetString() ?? "").Where(n => n != "").Distinct().ToArray();
            if (names.Length > 0)
            {
                var find = new MenuFlyoutSubItem { Text = "未収録名を対応表で探す" };
                foreach (var missing in names)
                    ProductCommand(find, missing, () => LiveWork("対応表を編集",
                        () => EditKnowledge(false, initialQuery: missing), compact: true));
                menu.Items.Add(find);
            }
            if (ClassificationDisplay.Diagnostic(entry, product) is { } diagnostic)
                ActionItem(menu, "診断情報をコピー", () => CopyLibraryText("診断情報", diagnostic));
            if (product != null) ClassificationMenu(menu, product, narrow);
            else
            {
                ActionItem(menu, "この商品で絞り込む", narrow);
                var historical = new Asset { Id = id };
                if (BoothProductUrl(historical) != null)
                    ActionItem(menu, "BOOTH で開く", () => OpenBoothProduct(historical));
                ActionItem(menu, "商品 ID をコピー", () => CopyLibraryText("商品 ID", id));
            }
        };
        row.ContextFlyout = menu;
        return row;
    }
}
