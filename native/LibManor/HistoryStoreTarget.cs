using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// Only the recovery host may bind an ID to a directory. These values let the
// picker reject a different store after it refreshes that binding.
internal sealed record HistoryStoreTarget(string StoreId, string ProjectId, string StorePath)
{
    private static string Key(string path) =>
        (path.StartsWith(@"\\?\", StringComparison.Ordinal) ? path[4..] : path).Replace('/', '\\').TrimEnd('\\');

    internal static HistoryStoreTarget? From(JsonElement item) =>
        item.Text("storeId") is { Length: > 0 } id && item.Text("projectId") is { Length: > 0 } project &&
        item.Text("storePath") is { Length: > 0 } path && Key(path).Length > 0
            ? new(id, project, path) : null;

    internal JsonElement Resolve(JsonElement[] options)
    {
        var matches = options.Where(s => s.Text("storeId") == StoreId).Take(2).ToArray();
        return matches is [var entry] && entry.Text("projectId") == ProjectId &&
            string.Equals(Key(entry.Text("storePath")), Key(StorePath), StringComparison.OrdinalIgnoreCase)
            ? entry : default;
    }

    internal static IEnumerable<(HistoryStoreTarget Target, JsonElement Store)> Outside(
        JsonElement[] registrations, JsonElement[] stores)
    {
        var known = registrations.Select(p => Key(p.Text("storePath"))).ToHashSet(StringComparer.OrdinalIgnoreCase);
        foreach (var group in stores.GroupBy(s => s.Text("storeId"), StringComparer.Ordinal))
        {
            if (group.Skip(1).Any()) continue;
            var entry = group.First();
            if (From(entry) is { } target && !known.Contains(Key(target.StorePath))) yield return (target, entry);
        }
    }
}
