using System;
using System.Linq;
using LibManor;

internal static class SetBrowseIndexTests
{
    internal static void Run()
    {
        var outfit = new AssetSet
        {
            Id = "look", Name = "夏コーデ", Created = 30, Updated = 60, ReadOnly = true,
            AvatarIds = ["a", "b", "target-c"], Tools = [new("tool", "Dresser", "target", null)],
            Ids = ["123", "456", "789"], RootIds = ["123"],
            FilesByProduct = { ["123"] = ["Blue.zip"] },
            Folders = [new("room", "撮影用", ["456", "789"])
            {
                ParentId = "parent", FilesByProduct = { ["456"] = ["beach.unitypackage"] }
            }]
        };
        var state = new LibraryState
        {
            Avatars = [new() { Id = "a", Name = "桔梗" }, new() { Id = "target-c", Name = "ミント" }],
            Items = [new() { Id = "123", Title = "水着", Shop = "Ocean", Files = ["unselected.zip"] }],
            Worlds = [new() { Id = "456", Title = "海辺", Shop = "砂浜工房" }],
            Sets = [
                new() { Id = "parent", Name = "撮影セット", Pinned = true, Created = 10, Updated = 60 },
                new() { Id = "z", Name = "い", Created = 20, Updated = 80 },
                outfit,
                new() { Id = "pin", Name = "服", AvatarIds = ["a"], Pinned = true, Created = 20, Updated = 10 },
                new() { Id = "y", Name = "あ", Created = 20, Updated = 80 },
                new() { Id = "x", Name = "あ", Created = 20, Updated = 80 }
            ]
        };
        var index = new SetBrowseIndex(state);
        static void Expect(AssetSet[] actual, params string[] expected)
        {
            var ids = actual.Select(set => set.Id).ToArray();
            if (!ids.SequenceEqual(expected))
                throw new InvalidOperationException($"Expected sets [{string.Join(", ", expected)}], got [{string.Join(", ", ids)}]");
        }

        Expect(index.Filter(" "), "pin", "parent", "look", "x", "y", "z");
        Expect(index.Filter("", 1), "pin", "parent");
        Expect(index.Filter("", 2), "x", "y", "z", "look", "parent", "pin");
        Expect(index.Filter("", 3, "a"), "parent", "x", "y", "z");
        Expect(index.Filter("", 1, "*"), "parent");
        Expect(index.Filter("", 2, "a"), "look", "pin");
        Expect(index.Filter("桔梗", target: "target-c"), "look");
        Expect(index.Filter("汎用 あ"), "x", "y");
        Expect(index.Filter("夏こーで　みんと TARGET-C どれっさー"));
        Expect(index.Filter("夏こーで　みんと TARGET-C ＤＲＥＳＳＥＲ"), "look");
        Expect(index.Filter("水着 OCEAN ＢＬＵＥ.zip 撮影用 海辺 砂浜工房 BEACH.unitypackage"), "look");
        Expect(index.Filter("撮影セット １２３ 456 789"), "look");
        Expect(index.Filter("unselected.zip"));
        Expect(index.Filter("海辺", 1));
        Expect(index.Filter("海辺", 3, "target-c"));
        Expect(state.Sets, "parent", "z", "look", "pin", "y", "x");
        if (!index.Products(outfit).Select(a => a.Id).SequenceEqual(["123", "456"]))
            throw new InvalidOperationException("Set covers should use available products in member order");

        string[] recorded = ["First.zip", "Old.zip", "Missing.zip", "old.zip"];
        var replacement = SetBrowseIndex.ReplaceRecordedFile(recorded, "Old.zip", "New.zip");
        if (replacement is not ["First.zip", "New.zip", "Missing.zip", "old.zip"] ||
            recorded is not ["First.zip", "Old.zip", "Missing.zip", "old.zip"] ||
            SetBrowseIndex.ReplaceRecordedFile(["Only.zip"], "Only.zip", "New.zip") is not ["New.zip"])
            throw new InvalidOperationException("指定の差し替えは見つからない名前や他の版も含めて元の順番を維持します");
        if (SetBrowseIndex.ReplaceRecordedFile(recorded, "Old.zip", "Missing.zip") != null ||
            SetBrowseIndex.ReplaceRecordedFile(recorded, "Old.zip", "Old.zip") != null ||
            SetBrowseIndex.ReplaceRecordedFile(recorded, "Gone.zip", "New.zip") != null ||
            SetBrowseIndex.ReplaceRecordedFile(recorded, "Old.zip", "") != null ||
            SetBrowseIndex.ReplaceRecordedFile(["Old.zip", "Old.zip"], "Old.zip", "New.zip") != null)
            throw new InvalidOperationException("差し替えに使える指定を一意に確認できません");

        var catalog = new LibraryState
        {
            AssetGenres = ["衣装", "髪"], WorldGenres = ["家具"],
            Items = [
                new() { Id = "a", Genre = "髪" }, new() { Id = "b", Genre = "衣装" },
                new() { Id = "c", Genre = "髪" }, new() { Id = "d", Genre = "未分類" },
                new() { Id = "e", Genre = "追加ジャンル" }
            ],
            Worlds = [new() { Id = "w", Genre = "家具" }]
        };
        var products = catalog.Items.Concat(catalog.Worlds).ToLookup(item => item.Id);
        string[] sequence = ["missing", "a", "w", "e", "b", "c", "d"];
        var rows = SetBrowseIndex.GroupEntries(catalog, products, sequence);
        if (!rows.Select(row => row.Id).SequenceEqual(["b", "a", "c", "w", "e", "missing", "d"]) ||
            !rows.Select(row => row.HeadingCount).SequenceEqual([1, 2, 0, 1, 1, 2, 0]) ||
            rows[5].Genre != "未設定" || !sequence.SequenceEqual(["missing", "a", "w", "e", "b", "c", "d"]))
            throw new InvalidOperationException("ジャンル表示が商品や保存済みの順番を変えました");
        if (rows[1] is not { Above: -1, Below: 5 } || rows[2] is not { Above: 1, Below: -1 } ||
            SetBrowseIndex.GroupEntries(catalog, products, ["c"]) is not [{ Above: -1, Below: -1, HeadingCount: 1 }])
            throw new InvalidOperationException("上下移動は同じ追加先の同ジャンル内で前後の保存位置を使います");
    }
}
