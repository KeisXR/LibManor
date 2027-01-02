using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// Presentation only. Keep the index into the immutable host response. Never
// reconstruct an edition, a path or an authorization from what was displayed.
internal sealed record UnitySourceChoice(int Index, string Name, string Edition, string Path,
    long? Bytes, bool Remote, bool SharedName, bool SharedLabel)
{
    internal string Title => Edition.Length == 0 ? Name : Edition;
    // Match the product menu. The same edition can include several files,
    // and the same file name can be offered in more than one edition.
    internal string Caption => Edition.Length == 0 ? Name : $"{Name}（{Edition}）";
    internal bool SharedLocal { get; init; }
    internal string ProductLabel { get; init; } = "";
    private readonly record struct Entry(string Raw, string Label);
    private Entry[] Entries { get; init; } = [];
    private sealed record SharedArchive(FilePanelSource Source, string[] Index);
    private SharedArchive? Archive { get; init; }
    internal bool CanPickEntry => !Remote && !ReviewArchive && (!SharedLocal || Archive != null);
    internal bool CanPickBatch => CanPickEntry && !SharedLocal;
    internal bool HasEntries => Entries.Length != 0;
    internal bool ReviewArchive { get; private init; }

    // The source list is a snapshot. Keep this edition and its location, but
    // never offer the obsolete index again during this picker session.
    internal UnitySourceChoice DiscardPreview(UnityFileFilter state)
    {
        state.ShortcutEntry = null;
        state.PreviewBatch = null;
        state.DropDraft(Index);
        state.Previous = Index;
        state.Offset = 0;
        return this with { Entries = [], Archive = null, ReviewArchive = true };
    }

    internal static long? VerifiedBytes(JsonElement file) =>
        file.ValueKind == JsonValueKind.Object && file.TryGetProperty("verifiedBytes", out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetInt64(out var bytes) && bytes >= 0 ? bytes : null;

    private static IEnumerable<string> IndexPaths(JsonElement file) => file.Rows("packageEntries")
        .Select(entry => entry.ValueKind == JsonValueKind.String ? entry.GetString()! : "");

    // The host flags a shared path before probing it, then clears that path on
    // failure. An unverified sibling could belong to this very group.
    private static bool CompleteGroups(JsonElement listing) => listing.ValueKind == JsonValueKind.Array &&
        !listing.EnumerateArray().Any(r => r.Flag("sharedLocal") && r.Text("path").Length == 0);

    // Capture the whole physical ZIP, even when the project limits which
    // entries are visible. A filtered subset of registrations cannot opt in.
    private static SharedArchive? CaptureShared(string product, JsonElement listing, JsonElement[] files, JsonElement row)
    {
        string path = row.Text("path");
        if (!path.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) || !CompleteGroups(listing) ||
            FilePanelSource.SharedFromFolder(product, path, listing) is not { } source) return null;
        var all = SharedLocalFile.AtPath(listing.EnumerateArray(), path);
        var shown = SharedLocalFile.AtPath(files, path);
        var index = IndexPaths(row).ToArray();
        static IEnumerable<FileEdition> Editions(JsonElement[] rows) =>
            rows.Select(r => FileEdition.From("", r)).OrderBy(e => e.Variation, StringComparer.Ordinal);
        if (!SharedLocalFile.Verified(shown) || !Editions(all).SequenceEqual(Editions(shown)) ||
            !Editions(shown).Contains(FileEdition.From("", row)) ||
            shown[0].Text("stamp") != source.Stamp || VerifiedBytes(shown[0]) != VerifiedBytes(all[0]) ||
            source.Stamp != row.Text("stamp") || VerifiedBytes(all[0]) != VerifiedBytes(row) ||
            index.Length is < 1 or > 256 || index.Any(p => !p.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase)
                || p != UnityArchiveSelection.DisplayEntry(p)) ||
            index.Select(Workspace.Fold).Distinct(StringComparer.Ordinal).Count() != index.Length ||
            all.Concat(shown).Any(r => !IndexPaths(r).SequenceEqual(index))) return null;
        return new(source, index);
    }

    // Resolve checks every edition, including siblings not used as the host
    // lookup key. A changed group is a hard stop. A stale index can be reviewed
    // manually after dropping this preview.
    internal bool ConfirmSharedIndex(string product, string path, string stamp, string entry, JsonElement current)
    {
        if (!SharedLocal || !CanPickEntry || Archive is not { } archive || archive.Source.Stamp != stamp || !CompleteGroups(current) ||
            !Entries.Any(e => e.Raw == entry)) throw new InvalidOperationException(SharedLocalFile.Changed);
        FilePanelSource.Resolve(product, path, current, archive.Source);
        return SharedLocalFile.AtPath(current.EnumerateArray(), path)
            .All(r => IndexPaths(r).SequenceEqual(archive.Index));
    }

    // The real listing is in archive order. Compare all raw entry paths before
    // narrowing to the current project and checking the user's search again.
    internal bool MatchesSharedArchive(JsonElement data) =>
        SharedLocal && CanPickEntry && Archive is { } archive && data.Text("kind") == "zip" &&
        data.Text("stamp") == archive.Source.Stamp &&
        data.TryGetProperty("truncated", out var truncated) && truncated.ValueKind == JsonValueKind.False &&
        data.Rows("packages").Select(p => p.Text("entry")).Order(StringComparer.Ordinal)
            .SequenceEqual(archive.Index.Order(StringComparer.Ordinal));

    internal static UnitySourceChoice[] From(JsonElement[] files, JsonElement[] sources, ProjectFileHit? hit = null,
        string product = "", JsonElement listing = default)
    {
        // Include unavailable editions when checking whether a filename is
        // ambiguous. The sole available edition may be the wrong one.
        static string Text(JsonElement row, string key) => UnityArchiveSelection.DisplayEntry(row.Text(key));
        static string Name(JsonElement row) => Text(row, "file");
        static string Label(JsonElement row) => Name(row) + "\n" + Text(row, "variation");
        HashSet<string> Repeated(Func<JsonElement, string> key) =>
            files.GroupBy(key, StringComparer.OrdinalIgnoreCase).Where(g => g.Count() > 1)
                .Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var names = Repeated(Name);
        var labels = Repeated(Label);
        var shared = files.Where(f => f.Flag("sharedLocal") && f.Text("path") != "")
            .ToLookup(f => f.Text("path"), StringComparer.Ordinal);
        return sources.Select((row, index) =>
        {
            bool remote = ProjectTransfer.IsRemoteSource(row);
            // Keep project restrictions in force even when a broader index
            // is available for the same archive. These are display hints only.
            string[] allowed = hit?.PackagesFor(row.Text("file")) ?? [];
            var entries = IndexPaths(row).Where(s => s.Length > 0 &&
                    (allowed.Length == 0 || allowed.Contains(ProjectMatch.SourceNameFromPath(s))))
                .Select(raw => new Entry(raw, UnityArchiveSelection.DisplayEntry(raw))).ToArray();
            bool common = !remote && row.Flag("sharedLocal");
            var edition = common ? string.Join(" ／ ", shared[row.Text("path")].Select(f => Text(f, "variation"))) :
                Text(row, "variation");
            return new UnitySourceChoice(index, Name(row), edition,
                InspectionDisplay.Label(row.Text(remote ? "remotePath" : "path")), VerifiedBytes(row),
                remote, names.Contains(Name(row)), common || labels.Contains(Label(row)))
            {
                Entries = entries, SharedLocal = common,
                Archive = common && entries.Length > 0 ? CaptureShared(product, listing, files, row) : null
            };
        }).ToArray();
    }

    private string SearchLabel => Caption + "\n" + ProductLabel + "\n" + (Remote ? "リモート" : "ローカル");

    internal bool MatchesLabel(LibrarySearch search) => search.Terms.Length == 0 || search.Matches(SearchLabel);

    private string Location => Path + "\n" + Path.Replace('\\', '/');

    private static string[] Remaining(LibrarySearch search, string fields)
    {
        var value = Workspace.Fold(fields);
        return search.Terms.Where(term => !value.Contains(term, StringComparison.Ordinal)).ToArray();
    }

    private static bool ContainsTerms(string entry, string[] terms) =>
        terms.Length == 0 || terms.All(Workspace.Fold(entry).Contains);

    // Every word must refer to this edition and at most one archive entry.
    // Never satisfy a query by combining unrelated packages in the same ZIP.
    internal bool Matches(LibrarySearch search)
    {
        if (MatchesLabel(search)) return true;
        var terms = Remaining(search, SearchLabel + "\n" + Location);
        return terms.Length == 0 || Entries.Any(entry => ContainsTerms(entry.Label, terms));
    }

    private (Entry[] Matches, string[] Terms, bool ShowPath) FindEntries(LibrarySearch search)
    {
        var terms = Remaining(search, SearchLabel);
        bool showPath = SharedLabel;
        if (terms.Length > 0 && !Entries.Any(entry => ContainsTerms(entry.Label, terms)))
        {
            showPath = true;
            terms = Remaining(search, SearchLabel + "\n" + Location);
        }
        return (terms.Length == 0 ? Entries : Entries.Where(entry => ContainsTerms(entry.Label, terms)).ToArray(),
            terms, showPath);
    }

    // Only the dedicated action names a specific entry. Never trim, unfold,
    // or rebuild a path from a preview. The caller must recheck the archive.
    internal string? SingleEntry(LibrarySearch search)
    {
        var (matches, terms, _) = FindEntries(search);
        if (terms.Length == 0 || matches is not [var entry] || entry.Raw != entry.Label ||
            !entry.Raw.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase)) return null;
        return entry.Raw;
    }

    // Each shortcut needs a unique full path across the entire scoped ZIP,
    // including entries currently outside the visible batch.
    internal string[] PreviewActions(LibrarySearch search, int limit = UnityFileFilter.InitialPackages)
    {
        if (!CanPickEntry || Entries.Length < 2 || limit <= 0) return [];
        var (matches, _, _) = FindEntries(search);
        if (matches.Length < 2) return [];
        var labels = Entries.Select(e => Workspace.Fold(e.Label)).ToArray();
        var offered = new List<string>();
        foreach (var entry in matches.Take(limit))
        {
            if (entry.Raw != entry.Label || !entry.Raw.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase))
                continue;
            var full = new LibrarySearch(entry.Raw);
            if (full.Terms.Length > 0 && labels.Where(label => full.Terms.All(label.Contains)).Take(2).Count() == 1)
                offered.Add(entry.Raw);
        }
        return offered.ToArray();
    }

    internal string ShortcutQuery(LibrarySearch search, string requested, int limit = UnityFileFilter.InitialPackages)
    {
        if (CanPickEntry && SingleEntry(search) == requested) return Preview(search).Query;
        // Keep the typed query intact for Back. Only the new archive listing
        // uses the entire chosen path to recheck the exact, unique match.
        if (PreviewActions(search, limit).Contains(requested, StringComparer.Ordinal)) return requested;
        throw new InvalidOperationException("書庫の検索結果が変わりました。配布ファイルから選び直してください。");
    }

    internal (string Summary, string Query, bool ShowPath, int Count) Preview(LibrarySearch search)
    {
        var (entries, terms, showPath) = FindEntries(search);
        if (entries.Length == 0) return ("", "", showPath, 0);
        string summary = string.Join("\n", entries.Take(2).Select(entry => entry.Label));
        if (entries.Length > 2) summary += $"　ほか {entries.Length - 2} 件";
        return (summary, string.Join(" ", terms), showPath, entries.Length);
    }

    // A location filter always refers to the host's source, even when the
    // file name happens to contain the opposite location's display label.
    internal bool AtLocation(bool? remote) => remote == null || Remote == remote;
}
