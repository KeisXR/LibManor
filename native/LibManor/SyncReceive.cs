using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

internal sealed record SyncReceive(string Key, string Name, string Destination, string Details)
{
    private const string Changed = "サーバーの一覧が変わりました。読み直してプロジェクトを選び直してください。";

    private static string Token(string value) => value.Length == 32 && value.All(char.IsAsciiHexDigit)
        ? value : throw new InvalidOperationException(Changed);

    private static string LocalTime(string text) =>
        DateTimeOffset.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.None, out var date)
            ? date.ToLocalTime().ToString("yyyy/MM/dd HH:mm:ss zzz", CultureInfo.InvariantCulture) : "—";

    private static string Size(JsonElement item)
    {
        if (!item.TryGetProperty("sizeKb", out var field) || field.ValueKind != JsonValueKind.Number ||
            !field.TryGetUInt64(out var kb) || kb == 0) return "—";
        return kb < 1024 ? $"{kb:F1} KB" : $"{kb / 1024d:F1} MB";
    }

    internal static SyncReceive[] Rows(JsonElement listing)
    {
        if (listing.ValueKind != JsonValueKind.Object || !listing.TryGetProperty("projects", out var projects) ||
            projects.ValueKind != JsonValueKind.Array) throw new InvalidOperationException(Changed);
        var keys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var result = new List<SyncReceive>();
        foreach (var item in projects.EnumerateArray())
        {
            string key = Token(item.Text("key")), name = item.Text("name"), creator = item.Text("createdBy");
            if (!keys.Add(key) || string.IsNullOrWhiteSpace(name) || name.Any(char.IsControl))
                throw new InvalidOperationException(Changed);
            if (string.IsNullOrWhiteSpace(creator) || creator.Any(char.IsControl)) creator = "—";
            var details = $"作成　{creator}・{LocalTime(item.Text("createdAt"))}\n" +
                $"更新　{LocalTime(item.Text("updatedAt"))}　約 {Size(item)}";
            result.Add(new(key, name, item.Text("dest"), details));
        }
        return result.ToArray();
    }

    internal static JsonObject List(JsonElement check) => new()
    {
        ["op"] = "syncWork", ["action"] = "receiveList", ["confirmed"] = true,
        ["revision"] = Token(check.Text("revision"))
    };

    // Only a local drive folder can be passed to the folder launcher. The
    // host independently checks filesystem identity, links and emptiness.
    internal static string LocalFolder(string path,
        string error = "クローン先にはこの PC の新規フォルダか空のフォルダを絶対パスで指定してください。")
    {
        static bool Unsafe(string part)
        {
            if (part.Length == 0 || part.EndsWith('.') || part.EndsWith(' ') ||
                part.Any(char.IsControl) || part.IndexOfAny(['<', '>', ':', '"', '|', '?', '*']) >= 0) return true;
            var stem = part.Split('.')[0].TrimEnd().ToUpperInvariant();
            return stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$" ||
                (stem.Length == 4 && (stem[..3] is "COM" or "LPT") && "0123456789¹²³".Contains(stem[3]));
        }
        if (path.Length < 4 || !char.IsAsciiLetter(path[0]) || path[1] != ':' || path[2] is not ('\\' or '/') ||
            path[3..].TrimEnd('\\', '/').Split('\\', '/').Any(Unsafe))
            throw new InvalidOperationException(error);
        return path;
    }

    internal JsonObject Plan(string revision, string destination) => new()
    {
        ["op"] = "syncWork", ["action"] = "receivePlan", ["revision"] = Token(revision),
        ["key"] = Token(Key), ["dest"] = LocalFolder(destination)
    };

    private bool Matches(JsonElement row, string destination) =>
        row.Text("key") == Key && row.Text("name") == Name && row.Text("dest") == destination;

    internal JsonObject Apply(JsonElement plan, string destination)
    {
        if (!Matches(plan, destination)) throw new InvalidOperationException(Changed);
        var request = Plan(plan.Text("revision"), destination);
        request["action"] = "receiveApply";
        request["confirmed"] = true;
        return request;
    }

    internal string VerifiedPath(JsonElement result, string destination)
    {
        if (!Matches(result, destination) ||
            !result.TryGetProperty("done", out var done) || done.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
            !result.TryGetProperty("enabled", out var enabled) || enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
            (enabled.GetBoolean() && !done.GetBoolean()))
            throw new InvalidOperationException("取得結果を確認できません。再実行する前にクローン先と登録状態を確認してください。");
        return LocalFolder(destination);
    }
}
