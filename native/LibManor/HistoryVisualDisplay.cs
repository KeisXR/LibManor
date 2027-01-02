using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal static class HistoryVisualDisplay
{
    internal sealed record RestorePair(JsonElement Target, JsonElement Latest);

    internal static RestorePair? RestorePhotos(JsonElement[] photos, string pointId, string avatar, JsonElement? selected)
    {
        if (pointId.Length == 0 || avatar.Length == 0) return null;
        var same = photos.Where(p => p.Text("avatarId") == avatar && p.Text("visualId") != "").ToArray();
        var matches = same.Where(p => p.Text("pointId") == pointId && p.Text("pointStatus") != "missing");
        JsonElement target;
        if (selected is { } source)
        {
            if (source.Text("avatarId") != avatar || source.Text("pointId") != pointId) return null;
            var exact = matches.Where(p => p.Text("visualId") == source.Text("visualId")).Take(2).ToArray();
            if (exact.Length != 1) return null;
            target = exact[0];
        }
        else
        {
            // A manual attachment can coexist with a placeholder for the same generation.
            target = matches.OrderByDescending(Priority).FirstOrDefault();
            if (target.ValueKind != JsonValueKind.Object) return null;
        }
        var latest = same.OrderByDescending(Priority)
            .ThenByDescending(p => DateTimeOffset.TryParse(p.Text("capturedAt"), out var at) ? at : DateTimeOffset.MinValue)
            .First();
        return new(target, latest);

        static int Priority(JsonElement photo) => photo.Flag("uncapturedPoint") ? 0 :
            photo.Text("kind") == "auto_capture" ? 2 : 1;
    }

    internal static string RestoreImage(JsonElement photo, bool face)
    {
        if (photo.Flag("uncapturedPoint")) return "";
        var path = photo.Text(face ? "faceCloseupPath" : "fullBodyPath");
        return path.Length > 0 ? path : photo.Text(face ? "faceCloseupThumbPath" : "fullBodyThumbPath");
    }

    internal static string RestoreNote(RestorePair pair)
    {
        var (target, latest) = pair;
        if (target.Flag("uncapturedPoint") || latest.Flag("uncapturedPoint")) return "";
        if (target.TryGetProperty("framingRevision", out var left) && left.ValueKind == JsonValueKind.Number &&
            latest.TryGetProperty("framingRevision", out var right) && right.ValueKind == JsonValueKind.Number &&
            left.TryGetInt64(out long a) && right.TryGetInt64(out long b) && a != b)
            return "基準構図の調整前後で、位置や大きさに差が出る場合があります。";
        string mode = target.Text("evalMode"), current = latest.Text("evalMode");
        return mode != "" && current != "" && mode != current
            ? "NDMF の評価モードが異なるため、見た目の再現条件に差があります。" : "";
    }

    // A fast points read reports available=false for unverified generations.
    // The restore plan checks the contents after a destination is chosen.
    internal static bool CanOfferNeighbor(JsonElement point, string sourceId) =>
        point.Text("pointId") is { Length: > 0 } id && id != sourceId &&
        point.Text("status") is "unverified" or "verified";

    internal readonly record struct LookGroup(int Start, int Count, bool HiddenFavorite);
    private readonly record struct Look(string Avatar, string Mode, string Combined, string Body, string Face);

    private static Look? Signature(JsonElement item)
    {
        if (item.Text("kind") != "auto_capture" || item.Flag("uncapturedPoint")) return null;
        string avatar = item.Text("avatarId");
        if (avatar.Length == 0) return null;
        string mode = item.Text("evalMode");
        string combined = item.Text("sameLookGroupId").Trim();
        if (combined.Length == 0) combined = item.Text("visualBlobSha256").Trim();
        if (combined.Length > 0) return new(avatar, mode, combined, "", "");
        string body = item.Text("fullBodySha256").Trim();
        string face = item.Text("faceCloseupSha256").Trim();
        return body.Length == 0 && face.Length == 0 ? null : new(avatar, mode, "", body, face);
    }

    // The timeline filters before grouping. A run can cross a page boundary,
    // but never a manual photo, uncaptured point, or different capture mode.
    internal static LookGroup[] GroupLooks(JsonElement[] rows)
    {
        var groups = new List<LookGroup>();
        Look? previous = null;
        for (int i = 0; i < rows.Length; i++)
        {
            var current = Signature(rows[i]);
            if (current != null && current == previous)
            {
                var last = groups[^1];
                groups[^1] = new(last.Start, last.Count + 1,
                    last.HiddenFavorite || rows[i].Flag("starred") || rows[i].Flag("protected"));
            }
            else groups.Add(new(i, 1, false));
            previous = current;
        }
        return groups.ToArray();
    }

    // React builds the three presets from the chronological, non-manual
    // timeline, retaining the opposite selection for Initial and Latest.
    internal static int[] ComparisonOrder(JsonElement[] items) =>
        Enumerable.Range(0, items.Length)
            .Where(i => items[i].Text("kind") != "manual_photo" && items[i].Text("restoreState") != "manual_only")
            .OrderBy(i => DateTimeOffset.TryParse(items[i].Text("capturedAt"), out var date)
                ? date : DateTimeOffset.UnixEpoch).ToArray();

    internal static (int Left, int Right) ComparisonPair(int[] order, int preset, int left, int right)
    {
        if (order.Length < 2) return (left, right);
        int current = Array.IndexOf(order, right);
        return preset switch
        {
            0 when current > 0 => (order[current - 1], right),
            0 => (order[^2], order[^1]),
            1 => (order[0], right >= 0 && right != order[0] ? right : order[^1]),
            2 => (left >= 0 && left != order[^1] ? left : order[^2], order[^1]),
            _ => (left, right)
        };
    }

    // Only read the derived display cache. Never pass an attachment's source path, a
    // texture path from the project or a network address to an image control.
    internal static Uri? CacheImage(string? path, string trial)
    {
        if (string.IsNullOrEmpty(path) || !Path.IsPathFullyQualified(path) ||
            path.StartsWith(@"\\", StringComparison.Ordinal) || path.StartsWith("//", StringComparison.Ordinal))
            return null;
        try
        {
            string root = Path.Combine(trial, "uno-live", "local_history_visual_cache");
            string? directory = Path.GetDirectoryName(path);
            if (directory == null || !string.Equals(Path.GetDirectoryName(directory), root, StringComparison.OrdinalIgnoreCase))
                return null;
            string store = Path.GetFileName(directory);
            string hash = Path.GetFileNameWithoutExtension(path);
            if (store.Length is < 1 or > 128 || !store.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_') ||
                hash.Length != 64 || !hash.All(c => char.IsAsciiHexDigitLower(c)) ||
                Path.GetExtension(path) is not (".webp" or ".png")) return null;

            // The host creates these files and checks them when resolving a comparison.
            // A removed or replaced file while the dialog is open must stay unavailable.
            foreach (string item in new[] { path, directory, root, Path.Combine(trial, "uno-live"), trial })
                if (File.GetAttributes(item).HasFlag(System.IO.FileAttributes.ReparsePoint)) return null;
            return Uri.TryCreate(path, UriKind.Absolute, out var uri) && uri.IsFile && !uri.IsUnc ? uri : null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            return null;
        }
    }

    internal static (string Left, string Right) Images(JsonElement data, bool face)
    {
        string Image(string side)
        {
            if (!data.TryGetProperty(side, out var row) || row.Flag("uncapturedPoint")) return "";
            string path = data.Text(side + (face ? "FacePath" : "FullBodyPath"));
            return path.Length > 0 ? path : row.Text(face ? "faceCloseupPath" : "fullBodyPath");
        }
        return (Image("left"), Image("right"));
    }

    internal static IEnumerable<string> Lines(JsonElement data, string name) =>
        data.Rows(name).Where(x => x.ValueKind == JsonValueKind.String).Select(x => x.GetString()!)
            .Where(x => !string.IsNullOrWhiteSpace(x));

    private static string Value(JsonElement row, string key)
    {
        if (!row.TryGetProperty(key, out var value) || value.ValueKind == JsonValueKind.Null) return "—";
        if (value.ValueKind == JsonValueKind.Object)
            return string.Join(", ", value.EnumerateObject().Select(p => p.Name + " " + p.Value));
        return value.ToString();
    }

    internal static IEnumerable<string> Changes(JsonElement item)
    {
        if (item.Flag("shaderChanged"))
            yield return $"シェーダー　{Value(item, "shaderBefore")} → {Value(item, "shaderAfter")}";
        foreach (string group in new[] { "colorChanges", "floatChanges", "intChanges", "textureChanges" })
        {
            foreach (var change in item.Rows(group))
            {
                string property = change.Text("label") is { Length: > 0 } label ? label : change.Text("property");
                if (group != "textureChanges")
                {
                    yield return $"{property}　{Value(change, "before")} → {Value(change, "after")}";
                    continue;
                }
                foreach (var (suffix, caption) in new[] { ("Guid", "画像"), ("Scale", "倍率"), ("Offset", "位置") })
                {
                    var before = Value(change, "before" + suffix);
                    var after = Value(change, "after" + suffix);
                    if (before != after) yield return $"{property}・{caption}　{before} → {after}";
                }
            }
        }
        if (item.Flag("contentChanged")) yield return "画像の内容が変更されました。";
        foreach (var option in item.Rows("importSettingChanges"))
            yield return $"{option.Text("field")}　{Value(option, "before")} → {Value(option, "after")}";
        if (item.Text("shaderName").Length > 0)
        {
            if (item.Text("beforeName") != item.Text("afterName"))
                yield return $"{Value(item, "beforeName")} → {Value(item, "afterName")}";
            if (item.Text("beforeVersion") != item.Text("afterVersion"))
                yield return $"バージョン　{Value(item, "beforeVersion")} → {Value(item, "afterVersion")}";
            if (item.Flag("ambiguousCause")) yield return "複数の変更が重なっています。";
        }
        foreach (string line in Lines(item, "summaryLines")) yield return line;
    }
}
