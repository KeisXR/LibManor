using System;
using System.Text.Json;

namespace LibManor;

internal static class CatalogDisplay
{
    internal static string Dates(JsonElement data)
    {
        var date = data.Text("fetchedOn");
        var upstream = data.Text("upstreamUpdated");
        return "取得日：" + (date.Length == 0 ? "未記録" : date)
            + (upstream.Length == 0 ? "" : "・元データの更新日：" + upstream);
    }

    // Only the two published references in catalog.rs may launch externally.
    internal static Uri? Reference(JsonElement data, bool terms)
    {
        const string source = "https://github.com/eringiriri/mochifitter_list";
        var url = terms ? source + "/blob/main/terms.html" : source;
        return data.Text(terms ? "termsUrl" : "sourceUrl") == url ? new Uri(url) : null;
    }

    internal static bool ShowOwnedAction(JsonElement product) => !product.Flag("excluded") &&
        (product.Text("category") == "avatar" ||
         product.Text("title").Contains("オリジナル3dモデル", StringComparison.OrdinalIgnoreCase));
}
