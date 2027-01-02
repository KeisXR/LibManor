using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Media;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private bool ViewingAssetUpdates => route is { Kind: Screen.Log, Key: "updates" or "asset-pending" or "asset-history" };

    private FrameworkElement LiveLogPage()
    {
        bool updates = ViewingAssetUpdates;
        var grid = new Grid { RowSpacing = 12 };
        grid.RowDefinitions.Add(new() { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new() { Height = new(1, GridUnitType.Star) });
        var tabs = LibraryPages.Choices("記録の種類", ["分類記録", "アセット更新"], updates ? 1 : 0,
            index => Navigate(new(Screen.Log, index == 1 ? "updates" : "")));
        void Badge() => tabs.Items[1].Text = pendingUpdates == 0 ? "アセット更新" : $"アセット更新　{pendingUpdates:N0}";
        Badge();
        tabs.Loaded += (_, _) => redrawAssetStatus += Badge;
        tabs.Unloaded += (_, _) => redrawAssetStatus -= Badge;
        grid.Children.Add(tabs);
        var content = updates ? AssetUpdateLog() : route.Key == "recent"
            ? ActivityPages.Records(workspace.State, false, OpenProduct, LogActions(), ClassificationMenu)
            : ClassificationLogPage();
        Grid.SetRow(content, 1);
        grid.Children.Add(content);
        return grid;
    }

    private FrameworkElement AssetUpdateLog()
    {
        var target = TakeRecordTarget();
        var owner = client;
        var products = workspace.State.Items.Concat(workspace.State.Worlds).ToDictionary(a => a.Id);
        var panel = new StackPanel { Spacing = 14, Padding = new Thickness(0, 0, 14, 24) };
        var check = LiveButton("更新を確認", AssetCheckClicked);
        var actions = new CommandStrip { Spacing = 8 };
        actions.Children.Add(LiveButton("確認対象を設定", OpenAssetSettings));
        actions.Children.Add(check);
        panel.Children.Add(LibraryPages.Band(Paragraph("アセット更新記録", 22), actions, 500));
        var search = new TextBox { PlaceholderText = "商品名・商品 ID・バリエーション・ファイル名" };
        var input = search.WatchFilter();
        AutomationProperties.SetName(search, "アセット更新記録を検索");
        panel.Children.Add(search);
        var body = new StackPanel { Spacing = 12 };
        panel.Children.Add(body);
        var scroll = new ScrollViewer { Content = panel };
        JsonElement[] records = [];
        bool loaded = false;
        bool pendingExpanded = true;
        int pendingLimit = 20, limit = 20;
        string Name(JsonElement row)
        {
            var id = row.Text("boothId");
            return products.GetValueOrDefault(id)?.Title ?? (row.Text("title") is { Length: > 0 } title ? title : $"商品 ID　{id}");
        }
        static string FileLabel(JsonElement file) =>
            string.Join("　", new[] { file.Text("variation"), file.Text("filename") }.Where(s => s != ""));
        static string ChangeText(JsonElement row) =>
            string.Join("、", row.Rows("changes").Select(c => c.GetString()));
        bool Match(JsonElement row, string query)
        {
            if (query == "") return true;
            var files = row.Rows("added").Concat(row.Rows("removed")).Select(f => FileLabel(f) + " " + f.Text("downloadableId"));
            return Workspace.Fold($"{Name(row)} {row.Text("boothId")} {ChangeText(row)} {row.Text("error")} {string.Join(" ", files)}")
                .Contains(query, StringComparison.Ordinal);
        }
        FrameworkElement Record(JsonElement row, bool history, bool enrolled)
        {
            string id = row.Text("boothId");
            string name = Name(row);
            var info = new StackPanel { Spacing = 5 };
            var menu = new MenuFlyout();
            var buttons = new CommandStrip { Spacing = 6 };
            var title = Paragraph(name, 15);
            title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
            info.Children.Add(title);
            if (id.Length is > 0 and <= 20 && id.All(char.IsAsciiDigit))
            {
                var url = $"https://booth.pm/ja/items/{id}";
                void Open() => LiveWork("BOOTH で確認", () => OpenUpdateLink(url), compact:true);
                buttons.Children.Add(LiveButton("BOOTH で確認", Open));
                ActionItem(menu, "BOOTH で確認", Open);
                ActionItem(menu, "BOOTH URL をコピー", () => CopyLibraryText("BOOTH URL", url));
            }
            // Both host queries omit deleted and excluded products. Avatar
            // bodies and unclassified products can still have saved files.
            void Files() => LiveWork("配布ファイル", () => FileActions(id, name), compact:true);
            buttons.Children.Add(LiveButton("配布ファイル", Files));
            if (id.Length is > 0 and <= 20 && id.All(char.IsAsciiDigit))
                ActionItem(menu, "アプリ内で商品を開く", () => OpenProduct(id));
            ActionItem(menu, "配布ファイルを見る", Files);
            ActionItem(menu, "商品名をコピー", () => CopyLibraryText("商品名", name));
            ActionItem(menu, "商品 ID をコピー", () => CopyLibraryText("商品 ID", id));
            if (history)
            {
                var source = row.Text("source") == "library" ? "購入ライブラリ" : "公開情報";
                info.Children.Add(InspectorNote($"{ImportTime(row.Text("detectedAt"))}　{source}"));
                if (row.Flag("descriptionChanged")) info.Children.Add(Paragraph("商品説明が更新されました。"));
            }
            else
            {
                if (row.Text("checkedAt") is { Length: > 0 } time)
                    info.Children.Add(InspectorNote("最終確認　" + ImportTime(time)));
                if (IsPendingUpdate(row))
                {
                    info.Children.Add(Paragraph(ChangeText(row)));
                    async Task Acknowledge()
                    {
                        await ChangeUpdateTargets(new JsonObject { ["boothId"] = id, ["acknowledge"] = true }, row);
                        LiveMessage("確認済みにしました。検出履歴は残ります。");
                    }
                    var acknowledge = Operation("確認済みにする", Acknowledge);
                    acknowledge.IsEnabled = !checkingAssets;
                    buttons.Children.Add(acknowledge);
                    ActionItem(menu, "確認済みにする", () => LiveWork("確認済みにする", Acknowledge), !checkingAssets);
                }
                if (row.Text("error") is { Length: > 0 } error) info.Children.Add(Paragraph("確認エラー　" + error, 13));
            }
            if (enrolled)
            {
                var retry = Operation("再確認", () => StartAssetCheck(id));
                retry.IsEnabled = !checkingAssets && ExtensionEnabled;
                ToolTipService.SetToolTip(retry, ExtensionEnabled ? "この商品の公開情報だけを読み直す" : "拡張機能の受信を開始してください");
                buttons.Children.Add(retry);
                ActionItem(menu, "更新確認の対象から外す", () => LiveWork("更新確認の対象から外す", async () =>
                {
                    await ChangeUpdateTargets(new JsonObject { ["boothId"] = id, ["enabled"] = false });
                    LiveMessage($"「{name}」を更新確認の対象から外しました。");
                }), !checkingAssets);
            }
            var card = new StackPanel { Spacing = 8 };
            card.Children.Add(LibraryPages.Band(info, buttons, 740));
            if (history)
            {
                foreach (var field in new[] { "removed", "added" })
                {
                    var files = row.Rows(field);
                    if (files.Length == 0) continue;
                    card.Children.Add(InspectorNote(field == "added" ? "追加されたファイル" : "外れたファイル"));
                    foreach (var file in files)
                    {
                        var fileName = file.Text("filename");
                        var number = file.Text("downloadableId");
                        string url = number.Length is > 0 and <= 12 && number.All(char.IsAsciiDigit) ? $"https://booth.pm/downloadables/{number}" : "";
                        var line = Paragraph(FileLabel(file) + (url == "" ? "" : "\n" + url), 13);
                        var copy = new MenuFlyout();
                        ActionItem(copy, "ファイル名をコピー", () => CopyLibraryText("ファイル名", fileName), fileName != "");
                        if (url != "")
                        {
                            ActionItem(copy, "ダウンロード URL を開く", () =>
                                LiveWork("BOOTH で開く", () => OpenUpdateLink(url), compact:true));
                            ActionItem(copy, "ダウンロード URL をコピー", () => CopyLibraryText("ダウンロード URL", url));
                        }
                        line.ContextFlyout = copy;
                        // A historical filename may be reused by another edition.
                        // Only offer a shortcut for a current file and recheck
                        // the edition, filename and BOOTH download ID on click.
                        if (field == "added" && url != "" && fileName != "" && file.Flag("saved"))
                        {
                            var shortcut = FileLink("Unityで開く", () => LiveWork("Unityで開く",
                                () => OpenProductFiles(id, name, fileName, update: (number, file.Text("variation"))), compact:true));
                            shortcut.Style = (Style)Resources["FileShortcutStyle"];
                            AutomationProperties.SetName(shortcut, FileLabel(file) + "をUnityで開く");
                            card.Children.Add(LibraryPages.Line(line, shortcut));
                        }
                        else card.Children.Add(line);
                    }
                }
            }
            return new Border { Padding = new Thickness(14, 12, 14, 12), CornerRadius = new(8), Child = card,
                BorderBrush = (Brush)Application.Current.Resources["RuleBrush"], BorderThickness = new Thickness(1), ContextFlyout = menu };
        }
        void Render()
        {
            if (!panel.IsLoaded || owner != client || !loaded) return;
            var watched = assetStatus.Rows("rows").Where(r => r.Flag("enabled")).ToArray();
            var ids = watched.Select(r => r.Text("boothId")).ToHashSet();
            check.Content = checkingAssets ? "確認を停止" : !ExtensionEnabled ? "受信設定を開く" : "更新を確認";
            check.IsEnabled = checkingAssets || ids.Count > 0;
            var query = Workspace.Fold(input.Text.Trim());
            var current = watched.Where(r => Match(r, query)).ToArray();
            var pending = current.Where(IsPendingUpdate).ToArray();
            var errors = current.Where(r => !IsPendingUpdate(r) && r.Text("error") != "").ToArray();
            var history = records.Where(r => Match(r, query)).ToArray();
            body.Children.Clear();
            var caption = $"未確認の更新　{pending.Length:N0} 件";
            if (pending.Length == 0)
            {
                body.Children.Add(RecordHeading(caption, target == "asset-pending"));
                body.Children.Add(InspectorNote(ids.Count == 0 ? "「確認対象を設定」から確認したい商品を選んでください。" :
                    query == "" ? "未確認の更新はありません。" : "条件に一致する更新はありません。"));
            }
            else
            {
                var cards = new StackPanel { Spacing = 12 };
                var section = new Expander
                {
                    Header = caption, Content = cards, IsExpanded = pendingExpanded,
                    HorizontalAlignment = HorizontalAlignment.Stretch, HorizontalContentAlignment = HorizontalAlignment.Stretch
                };
                AutomationProperties.SetName(section, caption);
                if (target == "asset-pending") FocusRecordTarget(section);
                void FillPending()
                {
                    if (cards.Children.Count != 0) return;
                    foreach (var row in pending.Take(pendingLimit)) cards.Children.Add(Record(row, false, true));
                    if (pending.Length > pendingLimit)
                        cards.Children.Add(LiveButton("さらに表示", () => { pendingLimit += 20; Render(); }));
                }
                section.Expanding += (_, _) => { pendingExpanded = true; FillPending(); };
                section.Collapsed += (_, _) => { if (section.IsLoaded && !section.IsExpanded) pendingExpanded = false; };
                if (pendingExpanded) FillPending();
                body.Children.Add(section);
            }
            if (errors.Length > 0)
            {
                body.Children.Add(Paragraph($"確認エラー　{errors.Length:N0} 件", 17));
                foreach (var row in errors.Take(limit)) body.Children.Add(Record(row, false, true));
            }
            void More() { limit += 20; Render(); }
            if (errors.Length > limit) body.Children.Add(LiveButton("確認エラーをさらに表示", More));
            body.Children.Add(RecordHeading($"検出履歴　{history.Length:N0} 件", target == "asset-history"));
            target = null;
            body.Children.Add(InspectorNote("直近 200 件を表示します。日時は LibManor で変更を検出した時刻です。BOOTH の公開日時とは異なります。"));
            if (history.Length == 0)
                body.Children.Add(InspectorNote(query == "" ? "まだ変更は検出されていません。" : "条件に一致する記録はありません。"));
            foreach (var row in history.Take(limit)) body.Children.Add(Record(row, true, ids.Contains(row.Text("boothId"))));
            if (history.Length > limit) body.Children.Add(LiveButton("履歴をさらに表示", More));
        }
        input.Changed += _ => { pendingLimit = limit = 20; Render(); };
        panel.Loaded += async (_, _) =>
        {
            redrawAssetStatus += Render;
            body.Children.Clear();
            body.Children.Add(InspectorNote("更新記録を読み込んでいます…"));
            try
            {
                var generation = ++assetGeneration;
                var status = await Request("updateStatus");
                if (!panel.IsLoaded || owner != client) return;
                if (generation == assetGeneration) AcceptAssetStatus(status);
                records = (await Request("updateHistory")).EnumerateArray().ToArray();
                loaded = true;
                Render();
            }
            catch (Exception)
            {
                if (!panel.IsLoaded || owner != client) return;
                body.Children.Clear();
                body.Children.Add(Paragraph("更新記録を読み込めませんでした。"));
                body.Children.Add(LiveButton("再読み込み", Refresh));
            }
        };
        panel.Unloaded += (_, _) => redrawAssetStatus -= Render;
        return scroll;
    }

    // Called only for fixed BOOTH routes constructed from a validated numeric ID.
    private static async Task OpenUpdateLink(string url)
    {
        if (!await Windows.System.Launcher.LaunchUriAsync(new Uri(url)))
            throw new InvalidOperationException("BOOTH を開けませんでした。既定のブラウザを確認してください。");
    }
}
