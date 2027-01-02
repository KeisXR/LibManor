using System;
using System.Linq;
using LibManor;

internal static class ProductLinkTests
{
    internal static void Run()
    {
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }
        var a = new Asset { Id = "1", Title = "Coat A", Genre = "衣装", Saved = true, Avatars = ["v"] };
        var b = new Asset { Id = "2", Title = "Coat B", Genre = "衣装", Saved = true, Avatars = ["v"] };
        var c = new Asset { Id = "3", Title = "Sky", Files = ["Sky.zip"],
            FileDetails = [new() { Name = "Sky.zip", Variation = "海辺", Status = "保存済み" }] };
        var room = new Asset { Id = "4", Title = "Room" };
        var hall = new Asset { Id = "5", Title = "Hall" };
        var view = new Workspace();
        view.Update(new() { Items = [a, b, c], Worlds = [room, hall] });
        view.ApplyFilters("衣装", "v", "coat", AssetScope.Saved);
        view.Select(b.Id);
        view.Select(a.Id, toggle: true);
        view.OpenWorlds();
        view.Query = "room";
        view.Select(room.Id);
        view.OpenProductLink(c.Id, world: false);
        Check(view.LinkId == "3" && !view.IsWorld && view.Visible.Length == 3 &&
            view.SelectedIds.Length == 0 && view.Scope == AssetScope.All, "リンクからは一覧全体を表示");
        view.Select(c.Id);
        view.Query = "海辺";
        Check(view.MatchFor(c)?.File == "Sky.zip" && view.SelectedIds is ["3"], "リンク先でも版名検索を維持");
        view.Sort = AssetSort.Shop;
        view.OpenProductLink(hall.Id, world: true);
        view.Select(hall.Id);
        Check(view.IsWorld && view.Visible.Length == 2 && view.SelectedIds is ["5"], "ワールドへのリンクも独立");
        view.OpenWorlds();
        Check(view.IsWorld && view.LinkId == "" && view.Query == "room" && view.SelectedIds is ["4"],
            "ワールドの通常表示を復元");
        view.OpenLibrary();
        Check(view.LinkId == "" && view.Query == "coat" && view.Genre == "衣装" && view.Avatar == "v" &&
            view.Scope == AssetScope.Saved && view.Sort == AssetSort.Shop && view.SelectedIds.SequenceEqual(["1","2"]) &&
            view.SelectionAnchor == "1", "並び順だけ共有し、通常の検索、選択、逆方向の起点を復元");

        view.ResetFilters();
        var rows = new ExplorerRows<Asset>(view, null, (item, _) => item);
        view.OpenProductLink(c.Id, world: false);
        Check(!rows.TryRefresh(view, null, _ => [], (item, _) => item),
            "商品が同じでも通常行をリンク先の強調表示に流用しない");
        view.Update(new() { Items = [a, c] });
        view.OpenLibrary();
        Check(view.SelectedIds is ["1"] && view.SelectionAnchor == "1", "移動中に消えた商品を再選択しない");
        Console.WriteLine("Product links OK");
    }
}
