using System;
using LibManor;

internal static class SetEditUndoTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        static AssetSet Example() => new()
        {
            Id = "outfit", Ids = ["cape", "bag", "hat"], RootIds = ["cape", "hat"],
            FilesByProduct = { ["cape"] = ["Blue.zip"] },
            Folders = [new("small", "小物", ["cape", "bag"]) { FilesByProduct = { ["cape"] = ["Red.zip", "Gold.zip"] } }]
        };

        var client = new LibraryClient();
        var original = Example();
        var state = new LibraryState { ChangedId = original.Id, Sets = [original] };
        SetEditUndo? Capture(string? folder = null) => SetEditUndo.Capture(client, state, folder, "追加しました。");
        Check(Capture() == null, "取り消しリビジョンのない結果は対象外");
        state.UndoRevision = 0;
        state.ChangedId = null;
        Check(Capture() == null, "変更先が必要");
        state.ChangedId = "other";
        Check(Capture() == null, "変更したセットがない場合は対象外");
        state.ChangedId = original.Id;
        original.ReadOnly = true;
        Check(Capture() == null && Capture("small") == null, "閲覧のみのセットには記録しない");
        original.ReadOnly = false;
        Check(Capture("") == null && Capture("other") == null, "不明なフォルダを直下として記録しない");

        var root = Capture() ?? throw new InvalidOperationException("直下の記録");
        state.UndoRevision = 42;
        var folder = Capture("small") ?? throw new InvalidOperationException("フォルダの記録");
        Check(root.Revision == 0 && folder is { SetId: "outfit", Revision: 42, Message: "追加しました。" },
            "変更結果の識別子と案内を保持");
        var reloaded = Example();
        Check(root.Matches(client, reloaded, null) && folder.Matches(client, reloaded, "small"),
            "同じ内容の再読込後も取り消せる");
        Check(!folder.Matches(new LibraryClient(), reloaded, "small") && !root.Matches(client, reloaded, "small") &&
            !folder.Matches(client, reloaded, null), "所有セッションと追加先が一致する場合だけ有効");
        reloaded.Id = "copy";
        Check(!folder.Matches(client, reloaded, "small"), "内容が同じ別のセットを除外");
        reloaded.Id = original.Id;
        reloaded.ReadOnly = true;
        Check(!root.Matches(client, reloaded, null), "閲覧のみへ変化したら解除");

        Array.Reverse(original.RootIds);
        Check(!root.Matches(client, original, null) && folder.Matches(client, original, "small"),
            "直下の商品の並べ替えは直下だけに影響");
        Array.Reverse(original.Folders[0].FilesByProduct["cape"]);
        Check(!folder.Matches(client, original, "small"), "同じ配列内のファイル順変更も検出");
        reloaded = Example();
        reloaded.FilesByProduct["cape"][0] = "blue.zip";
        Check(!root.Matches(client, reloaded, null) && folder.Matches(client, reloaded, "small"),
            "別の場所にある同一商品のファイル指定を混同しない");
        original.Folders = [new("small", "小物", [])];
        var empty = Capture("small") ?? throw new InvalidOperationException("最後の商品の解除");
        Check(empty.Matches(client, original, "small"), "空にした直後も取り消せる");
        original.Folders = [];
        Check(!empty.Matches(client, original, "small"), "空とフォルダ削除は別");
        Console.WriteLine("Set edit undo session, order and file choices OK");
    }
}
