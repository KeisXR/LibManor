using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private StackPanel? boothPanel;
    private int boothRevision;

    private async void RefreshBooth()
    {
        if (boothPanel is not { IsLoaded: true, Tag: ImportPageContext context } panel || client.Host is not { } host) return;
        var revision = ++boothRevision;
        context.Reading = true;
        bool Current() => revision == boothRevision && panel == boothPanel && panel.IsLoaded && host == client.Host;
        try
        {
            var status = await ReadBridgeStatus(Current);
            if (!Current()) return;
            int watched = -1, pending = 0;
            try
            {
                var rows = (await Request("updateStatus")).Rows("rows");
                watched = rows.Count(row => row.Flag("enabled"));
                pending = rows.Count(IsPendingUpdate);
            }
            catch (InvalidOperationException) { /* Keep the receiver controls available. */ }
            if (Current()) DrawImport(panel, status, watched, pending);
        }
        catch (Exception)
        {
            if (!Current()) return;
            ShowBridge(null, false);
            context.Version = null;
            panel.Children.Clear();
            panel.Children.Add(Paragraph("接続状態を取得できません。ホストを確認してから読み直してください。"));
            var retry = new Button { Content = "再読み込み" };
            retry.Click += (_, _) =>
            {
                if (!Current() || busy) return;
                retry.IsEnabled = false;
                RefreshBooth();
            };
            panel.Children.Add(retry);
        }
        finally
        {
            if (revision == boothRevision) context.Reading = false;
        }
    }

    private Button ImportConnectionCheck(JsonElement status, StackPanel? settings = null,
        Action<JsonElement?>? updateDetails = null)
    {
        var owner = Host;
        var check = new Button { Content = "接続を確認", Style = (Style)Resources["Quiet"] };
        bool manual = false;
        int revision = 0;
        bool Current() => check.IsLoaded && client.Host == owner && route.Kind == Screen.Import;
        Task<JsonElement> Read()
        {
            revision = boothRevision;
            return ReadConnectionOnly(owner);
        }
        // Timestamps change on ordinary heartbeats. Only a change to the
        // controls or installation guidance warrants rebuilding the page.
        static (bool Listening, bool Connected, bool Paired, string Version) Connection(JsonElement value)
        {
            var info = value.GetProperty("integration");
            var listening = value.Flag("listening");
            var connected = listening && info.Flag("extensionBridgeConnected");
            return (listening, connected, connected || info.Flag("paired"), info.Text("extensionVersion"));
        }
        var shown = Connection(status);
        void Display(JsonElement? reply)
        {
            bool requested = manual;
            if (requested)
            {
                manual = false;
                check.IsEnabled = true;
                check.Content = "接続を確認";
            }
            if (revision != boothRevision || busy) return;
            if (reply is not { ValueKind: JsonValueKind.Object } value ||
                !value.TryGetProperty("integration", out var info) || info.ValueKind != JsonValueKind.Object)
            {
                ShowBridge(null, false);
                updateDetails?.Invoke(null);
                if (requested) LiveMessage("接続状態を確認できませんでした。もう一度「接続を確認」を押してください。", InfoBarSeverity.Warning);
                return;
            }
            var next = Connection(value);
            ShowBridge(next.Connected, next.Paired);
            if (requested)
                LiveMessage(!next.Listening ? "受信を停止しています。" : next.Connected ? "拡張機能に接続しています。" :
                    next.Paired ? "ペアリング済みです。接続した Chrome / Edge を開いてください。" :
                    "受信中です。拡張機能にペアリングコードを入力してください。");
            if (next != shown) RefreshBooth();
            else updateDetails?.Invoke(info);
        }
        var watch = new SetupConnectionWatch(Current, Read, Display);
        check.Click += (_, _) =>
        {
            if (!Current() || busy || manual) return;
            manual = true;
            check.Content = "確認中…";
            check.IsEnabled = false;
            _ = watch.Refresh();
        };
        if (settings != null)
        {
            var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
            timer.Tick += (_, _) =>
            {
                if (!Current() || busy || !owner.Listening || !settings.IsLoaded || settings.XamlRoot?.IsHostVisible != true ||
                    boothPanel?.Tag is not ImportPageContext context || context.Reading || !context.Page.IsLoaded) return;
                var y = settings.TransformToVisual(context.Page).TransformPoint(default).Y;
                if (y < context.Page.ViewportHeight && y + settings.ActualHeight > 0)
                    _ = watch.Refresh(tick: true);
            };
            check.Loaded += (_, _) => timer.Start();
            check.Unloaded += (_, _) => timer.Stop();
        }
        return check;
    }

    private static async Task OpenBoothLibrary()
    {
        if (!await Windows.System.Launcher.LaunchUriAsync(new Uri("https://accounts.booth.pm/library")))
            throw new InvalidOperationException("BOOTH ライブラリを開けませんでした。既定のブラウザを確認してください。");
    }

    private Button StartReceiver() => Operation(IsTrial ? "この起動中だけ受信する" : "拡張機能を接続",
        IsTrial ? StartExtension : () => Pair(false));

    private void ImportFirst(StackPanel body, ImportView view, JsonElement status, string connection,
        bool connected, bool paired, Action<string> go)
    {
        var products = status.Number("products");
        status.TryGetProperty("stats", out var stats);
        var registered = stats.Number("registeredFiles");
        bool listening = status.Flag("listening");
        var booth = new StackPanel { Spacing = 12 };
        booth.Children.Add(BrowseControls.Text(connected ?
            "接続中の Chrome / Edge の拡張機能を使って、購入・ギフト・無料ダウンロードの商品一覧を読み込み、分類まで自動で行います（ファイルはダウンロードしません）。" :
            !listening ? "Chrome / Edge の拡張機能から商品一覧を取り込みます。先に 2.x をトレイからも終了してください。" :
            paired ? "接続した Chrome / Edge を開き、BOOTH にログインしてください。" :
            "拡張機能を追加して接続したら、同じブラウザで BOOTH にログインしてください。", 13));
        if (!listening) booth.Children.Add(ImportButtons(ImportPrimary(StartReceiver()), ImportConnectionCheck(status),
            ImportLink("JSON ファイルから読み込む", () => go("import-json"))));
        else if (!connected)
        {
            if (!paired) booth.Children.Add(Operation("Chrome ウェブストアで拡張機能を見る", OpenExtensionListing));
            booth.Children.Add(ImportButtons(CopyPairingCodeButton(), Operation("ペアリングコードを表示", () => Pair(false)),
                ImportConnectionCheck(status)));
            if (paired) booth.Children.Add(ImportLink("ペアリング設定を開く", () => go("import-pairing-code")));
        }
        AddExtensionVersion(booth, status.GetProperty("integration"));
        var all = Operation("すべて取り込んで分類する", () => Walk(true), true);
        all.IsEnabled = connected;
        if (connected) ImportPrimary(all);
        var library = Operation("BOOTH ライブラリを開く", OpenBoothLibrary);
        library.IsEnabled = listening;
        booth.Children.Add(ImportButtons(all, library, ImportLink("読み込み方の変更", () => go("import-pairing-code"))));
        if (listening) booth.Children.Add(ImportLink("JSON ファイルから読み込む", () => go("import-json")));
        if (listening && IsTrial) booth.Children.Add(Operation("ブラウザ拡張の受信を停止", StopExtension));
        if (products > 0)
        {
            booth.Children.Add(ImportDivider());
            booth.Children.Add(BrowseControls.Text($"所持アバター {stats.Number("ownedAvatars"):N0} 体　取り込んだ商品 {products:N0} 件　未分類 {stats.Number("unextracted"):N0} 件"));
        }
        if (view.LastWalk != "") booth.Children.Add(BrowseControls.Text(view.LastWalk, 13));
        var files = new StackPanel { Spacing = 12 };
        LocalReceipt(files, view);
        files.Children.Add(BrowseControls.Text("Downloads や保存済みアセットのフォルダを選ぶと、取り込んだ BOOTH 商品と照合して結び付けます。", 13));
        var browse = Operation("別のフォルダから取り込む", RegisterFiles);
        if (products > 0 && liveFolder == "") ImportPrimary(browse);
        if (liveFolder != "")
        {
            var scan = Operation("保存先フォルダをスキャン", () => ScanLibraryFolder(false));
            files.Children.Add(products > 0 ? ImportButtons(ImportPrimary(MatchLibraryFiles(liveFolder)), scan, browse)
                : ImportButtons(scan, browse));
        }
        else files.Children.Add(ImportButtons(browse, ImportLink("保存先を指定", () => LiveWork("保存先を指定", PickLibraryFolder))));
        files.Children.Add(ImportButtons(ImportFileReviewActions(status).ToArray()));
        files.Children.Add(ImportDivider());
        files.Children.Add(ImportButtons(ImportPrimary(LiveButton("アバター一覧を見る", () => Navigate(new(Screen.Avatars)))),
            ImportLink("今はスキップして更新メニューへ", () => go(""))));

        bool libraryComplete = status.Flag("canIncremental") && !view.WalkIncomplete;
        Expander Step(int n, string title, string note, StackPanel content)
        {
            var header = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
            var done = n == 1 ? libraryComplete : registered > 0;
            var badge = BrowseControls.Text(done ? "✓" : n.ToString(), 13);
            if (done) badge.Foreground = ImportBrush("GoodBrush");
            badge.HorizontalAlignment = HorizontalAlignment.Center;
            header.Children.Add(new Border
            {
                BorderBrush = ImportBrush("RuleBrush"), BorderThickness = new Thickness(1), CornerRadius = new CornerRadius(12),
                Width = 24, Height = 24, Child = badge
            });
            header.Children.Add(BrowseControls.Text(title, 15));
            var right = BrowseControls.Text(note, 13);
            header.Children.Add(right);
            var step = new Expander
            {
                Header = header, Content = content, IsExpanded = view.Step == n,
                HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
            };
            Microsoft.UI.Xaml.Automation.AutomationProperties.SetName(step, title);
            step.SizeChanged += (_, e) => right.Visibility = If(e.NewSize.Width >= 520);
            step.Collapsed += (_, _) => { if (view.Step == n && step.IsLoaded && !step.IsExpanded) view.Step = 0; };
            return step;
        }
        var firstStatus = view.WalkIncomplete ? "前回の取得は未完了" : libraryComplete ? $"{products:N0} 件 完了" :
            products > 0 ? $"{products:N0} 件 登録済み" : connection;
        var one = Step(1, "BOOTH の商品をまとめて取り込む", firstStatus, booth);
        var two = Step(2, "すでに PC にあるファイルを登録する", registered > 0 ? $"{registered:N0} 件 登録済み" : "あとからでも可", files);
        one.Expanding += (_, _) => { view.Step = 1; two.IsExpanded = false; };
        two.Expanding += (_, _) => { view.Step = 2; one.IsExpanded = false; };
        body.Children.Add(one);
        body.Children.Add(two);
    }

    private void ImportBooth(StackPanel body, ImportView view, JsonElement status, string connection, bool connected,
        bool paired, int watched, int pending, Action<string> go)
    {
        var card = ImportCard(body, "import-booth");
        bool incremental = status.Flag("canIncremental");
        bool listening = status.Flag("listening");
        var state = BrowseControls.Text(connection, 13);
        if (connected) state.Foreground = ImportBrush("GoodBrush");
        card.Children.Add(ImportRow(BrowseControls.Text("BOOTH からの取得", 17), state, 310));
        card.Children.Add(BrowseControls.Text(!listening ?
            "Chrome / Edge の拡張機能で取り込むには、2.x をトレイからも終了し、受信を開始してください。" :
            connected ? incremental ? "前回よりあとに増えた商品だけを取り込み、分類・保存先フォルダとの結び付けまで自動で行います。" :
            "接続中の拡張機能から BOOTH の商品を取り込み、分類まで自動で行います。一度すべて取り込むと、次回から新着だけを確認できます。" :
            paired ? "接続した Chrome / Edge を開くとアプリから直接取り込めます。" :
            "Chrome / Edge に拡張機能を追加し、「ペアリング設定を開く」でコードを確認してください。", 13));
        var walk = Operation(incremental ? "新しい商品を取り込む" : "すべて取り込む", () => Walk(!incremental), true);
        walk.IsEnabled = connected;
        var library = Operation("BOOTH ライブラリを開く", OpenBoothLibrary);
        library.IsEnabled = listening;
        var actions = new List<Button>();
        if (!listening) actions.Add(ImportPrimary(StartReceiver()));
        if (listening && !paired)
            card.Children.Add(ImportLink("Chrome ウェブストアで拡張機能を見る", () => LiveWork("拡張機能を追加する", OpenExtensionListing)));
        actions.Add(connected ? ImportPrimary(walk) : walk);
        if (listening) actions.Add(paired && !connected ? ImportPrimary(library) : library);
        if (!connected)
        {
            actions.Add(ImportConnectionCheck(status));
            actions.Add(ImportLink("ペアリング設定を開く", () => go("import-pairing-code")));
        }
        var commands = ImportButtons(actions.ToArray());
        commands.Tag = "import-library-walk";
        card.Children.Add(commands);
        if (view.LastWalk != "") card.Children.Add(BrowseControls.Text(view.LastWalk, 13));

        card.Children.Add(ImportDivider());
        var updates = new StackPanel { Spacing = 3 };
        updates.Children.Add(BrowseControls.Text("持っているアセットの更新を確認" + (pending > 0 ? $"　未確認 {pending:N0} 件" : "")));
        updates.Children.Add(BrowseControls.Text(watched == 0 ? "更新を確認する商品がまだ設定されていません。" :
            !listening ? "BOOTH に問い合わせるには、拡張機能の受信を開始してください。" :
            watched < 0 ? "確認対象を読み込めませんでした。" : $"確認対象 {watched:N0} 件の新版ファイルや説明変更を確認します。", 13));
        var check = LiveButton(checkingAssets ? "確認を停止" : watched == 0 ? "確認対象を設定" : "更新を確認", AssetCheckClicked);
        check.IsEnabled = watched == 0 || listening;
        var updateActions = new List<Button>();
        if (pending > 0) updateActions.Add(LiveButton("更新記録を見る", OpenAssetLog));
        updateActions.Add(check);
        if (watched > 0) updateActions.Add(ImportLink("対象設定", OpenAssetSettings));
        var updateRow = ImportRow(updates, ImportButtons(updateActions.ToArray()), pending > 0 ? 650 : 500);
        updateRow.Tag = "import-asset-updates";
        card.Children.Add(updateRow);

        var free = ImportCard(card, "import-free-product");
        var freeFrame = card.Children.Last();
        var full = ImportCard(card, "import-full-confirm");
        var fullFrame = card.Children.Last();
        void Drawers(bool add, bool read)
        {
            view.Free = add;
            view.Full = read;
            freeFrame.Visibility = If(add);
            fullFrame.Visibility = If(read);
        }
        free.Children.Add(ImportRow(BrowseControls.Text("ライブラリにない無料商品を追加"), ImportLink("閉じる", () => Drawers(false, false)), 380));
        var url = new TextBox { PlaceholderText = "無料商品の URL", Text = view.Url };
        var submit = Operation("無料商品を登録", () => RegisterFree(view));
        submit.IsEnabled = listening && !string.IsNullOrWhiteSpace(url.Text);
        url.TextChanged += (_, _) => { view.Url = url.Text; submit.IsEnabled = listening && !string.IsNullOrWhiteSpace(url.Text); };
        url.KeyDown += (_, e) =>
        {
            if (e.Key != Windows.System.VirtualKey.Enter || !submit.IsEnabled) return;
            e.Handled = true;
            LiveWork("無料商品を登録", () => RegisterFree(view));
        };
        free.Children.Add(ImportRow(url, ImportPrimary(submit), 400));
        if (!listening) free.Children.Add(StartReceiver());
        full.Children.Add(BrowseControls.Text("ライブラリをすべて再取得しますか？"));
        full.Children.Add(BrowseControls.Text("取りこぼしの回収や、既存商品の新しいファイル一覧をまとめて見直すときに使います。", 13));
        var confirm = ImportPrimary(Operation("全ページを再取得する", () => Walk(true, confirmed: true), true));
        confirm.IsEnabled = connected;
        full.Children.Add(ImportButtons(confirm, LiveButton("キャンセル", () => Drawers(false, false))));
        Drawers(view.Free, view.Full && connected);
        var reload = ImportLink("すべて再取得", () => Drawers(false, !view.Full));
        reload.IsEnabled = connected;
        var add = ImportLink("無料 URL を追加", () =>
        {
            Drawers(!view.Free, false);
            if (view.Free) url.Focus(FocusState.Programmatic);
        });
        card.Children.Add(ImportDivider());
        card.Children.Add(ImportRow(BrowseControls.Text("拡張機能・" + (connected ? "接続中　ファイルはダウンロードしません" : connection), 13),
            ImportButtons(add, reload), 470));
        if (listening && IsTrial) card.Children.Add(ImportLink("ブラウザ拡張の受信を停止", () => LiveWork("受信を停止", StopExtension)));
    }

    private const string ExtensionStoreUrl = "https://chromewebstore.google.com/detail/libmanor/gngehcinnoepbclfdenmnicbdbhpchol";

    private async Task OpenExtensionListing()
    {
        var instructions = new StackPanel { Spacing = 10 };
        instructions.Children.Add(Paragraph("Chrome または Edge で「追加」を選び、拡張機能から LibManor を開きます。すでに追加してある場合は、そのまま使えます。"));
        instructions.Children.Add(new TextBox { Header = "別のブラウザで開く場合は、この URL をコピーしてください。", Text = ExtensionStoreUrl, IsReadOnly = true });
        if (await ConfirmLive("拡張機能を追加する", instructions, "既定のブラウザで開く") &&
            !await Windows.System.Launcher.LaunchUriAsync(new Uri(ExtensionStoreUrl)))
            throw new InvalidOperationException("ブラウザを開けませんでした。ストアの URL をコピーして開いてください。");
    }

    private Task StartExtension() => StartExtension(fromBrowser: false);

    private async Task StartExtension(bool fromBrowser)
    {
        if (!await ConfirmLive(fromBrowser ? "ブラウザからの要求をこの試用版で受信しますか？" : "試用版で拡張機能を使いますか？",
            (fromBrowser ? "自分で「アプリで開く」を押した場合だけ受信を開始してください。\n\n" : "") +
            "先に 2.x をトレイからも終了してください。試用版がこの PC 内で受信を始め、BOOTH の情報取得が利用できます。\n\n" +
            "接続後の取り込み先は試用版です。拡張機能の自動登録設定も適用されます。自動整理の設定は別に確認できます。\n\n" +
            "常駐中はウィンドウを閉じても受信が続きます。2.x に戻すときは試用版を終了し、2.x のコードで再接続してください。", "受信を開始")) return;
        await Host.Send(new JsonObject { ["op"] = "enableExtension", ["confirmed"] = true });
        if (importView is { Manage: true } view) view.Target = "import-pairing-code";
        await ReloadLive();
    }

    private async Task StopExtension()
    {
        var links = await Request("status");
        var other = links.Flag("mcpListening") || links.Flag("unityListening");
        var also = other ? "ほかの連携は続きます。ブラウザ拡張を使うダウンロードは利用できなくなります。\n\n" : "";
        if (!await ConfirmLive("ブラウザ拡張の受信を止めますか？", also +
            "ブラウザで進行中の取り込みやダウンロードがないことを確認してください。ペアリングと設定は残ります。", "受信を停止")) return;
        await Host.Send(new JsonObject { ["op"] = "disableExtension", ["confirmed"] = true });
        openPending = false;
        if (importView is { Manage: true } view) view.Target = "import-pairing-code";
        await ReloadLive();
        LiveMessage(other ? "ブラウザ拡張の受信を停止しました。ほかの連携は継続中です。" :
            "受信を停止しました。2.x に戻すときは、2.x のコードで拡張機能を接続してください。");
    }

    private async Task ToggleRouting(JsonElement previous)
    {
        bool enable = !previous.Flag("routeDownloads");
        if (enable && !await ConfirmLive("ダウンロードの自動整理をオンにしますか？",
            $"BOOTH で自分で選んだ配布ファイルを拡張機能が一時保存し、アプリが次の場所へ移します。設定は次の接続でも有効です。\n\n{previous.Text("folder")}", "オンにする")) return;
        var result = await Host.Send(new JsonObject { ["op"] = "routeDownloads", ["enabled"] = enable,
            ["confirmed"] = enable, ["folder"] = previous.Text("folder") });
        LiveMessage(result.Flag("enabled") ? "自動整理をオンにしました。" : "自動整理をオフにしました。");
    }

    private async Task ReviewClassification()
    {
        var items = (await Request("classificationQueue")).EnumerateArray().ToArray();
        if (items.Length == 0) { LiveMessage("分類待ちはありません。"); return; }
        int index = await PickOne("取得した商品の分類", items.Select(p => $"{p.Text("title")}　{p.Text("boothId")}").ToArray(), "候補を確認");
        if (index < 0) return;
        var id = items[index].Text("boothId");
        var options = await Request("classificationOptions", id);
        var suggestion = options.GetProperty("suggestion");
        var genres = options.Rows("genres");
        int initial = Array.FindIndex(genres, row => row.Text("key") == suggestion.Text("genre") &&
            row.Text("kind") == suggestion.Text("kind"));
        var labels = genres.Select(g => (g.Text("kind") == "world" ? "ワールド　" : "アセット　") + g.Text("label"))
            .Append("所持アバター本体に登録").ToArray();
        if (suggestion.Text("kind") == "avatar") initial = genres.Length;
        string hint = suggestion.Text("kind") == "avatar" ? "アバター本体の候補です。商品名と登録先を確認してください。" :
            initial >= 0 ? "候補を選択しています。内容を確認してください。" : "ジャンルを選択してください。";
        int selected = await PickOne(items[index].Text("title"), labels, "次へ", initial, hint);
        if (selected < 0) return;
        if (selected == genres.Length)
        {
            await RegisterOwnedBody(id, items[index].Text("title"), pending: true);
            return;
        }
        var choice = genres[selected];
        var request = new JsonObject { ["op"] = "confirmClassification", ["id"] = id,
            ["kind"] = choice.Text("kind"), ["genre"] = choice.Text("key") };
        var detail = items[index].Text("title") + "\n" + choice.Text("label");
        if (options.Flag("linksLocked")) detail += "\n手動で設定した対応アバターを維持します。";
        else if (choice.Text("kind") == "asset")
        {
            var candidates = options.GetProperty("avatars").Rows("avatarIds").Select(e => e.GetString()).OfType<string>().ToHashSet();
            if (candidates.Count > 0)
            {
                var selectedIds = await AvatarSelection("対応アバターの候補を確認", workspace.State.Avatars, candidates);
                if (selectedIds == null) return;
                if (selectedIds.Count != 0)
                {
                    request["avatarIds"] = selectedIds;
                    detail += "\n対応アバター　" + string.Join("、", workspace.State.Avatars.Where(a => candidates.Contains(a.Id)).Select(a => a.Name));
                }
            }
        }
        if (!await ConfirmLive("この分類で固定しますか？", detail, "確定")) return;
        await Host.Send(request);
        await ReloadLive();
        LiveMessage("分類を確定しました。");
    }
}
