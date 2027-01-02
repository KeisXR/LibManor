using System;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// The Rust purchase view owns quantities, editions, grouping and sums.
// Keep the display of unknown prices distinct from a known zero amount.
internal static class PurchaseDisplay
{
    // Follow only the kind returned by Rust. A null link or a target that
    // disappeared from the loaded catalog belongs in product management.
    internal static (Avatar? Body, Asset? Item, bool World) Destination(LibraryState state, string id, JsonElement link)
    {
        if (link.ValueKind != JsonValueKind.Object || id.Length == 0) return default;
        return link.Text("kind") switch
        {
            "avatar" when link.Text("avatarId") is { Length: > 0 } key =>
                (state.Avatars.FirstOrDefault(a => a.Id == key), null, false),
            "world" => (null, state.Worlds.FirstOrDefault(a => a.Id == id), true),
            "asset" => (null, state.Items.FirstOrDefault(a => a.Id == id), false),
            _ => default
        };
    }

    private static long? Amount(JsonElement row, string key) =>
        row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetInt64(out long yen) ? yen : null;

    private static string Yen(long? amount) => amount is long n
        ? "¥" + n.ToString("N0", CultureInfo.InvariantCulture) : "金額不明";

    public static string Payment(JsonElement order, bool show)
    {
        if (!show) return "";
        var items = order.Rows("items");
        var total = Amount(order, "totalYen");
        if (total.HasValue && items.Length == 1 && Amount(items[0], "amountYen") == total) return "";
        return "　お支払 " + Yen(total);
    }

    public static string ItemPrice(JsonElement item, bool show)
    {
        if (!show) return "";
        var boost = Amount(item, "boostYen");
        return "　商品代金 " + Yen(Amount(item, "priceYen")) + (boost > 0 ? "　BOOST " + Yen(boost) : "");
    }

    public static string Edition(JsonElement item)
    {
        var group = item.Rows("groups").FirstOrDefault();
        string variation = item.Text("variation");
        string label = group.Text("kind") switch
        {
            "avatar" when group.Flag("body") => "アバター本体　" + group.Text("label"),
            "avatar" or "multiple" => "購入した対応版　" + group.Text("label"),
            _ => group.Text("label")
        };
        return variation == "" ? label : label == "" ? variation : $"{label}（{variation}）";
    }

    public static string Total(JsonElement row, bool show, bool gift = false, bool group = false)
    {
        if (!show) return "";
        long count = row.Number(gift ? "giftItems" : "items");
        if (count == 0) return "";
        long unknown = row.Number(gift ? "giftUnknownAmountItems" : "unknownAmountItems");
        string value = unknown < count ? "　" + Yen(Amount(row, gift ? "giftYen" : group ? "amountYen" : "totalYen")) : "";
        return value + (unknown > 0 ? $"　金額不明 {unknown:N0} 点" : "");
    }

    public static string Received(JsonElement row, bool show, bool group = false)
    {
        long count = row.Number("receivedItems");
        if (count == 0) return "";
        string label = $"もらったギフト {count:N0} 点";
        var price = ReceivedPrice(row, show, group);
        return price == "" ? label : label + "　" + price;
    }

    public static string ReceivedPrice(JsonElement row, bool show, bool group)
    {
        if (!show) return "";
        long count = row.Number("receivedItems");
        if (count == 0) return "";
        string label = "";
        long unknown = row.Number("receivedUnknownItems");
        long uncheckedCount = row.Number("receivedUncheckedItems");
        // 2.x group totals include unchecked entries in unknown. The overall
        // summary already separates these two fields.
        if (group) unknown = Math.Max(0, unknown - uncheckedCount);
        if (unknown + uncheckedCount < count) label += "　参考価格 " + Yen(Amount(row, "receivedYen"));
        if (unknown > 0) label += $"　価格不明 {unknown:N0} 点";
        if (uncheckedCount > 0) label += $"　価格未取得 {uncheckedCount:N0} 点";
        return label.TrimStart();
    }

    public static string? BoothUrl(string id, bool order = false)
    {
        if (id.Length is < 4 or > 12 || !id.All(char.IsAsciiDigit)) return null;
        return order ? $"https://accounts.booth.pm/orders/{id}" : $"https://booth.pm/ja/items/{id}";
    }

    public static string GiftReport(JsonElement report)
    {
        var text = $"もらったギフト {report.Number("checked"):N0} 件の価格を確認しました。";
        if (report.Number("unknown") > 0) text += $" 価格不明 {report.Number("unknown"):N0} 件。";
        if (report.Number("failed") > 0) text += $" 取得失敗 {report.Number("failed"):N0} 件。";
        return text + report.Text("notice");
    }

    public static bool CanQueryGiftPrices(JsonElement summary, bool show) =>
        show && summary.Flag("receivedIncluded") && summary.Number("receivedItems") > 0 &&
        !summary.Flag("receivedRunning");

    public static string AutomaticGift(JsonElement order)
    {
        // gift is the effective value and can include a manual override.
        if (!order.Flag("detailRead")) return "自動判定（詳細未取得）";
        return order.Flag("giftDetected") ? "自動判定（贈ったギフト）" : "自動判定（自分用）";
    }

    public static string OrderDate(JsonElement row)
    {
        // Preserve BOOTH's displayed time. Only the recording date is available for some checkouts.
        string date = row.Text("orderedAt");
        if (date == "") return "記録日時 " + row.Text("recordedAt");
        return date.Length >= 19 && date[10] == 'T' ? date[..19].Replace('T', ' ') : date;
    }
}
