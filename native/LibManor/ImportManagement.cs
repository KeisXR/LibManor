using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;
#if WINDOWS
using Windows.ApplicationModel.DataTransfer;
using Windows.Storage;
#endif

namespace LibManor;

public sealed partial class MainPage
{
    private List<Button> ImportFileReviewActions(JsonElement status)
    {
        status.TryGetProperty("stats", out var stats);
        var count = stats.Number("unlinkedFiles");
        var unlinked = Operation($"未照合のファイル　{count:N0} 件", UnlinkedFiles);
        unlinked.IsEnabled = stats.ValueKind == JsonValueKind.Undefined || count > 0;
        unlinked.Tag = "import-unlinked-files";
        var actions = new List<Button> { unlinked };
        if (status.Flag("listening"))
            actions.Add(Operation("整理待ちのダウンロード", StagedDownloads));
        return actions;
    }

    private void ImportLocalFiles(StackPanel body, JsonElement status, Action<string> go, ImportView view)
    {
        var card = ImportCard(body, "import-existing-files");
        card.Children.Add(BrowseControls.Text("PC のファイルを結び付ける", 17));
        LocalReceipt(card, view);
        bool choose = status.Text("folder") == "";
        bool guided = view.GuideAfterJson && status.Number("products") > 0;
        if (guided && view.LocalResult == null)
        {
            var start = choose ? "ZIP や unitypackage が入ったフォルダを選びます。" : "保存先の ZIP や unitypackage を商品と照合します。";
            card.Children.Add(BrowseControls.Text(start + " 商品と版を確認して取り込むと、対応ファイルは結果の「Unityで開く」から確認できます。", 13));
        }
        else card.Children.Add(BrowseControls.Text("BOOTH には触れず、手元にある ZIP・7z・RAR・Unitypackage・OBJ・EXR・HDR・MP4 を商品と結び付けます。", 13));
        var scan = Operation(choose ? "ライブラリのフォルダを選んでスキャン" : "保存先フォルダをスキャン", () => ScanLibraryFolder(choose));
        var browse = Operation(guided && choose ? "フォルダを選んで照合" : "別のフォルダから取り込む", RegisterFiles);
        // Keep a single primary action once the registration offers Unity.
        Button Review(Button button) => guided && (view.LocalResult?.UnityFile != null || view.LocalResult?.CanPick == true)
            ? button : ImportPrimary(button);
        var commands = !choose && status.Number("products") > 0
            ? ImportButtons(Review(MatchLibraryFiles(status.Text("folder"))), scan, browse)
            : guided ? ImportButtons(Review(browse), scan) : ImportButtons(scan, browse);
        commands.Tag = "import-register-existing";
        card.Children.Add(commands);
        if (view.GuideAfterJson)
        {
            var next = new List<Button>();
            if (workspace.State.Avatars.Any(a => a.Owned))
                next.Add(ImportLink("アバター一覧を見る", () => Navigate(new(Screen.Avatars))));
            if (workspace.State.Items.Length > 0)
                next.Add(ImportLink("アセット一覧を見る", () => Navigate(new(Screen.Assets))));
            if (workspace.State.Worlds.Length > 0)
                next.Add(ImportLink("ワールド一覧を見る", () => Navigate(new(Screen.Worlds))));
            if (ClassificationWork.Read(status).Unclassified > 0)
                next.Add(ImportLink("未分類の商品を確認", () => go("import-classification")));
            if (next.Count > 0) card.Children.Add(ImportButtons(next.ToArray()));
            // Long JSON warnings should never push the next action below the fold.
            JsonReceipt(card, view);
        }
        var options = ImportFileReviewActions(status);
        if (status.Flag("listening"))
        {
            options.Add(ImportLink(status.Flag("routeDownloads") ? "自動整理をオフにする" : "自動整理をオンにする",
                () => LiveWork("自動整理の設定", () => ToggleRouting(status))));
            options.Last().IsEnabled = !choose || status.Flag("routeDownloads");
        }
        else options.Add(ImportLink("自動整理の設定", () => go("import-pairing-code")));
        card.Children.Add(ImportButtons(options.ToArray()));
        card.Children.Add(ImportDivider());
        var folder = BrowseControls.Text("保存先フォルダ　" + (choose ? "未設定" : status.Text("folder")), 13);
        folder.IsTextSelectionEnabled = true;
        card.Children.Add(ImportRow(folder, ImportLink(choose ? "保存先を指定" : "ライブラリのフォルダを変える",
            () => LiveWork("保存先を指定", choose ? PickLibraryFolder : () => ScanLibraryFolder(true)))));
        var remote = status.Text("remote");
        var share = BrowseControls.Text("リモートライブラリ　" + (remote == "" ? "未設定" : remote), 13);
        share.IsTextSelectionEnabled = true;
        card.Children.Add(ImportRow(share, Operation(remote == "" ? "リモートを設定" : "リモートの設定を変更", SetRemoteFolder)));
    }

