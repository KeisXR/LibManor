using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task<bool> RegisterOwnedBody(string id, string title, bool pending = false)
    {
        if (!await ConfirmLive("アバター本体として登録しますか？",
            $"{title}　{id}\n\nアセット・ワールドの一覧から所持アバターに移して固定します。\n登録を取り消して元の分類に戻せるのは、次の変更または再起動までです。", "登録")) return false;
        Task<JsonElement> Register(string? name = null) => Host.Send(new JsonObject
        {
            ["op"] = "owned", ["id"] = id, ["pending"] = pending, ["name"] = name
        });
        var result = await Register();
        if (result.Text("kind") == "needsName")
        {
            var name = new TextBox { Header = "アバター名", Text = result.Text("suggestedName"), MaxLength = 80 };
            var form = new StackPanel { Spacing = 8 };
            form.Children.Add(Paragraph(title));
            form.Children.Add(name);
            foreach (var candidate in result.Rows("candidates").Take(8))
                if (candidate.GetString() is { Length: > 0 } value)
                    form.Children.Add(LiveButton(value, () => name.Text = value));
            if (!await ConfirmLive("本体の名前を確認", new ScrollViewer { MaxHeight = 360, Content = form }, "登録"))
                return false;
            result = await Register(name.Text.Trim());
        }
        if (result.Text("kind") != "registered") throw new InvalidOperationException("アバター名を確認してください。");
        await ReloadLive();
        if (workspace.State.Avatars.FirstOrDefault(a => a.Id == result.Text("avatarId")) is { } avatar) OpenAvatar(avatar);
        LiveMessage($"「{result.Text("displayName")}」の本体に登録しました。アバター詳細の「本体登録の取消・固定解除」から戻せます。");
        return true;
    }

    private async Task ManageOwnedBody(Avatar avatar)
    {
        var entries = (await Request("ownedManual", avatar.Id)).EnumerateArray().ToArray();
        if (entries.Length == 0)
        {
            LiveMessage("手動で本体に登録した商品がありません。自動判定された本体は解除できません。");
            return;
        }
        int index = entries.Length == 1 ? 0 : await PickOne("手動で本体に登録した商品",
            entries.Select(p => $"{p.Text("title")}　{p.Text("id")}").ToArray(), "次へ");
        if (index < 0) return;
        var entry = entries[index];
        var id = entry.Text("id");
        bool undo = entry.Flag("canUndo");
        string note = undo
            ? "直前の登録を取り消すと、登録前の分類・対応アバター・固定状態に戻します。"
            : "登録後にライブラリが更新されたか、アプリが再起動されたため、登録前の分類は復元できません。";
        var dialog = Prompt("本体登録を変更しますか？",
            $"{avatar.Name}\n{entry.Text("title")}　{id}\n\n{note}\n\n固定を解除すると、この商品を本体から外して自動分類に戻します。保存済みファイルは残ります。",
            undo ? "登録を取り消す" : "固定を解除", true);
        if (undo) dialog.SecondaryButtonText = "固定を解除";
        var answer = await dialog.ShowAsync();
        if (answer == ContentDialogResult.None) return;
        undo &= answer == ContentDialogResult.Primary;
        await Host.Send(new JsonObject
        {
            ["op"] = undo ? "ownedUndo" : "ownedRelease", ["id"] = id,
            ["avatarId"] = avatar.Id, ["revision"] = entry.Text("revision")
        });
        await ReloadLive();
        if (workspace.State.Items.Concat(workspace.State.Worlds).Any(a => a.Id == id)) OpenProduct(id);
        else Navigate(new(Screen.Avatars));
        LiveMessage(undo ? "本体登録を取り消し、登録前の分類に戻しました。" : "本体登録の固定を解除しました。");
    }
}
