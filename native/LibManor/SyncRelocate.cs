using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// The host resolves the missing registration by key. Only the review token
// and that key go back after confirmation, never a replacement path.
internal sealed class SyncRelocate
{
    private const string Changed = "同期の登録内容が変わりました。一覧を読み直して新しい場所を選び直してください。";
    private const string InvalidFolder = "新しい場所にはこの PC のプロジェクトフォルダーを指定してください。";
    private readonly string key;
    private readonly string revision;
    internal string Source { get; }
    internal string Dest { get; }
    internal bool Enabled { get; }

    private static bool HasFlag(JsonElement row, string field, bool expected) =>
        row.ValueKind == JsonValueKind.Object && row.TryGetProperty(field, out var value) &&
        value.ValueKind == (expected ? JsonValueKind.True : JsonValueKind.False);

    private static (string Key, bool Enabled) ReviewedRow(JsonElement row)
    {
        string key = row.Text("relocateKey");
        if (key.Length != 64 || !key.All(char.IsAsciiHexDigitLower) || !row.Flag("canRelocate") ||
            !HasFlag(row, "available", false) || !row.TryGetProperty("enabled", out var enabled) ||
            enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new InvalidOperationException(Changed);
        return (key, enabled.GetBoolean());
    }

    internal static JsonObject Request(JsonElement row, string dest) => new()
    {
        ["op"] = "syncWork", ["action"] = "relocatePlan",
        ["key"] = ReviewedRow(row).Key, ["dest"] = SyncReceive.LocalFolder(dest, InvalidFolder)
    };

    internal static SyncRelocate Read(JsonElement row, string dest, JsonElement response) => new(row, dest, response);

    private SyncRelocate(JsonElement row, string dest, JsonElement response)
    {
        (key, Enabled) = ReviewedRow(row);
        revision = response.Text("revision");
        Source = response.Text("source");
        Dest = SyncReceive.LocalFolder(dest, InvalidFolder);
        if (response.Text("key") != key || revision.Length != 32 || !revision.All(char.IsAsciiHexDigitLower) ||
            response.Text("dest") != Dest || !HasFlag(response, "enabled", Enabled) ||
            !ValidSource(Source, Dest))
            throw new InvalidOperationException(Changed);
    }

    // An old registration may refer to an unavailable share. It is shown
    // for confirmation only and must never be used to open a folder.
    private static bool ValidSource(string source, string dest)
    {
        static string Comparable(string path) => path.Replace('/', '\\').TrimEnd('\\');
        string path = Comparable(source);
        if (path.StartsWith(@"\\?\UNC\", StringComparison.OrdinalIgnoreCase)) path = @"\\" + path[8..];
        else if (path.StartsWith(@"\\?\", StringComparison.Ordinal)) path = path[4..];
        if (path.Any(char.IsControl) || path.Equals(Comparable(dest), StringComparison.OrdinalIgnoreCase)) return false;
        bool share = path.StartsWith(@"\\", StringComparison.Ordinal);
        if (!share && (path.Length < 4 || !char.IsAsciiLetter(path[0]) || path[1] != ':' || path[2] != '\\')) return false;
        var parts = path[(share ? 2 : 3)..].Split('\\');
        return (!share || parts.Length >= 2) && parts.All(part => part is not ("" or "." or ".."));
    }

    internal JsonObject Apply() => new()
    {
        ["op"] = "syncWork", ["action"] = "relocateApply", ["key"] = key,
        ["revision"] = revision, ["confirmed"] = true
    };

    internal void ValidateResult(JsonElement result)
    {
        if (!result.Flag("success") || result.Text("key") != key || !HasFlag(result, "enabled", Enabled))
            throw new InvalidOperationException("登録先の変更結果を確認できません。再実行する前に同期の一覧を読み直してください。");
    }
}
