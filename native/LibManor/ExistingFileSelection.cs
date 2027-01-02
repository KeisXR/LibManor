using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// The host supplies the matches. A source and a distribution may each occur
// only once in registerFiles, even across different pages of the review.
internal sealed class ExistingFileSelection
{
    internal sealed record Option(string Path, long Size, bool Matched, string Title,
        string BoothId, string Variation, string Filename, long? ExpectedSize, string Stamp)
    {
        internal (string, string, string) Target => (BoothId, Variation, Filename);
        internal string Label => Variation == "" ? Title : $"{Variation}　{Title}";

        internal FilePanelSource? RegisteredSource(JsonElement files)
        {
            // previewFiles stamps a required mtime. files stamps the optional
            // mtime as Some(...). Fail closed on missing or changed metadata.
            string prefix = Size.ToString(System.Globalization.CultureInfo.InvariantCulture) + ":";
            if (!Stamp.StartsWith(prefix, StringComparison.Ordinal) || Stamp.Length == prefix.Length ||
                files.ValueKind != JsonValueKind.Array) return null;
            static string Plain(string path) => path.StartsWith(@"\\?\", StringComparison.Ordinal) &&
                path.Length > 6 && path[5] == ':' && path[6] == '\\' ? path[4..] : path;
            var path = Plain(Path);
            if (files.EnumerateArray().Where(f => Plain(f.Text("path")) == path).Take(2).ToArray() is not [var row] ||
                !row.Flag("saved") || row.Flag("localOnly") || row.Flag("sharedLocal") ||
                row.Text("file") != Filename || row.Text("variation") != Variation ||
                UnitySourceChoice.VerifiedBytes(row) != Size ||
                row.Text("stamp") != prefix + "Some(" + Stamp[prefix.Length..] + ")") return null;
            return FilePanelSource.Capture(BoothId, row);
        }
    }

    private readonly Dictionary<string, int> paths = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<(string, string, string), int> targets = new();
    internal Option[] Options { get; }
    internal sealed record Row(string Path, long Size, string Status, int[] Choices, string[] Registered, string FirstBoothId);
    internal Row[] Rows { get; }
    internal int Count => paths.Count;
    internal Option? Single => Count == 1 ? Options[paths.Values.Single()] : null;
    internal bool CanAddMatches => Options.Where((o, i) => o.Matched && !Selected(i) && BlockedReason(i) == "").Any();
    internal bool HasMatches => paths.Values.Any(i => Options[i].Matched);

    // A copy or move gets a new stamp and may even drop a browser suffix.
    // Match the host's actual destination by product, filename and edition.
    // A partial or old response must never fall back to the original path.
    internal Option[] RegisteredCandidates(long registered, bool inPlace, int errors, Func<string, bool> supported,
        Option[] previous, JsonElement[]? placements = null, string folder = "")
    {
        if (errors != 0 || Count == 0 || registered != Count) return [];
        var selected = Options.Where((_, i) => Selected(i)).ToArray();
        if (!inPlace)
        {
            if (placements == null || placements.Length != Count || !Path.IsPathFullyQualified(folder)) return [];
            var destinations = placements.ToLookup(p => (p.Text("boothId"), p.Text("variation"), p.Text("filename")));
            var distinct = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            for (int i = 0; i < selected.Length; i++)
            {
                var option = selected[i];
                if (destinations[option.Target].ToArray() is not [var placed]) return [];
                string path = placed.Text("path"), stamp = placed.Text("stamp");
                string prefix = option.Size.ToString(System.Globalization.CultureInfo.InvariantCulture) + ":";
                if (!Path.IsPathFullyQualified(path) || !UnderFolder(path, folder) ||
                    Path.GetFileName(path) != option.Filename || !distinct.Add(path) ||
                    !stamp.StartsWith(prefix, StringComparison.Ordinal) || stamp.Length == prefix.Length) return [];
                selected[i] = option with { Path = path, Stamp = stamp };
            }
        }
        var candidates = previous.Concat(selected.Where(o => o.Stamp.Length > 0 && o.BoothId.Length > 0 &&
            o.Filename.Length > 0 && Path.IsPathFullyQualified(o.Path) && supported(o.Path))).ToArray();
        var byPath = candidates.ToLookup(o => o.Path, StringComparer.OrdinalIgnoreCase);
        var byTarget = candidates.ToLookup(o => o.Target);
        return candidates.Where(o => byPath[o.Path].Count() == 1 && byTarget[o.Target].Count() == 1).ToArray();
    }

    internal static UnitySourceChoice[] RegistrationChoices(Option[] candidates)
    {
        var names = candidates.ToLookup(o => o.Filename, StringComparer.OrdinalIgnoreCase);
        return candidates.Select((item, index) => new UnitySourceChoice(index,
            InspectionDisplay.Label(item.Filename), InspectionDisplay.Label(item.Variation),
            InspectionDisplay.Label(item.Path), item.Size, false, names[item.Filename].Count() > 1, false)
        {
            ProductLabel = $"{InspectionDisplay.Label(item.Title)}　ID {item.BoothId}"
        }).ToArray();
    }

    internal ExistingFileSelection(JsonElement[] entries)
    {
        Options = entries.Where(e => e.Text("status") is "matched" or "review")
            .SelectMany(e => e.Rows("choices").Where(c => !c.Flag("registered")).Select(c =>
                new Option(e.Text("path"), e.Number("size"), e.Text("status") == "matched",
                    c.Text("title"), c.Text("boothId"), c.Text("variation"), c.Text("filename"),
                    c.TryGetProperty("sizeBytes", out var size) && size.ValueKind == JsonValueKind.Number
                        ? size.GetInt64() : null, e.Text("stamp")))).ToArray();
        var lookup = Options.Select((option, index) => (option.Path, index))
            .ToLookup(pair => pair.Path, pair => pair.index, StringComparer.Ordinal);
        Rows = entries.Select(e => new Row(e.Text("path"), e.Number("size"), e.Text("status"),
            lookup[e.Text("path")].ToArray(), e.Rows("choices").Where(c => c.Flag("registered")).Select(c =>
                string.Join("　", new[] { c.Text("variation"), c.Text("title"), "ID " + c.Text("boothId") }
                    .Where(part => part != ""))).ToArray(),
            e.Rows("choices").Select(c => c.Text("boothId")).FirstOrDefault() ?? "")).ToArray();
        SetMatched(true);
    }

    internal bool Selected(int index) => paths.TryGetValue(Options[index].Path, out int owner) && owner == index;

    // Offer a second pass only after registering matches. Never bring back an
    // unchecked match or another edition of a source the user just registered.
    internal HashSet<(string Path, long Size, string Stamp)> RemainingReviews()
    {
        if (!HasMatches) return [];
        return Options.Where((o, i) => !o.Matched && !paths.ContainsKey(o.Path) && BlockedReason(i) == "")
            .Select(o => (o.Path, o.Size, o.Stamp)).ToHashSet();
    }

    internal static ExistingFileSelection? RefreshReviews(JsonElement[] entries,
        HashSet<(string Path, long Size, string Stamp)> remaining)
    {
        var fresh = new ExistingFileSelection(entries.Where(e => e.Text("status") == "review" &&
            remaining.Contains((e.Text("path"), e.Number("size"), e.Text("stamp")))).ToArray());
        return fresh.Rows.Any(row => row.Choices.Any(i => fresh.BlockedReason(i) == "")) ? fresh : null;
    }

    internal string ProductId(Row row) => paths.TryGetValue(row.Path, out int index) && row.Choices.Contains(index)
        ? Options[index].BoothId : row.FirstBoothId;

    // This only chooses the initial UI option. The host validates every source
    // and destination, and Unity still checks the resolved path before import.
    internal static bool UnderFolder(string source, string folder)
    {
        if (folder == "" || !Path.IsPathFullyQualified(folder)) return false;
        var relative = Path.GetRelativePath(folder, source);
        return !Path.IsPathRooted(relative) && relative != ".." &&
            !relative.StartsWith(".." + Path.DirectorySeparatorChar, StringComparison.Ordinal);
    }

    internal string BlockedReason(int index, bool changingChoice = false)
    {
        var option = Options[index];
        if (option.ExpectedSize is long size && size != option.Size) return "ファイルの大きさが違います";
        if (!changingChoice && paths.TryGetValue(option.Path, out int path) && path != index)
            return $"このファイルは「{Options[path].Label.Trim()}」を選択中です";
        if (targets.TryGetValue(option.Target, out int target) && target != index &&
            !(changingChoice && paths.TryGetValue(option.Path, out int current) && current == target))
            return $"同じ配布ファイルを選択中です（{Options[target].Path}）";
        return "";
    }

    internal void Set(int index, bool selected)
    {
        if (Selected(index) == selected || BlockedReason(index) != "") return;
        var option = Options[index];
        if (selected)
        {
            paths.Add(option.Path, index);
            targets.Add(option.Target, index);
        }
        else
        {
            paths.Remove(option.Path);
            targets.Remove(option.Target);
        }
    }

    internal void SetMatched(bool selected)
    {
        for (int i = 0; i < Options.Length; i++)
            if (Options[i].Matched) Set(i, selected);
    }

    internal bool Choose(Row row, int index)
    {
        if (row.Status != "review" || index < -1 ||
            (index != -1 && (!row.Choices.Contains(index) || BlockedReason(index, changingChoice: true) != "")))
            return false;
        if (paths.TryGetValue(row.Path, out int previous)) Set(previous, false);
        if (index != -1) Set(index, true);
        return true;
    }

    private bool InMatchedGroup(int index, int candidate, bool sameProduct) =>
        Options[index].Matched && Options[candidate].Matched &&
        (sameProduct ? Options[candidate].BoothId == Options[index].BoothId : candidate >= index);

    internal bool CanClearMatched(int index, bool sameProduct) =>
        paths.Values.Any(i => InMatchedGroup(index, i, sameProduct));

    internal void ClearMatched(int index, bool sameProduct)
    {
        for (int i = 0; i < Options.Length; i++)
            if (InMatchedGroup(index, i, sameProduct)) Set(i, false);
    }

    internal bool CanCopyOrMove => Count > 0 && paths.Values.All(i => Options[i].Stamp != "");

    internal JsonArray Selections(bool requireStamp = false)
    {
        if (requireStamp && !CanCopyOrMove)
            throw new InvalidOperationException("コピー・移動するファイルを再度照合してください。");
        var selections = new JsonArray();
        for (int i = 0; i < Options.Length; i++)
        {
            if (!Selected(i)) continue;
            var option = Options[i];
            var entry = new JsonObject { ["path"] = option.Path, ["size"] = option.Size,
                ["boothId"] = option.BoothId, ["filename"] = option.Filename, ["variation"] = option.Variation };
            if (requireStamp) entry["stamp"] = option.Stamp;
            selections.Add(entry);
        }
        return selections;
    }
}
