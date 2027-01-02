using System.Text.Json.Nodes;
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private void PickSetParent(AssetSet set) => LiveWork("派生フォルダを追加", async () =>
    {
        var state = workspace.State;
        // The current set's source excludes products found only on the parent.
        var index = new SetBrowseIndex(state);
        var linked = set.Folders.Where(f => !f.ParentDeleted).Select(f => f.ParentId).ToHashSet();
        var search = new TextBox { PlaceholderText = "セット名・商品名で検索" };
        AutomationProperties.SetName(search, "派生元のセットを検索");
        var list = new StackPanel { Spacing = 6 };
        var view = new ScrollViewer { Content = list, MaxHeight = 300 };
        var body = new StackPanel { Spacing = 12, MinWidth = 300, MaxWidth = 460 };
        body.Children.Add(Paragraph("親セット直下の商品とファイル指定をコピーします。親の中のフォルダは含みません。後から差分を選んで双方向に反映できます。"));
        body.Children.Add(search);
        body.Children.Add(view);
        var dialog = new ContentDialog
        {
            Title = "派生フォルダを追加", XamlRoot = XamlRoot, Content = body, CloseButtonText = "キャンセル"
        };
        AssetSet? choice = null;
        void Filter()
        {
            list.Children.Clear();
            // Stable ordering preserves the browse order within each group.
            var matches = index.Filter(search.Text).Where(s => s.Id != set.Id)
                .OrderByDescending(s => s.AvatarIds.Length == 0).ToArray();
            if (matches.Length == 0) list.Children.Add(Paragraph(!state.Sets.Any(s => s.Id != set.Id)
                ? "ほかのセットに商品を追加すると、ここで選べます。" : "検索条件に合うセットがありません。"));
            AppendBatch(list, matches, parent =>
            {
                var reason = linked.Contains(parent.Id) ? "追加済み" : parent.ReadOnly ? "閲覧のみ" :
                    parent.RootIds.Length == 0 ? "直下に商品なし" : "";
                var pick = LiveButton("", () => { choice = parent; dialog.Hide(); });
                var target = parent.AvatarIds.Length == 0 ? "汎用" :
                    string.Join("・", parent.AvatarIds.Select(state.AvatarLabel));
                var meta = $"{target} ・ {parent.Ids.Length} 点" +
                    (parent.Folders.Length > 0 ? $" ／ 直下 {parent.RootIds.Length} 点" : "");
                var text = new StackPanel { Spacing = 2, VerticalAlignment = VerticalAlignment.Center };
                text.Children.Add(Label(parent.Name));
                text.Children.Add(Label(meta, 12));
                var cover = LibraryPages.Cover(parent, index.Products(parent), 36);
                pick.Content = LibraryPages.Line(LibraryPages.Line(cover, text, false), Label(reason == "" ? "＋" : reason, 13));
                pick.HorizontalAlignment = HorizontalAlignment.Stretch;
                pick.HorizontalContentAlignment = HorizontalAlignment.Stretch;
                pick.IsEnabled = reason == "";
                ToolTipService.SetToolTip(pick, parent.Name + "　" + meta);
                AutomationProperties.SetName(pick, parent.Name + (reason == "" ? " から派生フォルダを追加" : "　" + reason));
                return pick;
            });
            view.ChangeView(null, 0, null, true);
        }
        search.WatchSetFilter(_ => Filter());
        Filter();
        FileProgress.Visibility = Visibility.Collapsed;
        await dialog.ShowAsync();
        if (choice == null) return;
        FileProgress.Visibility = Visibility.Visible;
        await Host.Send(new JsonObject { ["op"] = "setFork", ["setId"] = set.Id, ["parentId"] = choice.Id });
        await ReloadLive();
        LiveMessage($"「{choice.Name}」から派生フォルダを追加しました。");
    }, compact: true);

    private void DetachSet(AssetSet set, AssetSetFolder folder) => LiveWork("切り離す", async () =>
    {
        FileProgress.Visibility = Visibility.Collapsed;
        if (!await ConfirmLive("派生元から切り離しますか？",
            $"「{folder.Name}」の商品とファイル指定は残ります。今後は親セットと差分を比較・同期できなくなります。", "切り離す")) return;
        FileProgress.Visibility = Visibility.Visible;
        await Host.Send(new JsonObject { ["op"] = "setDetach", ["setId"] = set.Id, ["folderId"] = folder.Id });
        await ReloadLive();
        LiveMessage($"「{folder.Name}」を派生元から切り離しました。");
    }, compact: true);

    private void CompareSet(AssetSet set, AssetSetFolder folder) => LiveWork("差分・同期", async () =>
    {
        var plan = new SetSyncPlan(await Host.Send(new JsonObject
            { ["op"] = "setDiff", ["setId"] = set.Id, ["folderId"] = folder.Id }));
        FileProgress.Visibility = Visibility.Collapsed;
        var state = workspace.State;
        var titles = state.Items.Concat(state.Worlds).ToDictionary(a => a.Id, a => a.Title);
        string ProductTitle(SetSyncPlan.Row row) =>
            titles.TryGetValue(row.Id, out var name) && InspectionDisplay.Label(name).Trim() is { Length: > 0 } title
                ? title : $"商品 ID {row.Id}";
        var location = $"{InspectionDisplay.Label(set.Name)} ／ {InspectionDisplay.Label(folder.Name)}";
        var parent = InspectionDisplay.Label(plan.Parent);
        var body = new StackPanel { Spacing = 10, MinWidth = Math.Clamp(ActualWidth - 120, 300, 440) };
        body.Children.Add(Paragraph($"親セット　{parent}\nフォルダ　{location}"));
        if (plan.Rows.Length == 0)
        {
            body.Children.Add(Paragraph("差分はありません。"));
            await Present("差分・同期", body);
            return;
        }
        var dialog = Prompt("差分・同期", body, "取り込む", true);
        var list = new StackPanel { Spacing = 6 };
        var scroll = new ScrollViewer { Content = list, MaxHeight = 262 };
        var warning = Label("", 13);
        var checks = new Dictionary<SetSyncPlan.Row, CheckBox>();
        var clear = new Button { Content = "選択解除" };
        clear.Click += (_, _) => { plan.Clear(); Update(true); };
        var select = LiveButton("", () => { plan.SelectSafe(); Update(true); });
        body.Children.Add(LibraryPages.Choices("同期の向き", ["親から取り込む", "親に反映する"], 0,
            index => { plan.Direction(index == 0); Draw(); }));
        body.Children.Add(new CommandStrip { Children = { select, clear } });
        body.Children.Add(scroll);
        body.Children.Add(warning);

        void Update(bool refresh)
        {
            if (refresh)
                foreach (var (row, check) in checks) check.IsChecked = plan.Includes(row);
            warning.Text = plan.Warning();
            warning.Visibility = If(warning.Text != "");
            dialog.IsPrimaryButtonEnabled = clear.IsEnabled = plan.Count > 0;
            dialog.PrimaryButtonText = $"{plan.Count} 件を" + (plan.Pull ? "取り込む" : "親に反映");
        }
        void Draw()
        {
            checks.Clear();
            list.Children.Clear();
            var safe = plan.Rows.Where(row => !row.Risk).ToArray();
            var risks = plan.Rows.Where(row => row.Risk).ToArray();
            select.Content = $"安全な変更をすべて選択  {safe.Length}";
            select.IsEnabled = safe.Length > 0;
            void Group(string heading, SetSyncPlan.Row[] rows)
            {
                if (rows.Length == 0) return;
                list.Children.Add(Label(heading, 15));
                var group = new StackPanel { Spacing = 4 };
                list.Children.Add(group);
                AppendBatch(group, rows, row =>
                {
                    var title = ProductTitle(row);
                    var info = new StackPanel { Spacing = 3 };
                    void Line(string value, int size)
                    {
                        var text = Paragraph(value, size);
                        text.IsTextSelectionEnabled = false;
                        info.Children.Add(text);
                    }
                    Line(title, 14);
                    var description = InspectionDisplay.Label(row.Description);
                    Line(description, 12);
                    var changed = row.Conflict ? "両方で変更あり" :
                        plan.Pull ? "このフォルダだけで変更" : "親セットだけで変更";
                    var note = row.Conflict || row.Risk && !row.Remove ? changed + " ・ 反映先の変更を上書き" : "";
                    if (note != "") Line(note, 12);
                    var check = new CheckBox
                    {
                        Content = info, IsChecked = plan.Includes(row), HorizontalAlignment = HorizontalAlignment.Stretch,
                        HorizontalContentAlignment = HorizontalAlignment.Stretch, Padding = new(8, 5, 12, 5)
                    };
                    AutomationProperties.SetName(check, $"{title}　{description}　{note}");
                    check.Click += (_, _) => { plan.Toggle(row, check.IsChecked == true); Update(false); };
                    checks.Add(row, check);
                    return check;
                });
            }
            Group(plan.Pull ? "親セットでの変更" : "このフォルダでの変更", safe);
            Group($"削除・上書きは個別に確認　{risks.Length} 件", risks);
            scroll.ChangeView(null, 0, null, true);
            Update(false);
        }
        Draw();
        while (await dialog.ShowAsync() == ContentDialogResult.Primary)
        {
            var destination = plan.Pull ? location : parent;
            var summary = $"「{destination}」に選んだ {plan.Count} 件の変更を反映しますか？";
            var confirmed = plan.SelectedRisks();
            if (confirmed.Length > 0)
            {
                summary += "\n\n" + plan.Warning();
                foreach (var row in confirmed.Take(5))
                    summary += $"\n{(row.Remove ? "削除" : "上書き")}　{ProductTitle(row)}";
                if (confirmed.Length > 5) summary += $"\nほか {confirmed.Length - 5} 件";
                summary += "\n\n商品や保存済みファイル自体は削除されません。";
            }
            summary += "\n選んでいない商品はそのままです。";
            var review = new ScrollViewer { Content = Paragraph(summary), MaxHeight = 340 };
            if (!await ConfirmLive("変更を反映しますか？", review, "反映する")) continue;
            FileProgress.Visibility = Visibility.Visible;
            await Host.Send(plan.Request(set.Id, folder.Id));
            await ReloadLive();
            LiveMessage($"「{destination}」に {plan.Count} 件の変更を反映しました。");
            return;
        }
    }, compact: true);
}
