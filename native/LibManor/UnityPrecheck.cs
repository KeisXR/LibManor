using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Nodes;

namespace LibManor;

// Only package selections have a one-to-one mapping between request entries
// and reports. Loose assets wrapped into one package bypass this step.
internal sealed record UnityPrecheck(JsonObject Command, UnitySelection.Package[]? Packages,
    UnityFileReview? FileReview, string[] Labels)
{
    private static InvalidOperationException Mismatch() =>
        new("選んだパッケージと配布ファイルが一致しません。ファイルを選び直してください。");

    private static string Text(JsonNode? value) =>
        value is JsonValue node && node.TryGetValue<string>(out var text) && text != null ? text : throw Mismatch();

    private static string Display(string value, bool fileName = false)
    {
        // Handle both separators even when checking a Windows request on another OS.
        var text = InspectionDisplay.Label(value).Trim();
        if (fileName || text.StartsWith('/') || text.StartsWith('\\') || text.Length > 1 && text[1] == ':')
            text = text[(Math.Max(text.LastIndexOf('/'), text.LastIndexOf('\\')) + 1)..];
        return UnityArchiveSelection.DisplayEntry(text);
    }

    internal static UnityPrecheck Create(JsonObject command, UnitySelection.Package[]? packages,
        UnityFileReview? fileReview, int count)
    {
        if (count is < 1 or > 256) throw Mismatch();
        return Filter(command, packages, fileReview, count, Enumerable.Range(0, count).ToArray());
    }

    internal UnityPrecheck Keep(int[] indices)
    {
        int previous = -1;
        if (indices.Length == 0) throw Mismatch();
        foreach (int index in indices)
        {
            if (index <= previous || index >= Labels.Length) throw Mismatch();
            previous = index;
        }
        return Filter(Command, Packages, FileReview, Labels.Length, indices);
    }

    // The picker indices may be sparse. Both requests use the original ZIP
    // order, so the retained paths must be an exact, unambiguous subsequence.
    // Pass only the checks back to the picker, never a target or a review ID.
    internal static int[] RestoreArchiveChoices(int[] chosen, string[] entries, string[] kept)
    {
        if (chosen.Length != entries.Length || kept.Length == 0 || kept.Length > entries.Length)
            throw Mismatch();
        var result = new int[kept.Length];
        var seen = new HashSet<string>(StringComparer.Ordinal);
        int next = 0;
        for (int i = 0; i < entries.Length; i++)
        {
            if (chosen[i] < 0 || i > 0 && chosen[i] <= chosen[i - 1] ||
                string.IsNullOrEmpty(entries[i]) || !seen.Add(entries[i])) throw Mismatch();
            if (next < kept.Length && entries[i] == kept[next]) result[next++] = chosen[i];
        }
        if (next != kept.Length) throw Mismatch();
        return result;
    }

    private static UnityPrecheck Filter(JsonObject command, UnitySelection.Package[]? packages,
        UnityFileReview? fileReview, int count, int[] indices)
    {
        var paths = fileReview?.ArchivePaths;
        if (paths != null && paths.Length != count || packages != null && packages.Length != count)
            throw Mismatch();
        var copy = command.DeepClone().AsObject();
        var labels = new List<string>(indices.Length);
        int index = 0;
        // Check even the rows being removed. Never match by display name or
        // reassign a package from a different ZIP with the same entry path.
        bool KeepFile(JsonObject file)
        {
            var path = Text(file["path"]);
            var id = packages == null ? null : Text(file["boothId"]);
            if (string.IsNullOrWhiteSpace(path) || id != null && string.IsNullOrWhiteSpace(id) ||
                file["entries"] is not JsonArray { Count: > 0 } entries) throw Mismatch();
            var kept = new JsonArray();
            foreach (var node in entries)
            {
                var entry = Text(node);
                if (index >= count || paths != null && paths[index] != entry) throw Mismatch();
                var package = packages?[index];
                if (packages != null && (package == null || package.Product != id || package.Path != path || package.Entry != entry))
                    throw Mismatch();
                if (labels.Count < indices.Length && indices[labels.Count] == index)
                {
                    var name = Display(package?.File ?? path, fileName: true);
                    if (name.Length == 0) name = Display(path, fileName: true);
                    if (name.Length == 0) throw Mismatch();
                    if (entry.Length > 0) name += "　›　" + Display(entry);
                    if (package != null)
                    {
                        var title = Display(package.Title);
                        name = (title.Length == 0 ? "BOOTH " + Display(package.Product) : title) + "　" + name;
                    }
                    labels.Add(name);
                    kept.Add(JsonValue.Create(entry));
                }
                index++;
            }
            file["entries"] = kept;
            return kept.Count > 0;
        }
        switch (Text(copy["op"]))
        {
            case "inspect" when packages == null:
                KeepFile(copy);
                break;
            case "inspectSet" when packages != null && copy["files"] is JsonArray files:
                for (int i = 0; i < files.Count; i++)
                {
                    if (files[i] is not JsonObject file) throw Mismatch();
                    if (!KeepFile(file)) files.RemoveAt(i--);
                }
                break;
            default: throw Mismatch();
        }
        if (index != count || labels.Count != indices.Length) throw Mismatch();
        return new(copy, packages == null ? null : indices.Select(i => packages[i] with { }).ToArray(),
            paths == null ? fileReview : fileReview! with { ArchivePaths = indices.Select(i => paths[i]).ToArray() },
            labels.ToArray());
    }
}
