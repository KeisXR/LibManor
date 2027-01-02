using System;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

internal sealed record RegistrationSummary(long Assets, long Avatars, long Sets, long Orders)
{
    internal string Summary =>
        $"登録アセット {Assets:N0} 件　所持アバター {Avatars:N0} 体\nマイセット {Sets:N0} 件　注文 {Orders:N0} 件";

    // A difference between two libraries is not a change since a migration.
    internal static string ComparedCount(long current, long? selected, string unit)
    {
        if (selected is not long count) return "—";
        string value = $"{count:N0} {unit}";
        if (count == current) return value;
        return count > current ? $"{value}\n{count - current:N0} {unit}多い"
            : $"{value}\n{current - count:N0} {unit}少ない";
    }
}

internal sealed record TrialExportReceipt(string Filename, RegistrationSummary Counts)
{
    internal string Summary => Counts.Summary;
}

// The selected column comes from an explicitly chosen profile or a ZIP
// already inspected in Settings. Neither can be used as a restore approval.
internal sealed record TrialComparison(RegistrationSummary Current, RegistrationSummary Selected)
{
    private const string Invalid = "比較する登録件数を確認できません。もう一度お試しください。";

    internal static JsonObject Request(TrialCopySource? source) =>
        new() { ["op"] = "trialCompare", ["source"] = source?.Key ?? "current" };

    internal static RegistrationSummary CurrentOnly(JsonElement data) => ReadReply(data, null).Current;

    private static (RegistrationSummary Current, RegistrationSummary? Selected) ReadReply(JsonElement data, TrialCopySource? source)
    {
        if (data.ValueKind != JsonValueKind.Object ||
            data.EnumerateObject().Count() != 3 ||
            !data.TryGetProperty("source", out var profile) || profile.ValueKind != JsonValueKind.String ||
            profile.GetString() != (source?.Key ?? "current") ||
            !data.TryGetProperty("current", out var current) || !data.TryGetProperty("selected", out var selected))
            throw new InvalidOperationException(Invalid);

        static RegistrationSummary Read(JsonElement row)
        {
            if (row.ValueKind != JsonValueKind.Object || row.EnumerateObject().Count() != 4)
                throw new InvalidOperationException(Invalid);
            long Count(string key) => row.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
                value.TryGetInt64(out long count) && count >= 0 ? count : throw new InvalidOperationException(Invalid);
            return new(Count("assets"), Count("avatars"), Count("sets"), Count("orders"));
        }
        if (source != null) return (Read(current), Read(selected));
        if (selected.ValueKind != JsonValueKind.Null) throw new InvalidOperationException(Invalid);
        return (Read(current), null);
    }

    internal static TrialComparison Parse(JsonElement data, TrialCopySource? source, TrialTransferReview? zip = null)
    {
        if ((source == null) != (zip != null)) throw new InvalidOperationException(Invalid);
        var (current, selected) = ReadReply(data, source);
        return new(current, zip?.Counts ?? selected!);
    }
}

internal sealed record TrialTransferReview
{
    private const string Invalid = "引き継ぎ用 ZIP の検査結果を確認できません。もう一度検査してください。";
    private readonly string reviewId;
    internal RegistrationSummary Counts { get; }
    internal long Assets => Counts.Assets;
    internal long Avatars => Counts.Avatars;
    internal long Sets => Counts.Sets;
    internal long Orders => Counts.Orders;

    private TrialTransferReview(RegistrationSummary counts, string id) =>
        (Counts, reviewId) = (counts, id);

    internal string Summary => Counts.Summary;

    private static bool Local(string path) => !string.IsNullOrWhiteSpace(path) && Path.IsPathFullyQualified(path) &&
        !path.Replace('/', '\\').StartsWith(@"\\", StringComparison.Ordinal) && !path.Any(char.IsControl);

    internal static JsonObject InspectRequest(string path)
    {
        if (!Local(path) || !string.Equals(Path.GetExtension(path), ".zip", StringComparison.OrdinalIgnoreCase))
            throw new InvalidOperationException("この PC に保存した引き継ぎ用 ZIP を選んでください。");
        return new() { ["op"] = "trialTransferInspect", ["path"] = path, ["transferId"] = Guid.NewGuid().ToString("N") };
    }

    internal static TrialTransferReview Parse(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || data.EnumerateObject().Count() != 5 ||
            !data.TryGetProperty("reviewId", out var id) || id.ValueKind != JsonValueKind.String ||
            id.GetString() is not { Length: 32 } token || !token.All(char.IsAsciiHexDigitLower))
            throw new InvalidOperationException(Invalid);

        return new(ReadCounts(data), token);
    }

    private static RegistrationSummary ReadCounts(JsonElement data) =>
        new(Count(data, "assets"), Count(data, "avatars"), Count(data, "sets"), Count(data, "orders"));

    private static long Count(JsonElement data, string key) =>
        data.TryGetProperty(key, out var field) && field.ValueKind == JsonValueKind.Number &&
        field.TryGetInt64(out var value) && value >= 0 ? value : throw new InvalidOperationException(Invalid);

    internal static JsonObject ExportRequest(string folder)
    {
        if (!Local(folder)) throw new InvalidOperationException("この PC にある本人専用のフォルダーを選んでください。");
        return new()
        {
            ["op"] = "trialTransferExport", ["folder"] = folder,
            ["confirmed"] = true, ["transferId"] = Guid.NewGuid().ToString("N")
        };
    }

    // An export receipt never supplies a restore approval or a destination path.
    internal static TrialExportReceipt ParseExport(JsonElement data)
    {
        const string prefix = "LibManor-Transfer-";
        if (data.ValueKind != JsonValueKind.Object || data.EnumerateObject().Count() != 5 ||
            !data.TryGetProperty("filename", out var field) || field.ValueKind != JsonValueKind.String ||
            field.GetString() is not { } name || !name.StartsWith(prefix, StringComparison.Ordinal) ||
            name.Length != prefix.Length + 28 || !name.EndsWith(".zip", StringComparison.Ordinal) ||
            !DateTime.TryParseExact(name.AsSpan(prefix.Length, 15), "yyyyMMdd-HHmmss", CultureInfo.InvariantCulture,
                DateTimeStyles.None, out _) || name[^13] != '-' || !name[^12..^4].All(char.IsAsciiHexDigitLower))
            throw new InvalidOperationException(Invalid);
        return new(name, ReadCounts(data));
    }

    // The host retains the inspected file and checks it again before restoring.
    internal JsonObject RestoreRequest() => new()
    {
        ["op"] = "trialTransferRestore", ["reviewId"] = reviewId,
        ["confirmed"] = true, ["transferId"] = Guid.NewGuid().ToString("N")
    };
}
