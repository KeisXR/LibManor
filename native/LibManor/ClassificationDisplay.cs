using System;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal enum ClassificationTarget { Unclassified, Stale, All }

internal readonly record struct ClassificationWork(long Unclassified, long Stale)
{
    internal static ClassificationWork Read(JsonElement status) =>
        new(status.TryGetProperty("stats", out var stats) ? stats.Number("unextracted") : 0, status.Number("staleCount"));
    internal bool Pending => Unclassified > 0 || Stale > 0;
    internal ClassificationTarget Target => Unclassified > 0 ? ClassificationTarget.Unclassified : ClassificationTarget.Stale;
    internal string Action => Unclassified > 0 ? "まとめて分類" : $"古い分類を再分類　{Stale:N0} 件";
    internal string Hint => (Unclassified > 0, Stale > 0) switch
    {
        (true, true) => $"未分類 {Unclassified:N0} 件・古い分類 {Stale:N0} 件があります",
        (true, false) => $"未分類の商品が {Unclassified:N0} 件あります",
        (false, true) => $"古い分類ルールで分類された商品が {Stale:N0} 件あります",
        _ => ""
    };
}

internal static class ClassificationDisplay
{
    // A move to the current genre still pins an automatic classification.
    // Moving between asset and world categories also changes the classification.
    internal static Asset[] Applicable(Asset[] selected, string? genre, bool changeKind) =>
        genre == null || changeKind ? selected :
            selected.Where(item => !item.Manual || item.Genre != genre).ToArray();

    public static string Summary(JsonElement report)
    {
        var head = report.Flag("cancelled") ? $"分類を中止しました（{report.Number("processed"):N0} 件処理済み）" :
            $"{report.Number("processed"):N0} 件を分類しました";
        return $"{head}。カテゴリとタグで {report.Number("boothSettled"):N0} 件、タイトルと説明で {report.Number("ruleFilled"):N0} 件";
    }

    public static string Run(JsonElement row)
    {
        var kind = row.Text("kind") switch
        {
            "import" => "BOOTH 取り込み", "reclassify" => "再分類", "catalog" => "対応表の再適用",
            "edit" => "手動編集後の再判定", "startup" => "起動時の整理", "booth_detail" => "商品情報の更新",
            "undo" => "元に戻す", var oldKind => oldKind
        };
        var classifier = row.Text("classifier") switch
        {
            "catalog" => "対応表", "rules" => "規則", "apple" => "Apple", "ollama" => "Ollama",
            "cloud" => "クラウド", var oldName => oldName
        };
        var note = row.Text("kind") == "reclassify" ? row.Text("note") switch
        {
            "unclassified" => "未分類", "stale" => "分類規則の更新分", "all" => "すべて", _ => ""
        } : "";
        var started = row.Text("startedAt");
        if (DateTimeOffset.TryParse(started, System.Globalization.CultureInfo.InvariantCulture,
                System.Globalization.DateTimeStyles.AssumeUniversal, out var timestamp))
            started = timestamp.ToLocalTime().ToString("yyyy/MM/dd HH:mm:ss", System.Globalization.CultureInfo.InvariantCulture);
        return string.Join("　", new[] { started, kind, classifier, note }.Where(s => s != ""));
    }

    // Old libraries can contain free text in place of an unresolved avatar name.
    // Reject whole values with path, URL, query, credential or line separators.
    private static bool DiagnosticName(string name)
    {
        if (name.Length is 0 or > 80 || !name.Any(char.IsLetter) ||
            name.Contains("Bearer ", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("Cookie", StringComparison.OrdinalIgnoreCase) ||
            name.Contains("Token", StringComparison.OrdinalIgnoreCase)) return false;
        int asciiRun = 0;
        foreach (char c in name)
        {
            if (!char.IsLetterOrDigit(c) && c is not (' ' or '　' or '・' or '-' or '_' or '(' or ')' or '（' or '）'))
                return false;
            asciiRun = char.IsAsciiLetterOrDigit(c) || c is '-' or '_' ? asciiRun + 1 : 0;
            if (asciiRun >= 24) return false;
        }
        return true;
    }

    // Use the four fields of the React diagnostic, never the localized detail
    // or raw entry. The latter also includes names, notes and undo reasons.
    internal static string? Diagnostic(JsonElement entry, Asset? product)
    {
        var id = entry.Text("boothId");
        if (id.Length is 0 or > 20 || !id.All(char.IsAsciiDigit)) return null;
        static string Category(string value) => value is "avatar" or "outfit" or "hair" or "accessory" or
            "texture" or "gimmick" or "world" or "other" or "uncategorized" ? value : "null";
        string before = Category(entry.Text("beforeCategory")), after = Category(entry.Text("afterCategory"));
        string confidence = entry.TryGetProperty("confidence", out var number) && number.ValueKind == JsonValueKind.Number &&
            number.TryGetDouble(out var score) && double.IsFinite(score)
            ? score.ToString("R", System.Globalization.CultureInfo.InvariantCulture) : "null";
        string names = product is { IsAdult: false } && product.Id == id
            ? string.Join(", ", entry.Rows("unresolvedNames").Where(n => n.ValueKind == JsonValueKind.String)
                .Select(n => n.GetString()!).Where(DiagnosticName).Select(n => n.Trim())) : "";
        return $"boothId: {id}\ncategory: {before} -> {after}\nconfidence: {confidence}\nunresolvedNames: {names}";
    }

    public static string Details(JsonElement entry) =>
        $"{Run(entry)}\n商品 ID　{entry.Text("boothId")}\n\n{Changes(entry)}";

    public static string Changes(JsonElement entry)
    {
        // Replacing one avatar by a different ID with the same name is a real change.
        var ambiguous = entry.Rows("beforeLinks").Concat(entry.Rows("afterLinks"))
            .GroupBy(link => link.Text("name"))
            .Where(group => group.Select(link => link.Text("id")).Distinct().Skip(1).Any())
            .Select(group => group.Key).ToHashSet();
        string Description(string prefix)
        {
            string category = entry.Text(prefix + "Category") switch
            {
                "avatar" => "アバター", "outfit" => "衣装", "hair" => "髪", "accessory" => "アクセサリ",
                "texture" => "テクスチャ", "gimmick" => "ギミック", "world" => "ワールド", "other" => "その他",
                "" or "uncategorized" => "未分類", var other => other
            };
            var links = entry.Rows(prefix + "Links");
            string Avatars(JsonElement link)
            {
                var name = link.Text("name");
                return ambiguous.Contains(name) ? $"{name}（{link.Text("id")}）" : name;
            }
            return category + "　" + (links.Length == 0 ? "対応なし" : string.Join("、", links.Select(Avatars)));
        }
        var detail = $"変更前　{Description("before")}\n変更後　{Description("after")}";
        if (entry.TryGetProperty("confidence", out var confidence) && confidence.ValueKind == JsonValueKind.Number)
            detail += $"\n信頼度　{confidence.GetDouble():F2}";
        var names = entry.Rows("unresolvedNames");
        if (names.Length > 0) detail += "\n未収録の名前　" + string.Join("、", names.Select(v => v.GetString()));
        return detail;
    }
}
