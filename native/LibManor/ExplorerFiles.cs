using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal enum FileMenuSource { Local, Remote, Folder }

// A path is a Unity source, not proof of the contents of a particular
// edition. Only combine rows that the host verified as the very same file.
internal static class SharedLocalFile
{
    internal const string Label = "複数の版で共通の保存先";
    internal const string Changed = "複数の版が同じ保存先を参照しています。保存先を開いてファイルを確認し、再照合してください。";

    internal static bool Verified(JsonElement[] rows)
    {
        if (rows.Length < 2) return false;
        var first = rows[0];
        string name = first.Text("file"), path = first.Text("path"), stamp = first.Text("stamp");
        var bytes = UnitySourceChoice.VerifiedBytes(first);
        if (string.IsNullOrWhiteSpace(name) || string.IsNullOrWhiteSpace(path) ||
            string.IsNullOrWhiteSpace(stamp) || bytes is not > 0) return false;
        var variations = new HashSet<string>(StringComparer.Ordinal);
        foreach (var row in rows)
        {
            var variation = Workspace.Fold(InspectionDisplay.Label(row.Text("variation"))).Trim();
            if (!row.Flag("sharedLocal") || !row.Flag("saved") || !row.Flag("canUnityOpen") ||
                row.Flag("localOnly") || row.Flag("ambiguous") || row.Text("file") != name ||
                row.Text("path") != path || row.Text("stamp") != stamp ||
                UnitySourceChoice.VerifiedBytes(row) != bytes || string.IsNullOrWhiteSpace(variation) ||
                !variations.Add(variation)) return false;
        }
        return true;
    }

    internal static string Key(JsonElement file) => file.Text("path").Replace('\\', '/');

    internal static JsonElement[] AtPath(IEnumerable<JsonElement> files, string path) =>
        files.Where(f => string.Equals(Key(f), path.Replace('\\', '/'), StringComparison.OrdinalIgnoreCase)).ToArray();

    // Keep unaffected files selectable if one shared registration is stale.
    // A narrowed search must never add a sibling from outside its scope.
    internal static JsonElement[] Choices(JsonElement[] files, JsonElement[] sources)
    {
        if (!sources.Any(f => f.Flag("sharedLocal"))) return sources;
        var groups = files.ToLookup(Key, StringComparer.OrdinalIgnoreCase);
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        return sources.Where(f => !f.Flag("sharedLocal") ||
            seen.Add(Key(f)) && Verified(groups[Key(f)].ToArray())).ToArray();
    }
}

// Build the multiple-selection panel from the same snapshot as the explorer.
// A filename only identifies a possible shortcut within its own product.
internal sealed record SelectedFile(Asset Item, AssetFile? File, string Name, bool Shared)
{
    internal bool Direct(Func<string, bool> supported) =>
        !Shared && File is { Status: "保存済み" } && supported(Name);

    internal bool Matches(LibrarySearch query) => query.Terms.Length == 0 ||
        query.Matches(Item.Title + "\n" + Name + "\n" + File?.EditionLabels);

    internal static IEnumerable<SelectedFile> From(Asset item, LibrarySearch.Product? match)
    {
        if (match != null && !ReferenceEquals(match.Asset, item)) return [];
        var scope = ExplorerEntry.From(match);
        var rows = FromScope(item, scope);
        // A folder is a separate browsing row, even when its name is also
        // a saved package. FromScope already emits explicitly matched folders.
        if (scope.Length != 0 || match is { Variation: true }) return rows;
        return rows.Concat(item.FolderNames.Select(name => new SelectedFile(item, null, name, false)));
    }

    internal static IEnumerable<SelectedFile> FromScope(Asset item, ExplorerEntry[] scope)
    {
        var names = scope.Where(e => !e.Folder).ToDictionary(e => e.Name, StringComparer.Ordinal);
        var details = item.FileDetails;
        var shared = details.GroupBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
            .Where(g => g.Skip(1).Any()).Select(g => g.Key).ToHashSet(StringComparer.OrdinalIgnoreCase);
        var files = details.Length > 0 ? details : item.Files.Select(name => new AssetFile { Name = name });
        foreach (var file in files)
        {
            var entry = names.GetValueOrDefault(file.Name);
            if (file.Name.Length == 0 || scope.Length > 0 && entry == null) continue;
            if (!shared.Contains(file.Name) && file.Editions() is { Length: > 0 } editions)
            {
                foreach (var edition in editions)
                    if (entry?.Edition == null || edition.Variation == entry.Edition.Variation)
                        yield return new(item, edition, file.Name, false);
                continue;
            }
            // An edition-specific search cannot fall back to an aggregate row.
            if (entry?.Edition != null) continue;
            yield return new(item, file, file.Name, file.SharedName || shared.Contains(file.Name) || entry?.Ambiguous == true);
        }
        foreach (var folder in scope.Where(e => e.Folder))
            yield return new(item, null, folder.Name, false);
    }
}