    private static StackPanel ImportCaption(string title, string note) => ImportCaption(title, BrowseControls.Text(note, 13));

    private static StackPanel ImportCaption(string title, TextBlock note)
    {
        var text = new StackPanel { Spacing = 4 };
        var label = BrowseControls.Text(title);
        label.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        text.Children.Add(label);
        text.Children.Add(note);
        return text;
    }

    private void ImportManagement(StackPanel body, ImportView view, JsonElement status, bool connected, Action guide, Func<Task> back)
    {
        var manage = new StackPanel { Spacing = 10, Tag = "import-manage" };
        body.Children.Add(manage);
        manage.Children.Add(BrowseControls.Text("商品の管理", 17));
        manage.Children.Add(BrowseControls.Text("管理対象から外す（除外）・元に戻す操作と、未分類の商品の分類を行います。", 13));
        manage.Children.Add(ImportProducts(view));
        var main = new StackPanel { Spacing = 12, Tag = "import-other" };
        body.Children.Add(main);
        main.Children.Add(BrowseControls.Text("詳細・メンテナンス", 17));
        main.Children.Add(ImportDivider());
        var full = Operation("すべて再取得", () => Walk(true), true);
        full.IsEnabled = connected;
        main.Children.Add(ImportRow(ImportCaption("ライブラリをすべて再取得",
            "BOOTH の全ページを読み直し、取りこぼしや既存商品の配布ファイル一覧を更新します。" +
            (connected ? "" : "拡張機能を接続してから実行してください。")), full));
        var reclassify = new StackPanel { Spacing = 8 };
        reclassify.Children.Add(BrowseControls.Text("既存の分類結果を上書きすることがあります。手動で固定した情報は維持します。", 13));
        reclassify.Children.Add(ClassificationButton("すべて再分類", ClassificationTarget.All));
        main.Children.Add(ImportDisclosure(view, "import-reclassify-all", "すべて再分類", reclassify));
        main.Children.Add(ImportDisclosure(view, "import-json", "JSON ファイルから読み込む", JsonImporter(view)));
        bool listening = status.Flag("listening");
        var thumbnails = Operation("サムネイルを保存", SaveThumbnails);
        thumbnails.IsEnabled = !IsTrial || listening;
        var thumbRow = ImportRow(ImportCaption("サムネイル", "登録済み商品のサムネイルを手元に保存します。" +
            (thumbnails.IsEnabled ? "" : "下の「BOOTH の読み込み方」で受信を開始してください。")), thumbnails);
        thumbRow.Tag = "import-thumbnails";
        main.Children.Add(thumbRow);
        main.Children.Add(ImportDivider());
        var setup = new StackPanel { Spacing = 12, Tag = "import-pairing-code" };
        main.Children.Add(setup);
        var info = status.GetProperty("integration");
        bool paired = connected || info.Flag("paired");
        var note = BrowseControls.Text("", 13);
        var version = BrowseControls.Text("", 13);
        var received = BrowseControls.Text("", 13);
        // A change to the available actions redraws the page. A heartbeat only
        // updates these labels, retaining focus, open disclosures and drafts.
        void DisplayConnection(JsonElement? latest)
        {
            if (latest is not { } current)
            {
                note.Text = "接続状態を確認できません。「接続を確認」を押してください。";
                return;
            }
            var message = !listening ? "受信を開始すると、Chrome / Edge の拡張機能を使えます。" :
                connected ? "拡張接続中" : paired ? "ペアリング済み。接続した Chrome / Edge を開いてください。" :
                "Chrome / Edge に拡張機能を追加し、ペアリングコードを入力してください。";
            var seen = ImportTime(current.Text("extensionLastSeenAt"));
            if (paired && seen != "") message += "\n最後の通信　" + seen;
            note.Text = message;
            version.Visibility = If(seen != "");
            if (seen != "") version.Text = ExtensionVersionText(current);
            var hasReceipt = current.TryGetProperty("extensionImport", out var receipt) && receipt.ValueKind == JsonValueKind.Object;
            received.Visibility = If(hasReceipt);
            if (hasReceipt)
                received.Text = $"最後の受信　{ImportTime(receipt.Text("at"))}　追加 {receipt.Number("inserted")} 件・更新 {receipt.Number("updated")} 件・変化なし {receipt.Number("unchanged")} 件";
        }
        DisplayConnection(info);
        var checkConnection = ImportConnectionCheck(status, setup, DisplayConnection);
        var receiver = !listening ? ImportButtons(ImportPrimary(StartReceiver()), checkConnection) : IsTrial ?
            ImportButtons(Operation("ブラウザ拡張の受信を停止", StopExtension), checkConnection) : ImportButtons(checkConnection);
        setup.Children.Add(ImportRow(ImportCaption("BOOTH の読み込み方", note), receiver, 620));
        StackPanel? reconnect = null;
        var installation = ExtensionInstallation(view, out _, paired: paired);
        if (listening)
        {
            StackPanel CodeActions() => ImportButtons(CopyPairingCodeButton(), Operation("ペアリングコードを表示", () => Pair(false)));
            var code = ImportRow(ImportCaption("ペアリングコード",
                "拡張機能の「ペアリングコード」に貼って「接続する」を押します。"), CodeActions(), 640);
            if (paired) installation.Children.Insert(0, code);
            else installation.Children.Add(code);
            if (paired && !connected) reconnect = CodeActions();
        }
        setup.Children.Add(paired
            ? ImportDisclosure(view, "import-extension-switch",
                listening ? "ペアリングコード・拡張機能の切り替え" : "拡張機能の切り替え", installation)
            : installation);
        setup.Children.Add(ExtensionRecovery(listening ? Operation("コードを作り直す", () => Pair(true)) : null, view, reconnect));
        if (listening && paired) setup.Children.Add(ImportButtons(Operation("BOOTH ライブラリを開く", OpenBoothLibrary)));
        var instructions = new StackPanel { Spacing = 8 };
        instructions.Children.Add(BrowseControls.Text("拡張機能にペアリングコードを入力し、同じブラウザで BOOTH にログインしてください。" +
            (IsTrial ? "2.x に戻すときは試用版を終了してから、2.x のコードで再接続します。" : ""), 13));
        instructions.Children.Add(version);
        instructions.Children.Add(received);
        setup.Children.Add(ImportDisclosure(view, "import-extension-help", "拡張機能の使い方・受信履歴", instructions));
        if (listening)
        {
            var toggle = Operation(status.Flag("routeDownloads") ? "自動整理をオフにする" : "自動整理をオンにする", () => ToggleRouting(status));
            var selected = status.Text("folder");
            toggle.IsEnabled = selected != "" || status.Flag("routeDownloads");
            setup.Children.Add(ImportRow(ImportCaption("ダウンロードの自動整理",
                selected == "" ? "先に保存先を指定してください。" : $"保存先フォルダ　{selected}"), toggle));
            setup.Children.Add(ImportButtons(Operation("保存先を指定", PickLibraryFolder),
                Operation($"取得間隔を変更　{status.Number("interval")} ms", async () =>
                {
                    int i = await PickOne("BOOTH の取得間隔", ["標準（1000 ms）", "高速（750 ms）"], "適用",
                        status.Number("interval") == 750 ? 1 : 0);
                    if (i >= 0) await Host.Send(new JsonObject { ["op"] = "interval", ["ms"] = i == 0 ? 1000 : 750 });
                })));
            if (connected) setup.Children.Add(ImportButtons(Operation("購入履歴を更新", () => ReadPurchaseHistory(false)),
                Operation("履歴を最初から", () => ReadPurchaseHistory(true))));
        }
        setup.Children.Add(PurchaseReadPanel());
        main.Children.Add(ImportDivider());
        main.Children.Add(ImportDisclosure(view, "import-knowledge", "分類と対応アバター",
            ImportButtons(Operation("アバター辞書", () => EditKnowledge(false)),
                Operation("共通素体", () => EditKnowledge(true)), Operation("対応関係を再確認", ResolveKnowledge))));
        main.Children.Add(ImportRow(ImportCaption("初回ガイド", "BOOTH の全取得と手元ファイルの初期登録を順に進めます。"),
            LiveButton("初回ガイドを開く", guide)));
        if (!IsTrial) body.Children.Add(LiveButton("見本・コピーに戻す", async () => await back()));
    }

