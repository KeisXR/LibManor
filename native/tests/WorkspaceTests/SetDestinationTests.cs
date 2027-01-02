using System;
using System.Linq;
using LibManor;

internal static class SetDestinationTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        var outfit = new AssetSet
        {
            Id = "outfit", Name = "春コーデ", AvatarIds = ["a", "b", "c"], Pinned = true,
            Ids = ["cape", "bag"], RootIds = ["cape"], FilesByProduct = { ["cape"] = ["Blue.zip"] },
            Folders = [new("small", "小物", ["bag"]), new("all", "全部", ["cape", "bag"])]
        };
        var state = new LibraryState
        {
            Avatars = [new() { Id = "a", Name = "ミント" }, new() { Id = "c", Name = "Lime" }],
            Sets =
            [
                new() { Id = "old", Name = "小物", Created = 1 },
                new() { Id = "readonly", ReadOnly = true, Folders = [new("hidden", "非表示", [])] },
                new() { Id = "new", Name = "夏服", Created = 2 },
                outfit
            ]
        };
        var cape = new Asset { Id = "cape" };
        var single = new SetDestinations(state, [cape]);
        var rows = single.Filter("　");
        Check(single.Count == 5 && rows.Select(row => row.FolderId ?? row.Set.Id)
            .SequenceEqual(["outfit", "small", "all", "new", "old"]),
            "閲覧専用を除きピン留め・作成順で直下の次にフォルダを並べる");
        Check(rows[0].Added && !rows[1].Added && rows[2].Added, "直下と各フォルダで追加済みを別々に判定");
        Check(single.Filter("小物") is [{ Title: "小物", Subtitle: "春コーデ ／ ミント、b、Lime" },
            { Title: "小物", Subtitle: "汎用" }], "同名のフォルダとセットを親名・全対象で識別");
        Check(single.Filter("　ＬＩＭＥ  春こーで ") is [_, _, _] &&
            single.Filter("みんと　小物") is [{ FolderId: "small" }] &&
            single.Filter("汎用") is [_, _] && single.Filter("小物 全部") is [],
            "対象・セット・フォルダを同じ行で検索し、別の行をまたがない");

        var batch = new SetDestinations(state, [new Asset { Id = "bag" }, cape, cape]);
        Check(batch.EditingTarget("outfit", "small") is { FolderId: "small", MissingIds: ["cape"] } &&
            batch.EditingTarget("outfit", null) is { FolderId: null, MissingIds: ["bag"] } &&
            batch.EditingTarget("old", null)?.Set.Id == "old",
            "編集中のフォルダとセット直下は追加対象を分け、名前やピン留め順で他の場所に切り替えない");
        Check(batch.EditingTarget(null, null) == null && batch.EditingTarget("outfit", "missing") == null &&
            batch.EditingTarget("missing", "small") == null && batch.EditingTarget("readonly", "hidden") == null &&
            batch.EditingTarget("outfit", "all") == null,
            "未指定・削除・閲覧専用・全件追加済みの編集先では候補一覧に戻す");
        Check(batch.Filter("春") is [{ MissingIds: ["bag"] }, { MissingIds: ["cape"] }, { Added: true }] &&
            batch.Filter("夏") is [{ MissingIds: ["bag", "cape"] }] &&
            outfit.FilesFor(null, "cape") is ["Blue.zip"], "選択順で未追加の商品だけを重複なく残し、指定ファイルを維持");
        Check(new SetDestinations(new LibraryState(), [cape]).Filter("") is [], "追加先がなければ候補は空");
        var copies = new SetDestinations(state, [cape], excludeSetId: outfit.Id);
        Check(copies.Count == 2 && copies.Filter("ミント").Length == 0 &&
            copies.Filter("小物") is [{ FolderId: null, Title: "小物" }], "コピー元の直下・全フォルダを除き同名の別セットは残す");
        Console.WriteLine("Set destination order, filtering and membership OK");
    }
}