// File rows and menus do not hold filesystem paths. Remember which names
// were offered on each side so a newer host response cannot silently move
// the user's choice from the local library to the share, or vice versa.
internal sealed class ExplorerShortcut
{
    private readonly HashSet<string> local;
    private readonly HashSet<string> remote;
    private readonly HashSet<string> offeredRemote;
    private readonly HashSet<string> previous;
    private sealed record ProjectChoice(string Product, ProjectImport Origin, string? Name,
        HashSet<string> Expected, Dictionary<string, string> Editions);
    private ProjectChoice? Project { get; init; }
    internal ProjectImport? ReturnOrigin => Project?.Origin;
    internal bool CanReturn => previous.Count > 1 || Project?.Name != null && previous.Count == 1;
    internal bool SharedName { get; }
    private AssetFile[]? savedPicker;
    internal bool SavedPicker => savedPicker != null;
    // The label promises an explicit choice of local editions. Even if a
    // shared path collapses several of them, never bypass the source picker.
    internal static ExplorerShortcut ForSavedPicker(Asset item, Func<string, bool> supported,
        ExplorerLabels.UnityChoices displayed)
    {
        if (ExplorerLabels.SavedUnityChoices(item, supported, remoteConfigured: false) != displayed)
            throw new InvalidOperationException(SavedChanged);
        var scope = new ExplorerShortcut(item, supported, source: FileMenuSource.Local);
        scope.savedPicker = ExplorerEntry.SavedMenuFiles(item, scope.local.ToArray());
        if (scope.savedPicker.Length < 2 || scope.savedPicker.Length != displayed.Count)
            throw new InvalidOperationException(SavedChanged);
        return scope;
    }

    private const string SavedChanged = "手元のファイルが変わりました。配布ファイルで版と保存先を確認してください。";
    internal static ExplorerShortcut ForSavedMatches(Asset item, Func<string, bool> supported, AssetFile[] offered)
    {
        var names = offered.Select(f => f.Name).Distinct(StringComparer.Ordinal).ToArray();
        var scope = new ExplorerShortcut(item, supported, recorded: names, source: FileMenuSource.Local);
        if (offered.Length < 2 || !scope.local.SetEquals(names)) throw new InvalidOperationException(SavedChanged);
        scope.savedPicker = offered;
        return scope;
    }

    internal void CheckSavedPicker(JsonElement[] files)
    {
        if (savedPicker == null) return;
        var groups = files.ToLookup(f => f.Text("file"), StringComparer.OrdinalIgnoreCase);
        foreach (var group in savedPicker.GroupBy(f => f.Name))
        {
            var current = groups[group.Key].ToArray();
            if (current.Count(f => f.Flag("canUnityOpen") && f.Text("path") != "") != group.Count())
                throw new InvalidOperationException(SavedChanged);
            foreach (var expected in group)
            {
                var row = ExplorerEntry.ResolveCardFile(current, expected);
                if (!row.Flag("saved") || !row.Flag("canUnityOpen") || row.Flag("ambiguous") || row.Flag("localOnly"))
                    throw new InvalidOperationException(SavedChanged);
            }
        }
    }
    // Use the edition from the menu, never its ordinal. A shared local
    // path needs the full picker even if the host collapsed it to one row.
    internal int RowMenuIndex(JsonElement[] files, JsonElement[] sources, AssetFile choice)
    {
        if (savedPicker == null || !savedPicker.Contains(choice)) throw new InvalidOperationException(SavedChanged);
        var file = ExplorerEntry.ResolveCardFile(files, choice);
        if (file.Flag("sharedLocal") || SharedLocalFile.AtPath(files, file.Text("path")).Length != 1) return -1;
        int index = Array.IndexOf(sources, file);
        if (index < 0) throw new InvalidOperationException(SavedChanged);
        return index;
    }

    private readonly AssetFile? directMatch;
    internal AssetFile? DirectMatch
    {
        get => directMatch;
        init => directMatch = value == null ? null : Snapshot(value);
    }
    private readonly AssetFile? namedChoice;
    private readonly AssetFile? singleLocal;
    private readonly AssetFile? setChoice;
    private readonly (string Name, long? Bytes, string[] Variations)? sharedLocal;

    // The library can refresh in place while the host checks the file.
    private static AssetFile Snapshot(AssetFile file) =>
        new() { Name = file.Name, Variation = file.Variation, Bytes = file.Bytes };

