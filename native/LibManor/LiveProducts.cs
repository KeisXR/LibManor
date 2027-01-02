using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task InstalledProjects(Asset asset)
    {
        var list = client.Discovery.Deliveries.VisibleInstalls(await Request("installs", asset.Id));
        if (list.Length == 0)
        {
            await Present("導入済みプロジェクト", Paragraph("一致する記録がありません。プロジェクト詳細で導入状況を調べてください。"));
            return;
        }
        int index = await PickOne("導入済みプロジェクト", list.Select(p =>
            (p.Text("verdict") == "partial" ? "一部　" : "導入済み　") + p.Text("name")).ToArray(), "開く");
        if (index < 0) return;
        await UpdateProjects(await Request("projects"));
        OpenProject(list[index].Text("projectId"));
    }

    private async Task EditProduct(Asset asset)
    {
        int choice = await PickOne(asset.Title,
            ["対応アバター", "購入した対応版", "汎用品の設定", "所持アバター本体に登録", "導入済みプロジェクト"], "次へ");
        if (choice < 0) return;
        if (choice == 3)
        {
            await RegisterOwnedBody(asset.Id, asset.Title);
            return;
        }
        if (choice == 4)
        {
            await InstalledProjects(asset);
            return;
        }
        var item = await Request("product", asset.Id);
        var changes = new JsonObject { ["boothId"] = asset.Id };
        if (choice == 2)
        {
            bool generic = item.Flag("isGeneric");
            var message = asset.Title;
            if (!generic && item.Rows("linkedAvatarIds").Length > 0)
                message += "\n対応アバターの指定があるため、指定を外すまで汎用品の一覧には表示されません。";
            if (!await ConfirmLive(generic ? "汎用品の指定を解除しますか？" : "汎用品に設定しますか？", message, "適用")) return;
            changes["isGeneric"] = !generic;
        }
        else
        {
            var linked = item.Rows("linkedAvatarIds").Select(a => a.GetString()).OfType<string>().ToHashSet();
            if (choice == 0)
            {
                var selection = new HashSet<string>(linked);
                var ids = await AvatarSelection("対応アバター", workspace.State.Avatars, selection);
                if (ids == null || selection.SetEquals(linked)) return;
                changes["avatarIds"] = ids;
            }
            else
            {
                var edition = item.GetProperty("purchasedEditions");
                string[] modes = ["auto", "all", "specific", "unknown"];
                int mode = await PickOne("購入した対応版", ["自動判定", "全対応版", "個別に指定", "不明"], "適用",
                    Array.IndexOf(modes, edition.Text("mode")));
                if (mode < 0) return;
                var editionChange = new JsonObject { ["mode"] = modes[mode] };
                if (modes[mode] == "specific")
                {
                    var original = edition.Rows("avatarIds").Select(a => a.GetString()).OfType<string>().ToHashSet();
                    var avatars = workspace.State.Avatars.Where(a => linked.Contains(a.Id) || original.Contains(a.Id)).ToArray();
                    if (avatars.Length == 0) throw new InvalidOperationException("先に対応アバターを登録してください。");
                    var selection = new HashSet<string>(original);
                    var ids = await AvatarSelection("購入した対応版", avatars, selection, linked);
                    if (ids == null || modes[mode] == edition.Text("mode") && selection.SetEquals(original)) return;
                    editionChange["avatarIds"] = ids;
                }
                else if (modes[mode] == edition.Text("mode")) return;
                changes["purchasedEditions"] = editionChange;
            }
        }
        await Host.Send(new JsonObject { ["op"] = "productUpdate", ["update"] = changes });
        await ReloadLive();
        LiveMessage("商品情報を保存しました。");
    }

    private async Task<JsonArray?> AvatarSelection(string title, Avatar[] avatars, HashSet<string> selected, HashSet<string>? linked = null)
    {
        var options = avatars.OrderByDescending(a => selected.Contains(a.Id)).ThenByDescending(a => a.Owned).ToArray();
        var query = new TextBox { PlaceholderText = "アバター名・別名で検索" };
        var owned = new CheckBox { Content = "所持のみ" };
        var checkedOnly = new CheckBox { Content = "選択済みのみ" };
        var list = new ListView { SelectionMode = ListViewSelectionMode.Multiple, Height = 250 };
        var box = new StackPanel { Spacing = 8 };
        var count = Paragraph("");
        box.Children.Add(query);
        box.Children.Add(LiveLine(owned, checkedOnly));
        box.Children.Add(count);
        box.Children.Add(list);
        bool updating = false;
        void Draw()
        {
            updating = true;
            var keyword = Workspace.Fold(query.Text.Trim());
            var visible = options.Where(a => (owned.IsChecked != true || a.Owned)
                && (checkedOnly.IsChecked != true || selected.Contains(a.Id))
                && (Workspace.Fold(a.Name).Contains(keyword) || a.Aliases.Any(alias => Workspace.Fold(alias).Contains(keyword))));
            list.ItemsSource = visible.Select(a => new TextBlock
            {
                Text = a.Name + (linked?.Contains(a.Id) == false ? "（対応範囲外）" : ""), Tag = a.Id
            }).ToArray();
            foreach (TextBlock row in list.Items)
                if (selected.Contains((string)row.Tag)) list.SelectedItems.Add(row);
            count.Text = $"選択中 {selected.Count} 件";
            updating = false;
        }
        list.SelectionChanged += (_, e) =>
        {
            if (updating) return;
            foreach (TextBlock row in e.AddedItems) selected.Add((string)row.Tag);
            foreach (TextBlock row in e.RemovedItems) selected.Remove((string)row.Tag);
            count.Text = $"選択中 {selected.Count} 件";
        };
        query.TextChanged += (_, _) => Draw();
        owned.Click += (_, _) => Draw();
        checkedOnly.Click += (_, _) => Draw();
        Draw();
        if (!await ConfirmLive(title, box, "保存")) return null;
        var result = new JsonArray();
        foreach (var id in selected) result.Add(id);
        return result;
    }

    private FrameworkElement AvatarActions(Avatar avatar)
    {
        var actions = new CommandStrip();
        actions.Children.Add(Operation("対応表でこのアバターを編集", () => EditKnowledge(false, avatar.Id)));
        if (avatar.Owned)
            actions.Children.Add(Operation("本体登録の取消・固定解除", () => ManageOwnedBody(avatar)));
        return actions;
    }

}
