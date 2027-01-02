using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private Border AssetUpdateSettings(out FrameworkElement action, string? shortcut)
    {
        var owner = client;
        var panel = new StackPanel { Spacing = 12 };
        var summary = InspectorNote("確認対象を読み込んでいます…");
        var heading = new StackPanel { Spacing = 4 };
        heading.Children.Add(Paragraph("アセットの更新確認", 16));
        heading.Children.Add(summary);
        var openLog = LiveButton("更新記録を見る", OpenAssetLog);
        panel.Children.Add(LibraryPages.Band(heading, openLog, 420));
        var commands = new CommandStrip { Spacing = 8 };
        var check = LiveButton("更新を確認", AssetCheckClicked);
        commands.Children.Add(check);
        var edit = LiveButton("商品ごとに設定", () => LiveWork("確認対象を選ぶ", ChooseUpdateProducts, compact:true));
        commands.Children.Add(edit);
        bool reading = false;
        ToggleSwitch Option(string title, string note, string field)
        {
            var copy = new StackPanel { Spacing = 4 };
            copy.Children.Add(Paragraph(title));
            copy.Children.Add(InspectorNote(note));
            var toggle = new ToggleSwitch { IsEnabled = false, OffContent = "オフ", OnContent = "オン" };
            AutomationProperties.SetName(toggle, title);
            panel.Children.Add(LibraryPages.Band(copy, toggle, 430));
            toggle.Toggled += (_, _) =>
            {
                if (reading || !toggle.IsEnabled) return;
                bool requested = toggle.IsOn;
                reading = true;
                toggle.IsOn = !requested;
                reading = false;
                LiveWork(title, async () =>
                {
                    if (field == "allProducts")
                    {
                        if (!await ConfirmLive(requested ? "全商品を確認対象にしますか？" : "全商品の確認を解除しますか？",
                            requested ? $"現在の {assetStatus.Number("totalProducts"):N0} 件と、今後登録する商品を対象にします。全商品の確認には数分かかることがあります。" :
                                "個別に追加した商品も含めてすべての対象を解除します。これまでの更新記録は残ります。", "変更する")) return;
                    }
                    else if (requested && !await ConfirmLive("自動確認をオンにしますか？",
                        "拡張機能の受信中に限り、確認時期が来た商品の公開情報を BOOTH から順番に取得します。ファイルはダウンロードしません。", "オンにする")) return;
                    if (owner != client) return;
                    await ChangeUpdateTargets(new JsonObject { [field] = requested });
                    LiveMessage(title + (requested ? "をオンにしました。" : "をオフにしました。"));
                }, compact:true);
            };
            return toggle;
        }
        var all = Option("すべての商品を対象にする", "新しく登録した商品も含めます。商品ごとに対象から外すこともできます。", "allProducts");
        var automatic = Option("自動で確認", "受信中に対象の公開情報を原則 1 日に 1 回確認します。購入ライブラリの読み直しは手動のみです。", "automatic");
        panel.Children.Add(commands);
        var showResults = AssetUpdateList(panel, commands);
        Control target = shortcut switch
        {
            "asset-updates-all" => all,
            "asset-updates-auto" => automatic,
            "asset-updates-check" => check,
            _ => edit
        };
        if (shortcut != null) target.AllowFocusWhenDisabled = true;
        action = target;
        void Draw()
        {
            if (!panel.IsLoaded || owner != client) return;
            reading = true;
            var loaded = assetStatus.ValueKind == JsonValueKind.Object;
            var results = assetStatus.Rows("rows");
            var count = results.Count(r => r.Flag("enabled"));
            all.IsOn = assetStatus.Flag("allProducts");
            automatic.IsOn = assetStatus.Flag("automatic");
            all.IsEnabled = automatic.IsEnabled = edit.IsEnabled = loaded && !checkingAssets;
            check.IsEnabled = loaded && (checkingAssets || count > 0);
            check.Content = checkingAssets ? "確認を停止" : !ExtensionEnabled ? "受信設定を開く" : "更新を確認";
            if (loaded)
            {
                var changed = results.Count(r => r.Rows("changes").Length > 0);
                var errors = results.Count(r => r.Text("error").Length > 0);
                summary.Text = $"確認対象 {count:N0} / {assetStatus.Number("totalProducts"):N0} 件" +
                    (count == results.Length ? "" : $"　登録 {results.Length:N0} 件") +
                    (checkingAssets ? "　確認中…" : results.Length == 0 ? "" :
                        $"　更新 {changed:N0} 件　確認失敗 {errors:N0} 件") +
                    (ExtensionEnabled ? "" : "\n拡張機能の受信を開始するまで、BOOTH への問い合わせは行いません。");
            }
            reading = false;
            showResults(results);
        }
        panel.Loaded += (_, _) =>
        {
            redrawAssetStatus += Draw;
            Draw();
            ObserveAssetUpdates();
        };
        panel.Unloaded += (_, _) => redrawAssetStatus -= Draw;
        return new Border { Padding = new(0, 10, 0, 10), CornerRadius = new(6), Child = panel };
    }

    private async Task ChooseUpdateProducts()
    {
        var products = (await Request("managed")).EnumerateArray().Where(r => !r.Flag("excluded"))
            .Select(r => (Id: r.Text("boothId"), Title: r.Text("title"), Search: Workspace.Fold($"{r.Text("title")} {r.Text("boothId")} {r.Text("shop")}")))
            .OrderBy(r => r.Title).ToArray();
        var search = new TextBox { PlaceholderText = "商品名・ショップ・商品 ID" };
        AutomationProperties.SetName(search, "確認対象を検索");
        var selected = new CheckBox { Content = "確認対象のみ" };
        var summary = InspectorNote("");
        var rows = new StackPanel { Spacing = 6 };
        var content = new StackPanel { Spacing = 10 };
        content.Children.Add(search);
        content.Children.Add(LibraryPages.Band(summary, selected, 330));
        content.Children.Add(new ScrollViewer { Content = rows, MaxHeight = Math.Clamp(ActualHeight - 340, 180, 450) });
        int limit = 30;
        bool saving = false;
        void Render()
        {
            var targets = assetStatus.Rows("rows").Where(r => r.Flag("enabled")).Select(r => r.Text("boothId")).ToHashSet();
            var term = Workspace.Fold(search.Text.Trim());
            var matches = products.Where(p => (selected.IsChecked != true || targets.Contains(p.Id)) &&
                p.Search.Contains(term, StringComparison.Ordinal)).ToArray();
            summary.Text = $"対象 {targets.Count:N0} 件　表示候補 {matches.Length:N0} 件";
            rows.Children.Clear();
            foreach (var p in matches.Take(limit))
            {
                bool before = targets.Contains(p.Id);
                var box = new CheckBox { Content = BrowseControls.Text(p.Title, 14), IsChecked = before,
                    HorizontalAlignment = HorizontalAlignment.Stretch, IsEnabled = !saving && !checkingAssets };
                AutomationProperties.SetName(box, p.Title);
                ToolTipService.SetToolTip(box, p.Title + "\n商品 ID　" + p.Id);
                box.Click += async (_, _) =>
                {
                    box.IsChecked = before;
                    if (saving || checkingAssets) return;
                    saving = true;
                    rows.IsHitTestVisible = false;
                    string error = "";
                    try
                    {
                        await ChangeUpdateTargets(new JsonObject { ["boothId"] = p.Id, ["enabled"] = !before });
                    }
                    catch (Exception) { error = "保存できません。確認中の場合は終了してからお試しください。"; }
                    finally { saving = false; rows.IsHitTestVisible = true; }
                    Render();
                    if (error != "") summary.Text = error;
                };
                rows.Children.Add(box);
            }
            if (matches.Length > limit) rows.Children.Add(LiveButton("さらに表示", () => { limit += 30; Render(); }));
        }
        search.TextChanged += (_, _) => { limit = 30; Render(); };
        selected.Click += (_, _) => { limit = 30; Render(); };
        Render();
        var dialog = Prompt("確認対象を選ぶ", content, "閉じる", false);
        dialog.CloseButtonText = "";
        dialog.Closing += (_, args) => args.Cancel = saving;
        await dialog.ShowAsync();
    }
}