    internal ExplorerShortcut(Asset item, Func<string, bool> supported, string? name = null,
        string[]? recorded = null, FileMenuSource? source = null, IEnumerable<string>? offered = null,
        string[]? previousNames = null)
    {
        bool Includes(string file) => (name == null || name == file) &&
            (recorded is not { Length: > 0 } || recorded.Contains(file, StringComparer.Ordinal));
        local = source is null or FileMenuSource.Local
            ? item.FileDetails.Where(f => f.Status is "保存済み" or "一部あり" && supported(f.Name) && Includes(f.Name))
                .Select(f => f.Name).ToHashSet(StringComparer.Ordinal) : [];
        remote = source is null or FileMenuSource.Remote
            ? ExplorerEntry.RemoteNames(item, [], supported).Where(Includes).ToHashSet(StringComparer.Ordinal) : [];
        offeredRemote = offered?.Where(remote.Contains).ToHashSet(StringComparer.Ordinal) ?? [];
        previous = previousNames?.ToHashSet(StringComparer.Ordinal) ?? [];
        if (name == null || !previous.Contains(name)) previous.Clear();
        SharedName = item.FileDetails.Where(f => local.Contains(f.Name))
            .GroupBy(f => f.Name, StringComparer.OrdinalIgnoreCase)
            .Any(group => group.Count() > 1 || group.First().SharedName || group.First().Status == "一部あり");
        if (SharedName && local.Count == 1 && recorded == null && offeredRemote.Count == 0)
        {
            string saved = local.Single();
            if (item.FileDetails.Where(f => string.Equals(f.Name, saved, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray() is [{ SharedName: true, Status: "保存済み" } shared] && shared.Name == saved)
                sharedLocal = (saved, shared.Bytes, shared.SharedVariations.ToArray());
        }
        if (name != null && (local.Contains(name) || remote.Contains(name)))
        {
            // A single search hit and an explicit flyout selection both mean
            // the displayed edition, even if the caller passed only its name.
            var details = item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray();
            if (details is [var choice] && choice.Name == name && !choice.SharedName && choice.Status != "一部あり")
                namedChoice = Snapshot(choice);
            else SharedName = true; // Keep the picker for ambiguous or incomplete snapshots.
        }
        else if (name == null && recorded == null && local.Count == 1 && !SharedName)
        {
            // A plain Unity button has no filename parameter. Snapshot the one
            // available local edition without narrowing a possible remote list.
            var only = local.Single();
            var matches = item.FileDetails.Where(f => string.Equals(f.Name, only, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray();
            if (matches is [var file] && file.Name == only && file.Status == "保存済み")
                singleLocal = Snapshot(file);
            else SharedName = true;
        }
        else if (name == null && recorded is [var recordedName])
        {
            // A set stores only a filename. Keep the visible edition for this
            // click, including when the only available copy is on the share.
            var matches = item.FileDetails.Where(f => string.Equals(f.Name, recordedName, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray();
            if (matches is [{ SharedName: false, Status: "保存済み" or "未取得" } file] && file.Name == recordedName)
                setChoice = Snapshot(file);
        }
    }

    // Skip only the distribution picker. Shared registrations always go
    // through inspection, even when there is a single running editor.
    internal bool IsOnlySharedFile(JsonElement[] files, JsonElement source)
    {
        if (SavedPicker || sharedLocal is not { } expected || DirectMatch != null || Project != null ||
            !source.Flag("sharedLocal") || source.Text("file") != expected.Name ||
            files.Any(f => f.Flag("canUnityOpen") && f.Text("path") != source.Text("path")) ||
            expected.Bytes is > 0 && UnitySourceChoice.VerifiedBytes(source) != expected.Bytes) return false;
        var rows = files.Where(f => string.Equals(f.Text("file"), expected.Name, StringComparison.OrdinalIgnoreCase)).ToArray();
        return rows.Length == expected.Variations.Length && SharedLocalFile.Verified(rows) &&
            expected.Variations.ToHashSet(StringComparer.Ordinal).SetEquals(rows.Select(f => f.Text("variation")));
    }

    // Only the automatic branch needs this check. A picker presents the
    // fresh editions and requires a new selection, including mixed sources.
    internal bool ChangedSingleLocal(JsonElement candidate) =>
        Project == null && (DirectMatch ?? namedChoice ?? singleLocal) is { } expected &&
        local.Contains(expected.Name) && candidate.Text("path").Length > 0 &&
        ChangedEdition(candidate, expected);

    // Only after the current set and folder have passed SetFiles.CheckListing.
    internal bool ChangedSetFile(JsonElement candidate) =>
        setChoice is not { } expected || ChangedEdition(candidate, expected);

    private static bool ChangedEdition(JsonElement candidate, AssetFile expected) =>
        !SameEdition(candidate, expected) ||
        expected.Bytes is > 0 && UnitySourceChoice.VerifiedBytes(candidate) != expected.Bytes;

    internal bool NeedsRemote(JsonElement[] files) =>
        files.Any(f => f.Flag("copyAllowed") && f.Text("path") == "" && remote.Contains(f.Text("file")));

    // Never transfer the approval of a named row to a replacement edition.
    // The first remote listing has no remote stamp yet. Its actual eligibility
    // is checked after the second lookup by ProjectTransfer.RemoteSources.
    internal bool NeedsLocalReview(JsonElement[] files)
    {
        if (Project != null || (DirectMatch ?? namedChoice) is not { } expected ||
            !local.Contains(expected.Name) || files is not [var file] || !FileEdition.NeedsLocalCheck(file))
            return false;
        return SameEdition(file, expected);
    }

    private static bool SameEdition(JsonElement file, AssetFile expected) =>
        file.Text("file") == expected.Name &&
        string.Join(" ", file.Text("variation").Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries)) == expected.Variation;

    internal void CheckDirectMatch(JsonElement[] files)
    {
        if (Project != null || (DirectMatch ?? namedChoice) is not { } expected) return;
        bool remoteChoice = DirectMatch == null && remote.Contains(expected.Name);
        if (files is not [var file] || !SameEdition(file, expected) ||
            (remoteChoice ? file.Text("path") != "" || !file.Flag("copyAllowed") :
                !local.Contains(expected.Name) || ProjectTransfer.Sources(files).Length != 1))
            throw new InvalidOperationException("一致した版の保存状況が変わりました。商品の詳細を開き、配布ファイルの版と保存先を確認してください。");
    }

    private const string Changed = "プロジェクトの候補か配布ファイルが変わりました。プロジェクトを調べ直してください。";

    // Project queries constrain both distribution names and packages in an
    // archive. The clicked row narrows the former without losing the latter.
    internal static ExplorerShortcut ForProject(Asset item, ProjectImport origin, Func<string, bool> supported,
        string? name = null, FileMenuSource? source = null, IEnumerable<string>? offered = null)
    {
        var catalog = item.Files.Concat(item.FileDetails.Select(f => f.Name))
            .Where(n => !string.IsNullOrWhiteSpace(n)).ToHashSet(StringComparer.Ordinal);
        var names = origin.Hit?.Names ?? catalog.ToArray();
        if (origin.Unresolved || item.Id == "" || origin.Project.Id == "" || !catalog.IsSupersetOf(names) ||
            source == FileMenuSource.Folder || name == null && source != null)
            throw new InvalidOperationException(Changed);
        if (name != null)
        {
            if (!names.Contains(name, StringComparer.Ordinal) || !supported(name))
                throw new InvalidOperationException(Changed);
            bool saved = ExplorerEntry.SavedUnity(item, supported, name);
            if (source == null)
                source = saved ? FileMenuSource.Local :
                    offered?.Contains(name, StringComparer.Ordinal) == true ? FileMenuSource.Remote : null;
            if (source == null || saved != (source == FileMenuSource.Local))
                throw new InvalidOperationException(Changed);
        }
        var expected = name == null ? names.ToHashSet(StringComparer.Ordinal) : new HashSet<string>(StringComparer.Ordinal) { name };
        var editions = item.FileDetails.Where(f => expected.Contains(f.Name)).GroupBy(f => f.Name, StringComparer.Ordinal)
            .Where(g => g.Count() == 1 && g.First().Variation.Length > 0)
            .ToDictionary(g => g.Key, g => g.First().Variation, StringComparer.Ordinal);
        return new ExplorerShortcut(item, supported, name, names, source, offered, name == null ? null : names)
        {
            Project = new(item.Id, origin, name, expected, editions)
        };
    }

    internal void CheckProject(string id, ProjectImport? origin, string? name, JsonElement[] files)
    {
        if (Project is not { } project) return;
        if (id != project.Product || name != project.Name || origin == null || origin.Project.Id != project.Origin.Project.Id)
            throw new InvalidOperationException(Changed);
        var groups = files.ToLookup(f => f.Text("file"), StringComparer.Ordinal);
        if (!project.Expected.SetEquals(groups.Select(g => g.Key)) ||
            (origin.Hit == null ? project.Origin.Hit != null || name != null :
                !project.Expected.SetEquals(origin.Hit.Names) || origin.Hit.Names.Any(file =>
                    !origin.Hit.PackagesFor(file).SequenceEqual(project.Origin.Hit?.PackagesFor(file) ?? [], StringComparer.Ordinal))))
            throw new InvalidOperationException(Changed);
        if (files.Any(f => remote.Contains(f.Text("file")) &&
            (!f.TryGetProperty("copyAllowed", out var copy) || copy.ValueKind is not (JsonValueKind.True or JsonValueKind.False))))
            throw new InvalidOperationException(Changed);
        foreach (var (file, edition) in project.Editions)
            if (!groups[file].Any(f => string.Join(" ", f.Text("variation").Split((char[]?)null,
                StringSplitOptions.RemoveEmptyEntries)) == edition))
                throw new InvalidOperationException(Changed);
        if (name == null) return;
        if (local.Contains(name) ? ProjectTransfer.Sources(files).Length == 0 :
            !remote.Contains(name) || files.Length != 1 || !files[0].Flag("copyAllowed") || files[0].Text("path") != "")
            throw new InvalidOperationException("選んだ版の保存先が変わりました。プロジェクトの配布ファイルを確認してください。");
    }

    // Only a verified absence can narrow a mixed shortcut to a single local
    // file. Unreachable, incomplete or changed remote choices need a review.
    internal bool ReviewRemote(JsonElement[] files) =>
        !offeredRemote.IsSubsetOf(files.Where(ProjectTransfer.IsRemoteSource).Select(f => f.Text("file"))) ||
        files.Any(f => remote.Contains(f.Text("file")) && f.Flag("copyAllowed") && f.Text("path") == "" &&
            f.Text("remoteState") != "missing" && !ProjectTransfer.IsRemoteSource(f));

    // Returning from a flyout is an explicit new choice. Never carry the
    // selected path, incarnation or approval back into the previous list.
    internal JsonElement[] ReturnFiles(JsonElement listing)
    {
        var rows = listing.EnumerateArray().Where(f => previous.Contains(f.Text("file"))).ToArray();
        if (!CanReturn || !previous.SetEquals(rows.Select(f => f.Text("file"))))
            throw new InvalidOperationException("配布ファイルが変わりました。一覧を読み直してください。");
        return rows;
    }

    internal JsonElement[] Local(JsonElement[] sources) => Select(sources, local, "path");
    internal JsonElement[] Remote(JsonElement[] sources) => Select(sources, remote, "remotePath");

    private static JsonElement[] Select(JsonElement[] sources, HashSet<string> names, string field)
    {
        var selected = sources.Where(f => names.Contains(f.Text("file"))).ToArray();
        // The host accepts a local path and stamp, not an edition index.
        // Two editions pointing at that same path cannot be distinguished.
        if (selected.Select(f => f.Text(field)).Distinct(StringComparer.Ordinal).Count() != selected.Length)
            throw new InvalidOperationException("同じ保存先に複数の版が登録されています。配布ファイルの保存先を確認してください。");
        return selected;
    }

    // If the local choice disappeared, any remaining file needs an explicit
    // click, even if there is only one selectable file left.
    internal bool MissingLocal(JsonElement[] sources) =>
        local.Count != 0 && !local.IsSubsetOf(sources.Where(f => f.Text("path") != "").Select(f => f.Text("file")));
}

// A file name and a registered directory can have identical display text.
// Keep their kinds and the file's own availability until the action runs.
internal sealed record ExplorerEntry(string Name, bool Folder, string Status, bool Ambiguous)
{
    internal AssetFile? Edition { get; init; }
    // Keep the catalog reference stable for ExplorerRows.TryRefresh. A search
    // for a variation must never expand to its siblings just because they exist.
    private AssetFile? SharedFile { get; init; }
    internal AssetFile[] SavedEditions() => SharedFile?.Editions()
        .Where(file => file.Status == "保存済み").ToArray() ?? [];

    // A set checkbox always records a filename. Only a separate, explicitly
    // labelled action may narrow the launch to a particular local edition.
    internal static AssetFile[] SetEditions(AssetFile file, bool repeated, Func<string, bool> supported)
    {
        if (repeated || !file.SharedName || !supported(file.Name) ||
            file.Status is not ("保存済み" or "一部あり")) return [];
        var editions = file.Editions();
        if (editions.Any(e => string.IsNullOrWhiteSpace(InspectionDisplay.Label(e.Variation))) ||
            editions.Select(e => Workspace.Fold(InspectionDisplay.Label(e.Variation))).Distinct().Count() != editions.Length)
            return [];
        return editions.Where(e => e.Status == "保存済み").ToArray();
    }
    internal bool Saved => !Folder && !Ambiguous && Status is "保存済み" or "一部あり";
    internal bool Probe => !Folder && !Ambiguous && !Saved && Edition == null;

    // A check of one edition must not overwrite the aggregate status of a
    // product, a folder or another search result with the same file name.
    internal static AssetFile? ReviewTarget(Asset item, ExplorerEntry[] scope)
    {
        if (scope.Length > 0 && scope is not [{ Saved: true }]) return null;
        var entry = scope.FirstOrDefault();
        var expected = entry?.Edition;
        if (expected == null)
        {
            var choices = entry == null ? item.FileDetails :
                item.FileDetails.Where(f => string.Equals(f.Name, entry.Name, StringComparison.OrdinalIgnoreCase)).Take(2).ToArray();
            if (choices is not [{ SharedName: false } only] || entry != null && only.Name != entry.Name) return null;
            expected = only;
        }
        return expected.Status == "保存済み" ? expected : null;
    }

    // A product row represents all its downloads. A search hit may represent
    // just one edition, or even a folder with the very same name.
    internal static bool MatchesTransfer(Asset item, ExplorerEntry[] scope, string id, string name, string variation)
    {
        if (item.Id != id || name.Length == 0) return false;
        if (scope.Length == 0) return true;
        foreach (var entry in scope)
        {
            if (entry.Folder || entry.Ambiguous || entry.Saved || entry.Name != name) continue;
            if (entry.Edition is { } edition)
            {
                if (edition.Name == name && edition.Variation == variation &&
                    !edition.Superseded && edition.Status == "未取得") return true;
                continue;
            }
            if (item.FileDetails.Where(f => string.Equals(f.Name, name, StringComparison.OrdinalIgnoreCase))
                .Take(2).ToArray() is [{ SharedName: false, Superseded: false, Status: "未取得" } file] &&
                file.Name == name && file.Variation == variation) return true;
        }
        return false;
    }
    internal string Label => Folder ? Name + "（フォルダ）" :
        Edition == null ? Name : Edition.Variation + "　" + Name;

    // An edition is a selection, never permission to launch a saved path.
    // Resolve it against this product's freshly checked distribution rows.
    internal static JsonElement ResolveEdition(JsonElement[] files, AssetFile edition)
    {
        var same = files.Where(f => string.Equals(f.Text("file"), edition.Name, StringComparison.OrdinalIgnoreCase)).ToArray();
        var key = Workspace.Fold(edition.Variation);
        var matching = same.Where(f => Workspace.Fold(f.Text("variation")) == key).ToArray();
        if (!edition.IsEdition || same.Any(f => f.Flag("localOnly") || f.Text("file") != edition.Name) ||
            same.Where(f => f.Text("path").Length > 0).GroupBy(SharedLocalFile.Key,
                StringComparer.OrdinalIgnoreCase).Any(group => group.Skip(1).Any() && !SharedLocalFile.Verified(group.ToArray())) ||
            matching is not [var file] || file.Text("variation") != edition.Variation)
            throw new InvalidOperationException("一致した版が変わりました。配布ファイルを選び直してください。");
        return file;
    }

    internal static JsonElement[] MenuEditions(JsonElement[] files, AssetFile selected, AssetFile[] offered)
    {
        if (!offered.Contains(selected) || offered.Any(f => f.Name != selected.Name || f.Status != "保存済み"))
            throw new InvalidOperationException("配布ファイルを選び直してください。");
        return offered.Select(edition => ResolveEdition(files, edition)).ToArray();
    }

    // Freeze the menu's saved editions, not just names. A partially saved
    // download may also have siblings that weren't in the local menu.
    internal static AssetFile[] SavedMenuFiles(Asset item, string[] names,
        ILookup<string, AssetFile>? displayedEditions = null)
    {
        var details = item.FileDetails.ToLookup(f => f.Name, StringComparer.OrdinalIgnoreCase);
        var choices = new List<AssetFile>();
        foreach (var name in names)
        {
            if (details[name].Take(2).ToArray() is not [var file] || file.Name != name ||
                file.Status is not ("保存済み" or "一部あり")) return [];
            if (file.SharedName)
            {
                // Use the actual edition objects bound to the flyout so that
                // the clicked row must be a member of the original snapshot.
                var saved = displayedEditions == null
                    ? file.Editions().Where(f => f.Status == "保存済み").ToArray()
                    : displayedEditions[name].ToArray();
                if (saved.Length == 0 || saved.Any(f => !f.IsEdition || f.Name != name || f.Status != "保存済み")) return [];
                choices.AddRange(saved);
            }
            else if (file.Status == "保存済み")
                choices.Add(new() { Name = name, Variation = file.Variation, Bytes = file.Bytes, Status = file.Status });
            else return [];
        }
        return choices.ToArray();
    }

    // A filename search can match a regular ZIP and several editions of
    // another ZIP. Keep only the buttons actually offered, in menu order.
    internal static AssetFile[] SavedMatches(Asset item, ExplorerEntry[] entries, Func<string, bool> supported,
        ILookup<string, AssetFile> displayedEditions)
    {
        var names = entries.Where(e => !e.Folder && e.Edition == null && supported(e.Name) &&
                (e.Saved || displayedEditions.Contains(e.Name)))
            .Select(e => e.Name).Distinct(StringComparer.Ordinal).ToArray();
        return names.Length == 0 ? [] : SavedMenuFiles(item, names, displayedEditions);
    }

    // A single shared filename can offer its saved editions directly.
    // For mixed results keep the menu unless the picker covers every match.
    internal static AssetFile[] SavedRowChoices(Asset item, ExplorerEntry[] entries, Func<string, bool> supported)
    {
        var editions = new List<AssetFile>();
        foreach (var entry in entries)
        {
            if (entry.Folder || entry.Edition != null || !supported(entry.Name)) return [];
            if (entry.Saved && entry.Status == "保存済み") continue;
            if (entry.SharedFile is not { Status: "保存済み" or "一部あり" } shared) return [];
            var saved = entry.SavedEditions();
            // A local link can mark the filename saved while a sibling edition
            // is missing. SavedEditions requires a complete, unambiguous list.
            if (saved.Length < 2) return [];
            if (saved.Length != shared.SharedVariations.Length && entries.Length != 1) return [];
            editions.AddRange(saved);
        }
        return SavedMatches(item, entries, supported, editions.ToLookup(e => e.Name, StringComparer.Ordinal));
    }

    internal static JsonElement[] ReturnSavedMenu(JsonElement[] before, JsonElement listing, AssetFile[] offered)
    {
        if (offered.Length < 2) throw new InvalidOperationException(CardChanged);
        var current = listing.EnumerateArray().ToArray();
        return offered.Select(edition =>
        {
            var original = ResolveCardFile(before, edition);
            var file = ResolveCardFile(current, edition);
            if (!original.Flag("saved") || !file.Flag("saved") || !original.Flag("canUnityOpen") ||
                !FileEdition.From("", original).MatchesLocal(listing, original.Text("path"), original.Text("stamp")))
                throw new InvalidOperationException(CardChanged);
            return file;
        }).ToArray();
    }

    // The card has display data only. A path or stamp must come from the
    // current product, never from the previous search or another edition.
    private const string CardChanged = "選んだファイルの版または保存状況が変わりました。配布ファイルを確認してください。";

    internal static JsonElement CardSelection(JsonElement[] files, AssetFile expected)
    {
        if (expected.Status != "保存済み" || expected.SharedName || string.IsNullOrWhiteSpace(expected.Name))
            throw new InvalidOperationException(CardChanged);
        if (expected.IsEdition) return ResolveEdition(files, expected);
        var matches = files.Where(f => string.Equals(f.Text("file"), expected.Name,
            StringComparison.OrdinalIgnoreCase)).Take(2).ToArray();
        if (matches.Length != 1 || matches[0].Text("file") != expected.Name ||
            matches[0].Text("variation") != expected.Variation) throw new InvalidOperationException(CardChanged);
        return matches[0];
    }

    internal static JsonElement ResolveCardFile(JsonElement[] files, AssetFile expected)
    {
        var file = CardSelection(files, expected);
        var path = file.Text("path");
        if (string.IsNullOrWhiteSpace(path) || string.IsNullOrWhiteSpace(file.Text("stamp")) ||
            !string.Equals(System.IO.Path.GetExtension(path), System.IO.Path.GetExtension(expected.Name), StringComparison.OrdinalIgnoreCase) ||
            expected.Bytes is > 0 && UnitySourceChoice.VerifiedBytes(file) != expected.Bytes ||
            expected.Name.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase) && !ProjectTransfer.CanOpenAssociated(file))
            throw new InvalidOperationException(CardChanged);
        return file;
    }

    // A shared filename can be narrowed only by the complete per-edition
    // catalog. The caller must show the edition and resolve it again on click.
    internal static AssetFile? SoleSavedEdition(ExplorerEntry[] entries, Func<string, bool> supported)
    {
        // A matching directory or README is never an alternative source.
        // Keep the chooser for any other Unity file, even before a remote probe.
        ExplorerEntry? candidate = null;
        foreach (var entry in entries)
        {
            if (entry.Folder || !supported(entry.Name)) continue;
            if (candidate != null) return null;
            candidate = entry;
        }
        return candidate?.SavedEditions() is [var only] ? only : null;
    }

    // For an explicitly local button on a mixed product. A missing sibling
    // can still be on the share. Do not infer its absence or select a folder.
    internal static AssetFile? OfflineLocalFile(Asset item, Func<string, bool> supported)
    {
        if (item.Files.Length < 2 || item.FileDetails.Length < 2) return null;
        var names = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        foreach (var name in item.Files)
            if (supported(name) && !names.TryAdd(name, name)) return null;
        if (names.Count < 2) return null;
        AssetFile? saved = null;
        foreach (var file in item.FileDetails)
        {
            if (!supported(file.Name)) continue;
            if (!names.Remove(file.Name, out var name) || name != file.Name || file.IsEdition ||
                file.SharedVariations.Length != 0 || file.SharedEditions.Length != 0) return null;
            if (file.Status == "未取得") continue;
            if (file.Status != "保存済み" || saved != null || file.Bytes is not > 0) return null;
            saved = file;
        }
        // The host must still verify the displayed edition and byte count
        // after a refresh, even when the catalog objects change in place.
        if (saved == null || names.Count != 0) return null;
        return new() { Name = saved.Name, Variation = saved.Variation, Bytes = saved.Bytes, Status = saved.Status };
    }

    // A product-level button must account for all Unity files, even when
    // the only saved one belongs to a group of same-named editions.
    internal static AssetFile? SoleProductEdition(Asset item, Func<string, bool> supported,
        bool remoteConfigured, bool confirmedMissing = false)
    {
        // A name-level registration can mark the ZIP saved even when only
        // one of its editions is local. Require complete per-edition data.
        if (!item.FileDetails.Any(f => f.SharedName)) return null;
        var catalog = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
        AssetFile? chosen = null;
        foreach (var file in item.FileDetails)
        {
            if (!supported(file.Name)) continue;
            if (!catalog.TryAdd(file.Name, file.Name)) return null;
            if (!file.SharedName && file.Status == "未取得" && (!remoteConfigured || confirmedMissing)) continue;
            if (chosen != null || file.Status is not ("一部あり" or "保存済み") ||
                file.Editions().Where(f => f.Status == "保存済み").ToArray() is not [var only]) return null;
            chosen = only;
        }
        // Old snapshots can include filenames without status rows.
        if (chosen == null || item.Files.Any(name => supported(name) &&
            catalog.GetValueOrDefault(name) != name)) return null;
        return chosen;
    }

    // Never carry a product-level shortcut over to a new edition or a new
    // source. The caller still resolves the exact file and stamp on the host.
    internal static bool StillSoleEdition(Asset item, JsonElement[] files, AssetFile edition, Func<string, bool> supported)
    {
        var expected = SoleProductEdition(item, supported, remoteConfigured: false);
        if (!edition.IsEdition || edition.Status != "保存済み" || expected == null || edition.Name != expected.Name ||
            edition.Variation != expected.Variation || edition.Bytes != expected.Bytes) return false;
        var catalog = item.FileDetails.Where(f => supported(f.Name))
            .SelectMany(f => f.SharedName ? f.Editions() : new[] { f })
            .ToDictionary(f => (f.Name, f.Variation));
        foreach (var row in files)
        {
            var name = row.Text("file");
            if (!supported(name) && !row.Flag("canUnityOpen") && !row.Flag("canRemoteUnityOpen")) continue;
            if (!catalog.Remove((name, row.Text("variation")), out var file) ||
                row.Flag("localOnly") || row.Flag("ambiguous") || row.Flag("canRemoteUnityOpen") ||
                row.Text("remotePath") != "" || row.Text("remoteState") != "") return false;
            if (file.Status == "保存済み")
            {
                if (!row.Flag("saved") || !row.Flag("canUnityOpen") ||
                    string.IsNullOrWhiteSpace(row.Text("path")) || string.IsNullOrWhiteSpace(row.Text("stamp")) ||
                    file.Bytes is > 0 && UnitySourceChoice.VerifiedBytes(row) != file.Bytes) return false;
            }
            else if (!row.TryGetProperty("saved", out var saved) || saved.ValueKind != JsonValueKind.False ||
                row.Flag("canUnityOpen") || row.Text("path") != "") return false;
        }
        return catalog.Count == 0;
    }

    // An unprobed share may contain another choice. Only a confirmed negative
    // for the entire product can rule it out. Never infer absence from labels.
    internal static AssetFile? SoleLocalUnity(Asset item, ExplorerEntry[] entries, Func<string, bool> supported,
        bool remoteConfigured = true, bool confirmedMissing = false)
    {
        if (entries.Length < 2) return null;
        ILookup<string, AssetFile>? catalog = null;
        ExplorerEntry? chosen = null;
        foreach (var entry in entries)
        {
            if (entry.Folder || !supported(entry.Name)) continue;
            if ((!remoteConfigured || confirmedMissing) && entry.Probe && entry.Status == "未取得")
            {
                catalog ??= item.FileDetails.ToLookup(f => f.Name, StringComparer.OrdinalIgnoreCase);
                if (catalog[entry.Name].Take(2).ToArray() is [{ SharedName: false, Status: "未取得" } absent]
                    && absent.Name == entry.Name) continue;
            }
            if (chosen != null || entry.SharedFile == null && (entry.Ambiguous || entry.Status != "保存済み")) return null;
            chosen = entry;
        }
        if (chosen == null) return null;
        var details = item.FileDetails.Where(f => string.Equals(f.Name, chosen.Name, StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        if (details is not [var file] || file.Name != chosen.Name) return null;
        if (file.SharedName)
            return chosen.SharedFile == file && chosen.SavedEditions() is [var only] ? only : null;
        return file.Status == "保存済み" ? file : null;
    }

    // Only matching Unity names compete for this shortcut. Include every
    // edition of each name, including the previously unsaved alternatives.
    internal static bool StillMatchingEdition(Asset item, ExplorerEntry[] entries, JsonElement[] files,
        AssetFile edition, Func<string, bool> supported)
    {
        if (entries.Length == 0) return StillSoleEdition(item, files, edition, supported);
        var names = entries.Where(e => !e.Folder && supported(e.Name)).Select(e => e.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);
        if (names.Count < 2 || SoleLocalUnity(item, entries, supported, remoteConfigured: false) is not { IsEdition: true })
            return false;
        var matched = new Asset
        {
            Files = entries.Where(e => !e.Folder && supported(e.Name)).Select(e => e.Name).ToArray(),
            FileDetails = item.FileDetails.Where(f => names.Contains(f.Name)).ToArray()
        };
        return StillSoleEdition(matched, files.Where(f => names.Contains(f.Text("file"))).ToArray(), edition, supported);
    }

    internal static string[] RemoteNames(Asset item, ExplorerEntry[] entries, Func<string, bool> supported)
    {
        if (entries.Length > 0)
            return entries.Where(e => e.Probe && supported(e.Name)).Select(e => e.Name).Distinct(StringComparer.Ordinal).ToArray();
        // A share cannot distinguish same-named editions. Never offer a saved
        // local name as a remote alternative, including partially saved rows.
        var saved = item.FileDetails.Where(f => f.Status is "保存済み" or "一部あり").Select(f => f.Name);
        return item.Files.Concat(item.FileDetails.Select(f => f.Name)).Except(saved, StringComparer.Ordinal)
            .Where(supported).ToArray();
    }

    // A saved readme or a directory named like an archive is not a Unity source.
    // These hints only decide which shortcut to draw. The host still owns eligibility.
    internal static bool SavedUnity(Asset item, Func<string, bool> supported,
        string? name = null, string[]? recorded = null) =>
        item.FileDetails.Any(f => f.Status is "保存済み" or "一部あり" &&
            (name == null || f.Name == name) &&
            (recorded is not { Length: > 0 } || recorded.Contains(f.Name, StringComparer.Ordinal)) &&
            supported(f.Name));

    // Preserve individual editions returned by the host, including duplicate
    // display names. A folder-only hit must never expand into the product's files.
    internal static (JsonElement[] Files, string[] Folders) ForStatus(
        JsonElement[] files, string[] folders, ExplorerEntry[] matches)
    {
        if (matches.Length == 0) return (files, folders);
        if (matches is [{ Edition: { } edition }]) return ([ResolveEdition(files, edition)], []);
        var names = matches.Where(e => !e.Folder).Select(e => e.Name).ToHashSet(StringComparer.Ordinal);
        var dirs = matches.Where(e => e.Folder).Select(e => e.Name).ToHashSet(StringComparer.Ordinal);
        var selected = files.Where(f => names.Contains(f.Text("file"))).ToArray();
        var selectedFolders = folders.Where(dirs.Contains).ToArray();
        if (!names.SetEquals(selected.Select(f => f.Text("file"))) || !dirs.SetEquals(selectedFolders))
            throw new InvalidOperationException("一致したファイルやフォルダが変わりました。一覧を読み直してください。");
        return (selected, selectedFolders);
    }

    internal static ExplorerEntry[] From(LibrarySearch.Product? match)
    {
        if (match == null || (match.MatchedFiles.Length == 0 && match.MatchedFolders.Length == 0)) return [];
        var details = match.Asset.FileDetails.ToLookup(file => file.Name, StringComparer.OrdinalIgnoreCase);
        ExplorerEntry File(string name)
        {
            var rows = details[name].Where(f => f.Name == name).ToArray();
            if (match.MatchedEdition is { } edition && edition.Name == name)
                return new(name, false, edition.Status, false) { Edition = edition };
            bool ambiguous = rows.Length > 1 || rows is [{ SharedName: true }] || (match.MatchedFiles.Length == 1 &&
                match.MatchedFolders.Length == 0 && match.File == null);
            return new(name, false, ambiguous ? "版を確認" : rows.FirstOrDefault()?.Status ?? "情報なし", ambiguous)
            {
                SharedFile = !match.Variation && !match.Description &&
                    rows is [{ SharedName: true, Status: "保存済み" or "一部あり" } shared] &&
                    !details[name].Skip(1).Any()
                    ? shared : null
            };
        }
        return match.MatchedFiles.Select(File)
            .Concat(match.MatchedFolders.Select(name => new ExplorerEntry(name, true, "登録済み", false))).ToArray();
    }
}
