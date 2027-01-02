using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    // Share the privacy choice across tabs and history snapshots, never libraries.
    private sealed class PurchasePriceState
    {
        public bool HidePending;
        public bool CheckingGifts;
        public Task? HideDuringGiftCheck;
    }

    private sealed record OrderFilter
    {
        // Back/Forward snapshots share drafts. A library change creates fresh orders.
        public readonly PurchaseLabelEditor LabelEditor = new();
        public readonly PurchasePriceState Prices = new();
        public string Search = "";
        public string? Group;
        public long? Label;
        // React keeps purchases.history and purchases.summary independent.
        public int? Year, SummaryYear;
        public bool? Gift;
        public int Offset;
        public bool Summary, FiltersOpen, PendingOnly, IncludeUnowned;
        public PurchaseFocus? Focused;

        public void Reset(string? group = null)
        {
            Group = group;
            Label = null;
            Gift = null;
            Search = "";
            PendingOnly = false;
            Summary = false;
        }
    }
    private OrderFilter orders = new();

    private static CommandStrip PurchaseActions(params UIElement[] actions)
    {
        var row = new CommandStrip { Spacing = 8 };
        foreach (var action in actions) row.Children.Add(action);
        return row;
    }

    // Match the article, item and summary row targets in PurchasesPage.
    // A transparent background includes the gaps between the inline actions.
    private static void BindPurchaseMenu(Microsoft.UI.Xaml.Controls.Panel row, MenuFlyout menu, string name)
    {
        row.Background = BrowseControls.Ink(0);
        row.ContextFlyout = menu;
        AutomationProperties.SetName(menu, name + " の操作");
        row.KeyDown += (_, e) =>
        {
            if (e.Handled || !ProductMenuKey(e) || e.OriginalSource is not DependencyObject source ||
                ChildOwnsContext(source, row)) return;
            e.Handled = true;
            menu.ShowAt(source as FrameworkElement ?? row);
        };
    }

    private enum PurchaseConnection { Unknown, Stopped, Unpaired, Offline, Connected }

    private FrameworkElement PurchaseReceiver(Button read, Button? full, Button? resume, bool running)
    {
        var owner = Host;
        var job = purchaseRead;
        var queue = DispatcherQueue;
        var hint = BrowseControls.Text("", 13);
        AutomationProperties.SetLiveSetting(hint, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        var actions = PurchaseActions();
        var check = new Button { Content = "接続を確認" };
        var panel = LibraryPages.Band(hint, actions, 760);
        panel.Visibility = Visibility.Collapsed;
        PurchaseConnection? state = null;
        bool Current() => panel.IsLoaded && owner == client.Host && job == purchaseRead;
        void EnableReading()
        {
            bool connected = state == PurchaseConnection.Connected;
            read.IsEnabled = connected && !running && !job.Running;
            if (full != null) full.IsEnabled = read.IsEnabled;
            if (resume != null)
            {
                resume.Visibility = If(connected);
                resume.IsEnabled = read.IsEnabled;
            }
        }
        // DesktopHost serializes this local query behind any foreground job.
        // Observe changes even while busy, without reloading the search or sending orders.
        var watch = new SetupConnectionWatch(Current, () =>
            owner.Send(new JsonObject { ["op"] = "status", ["connectionOnly"] = true }), Display);
        check.Click += async (_, _) =>
        {
            check.IsEnabled = false;
            await watch.Refresh();
            check.IsEnabled = true;
        };
        void Display(JsonElement? result)
        {
            var next = result is not { ValueKind: JsonValueKind.Object } status ||
                !status.TryGetProperty("integration", out var info) || info.ValueKind != JsonValueKind.Object
                ? PurchaseConnection.Unknown
                : !owner.Listening || !status.Flag("listening") ? PurchaseConnection.Stopped
                : info.Flag("extensionBridgeConnected") ? PurchaseConnection.Connected
                : info.Flag("paired") ? PurchaseConnection.Offline : PurchaseConnection.Unpaired;
            if (state == next) return;
            state = next;
            EnableReading();
            panel.Visibility = If(next != PurchaseConnection.Connected);
            actions.Children.Clear();
            if (next == PurchaseConnection.Connected) return;
            hint.Text = next switch
            {
                PurchaseConnection.Stopped => "拡張機能の受信は停止中です。先に 2.x をトレイからも終了してください。",
                PurchaseConnection.Unpaired => "Chrome / Edge に拡張機能を追加し、ツールバーの LibManor にコードを貼り付けて「接続する」を押してください。",
                PurchaseConnection.Offline => "ペアリングした Chrome / Edge を開き、BOOTH にログインしてください。",
                _ => "拡張機能の状態を取得できませんでした。もう一度接続を確認してください。"
            };
            if (next == PurchaseConnection.Stopped) actions.Children.Add(StartReceiver());
            if (next == PurchaseConnection.Unpaired) actions.Children.Add(CopyPairingCodeButton(Current));
            if (next != PurchaseConnection.Stopped) actions.Children.Add(check);
            if (next != PurchaseConnection.Unknown)
                actions.Children.Add(LiveButton("読み込みの設定", () => Navigate(new(Screen.Import, "import-pairing-code"))));
        }
        void ConnectionChanged() => queue.TryEnqueue(() => _ = watch.Refresh());
        panel.Loaded += (_, _) =>
        {
            owner.ConnectionChanged += ConnectionChanged;
            job.Changed += EnableReading;
            _ = watch.Refresh();
        };
        panel.Unloaded += (_, _) =>
        {
            owner.ConnectionChanged -= ConnectionChanged;
            job.Changed -= EnableReading;
        };
        return panel;
    }

    private FrameworkElement PurchasePage()
    {
        var target = TakeRecordTarget();
        var page = Body("購入履歴", out var body);
        page.HorizontalContentAlignment = HorizontalAlignment.Stretch;
        var current = client;
        var filter = orders;
        var summary = filter.Summary;
        var resumeFocus = target == null ? filter.Focused : null;
        var navigation = new PurchaseNavigation(page, filter);
        bool visiblePrices = false;
        var content = new StackPanel { Spacing = 12 };
        var results = new StackPanel { Spacing = 10 };
        FrameworkElement? historyTop = null;
        body.Children.Clear();
        body.Children.Add(content);
        content.Children.Add(BrowseControls.Text("購入履歴", 23));
        int serial = 0;
        int typing = 0;
        var manager = filter.LabelEditor;
        TextBox SearchBox()
        {
            var search = new TextBox { Text = filter.Search, PlaceholderText = "商品名・ショップ・商品 ID・注文番号・ラベル・アバター" };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(search, "購入履歴を検索");
            var input = search.WatchFilter();
            async Task Search(bool immediately)
            {
                if (!search.IsLoaded || current != client || input.Composing) return;
                // Save committed text before debouncing the host request. Filters,
                // tab switches and Back can all capture this state immediately.
                var query = input.Text.Trim();
                if (!immediately && query == filter.Search) return;
                if (query != filter.Search)
                {
                    filter.Search = query;
                    filter.Offset = 0;
                    navigation.RenderedSearch = null;
                }
                int version = ++typing;
                if (!immediately) await Task.Delay(220);
                while (busy && search.IsLoaded && current == client && version == typing)
                    await Task.Delay(120);
                if (!search.IsLoaded || current != client || version != typing || busy || input.Composing) return;
                try { await Load(true, true); }
                catch (Exception) { if (page.IsLoaded && version == typing) LiveMessage("購入履歴を検索できませんでした。", InfoBarSeverity.Error); }
            }
            input.Changed += async _ => await Search(false);
            navigation.BindSearch(search, input, () => Search(true));
            search.KeyDown += async (_, e) =>
            {
                if (input.Composing) return;
                if (e.Key == Windows.System.VirtualKey.Escape && search.Text.Length > 0)
                {
                    e.Handled = true;
                    search.Text = "";
                    return;
                }
                if (e.Key != Windows.System.VirtualKey.Enter) return;
                e.Handled = true;
                await Search(true);
            };
            return search;
        }

        void FilterItems(string? group = null, long? label = null, bool pending = false)
        {
            if (busy || !page.IsLoaded || current != client) return;
            if (group != null || label.HasValue)
            {
                // A row refines the current search. Capture the previous order
                // page and scroll position before changing just this criterion.
                if (filter.FiltersOpen && (group == null || group == filter.Group) &&
                    (!label.HasValue || label == filter.Label)) return;
                Navigate(new(Screen.Purchases), () =>
                {
                    if (group != null) filter.Group = group;
                    if (label.HasValue)
                    {
                        // Custom labels and the gift choices share one selector.
                        filter.Gift = null;
                        filter.Label = label;
                    }
                    filter.Offset = 0;
                    filter.FiltersOpen = true;
                });
                return;
            }
            void ApplyFilters()
            {
                filter.Reset();
                filter.Offset = 0;
                filter.Year = null;
                filter.PendingOnly = pending;
                filter.FiltersOpen = true;
            }
            if (summary) Navigate(new(Screen.Purchases), ApplyFilters);
            else
            {
                ApplyFilters();
                ++typing;
                LiveWork("購入履歴を絞り込み", () => Load(true), compact:true);
            }
        }

        async Task Load(bool reset = false, bool resultsOnly = false, int turn = 0)
        {
            if (reset && !summary) filter.Offset = 0;
            int request = ++serial;
            string requestedSearch = filter.Search;
            bool Active() => current == client && page.IsLoaded && serial == request;
            var data = summary
                ? await Host.Send(new JsonObject { ["op"] = "summary", ["year"] = filter.SummaryYear })
                : await Host.Send(new JsonObject { ["op"] = "orders", ["query"] = new JsonObject
                {
                    ["query"] = filter.Search, ["year"] = filter.Year, ["gift"] = filter.Gift,
                    ["pendingOnly"] = filter.PendingOnly, ["labelId"] = filter.Label, ["group"] = filter.Group,
                    ["offset"] = filter.Offset, ["limit"] = 50
                } });
            if (!Active()) return;
            // A year without orders is different from an empty purchase history.
            var status = summary
                ? (await Host.Send(new JsonObject { ["op"] = "orders", ["query"] = new JsonObject { ["limit"] = 1 } })).GetProperty("status")
                : data.GetProperty("status");
            if (!Active()) return;
            bool show = !filter.Prices.HidePending && status.Flag("showPrices") && (!summary || data.Flag("showPrices"));
            // A search normally keeps the header. Never leave a stale switch
            // above results with a different price visibility.
            if (show != visiblePrices) resultsOnly = false;
            bool empty = status.Number("orders") == 0;
            // A full redraw would replace the live text field and cancel its
            // deferred search. Finish the redraw with the latest query instead.
            if (!summary && requestedSearch != filter.Search)
            {
                if (!resultsOnly) await Load(true);
                return;
            }
            var years = data.Rows("years").Select(y => y.GetInt32()).ToArray();
            var groups = data.Rows("groups");
            var labels = data.Rows("labels");
            if (reset && !resultsOnly) page.ChangeView(null, 0, null, true);
            bool keyboardTurn = turn != 0 && Microsoft.UI.Xaml.Input.FocusManager.GetFocusedElement(page.XamlRoot)
                is Button { FocusState: FocusState.Keyboard };
            // Search, filter changes and paging keep the current controls and focus.
            // Full redraws use a fresh visual tree, including the search field.
            navigation.Clear();
            if (resultsOnly && !empty) results.Children.Clear();
            if (!resultsOnly || empty)
            {
                historyTop = null;
                var shortcut = target;
                target = null;
                ++typing;
                results = new StackPanel { Spacing = 10 };
                content.Children.Clear();
                var title = new StackPanel { Spacing = 4 };
                title.Children.Add(BrowseControls.Text("購入履歴", 23));
                var lastRead = status.Text("lastReadAt");
                title.Children.Add(BrowseControls.Text("BOOTH で購入した注文を、新しい順に並べます。" +
                    (lastRead == "" ? "" : $" 最後に読み込んだ日時　{ImportTime(lastRead)}"), 13));
                var actions = PurchaseActions();
                var priceWarning = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
                visiblePrices = show;
                if (!empty)
                {
                    var prices = new ToggleSwitch { OffContent = "金額を表示", OnContent = "金額を表示", IsOn = show };
                    if (shortcut == "prices") FocusRecordTarget(prices);
                    Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(prices, "金額を表示");
                    priceWarning.Content = LibraryPages.Band(
                        Paragraph("金額を一時的に隠しています。次回も隠すには設定を保存してください。"),
                        Operation("非表示を保存", () => SavePrices(false)), 530);
                    async Task SavePrices(bool reveal)
                    {
                        if (!page.IsLoaded || current != client) return;
                        ++serial;
                        // Invalidate outstanding searches and remove all price
                        // cells, gift controls and amount bars before any I/O.
                        filter.Prices.HidePending = true;
                        if (!reveal) results.Children.Clear();
                        prices.IsEnabled = false;
                        try
                        {
                            await Host.Send(new JsonObject { ["op"] = "prices", ["show"] = reveal });
                            filter.Prices.HidePending = false;
                        }
                        finally
                        {
                            if (current == client && page.IsLoaded)
                            {
                                visiblePrices = reveal && !filter.Prices.HidePending;
                                prices.IsOn = visiblePrices;
                                prices.IsEnabled = true;
                                priceWarning.Visibility = If(filter.Prices.HidePending);
                                await Load();
                            }
                        }
                    }
                    prices.Toggled += (_, _) =>
                    {
                        if (!prices.IsLoaded || prices.IsOn == visiblePrices) return;
                        // Hide immediately. DesktopHost serializes the write
                        // behind the lookup and GiftPrices awaits both.
                        if (!prices.IsOn && filter.Prices.CheckingGifts)
                        {
                            filter.Prices.HideDuringGiftCheck ??= SavePrices(false);
                            return;
                        }
                        if (busy) { prices.IsOn = visiblePrices; return; }
                        LiveWork("金額の表示を変更", () => SavePrices(prices.IsOn));
                    };
                    actions.Children.Add(prices);
                }
                async Task ReadOrders(bool full)
                {
                    try { await ReadPurchaseHistory(full); }
                    catch (InvalidOperationException)
                    {
                        // The extension can have saved some orders before stopping.
                        if (page.IsLoaded && current == client) await Load();
                        throw;
                    }
                }
                var read = Operation("購入履歴を読み込む", () => ReadOrders(false));
                // PurchaseReadPanel owns the other controls. Only the receiver
                // may enable these three after confirming the connection.
                read.IsEnabled = false;
                if (shortcut == "read")
                {
                    // Connection checks can finish after layout, or stay offline.
                    read.AllowFocusWhenDisabled = true;
                    FocusRecordTarget(read);
                }
                Button? fullRead = null, resume = null;
                ToolTipService.SetToolTip(read, "新しい注文と、詳細を未取得の注文を順に読み込みます。");
                if (empty) read.Style = (Style)Application.Current.Resources["PrimaryButtonStyle"];
                actions.Children.Add(read);
                if (!empty)
                {
                    fullRead = Operation("最初から読み直す", () => ReadOrders(true));
                    ToolTipService.SetToolTip(fullRead, "前回の読み込み状況にかかわらず、一覧の最後まで確認します。");
                    fullRead.IsEnabled = false;
                    actions.Children.Add(fullRead);
                    if (!status.Flag("running") && status.Number("pendingDetails") > 0)
                    {
                        resume = Operation("続きから読み込む", () => ReadOrders(false));
                        resume.Visibility = Visibility.Collapsed;
                        ToolTipService.SetToolTip(resume, "新しい注文を確認し、前回読み残した注文詳細を順番に取得します。");
                    }
                }
#if LIBMANOR_TRIAL_SMOKE
                if (File.Exists(Path.Combine(DesktopHost.TrialDirectory, ".test-purchase-read")))
                    actions.Children.Add(LiveButton("読み込み中止の見本", () =>
                    {
                        if (busy || purchaseRead.Running) return;
                        var demo = purchaseRead;
                        demo.Start(() => demo.Finish(JsonSerializer.SerializeToElement(new
                        {
                            cancelled = true, pages = 2, added = 5, removed = 1, details = 3, skippedDetails = 1
                        })));
                        demo.Update(4, 9);
                    }));
#endif
                content.Children.Add(LibraryPages.Band(title, actions, empty ? 470 : 820));
                priceWarning.Visibility = If(!empty && filter.Prices.HidePending);
                content.Children.Add(priceWarning);
                content.Children.Add(PurchaseReadPanel(actions));
                content.Children.Add(PurchaseReceiver(read, fullRead, resume, status.Flag("running")));
                if (status.Flag("running")) content.Children.Add(Paragraph("購入履歴を読み込んでいます。"));
                if (empty)
                {
                    if (shortcut is "prices" or "labels")
                        content.Children.Add(RecordHeading(shortcut == "prices"
                            ? "購入履歴を読み込むと、金額の表示を切り替えられます。"
                            : "購入履歴を読み込むと、ラベルを管理できます。", true));
                    content.Children.Add(BrowseControls.Text("購入履歴の読み込みは任意です。読み込まなくても、ほかの機能は使えます。", 15));
                    content.Children.Add(Paragraph("「購入履歴を読み込む」を押すと、接続中の Chrome / Edge の拡張機能で BOOTH にログイン中のアカウントの購入履歴と、未取得の注文詳細を順番に読み込みます。途中で中止しても、次回は続きから再開できます。"));
                    content.Children.Add(Paragraph("注文番号・日時・金額・商品名・ショップ名・ギフトかどうかを端末内に保存します。支払方法・住所・ギフト用 URL は保存しません。"));
                    content.Children.Add(LiveButton("設定を開く", () => Navigate(new(Screen.Settings, "BOOTH"))));
                    return;
                }
                var tabs = new SelectorBar();
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(tabs, "購入履歴の表示");
                tabs.Items.Add(new SelectorBarItem { Text = "履歴" });
                tabs.Items.Add(new SelectorBarItem { Text = "アバター別" });
                tabs.SelectedItem = tabs.Items[summary ? 1 : 0];
                tabs.SelectionChanged += (_, _) =>
                {
                    if (!tabs.IsLoaded || tabs.SelectedItem == null) return;
                    Navigate(new(Screen.Purchases, tabs.SelectedItem == tabs.Items[1] ? "summary" : ""));
                };
                content.Children.Add(tabs);
                Button? pendingLink = null;
                if (resume != null)
                {
                    var pending = status.Number("pendingDetails");
                    var links = PurchaseActions();
                    pendingLink = LiveButton("未取得の注文を見る", () => FilterItems(pending:true));
                    pendingLink.Visibility = If(summary || !filter.PendingOnly);
                    links.Children.Add(pendingLink);
                    links.Children.Add(resume);
                    content.Children.Add(LibraryPages.Band(BrowseControls.Text($"詳細をまだ読んでいない注文が {pending:N0} 件あります。", 13), links, 620));
                }

                // The host supplies label, avatar and year options for all orders.
                // Only the result rows change when one of these criteria changes.
                Action? updateCriteria = null;
                void ApplyCriteria()
                {
                    ++typing;
                    updateCriteria?.Invoke();
                    LiveWork("購入履歴を絞り込み", () => Load(true, true), compact:true);
                }
                ComboBox Choice(string name, string[] options, int index, Action<int> set)
                {
                    var box = new ComboBox { Header = name, ItemsSource = options, SelectedIndex = index, MinWidth = 124, MaxWidth = 240 };
                    box.SelectionChanged += (_, _) =>
                    {
                        if (!box.IsLoaded || box.SelectedIndex < 0 || box.SelectedIndex == index) return;
                        if (busy) { box.SelectedIndex = index; return; }
                        index = box.SelectedIndex;
                        set(index);
                        ApplyCriteria();
                    };
                    return box;
                }
                var selectedYear = summary ? filter.SummaryYear : filter.Year;
                if (selectedYear is int missing && !years.Contains(missing))
                    years = years.Append(missing).OrderDescending().ToArray();
                var year = Choice(summary ? "期間" : "年", years.Select(y => y + "年").Prepend(summary ? "全期間" : "すべて").ToArray(),
                    Array.FindIndex(years, y => y == selectedYear) + 1, i =>
                    {
                        int? next = i == 0 ? null : years[i - 1];
                        if (summary) filter.SummaryYear = next;
                        else filter.Year = next;
                    });
                if (summary)
                {
                    content.Children.Add(year);
                    var unowned = new CheckBox { Content = "未所持アバターも表示する", IsChecked = filter.IncludeUnowned };
                    unowned.Click += (_, _) =>
                    {
                        if (busy) { unowned.IsChecked = filter.IncludeUnowned; return; }
                        filter.IncludeUnowned = unowned.IsChecked == true;
                        LiveWork("アバター別集計", () => Load(resultsOnly:true), compact:true);
                    };
                    content.Children.Add(unowned);
                }
                else
                {
                    int labelIndex = Array.FindIndex(labels, l => l.Number("id") == filter.Label);
                    int groupIndex = Array.FindIndex(groups, g => g.Text("key") == filter.Group);
                    var label = Choice("ラベル", labels.Select(l => $"{l.Text("name")}　{l.Number("items")} 件")
                        .Prepend("自分用").Prepend("贈ったギフト").Prepend("すべて").ToArray(),
                        filter.Gift switch { true => 1, false => 2, _ => labelIndex >= 0 ? labelIndex + 3 : 0 }, i =>
                        {
                            filter.Gift = i is 1 or 2 ? i == 1 : null;
                            filter.Label = i < 3 ? null : labels[i-3].Number("id");
                        });
                    var groupOptions = groups.Select(g => $"{g.Text("label")}　{g.Number("items")} 件").Prepend("すべて").ToList();
                    if (groupIndex < 0 && filter.Group != null)
                    {
                        groupIndex = groups.Length;
                        groupOptions.Add("選択中");
                    }
                    var avatar = Choice("アバター", groupOptions.ToArray(), groupIndex + 1,
                        i => filter.Group = i == 0 ? null : i <= groups.Length ? groups[i-1].Text("key") : filter.Group);
                    var pendingOnly = new CheckBox { Content = "詳細未取得のみ", IsChecked = filter.PendingOnly, Margin = new Thickness(0, 22, 0, 0) };
                    pendingOnly.Click += (_, _) =>
                    {
                        if (busy) { pendingOnly.IsChecked = filter.PendingOnly; return; }
                        filter.PendingOnly = pendingOnly.IsChecked == true;
                        ApplyCriteria();
                    };
                    var fields = PurchaseActions(label, avatar, year, pendingOnly);
                    fields.Visibility = If(filter.FiltersOpen);
                    var expand = new Microsoft.UI.Xaml.Controls.Primitives.ToggleButton { IsChecked = filter.FiltersOpen };
                    updateCriteria = () =>
                    {
                        var count = new[] { filter.Label.HasValue || filter.Gift.HasValue, filter.Group != null, filter.Year.HasValue, filter.PendingOnly }.Count(x => x);
                        expand.Content = count == 0 ? "絞り込み" : $"絞り込み　{count}";
                        if (pendingLink != null) pendingLink.Visibility = If(!filter.PendingOnly);
                    };
                    updateCriteria();
                    expand.Click += (_, _) => { filter.FiltersOpen = expand.IsChecked == true; fields.Visibility = If(filter.FiltersOpen); };
                    manager.Reconcile(labels);
                    var manage = new Microsoft.UI.Xaml.Controls.Primitives.ToggleButton { IsChecked = manager.Open };
                    if (shortcut == "labels") FocusRecordTarget(manage);
                    void ShowDraftCount() => manage.Content = $"ラベルを管理　{labels.Length}" +
                        (manager.Drafts.Count == 0 ? "" : $"　未保存 {manager.Drafts.Count} 件");
                    ShowDraftCount();
                    historyTop = LibraryPages.Band(SearchBox(), PurchaseActions(expand, manage), 500);
                    content.Children.Add(historyTop);
                    content.Children.Add(fields);
                    var editor = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
                    void ShowManager()
                    {
                        manager.Open = manage.IsChecked == true;
                        editor.Visibility = If(manager.Open);
                        if (manager.Open && editor.Content == null)
                            editor.Content = PurchaseLabelManager(manager, labels, filter, () => Load(), ShowDraftCount);
                    }
                    manage.Click += (_, _) => ShowManager();
                    ShowManager();
                    content.Children.Add(editor);
                }
                content.Children.Add(results);
            }
            if (summary)
            {
                PurchaseSummary(results, data, groups, show, filter, () => Load(), navigation);
                return;
            }
            filter.Offset = data.GetProperty("offset").GetInt32();
            var displayedOffset = filter.Offset;
            int limit = data.GetProperty("limit").GetInt32();
            var total = data.Number("total");
            bool filtered = filter.PendingOnly || filter.Label.HasValue || filter.Group != null || filter.Gift.HasValue || filter.Year.HasValue || filter.Search != "";
            var countLabel = BrowseControls.Text((filtered ? "条件に合う注文 " : "注文 ") + $"{total:N0} 件", 13);
            if (filtered)
            {
                var clear = Operation("条件を外す", async () =>
                {
                    filter.Reset();
                    filter.Year = null;
                    ++typing;
                    await Load(true);
                });
                clear.Style = (Style)Resources["Quiet"];
                results.Children.Add(PurchaseActions(countLabel, clear));
            }
            else results.Children.Add(countLabel);
            if (total == 0) results.Children.Add(Paragraph("条件に合う注文はありません。"));
            Button? focusAfterTurn = null;
            void Pager()
            {
                if (total <= limit) return;
                async Task Turn(int delta)
                {
                    // The buttons may still belong to the previous search.
                    if (requestedSearch == filter.Search && displayedOffset == filter.Offset) filter.Offset += delta;
                    await Load(resultsOnly:true, turn:delta);
                }
                var previous = Operation("前へ", () => Turn(-limit));
                var next = Operation("次へ", () => Turn(limit));
                previous.IsEnabled = filter.Offset > 0;
                next.IsEnabled = filter.Offset + limit < total;
                if (keyboardTurn)
                    focusAfterTurn ??= next.IsEnabled && (turn > 0 || !previous.IsEnabled) ? next : previous;
                var range = $"{displayedOffset + 1:N0}〜{Math.Min(displayedOffset + limit, total):N0} / {total:N0} 件";
                results.Children.Add(PurchaseActions(previous, Paragraph(range), next));
            }
            Pager();
            foreach (var order in data.Rows("orders"))
            {
                var block = new StackPanel { Spacing = 9, Padding = new Thickness(14, 10, 14, 12) };
                var account = order.Text("accountName");
                var id = order.Text("orderId");
                var title = PurchaseActions(BrowseControls.Text(PurchaseDisplay.OrderDate(order), 15),
                    BrowseControls.Text($"注文番号 {id}", 13));
                if (account != "") title.Children.Add(BrowseControls.Text(account, 13));
                if (order.Flag("gift")) title.Children.Add(CardBadge("贈ったギフト"));
                if (!order.Flag("detailRead")) title.Children.Add(CardBadge("詳細未取得"));
                void OrderLinks(MenuFlyout targetMenu)
                {
                    var orderUrl = PurchaseDisplay.BoothUrl(id, order:true);
                    if (orderUrl != null)
                        ActionItem(targetMenu, "BOOTH の注文詳細ページを開く", () => OpenPurchaseLink(orderUrl));
                    ActionItem(targetMenu, "注文番号をコピー", () => CopyLibraryText("注文番号", id));
                    if (orderUrl != null)
                        ActionItem(targetMenu, "注文詳細 URL をコピー", () => CopyLibraryText("注文詳細 URL", orderUrl));
                }
                bool? selected = order.GetProperty("giftOverride").ValueKind switch { JsonValueKind.False => false, JsonValueKind.True => true, _ => null };
                void GiftChoices(IList<MenuFlyoutItemBase> options)
                {
                    void Gift(string label, bool? value)
                    {
                        var option = new ToggleMenuFlyoutItem { Text = label, IsChecked = selected == value };
                        option.Click += (_, _) =>
                        {
                            option.IsChecked = selected == value;
                            if (selected == value || busy || !block.IsLoaded || current != client) return;
                            // React keeps the keyed OrderCard mounted. The native
                            // menu closes and Load replaces the entire list.
                            var orderAction = new PurchaseFocus(new(id), "order");
                            bool keyboard = option.FocusState == FocusState.Keyboard ||
                                option.FocusState != FocusState.Pointer && filter.Focused == orderAction;
                            int before = navigation.Interaction;
                            LiveWork("ギフトの扱いを変更", async () =>
                            {
                                await Host.Send(new JsonObject { ["op"] = "gift", ["id"] = id, ["gift"] = value });
                                if (!block.IsLoaded || current != client) return;
                                await Load();
                                if (keyboard && current == client) navigation.Restore(orderAction, before);
                            });
                        };
                        options.Add(option);
                    }
                    Gift(PurchaseDisplay.AutomaticGift(order), null);
                    Gift("贈ったギフト", true);
                    Gift("自分用", false);
                    options.Add(new MenuFlyoutItem { Text = "贈ったギフトは所持・アバター別集計の対象外", IsEnabled = false });
                }
                // The overflow starts with gift choices. Keep order commands reachable
                // by touch too, and group gift overrides in the context submenu.
                var overflow = new MenuFlyout();
                overflow.Opening += (_, _) =>
                {
                    if (overflow.Items.Count != 0) return;
                    GiftChoices(overflow.Items);
                    overflow.Items.Add(new MenuFlyoutSeparator());
                    OrderLinks(overflow);
                };
                var menu = new MenuFlyout();
                menu.Opening += (_, _) =>
                {
                    if (menu.Items.Count != 0) return;
                    OrderLinks(menu);
                    menu.Items.Add(new MenuFlyoutSeparator());
                    var gifts = new MenuFlyoutSubItem { Text = "ギフトの扱い" };
                    GiftChoices(gifts.Items);
                    menu.Items.Add(gifts);
                };
                var more = new Button { Content = "⋯", Flyout = overflow, Style = (Style)Resources["Quiet"] };
                navigation.Add(more, new(id), "order", stop:true);
                ToolTipService.SetToolTip(more, "ギフトの扱いを直す");
                Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(more, $"注文 {id} の操作");
                AutomationProperties.SetHelpText(more, selected switch
                {
                    true => "贈ったギフト", false => "自分用", null => PurchaseDisplay.AutomaticGift(order)
                });
                BindPurchaseMenu(block, menu, $"注文 {id}");
                var payment = PurchaseDisplay.Payment(order, show).Trim();
                var orderActions = PurchaseActions();
                if (payment.Length > 0)
                    orderActions.Children.Add(new TextBlock { Text = payment, VerticalAlignment = VerticalAlignment.Center,
                        HorizontalAlignment = HorizontalAlignment.Right, TextWrapping = TextWrapping.Wrap });
                orderActions.Children.Add(more);
                orderActions.HorizontalAlignment = HorizontalAlignment.Right;
                block.Children.Add(LibraryPages.Band(title, orderActions, 510));
                var items = order.Rows("items");
                if (items.Length == 0)
                {
                    block.Children.Add(ImportDivider());
                    string pendingName = order.Text("title") is { Length: > 0 } value ? value : "商品";
                    block.Children.Add(InspectorNote(pendingName + (order.Flag("detailRead") ? "" : "（商品の詳細は未取得です）")));
                }
                foreach (var item in items)
                {
                    var ids = item.Rows("labelIds").Select(v => v.GetInt64()).ToHashSet();
                    var productId = item.Text("boothId");
                    var productName = item.Text("name");
                    // The purchase view already withholds restricted thumbnails.
                    var art = new Asset { Id = productId, Title = productName, Thumbnail = item.Text("thumbnailPath") };
                    var key = new PurchaseRowKey(id, item.Number("id"), productId);
                    var itemMenu = new MenuFlyout();
                    var itemInfo = new StackPanel { Spacing = 3 };
                    var actions = PurchaseActions();
                    void ProductAction(string text, Action run)
                    {
                        var openProduct = LiveButton(text, run);
                        navigation.Add(openProduct, key, "library");
                        actions.Children.Add(openProduct);
                        ActionItem(itemMenu, "アプリ内で商品を開く", run);
                    }
                    if (item.TryGetProperty("libraryLink", out var link) && link.ValueKind == JsonValueKind.Object)
                    {
                        string name = link.Text("kind") switch { "avatar" => "アバターを見る", "world" => "ワールドを見る", _ => "アセットを見る" };
                        ProductAction(name, () => OpenLinkedProduct(productId, link));
                        if (!order.Flag("gift") && (order.Flag("detailRead") || selected == false) &&
                            PurchaseDisplay.Destination(workspace.State, productId, link).Item is { } product)
                            AddPurchaseUnity(actions, itemMenu, product, item.Text("variation"));
                        // The library link is always first. The saved file shortcut is optional.
                        if (actions.Children.Count > 1 && actions.Children[^1] is Button unity)
                            navigation.Add(unity, key, "unity");
                    }
                    else if (item.Flag("inLibrary") && (item.Flag("excluded") || item.Flag("uncategorized")))
                    {
                        ProductAction("商品の管理", () =>
                        {
                            if (!itemInfo.IsLoaded || current != client || productId.Length == 0) return;
                            ManagePurchasedProduct(productId);
                            // Only this explicit purchase action opens the editor. Back,
                            // refresh and the shared missing-product fallback just show the list.
                            if (item.Flag("excluded") || !item.Flag("uncategorized") || importView is not { } targetView) return;
                            DispatcherQueue.TryEnqueue(() =>
                            {
                                if (current != client || importView != targetView || !ReferenceEquals(targetView.Owner, route) ||
                                    !targetView.Manage || !targetView.Expanded.Contains("import-exclusions") || targetView.Query != productId) return;
                                LiveWork("分類を編集", () => EditProductClassification(art), compact: true);
                            });
                        });
                    }
                    string quantity = item.Number("quantity") > 1 ? $" × {item.Number("quantity"):N0}" : "";
                    string state = !item.Flag("inLibrary") ? "ライブラリにない商品" :
                        item.Flag("excluded") ? "除外中" : item.Flag("uncategorized") ? "未分類" : "";
                    var url = PurchaseDisplay.BoothUrl(productId);
                    if (url != null)
                    {
                        var titleButton = LiveButton(productName, () => OpenPurchaseLink(url));
                        navigation.Add(titleButton, key, "booth", stop:true);
                        titleButton.Style = (Style)Resources["Quiet"];
                        titleButton.HorizontalAlignment = HorizontalAlignment.Stretch;
                        titleButton.HorizontalContentAlignment = HorizontalAlignment.Left;
                        titleButton.Content = BrowseControls.Text(productName + quantity);
                        titleButton.Padding = new Thickness(0, 2, 0, 2);
                        titleButton.MinHeight = 0;
                        ToolTipService.SetToolTip(titleButton, "BOOTH の商品ページを開く");
                        AutomationProperties.SetName(titleButton, productName + " を BOOTH で開く");
                        itemInfo.Children.Add(titleButton);
                        ActionItem(itemMenu, "BOOTH の商品ページを開く", () => OpenPurchaseLink(url));
                    }
                    else itemInfo.Children.Add(Paragraph(productName + quantity));
                    if (itemMenu.Items.Count > 0) itemMenu.Items.Add(new MenuFlyoutSeparator());
                    ActionItem(itemMenu, "商品名をコピー", () => CopyLibraryText("商品名", productName));
                    if (url != null)
                        ActionItem(itemMenu, "BOOTH URL をコピー", () => CopyLibraryText("BOOTH URL", url));
                    ActionItem(itemMenu, "商品ID をコピー", () => CopyLibraryText("商品ID", productId));
                    var detail = string.Join("　", new[] { item.Text("shop"), state }.Where(s => s.Length > 0));
                    if (detail.Length > 0) itemInfo.Children.Add(InspectorNote(detail));
                    var edition = PurchaseDisplay.Edition(item);
                    if (edition.Length > 0) itemInfo.Children.Add(InspectorNote(edition));
                    var tags = PurchaseActions();
                    foreach (var assigned in labels.Where(l => ids.Contains(l.Number("id"))))
                    {
                        var chip = LiveButton(assigned.Text("name"), () => FilterItems(label:assigned.Number("id")));
                        navigation.Add(chip, key, "label:" + assigned.Number("id"));
                        chip.FontSize = 12;
                        chip.MinHeight = 22;
                        chip.Padding = new Thickness(7, 2, 7, 2);
                        ToolTipService.SetToolTip(chip, "このラベルで絞り込む");
                        tags.Children.Add(chip);
                    }
                    if (tags.Children.Count > 0) itemInfo.Children.Add(tags);
                    var filters = item.Rows("groups").Where(g => g.Text("key") != "").ToArray();
                    if (filters.Length > 0) itemMenu.Items.Add(new MenuFlyoutSeparator());
                    foreach (var group in filters)
                        ActionItem(itemMenu, $"「{group.Text("label")}」で絞り込む", () => FilterItems(group:group.Text("key")));
                    var side = new StackPanel { Spacing = 6 };
                    if (show) side.Children.Add(BrowseControls.Text(PurchaseDisplay.ItemPrice(item, true).Trim(), 13));
                    var labelPicker = PurchaseLabelPicker(productName, item.Number("id"), labels, ids, () => Load());
                    navigation.Add(labelPicker, key, "labels", stop:url == null);
                    actions.Children.Add(labelPicker);
                    side.Children.Add(actions);
                    var row = new Grid { ColumnSpacing = 12 };
                    BindPurchaseMenu(row, itemMenu, productName);
                    row.ColumnDefinitions.Add(new() { Width = GridLength.Auto });
                    row.ColumnDefinitions.Add(new() { Width = new(1, GridUnitType.Star) });
                    row.Children.Add(new Border { Child = AssetRow.Artwork(art, 42), VerticalAlignment = VerticalAlignment.Top });
                    var details = LibraryPages.Band(itemInfo, side, 530);
                    Grid.SetColumn(details, 1);
                    row.Children.Add(details);
                    block.Children.Add(ImportDivider());
                    block.Children.Add(row);
                }
                results.Children.Add(new Border { Child = block, BorderBrush = ImportBrush("RuleBrush"),
                    BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8) });
            }
            navigation.RenderedSearch = requestedSearch;
            Pager();
            if (turn != 0 && historyTop != null)
            {
                // As in PurchasesPage.turn, return to the search row below the
                // import and account controls, even from the lower pager.
                page.UpdateLayout();
                focusAfterTurn?.Focus(FocusState.Keyboard);
                historyTop.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false, VerticalAlignmentRatio = 0 });
            }
        }
        page.Loaded += async (_, _) =>
        {
            try
            {
                await Load();
                RestoreLoadedPageOffset(page);
                navigation.Restore(resumeFocus);
                resumeFocus = null;
            }
            catch (Exception e) { if (current == client && page.IsLoaded) LiveMessage(e is InvalidOperationException ? e.Message : "履歴を読み込めません。", InfoBarSeverity.Error); }
        };
        page.Unloaded += (_, _) =>
        {
            ++serial;
            ++typing;
        };
        return page;
    }

    private void PurchaseSummary(StackPanel content, JsonElement data, JsonElement[] groups, bool show, OrderFilter filter, Func<Task> reload,
        PurchaseNavigation navigation)
    {
        content.Children.Add(BrowseControls.Text("複数アバター対応の購入額は専用の枠に1回だけ数えます。対応版未設定は別枠です。上部の合計は全購入を含みます。", 13));
        var totals = PurchaseActions();
        void Add(string label, string value)
        {
            var box = new StackPanel { Spacing = 4, Padding = new Thickness(10) };
            box.Children.Add(BrowseControls.Text(label, 13));
            box.Children.Add(BrowseControls.Text(value, 17));
            totals.Children.Add(new Border { Child = box, BorderBrush = ImportBrush("RuleBrush"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(8) });
        }
        Add("注文", $"{data.Number("orders"):N0} 件");
        Add("商品", $"{data.Number("items"):N0} 件");
        if (show && data.Number("items") > 0) Add("商品代金と BOOST の合計", PurchaseDisplay.Total(data, show).Trim());
        if (data.Number("giftItems") > 0) Add("うち贈ったギフト", $"{data.Number("giftItems"):N0} 件" + PurchaseDisplay.Total(data, show, gift: true));
        content.Children.Add(totals);
        if (!data.Flag("receivedIncluded"))
            content.Children.Add(Paragraph("もらったギフトは受け取った日が分からないため、全期間のときだけ数えます。"));
        else if (data.Number("receivedItems") > 0)
        {
            Add("もらったギフト", $"{data.Number("receivedItems"):N0} 件" + (show ? "　" + PurchaseDisplay.ReceivedPrice(data, show, group: false) : ""));
            var received = new StackPanel { Spacing = 8 };
            if (show)
            {
                received.Children.Add(InspectorNote("もらったギフトは贈り主が支払った額が分からないため、前回取得した BOOTH の価格を参考として表示します。購入額には含めません。"));
                if (data.Number("receivedUnknownItems") > 0)
                    received.Children.Add(InspectorNote("年齢制限、公開終了、バリエーションを特定できない場合などは価格不明と表示します。"));
                if (!GiftPriceSourceReady())
                    received.Children.Add(LibraryPages.Band(InspectorNote("価格を取得するには拡張機能の受信を開始してください。"),
                        LiveButton("受信設定を開く", () => Navigate(new(Screen.Import, "import-pairing-code"))), 470));
                else if (data.Flag("receivedRunning"))
                    received.Children.Add(InspectorNote("もらったギフトの価格を確認しています…"));
                else if (PurchaseDisplay.CanQueryGiftPrices(data, show))
                {
                    var actions = PurchaseActions();
                    if (data.Number("receivedUncheckedItems") > 0)
                        actions.Children.Add(Operation("今の価格を取得", () => GiftPrices(false, reload, filter.Prices, received, actions)));
                    actions.Children.Add(Operation("価格を取り直す", () => GiftPrices(true, reload, filter.Prices, received, actions)));
                    received.Children.Add(actions);
                }
            }
            if (received.Children.Count > 0) content.Children.Add(received);
        }
        void SummaryGuide()
        {
            content.Children.Add(BrowseControls.Text("ワールドと汎用品はそれぞれの枠に数えます。「対応版未設定」は購入した対応版を判別できない商品、「分類なし」はアバター別の集計先が決まっていない商品です。分類を直すと集計も変わります。贈ったギフトはアバター別に入れません。送料と手数料は含みません。", 13));
            if (data.Flag("receivedIncluded") && data.Number("receivedItems") == 0)
                content.Children.Add(LibraryPages.Band(
                    InspectorNote("BOOTH のライブラリにある「ギフト」は、ライブラリをすべて再取得すると、もらったギフトとして数えます。"),
                    LiveButton("インポートを開く", () => Navigate(new(Screen.Import, "import-library-walk"))), 530));
        }
        var visible = groups.Where(g => filter.IncludeUnowned || g.Text("kind") != "avatar" || g.Flag("owned")).ToArray();
        if (visible.Length == 0)
        {
            string reason = groups.Length > 0 ? "所持しているアバターに当てはまる購入がありません。" :
                data.Number("orders") == 0 ? "この期間の購入はありません。" :
                data.Number("items") == 0 ? "注文の明細がありません。「履歴」で詳細の取得状況を確認してください。" :
                data.Number("giftItems") == data.Number("items") ? "贈ったギフトはアバター別の内訳に含まれません。" :
                "アバター別に表示できる明細がありません。";
            content.Children.Add(Paragraph(reason));
            if (groups.Length > 0)
                content.Children.Add(Operation("未所持アバターも表示する", () =>
                {
                    filter.IncludeUnowned = true;
                    return reload();
                }));
            SummaryGuide();
            return;
        }
        // The same columns are used in the header and every group. At narrow widths
        // keep the avatar links above the labeled values instead of clipping them.
        var headings = new List<string> { "商品" };
        if (show) headings.Add("金額");
        bool gifts = data.Flag("receivedIncluded") && data.Number("receivedItems") > 0;
        if (gifts) headings.Add("もらったギフト");
        if (gifts && show) headings.Add("今の価格");
        var widths = new List<GridLength> { BrowseControls.Star };
        foreach (var heading in headings) widths.Add(new GridLength(heading == "商品" ? 82 : 118));
        var threshold = 250 + widths.Skip(1).Sum(width => width.Value + 10);
        var table = new StackPanel { Spacing = 10 };
        AutomationProperties.SetName(table, "アバター別の購入内訳");
        var header = BrowseControls.Line(widths.ToArray());
        header.Children.Add(InspectorNote("アバター"));
        for (var i = 0; i < headings.Count; i++)
        {
            var heading = InspectorNote(headings[i]);
            heading.TextAlignment = TextAlignment.Right;
            BrowseControls.Place(header, heading, i + 1);
        }
        table.SizeChanged += (_, e) => header.Visibility = If(e.NewSize.Width >= threshold);
        table.Children.Add(header);
        long Value(JsonElement group) => group.Number(show ? "amountYen" : "items");
        var max = Math.Max(1, visible.Select(Value).DefaultIfEmpty().Max());
        foreach (var group in visible)
        {
            var line = new StackPanel { Spacing = 3 };
            var label = group.Text("label") + (group.Text("kind") == "avatar" && !group.Flag("owned") ? "　未所持" : "") +
                (group.Number("bodyItems") > 0 ? "　本体を含む" : "");
            string Count(string field) => group.Number(field) > 0 ? $"{group.Number(field):N0} 件" : "—";
            var values = new List<string> { Count("items") };
            if (show) values.Add(PurchaseDisplay.Total(group, show, group: true).Trim());
            if (gifts) values.Add(Count("receivedItems"));
            if (gifts && show) values.Add(PurchaseDisplay.ReceivedPrice(group, show, group: true));
            var menu = new MenuFlyout();
            FrameworkElement name = BrowseControls.Text(label);
            var key = new PurchaseRowKey(group.Text("key"));
            if (group.Number("items") > 0)
            {
                void History()
                {
                    Navigate(new(Screen.Purchases), () =>
                    {
                        orders.Reset(group.Text("key"));
                        orders.Year = filter.SummaryYear;
                        orders.Offset = 0;
                        orders.FiltersOpen = true;
                    });
                }
                var history = LiveButton(label, History);
                navigation.Add(history, key, "history", stop:true);
                history.Style = (Style)Resources["Quiet"];
                history.Content = BrowseControls.Text(label);
                ToolTipService.SetToolTip(history, "この枠の購入を履歴で見る");
                name = history;
                ActionItem(menu, "この枠の購入履歴を見る", History);
            }
            var links = PurchaseActions(name);
            if (group.Text("kind") == "avatar" && group.Text("avatarId") is { Length: > 0 } avatarId &&
                workspace.State.Avatars.FirstOrDefault(a => a.Id == avatarId) is { } avatar)
            {
                var detail = LiveButton("アバター詳細", () => OpenAvatar(avatar));
                navigation.Add(detail, key, "avatar", stop:name is not Button);
                detail.FontSize = 12;
                detail.Padding = new Thickness(7, 2, 7, 2);
                AutomationProperties.SetName(detail, avatar.Name + " のアバター詳細を開く");
                links.Children.Add(detail);
                ActionItem(menu, "アバター詳細を開く", () => OpenAvatar(avatar));
            }
            if (menu.Items.Count > 0) menu.Items.Add(new MenuFlyoutSeparator());
            ActionItem(menu, "枠名をコピー", () => CopyLibraryText("枠名", group.Text("label")));
            BindPurchaseMenu(line, menu, group.Text("label"));
            var row = BrowseControls.Line(widths.ToArray());
            row.Children.Add(links);
            var compact = new CommandStrip { Spacing = 10, Visibility = Visibility.Collapsed };
            for (int i = 0; i < headings.Count; i++)
            {
                var cell = BrowseControls.Text(values[i] == "" ? "—" : values[i]);
                cell.TextAlignment = TextAlignment.Right;
                var caption = headings[i] + "　" + cell.Text;
                AutomationProperties.SetName(cell, caption);
                BrowseControls.Place(row, cell, i + 1);
                if (cell.Text != "—") compact.Children.Add(InspectorNote(caption));
            }
            bool? compactLayout = null;
            line.SizeChanged += (_, e) =>
            {
                bool narrow = e.NewSize.Width < threshold;
                if (compactLayout == narrow) return;
                compactLayout = narrow;
                for (int i = 1; i < row.Children.Count; ++i)
                {
                    row.Children[i].Visibility = If(!narrow);
                    row.ColumnDefinitions[i].Width = narrow ? new GridLength(0) : widths[i];
                }
                Grid.SetColumnSpan(links, narrow ? widths.Count : 1);
                compact.Visibility = If(narrow);
            };
            line.Children.Add(row);
            line.Children.Add(compact);
            var bar = new Border { Height = 3, CornerRadius = new CornerRadius(2), Background = ImportBrush("MutedBrush"),
                Opacity = .42, HorizontalAlignment = HorizontalAlignment.Left };
            var fraction = Math.Clamp((double)Value(group) / max, 0, 1);
            line.SizeChanged += (_, e) => bar.Width = e.NewSize.Width * fraction;
            line.Children.Add(bar);
            table.Children.Add(line);
        }
        content.Children.Add(table);
        SummaryGuide();
    }

#if LIBMANOR_TRIAL_SMOKE
    private static bool GiftProgressSample => DesktopHost.IsTrial &&
        File.Exists(Path.Combine(DesktopHost.TrialDirectory, ".test-gift-progress"));
#endif

    private bool GiftPriceSourceReady()
    {
#if LIBMANOR_TRIAL_SMOKE
        if (GiftProgressSample) return client.Host is { Listening: false };
#endif
        return ExtensionEnabled;
    }

    private async Task GiftPrices(bool refresh, Func<Task> reload, PurchasePriceState prices,
        StackPanel received, CommandStrip actions)
    {
        var owner = client;
        bool Active() => client == owner && route is { Kind: Screen.Purchases, Key: "summary" }
            && actions.IsLoaded && !prices.HidePending && prices == orders.Prices;
        if (!Active() || prices.CheckingGifts) return;
        if (!GiftPriceSourceReady() || checkingAssets)
            throw new InvalidOperationException("拡張機能の受信を開始し、アセットの更新確認が終了してからお試しください。");
        var selection = refresh ? "価格を取得済みの商品も含め、もらったギフト" : "まだ価格を確認していない、もらったギフト";
        var message = $"{selection}の公開情報を BOOTH から順に取得します。金額は参考価格として保存し、購入額には加えません。";
#if LIBMANOR_TRIAL_SMOKE
        bool sample = GiftProgressSample;
        if (sample) message = "動作確認用の見本です。BOOTH には接続せず、約20秒後に取得失敗を再現します。";
#endif
        if (!await ConfirmLive(refresh ? "ギフトの価格を取り直しますか？" : "ギフトの価格を取得しますか？",
            message, "取得する")) return;
        if (!Active() || prices.CheckingGifts || !GiftPriceSourceReady() || checkingAssets) return;
#if LIBMANOR_TRIAL_SMOKE
        if (sample != GiftProgressSample) return;
#endif
        var host = Host;
        var queue = DispatcherQueue;
        var text = Paragraph("もらったギフトの価格を確認しています…", 13);
        AutomationProperties.SetLiveSetting(text, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
        var bar = new ProgressBar { Minimum = 0, IsIndeterminate = true };
        AutomationProperties.SetName(bar, "もらったギフトの価格を確認");
        var buttons = actions.Children.OfType<Button>().ToArray();
        foreach (var button in buttons) button.IsEnabled = false;
        received.Children.Add(text);
        received.Children.Add(bar);
        bool running = true;
        void Progress(string job, int current, int total, string state)
        {
            if (job != "gift-prices" || state != "running" || total <= 0) return;
            queue.TryEnqueue(() =>
            {
                if (!running || !Active()) return;
                // The host reports the zero-based index before each request.
                int index = Math.Clamp(current, 0, total - 1);
                text.Text = $"もらったギフトの価格を確認しています　{index + 1:N0} / {total:N0} 件";
                bar.IsIndeterminate = false;
                bar.Maximum = total;
                bar.Value = index;
            });
        }
        prices.CheckingGifts = true;
        host.Progress += Progress;
        JsonElement result;
        bool report = false;
        try
        {
#if LIBMANOR_TRIAL_SMOKE
            if (sample)
            {
                const int count = 20;
                for (int i = 0; i < count; i++)
                {
                    Progress("gift-prices", i, count, "running");
                    await Task.Delay(1000);
                }
                throw new InvalidOperationException("動作確認用の見本です。ギフトの価格を取得できませんでした。");
            }
#endif
            result = await host.Send(new JsonObject { ["op"] = "giftPrices", ["confirmed"] = true, ["refresh"] = refresh });
        }
        finally
        {
            running = prices.CheckingGifts = false;
            host.Progress -= Progress;
            if (prices.HideDuringGiftCheck is { } hide)
            {
                prices.HideDuringGiftCheck = null;
                await hide;
            }
            else if (Active())
            {
                received.Children.Remove(bar);
                received.Children.Remove(text);
                foreach (var button in buttons) button.IsEnabled = true;
                // Earlier items can have been saved even if a later one failed.
                report = true;
                await reload();
            }
        }
        if (!report || client != owner || prices.HidePending || route is not { Kind: Screen.Purchases, Key: "summary" }) return;
        LiveMessage(PurchaseDisplay.GiftReport(result), result.Text("notice") != "" || result.Number("failed") > 0
            ? InfoBarSeverity.Warning : InfoBarSeverity.Success);
    }

    private void ManagePurchasedProduct(string id)
    {
        Navigate(new(Screen.Import, "import-exclusions"), () =>
        {
            importView = new ImportView(route, false) { Query = id };
            importView.Go("import-exclusions");
        });
    }

    private void OpenPurchaseLink(string url) => LiveWork("BOOTH で開く", async () =>
    {
        if (!await Windows.System.Launcher.LaunchUriAsync(new Uri(url)))
            throw new InvalidOperationException("BOOTH を開けませんでした。既定のブラウザを確認してください。");
    }, compact:true);


}