    private StackPanel JsonImporter(ImportView view)
    {
        var data = new StackPanel { Spacing = 10 };
        var json = new TextBox { PlaceholderText = "JSON ファイルのパス、または内容を貼り付け", Text = view.Json,
            AcceptsReturn = true, MaxHeight = 90, TextWrapping = TextWrapping.Wrap };
        AutomationProperties.SetName(json, json.PlaceholderText);
        var extract = new CheckBox { Content = "読み込み後に未分類の商品を分類する", IsChecked = view.ExtractAfter };
        extract.Click += (_, _) => view.ExtractAfter = extract.IsChecked == true;
        var pick = new Button { Content = "ファイルを選ぶ" };
        var check = new Button { Content = "取り込み内容を確認" };
        bool reviewing = false;
        pick.Click += (_, _) => LiveWork("ファイルを選ぶ", () => Review(picker: true));
        check.Click += (_, _) => LiveWork("取り込み内容を確認", () => Review());
        void UpdateInput()
        {
            json.IsReadOnly = reviewing;
            pick.IsEnabled = extract.IsEnabled = !reviewing;
            check.IsEnabled = !reviewing && !string.IsNullOrWhiteSpace(view.Json);
        }
        json.TextChanged += (_, _) =>
        {
            view.Json = json.Text;
            check.IsEnabled = !reviewing && !string.IsNullOrWhiteSpace(view.Json);
        };
        UpdateInput();
        async Task Review(bool picker = false, string? dropped = null)
        {
            if (reviewing || !data.IsLoaded || importView != view) return;
            reviewing = true;
            UpdateInput();
            try
            {
                var path = picker ? await PickImportPath(false) : dropped;
                if (!data.IsLoaded || importView != view || picker && string.IsNullOrEmpty(path)) return;
                if (path != null) view.Json = json.Text = LocalImportPath(path);
                await ImportJson(view);
            }
            finally
            {
                reviewing = false;
                UpdateInput();
            }
        }
#if WINDOWS
        var drop = new Grid { Background = ImportBrush("PageBrush"), CornerRadius = new CornerRadius(8) };
        var outline = new Microsoft.UI.Xaml.Shapes.Rectangle
        {
            RadiusX = 8, RadiusY = 8, StrokeThickness = 1, Stroke = ImportBrush("RuleBrush"),
            StrokeDashArray = new Microsoft.UI.Xaml.Media.DoubleCollection { 4, 3 }, IsHitTestVisible = false
        };
        drop.Children.Add(outline);
        var hint = BrowseControls.Text("書き出した JSON をここにドロップ", 13);
        var target = new StackPanel { Margin = new Thickness(14, 18, 14, 18), Spacing = 8, HorizontalAlignment = HorizontalAlignment.Center };
        target.Children.Add(hint);
        pick.HorizontalAlignment = HorizontalAlignment.Center;
        target.Children.Add(pick);
        drop.Children.Add(target);
        bool highlighted = false;
        void Highlight(bool active)
        {
            if (highlighted == active) return;
            highlighted = active;
            drop.Background = ImportBrush(active ? "SurfaceHoverBrush" : "PageBrush");
            outline.Stroke = ImportBrush(active ? "LibManorIndicator" : "RuleBrush");
        }
        data.AllowDrop = true;
        data.DragOver += (_, e) =>
        {
            if (busy || !e.DataView.Contains(StandardDataFormats.StorageItems)) { Highlight(false); return; }
            Highlight(true);
            e.AcceptedOperation = DataPackageOperation.Copy;
            e.Handled = true;
        };
        data.DragLeave += (_, _) => Highlight(false);
        data.Drop += async (_, e) =>
        {
            Highlight(false);
            if (busy || !e.DataView.Contains(StandardDataFormats.StorageItems)) return;
            e.Handled = true;
            var deferred = e.GetDeferral();
            try
            {
                var entries = await e.DataView.GetStorageItemsAsync();
                if (!data.IsLoaded || busy) return;
                if (entries.Count != 1 || entries[0] is not StorageFile file ||
                    !file.FileType.Equals(".json", StringComparison.OrdinalIgnoreCase))
                    throw new InvalidOperationException("JSON ファイルを1つ指定してください。");
                LiveWork("取り込み内容を確認", () => Review(dropped: file.Path));
            }
            catch (Exception) { LiveMessage("ローカルの JSON ファイルを1つ指定してください。", InfoBarSeverity.Error); }
            finally { deferred.Complete(); }
        };
        data.Children.Add(drop);
#else
        data.Children.Add(pick);
#endif
        data.Children.Add(json);
        data.Children.Add(extract);
        data.Children.Add(check);
        JsonReceipt(data, view);
        return data;
    }

    private static void JsonReceipt(StackPanel parent, ImportView view)
    {
        if (view.LastJson.Length == 0) return;
        parent.Children.Add(BrowseControls.Text("直前の JSON インポート結果", 15));
        parent.Children.Add(Paragraph(view.LastJson, 13));
        parent.Children.Add(ImportDisclosure(view, "import-json-result", "読み込み結果の詳細",
            Paragraph(view.JsonDetails, 13)));
    }
}
