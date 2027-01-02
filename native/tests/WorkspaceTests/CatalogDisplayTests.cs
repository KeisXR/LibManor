using System;
using System.Text.Json;
using LibManor;

internal static class CatalogDisplayTests
{
    public static void Run()
    {
        static void Check(bool result, string name)
        {
            if (!result) throw new InvalidOperationException(name);
        }

        static JsonElement Read(string json)
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.Clone();
        }
        var info = Read("""
            {"sourceUrl":"https://github.com/eringiriri/mochifitter_list",
             "termsUrl":"https://github.com/eringiriri/mochifitter_list/blob/main/terms.html",
             "fetchedOn":"2026-12-20","upstreamUpdated":"2026-12-17"}
            """);
        Check(CatalogDisplay.Dates(info) == "取得日：2026-12-20・元データの更新日：2026-12-17" &&
            CatalogDisplay.Dates(default) == "取得日：未記録", "対応表の取得日と元データの更新日を区別");
        Check(CatalogDisplay.Reference(info, false)?.AbsoluteUri == info.Text("sourceUrl") &&
            CatalogDisplay.Reference(info, true)?.AbsoluteUri == info.Text("termsUrl"), "出典と利用規約");
        var invalid = Read("""{"sourceUrl":"https://github.com/eringiriri/mochifitter_list/blob/main/terms.html","termsUrl":"file:///terms.html"}""");
        Check(CatalogDisplay.Reference(invalid, false) == null && CatalogDisplay.Reference(invalid, true) == null,
            "指定した出典と利用規約以外は開かない");
        static bool Visible(string json) => CatalogDisplay.ShowOwnedAction(Read(json));
        Check(Visible("""{"category":"avatar","title":"本体"}""") &&
            Visible("""{"category":null,"title":"オリジナル3Dモデル 例"}""") &&
            !Visible("""{"category":"outfit","title":"衣装"}""") &&
            !Visible("""{"category":"avatar","excluded":true}"""), "所持登録の対象と除外");
        Console.WriteLine("Catalog display and owned action OK");
    }
}
