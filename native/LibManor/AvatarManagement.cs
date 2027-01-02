using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private FrameworkElement MergeAvatarSection(Avatar source) => MergeAvatarSection(
        source.Id, "アバターを編集", id => LiveWork("統合する", async () => { await ChangeAvatar(source.Id, id); }));

    private Expander MergeAvatarSection(string sourceId, string header, Action<string> review)
    {
        var fields = new StackPanel { Spacing = 8 };
        fields.Children.Add(Label("既存のアバターへ統合", 16));
        fields.Children.Add(InspectorNote("商品の対応先と別名を統合先へまとめ、この項目を削除します。"));
        fields.Children.Add(Label("統合先", 13));
        var target = new Button
        {
            Content = "選ぶ", HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Left
        };
        AutomationProperties.SetName(target, "統合先を選ぶ");
        string? chosen = null;
        var merge = LiveButton("統合する", () =>
        {
            if (chosen != null) review(chosen);
        });
        merge.IsEnabled = false;
        target.Flyout = AvatarTargetPicker(workspace.State.Avatars.Where(a => a.Id != sourceId).ToArray(),
            (id, name) =>
            {
                chosen = id;
                target.Content = name;
                AutomationProperties.SetName(target, "統合先　" + name);
                merge.IsEnabled = id != null;
            }, allowGeneric: false);
        fields.Children.Add(LibraryPages.Band(target, merge, 380));
        return new Expander
        {
            Header = header, Content = fields, HorizontalAlignment = HorizontalAlignment.Stretch,
            HorizontalContentAlignment = HorizontalAlignment.Stretch
        };
    }

    private async Task<bool> ChangeAvatar(string id, string? into)
    {
        var request = new JsonObject { ["op"] = "avatarReview", ["id"] = id };
        if (into != null) request["intoId"] = into;
        var review = await Host.Send(request);
        var body = new StackPanel { Spacing = 8 };
        var source = $"{review.Text("name")}（{id}）";
        if (into != null)
        {
            var target = $"{review.Text("intoName")}（{into}）";
            body.Children.Add(Paragraph($"「{source}」を「{target}」へ統合します。", 16));
            body.Children.Add(Paragraph("商品の対応先と別名を統合先へまとめ、統合元を削除します。購入した対応版、マイセットの対象とプロジェクトの関連付けも移します。"));
            if (review.Number("skipped") > 0)
                body.Children.Add(Paragraph($"別名は32件までのため、{review.Number("skipped")} 件は引き継げません。"));
            if (review.Flag("hasImage") || review.Flag("hasNotes"))
                body.Children.Add(Paragraph("統合元のヒーロー画像とメモは引き継ぎません。"));
        }
        else
        {
            body.Children.Add(Paragraph($"「{source}」を対応表から削除します。", 16));
            body.Children.Add(Paragraph("このアバターへの関連付けは固定したものも外し、商品の対応を計算し直します。商品・保存済みファイル・Unity プロジェクト自体は残ります。"));
            if (review.Number("exclusive") > 0)
                body.Children.Add(Paragraph($"このアバターだけを対象にしていたマイセット {review.Number("exclusive")} 件は汎用になります。"));
        }
        body.Children.Add(InspectorNote($"関連商品 {review.Number("products")} 件（うち固定 {review.Number("pinned")} 件）　購入した対応版 {review.Number("editions")} 件\nマイセット {review.Number("sets")} 件　プロジェクト {review.Number("projects")} 件"));
        body.Children.Add(Paragraph("元に戻せません。続けますか？"));
        if (!await ConfirmLive(into == null ? "アバターを削除しますか？" : "アバターを統合しますか？",
            new ScrollViewer { Content = body, MaxHeight = 340 }, into == null ? "削除" : "統合する")) return false;
        request["op"] = into == null ? "avatarDelete" : "avatarMerge";
        request["confirmed"] = true;
        request["review"] = JsonNode.Parse(review.GetRawText());
        await Host.Send(request);
        ReplaceAvatarReferences(id, into);
        await ReloadLive();
        SavePreferences();
        LiveMessage(into == null ? "アバターを削除し、紐づけを再計算しました。" :
            "アバターを統合し、対応づけをやり直しました。");
        return true;
    }

    // The desktop remembers pins, filters and navigation history outside SQLite.
    // Don't let Back or a later avatar with the same ID revive the deleted filter.
    private void ReplaceAvatarReferences(string id, string? into)
    {
        var replacement = into ?? "";
        prefs.Avatars = prefs.Avatars.Select(a => a == id ? replacement : a)
            .Where(a => a != "").Distinct(StringComparer.Ordinal).ToList();
        libraryView.Details.Remove(id);
        if (libraryView.SetTarget == id) libraryView.SetTarget = replacement;
        workspace.ReplaceAvatarFilter(id, replacement);
        Entry Remap(Entry entry) => entry.Avatar == id ? entry with { Avatar = replacement } : entry;
        foreach (var stack in new[] { history, future })
        {
            var keep = stack.Where(e => e.Route.Kind != Screen.Avatar || e.Route.Key != id).Reverse().ToArray();
            stack.Clear();
            foreach (var entry in keep) stack.Push(Remap(entry));
        }
        foreach (var key in browseStates.Keys.ToArray()) browseStates[key] = Remap(browseStates[key]);
        if (route.Kind == Screen.Avatar && route.Key == id)
            SetSource(into == null ? new(Screen.Avatars) : new(Screen.Avatar, into));
    }

    private async Task RestoreSeed()
    {
        if (!await ConfirmLive("初期データを追加しますか？",
            "同梱のアバターと共通素体の不足分を追加し、対応表を再適用します。削除した初期データも追加の対象です。手動で固定した商品の対応は維持します。", "追加する")) return;
        var result = await Host.Send(new JsonObject { ["op"] = "restoreSeed", ["confirmed"] = true });
        await ReloadLive();
        LiveMessage($"初期データの不足分を {result.GetInt32():N0} 件追加しました。");
    }
}
