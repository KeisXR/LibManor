using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Only the host listing can offer a product-independent import. Never
// derive it from a product folder's name, a title or user-entered text.
internal sealed record LibraryFileSource(string DiskPath, string Root, bool Remote, string Stamp)
{
    internal static LibraryFileSource? Read(string path, JsonElement row, JsonElement listing)
    {
        if (!row.TryGetProperty("librarySource", out var source) || source.ValueKind != JsonValueKind.Object ||
            !source.TryGetProperty("remote", out var remote) || remote.ValueKind is not (JsonValueKind.True or JsonValueKind.False) ||
            source.Text("stamp") is not { Length: > 0 } stamp || source.Text("root") is not { Length: > 0 } root ||
            root != listing.Text(remote.GetBoolean() ? "remote" : "library") || !FilePanelSource.Inside(path, root) ||
            path.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Any(p => p is "." or ".."))
            return null;
        return new(path, root, remote.GetBoolean(), stamp);
    }

    internal JsonObject Request(string operation) => new()
    {
        ["op"] = operation, ["path"] = DiskPath, ["stamp"] = Stamp,
        ["librarySource"] = new JsonObject { ["root"] = Root, ["remote"] = Remote, ["stamp"] = Stamp }
    };
}

// A hint kept with one browser history entry. The host rechecks the source
// for both "packages" and "inspect", including its original remote root.
internal sealed record FilePanelSource(string Product, string DiskPath, string? RemoteRoot, string Stamp, FileEdition Edition)
{
    // A directory row identifies a file, not one of the editions using it.
    // Preserve every registration across navigation, independent of row order.
    private sealed record FolderGroup(long Bytes, FileEdition[] Editions);
    private FolderGroup? Group { get; init; }
    internal string EditionLabel => Group == null ? Edition.Variation : SharedLocalFile.Label;

    internal static FilePanelSource? SharedFromFolder(string product, string path, JsonElement files)
    {
        if (product.Length == 0 || files.ValueKind != JsonValueKind.Array || !Path.IsPathFullyQualified(path)) return null;
        var rows = SharedLocalFile.AtPath(files.EnumerateArray(), path);
        if (!SharedLocalFile.Verified(rows) || rows[0].Text("path") != path ||
            UnitySourceChoice.VerifiedBytes(rows[0]) is not long bytes) return null;
        var editions = rows.Select(row => FileEdition.From("", row)).OrderBy(e => e.Variation, StringComparer.Ordinal).ToArray();
        // Use a stable row only as the host lookup key. Never label the contents
        // as that edition, or accept an identity repeated under another path.
        var keys = editions.Select(e => (e.Name, e.Variation, e.DownloadId, e.LocalOnly)).ToHashSet();
        foreach (var row in files.EnumerateArray())
            if (row.Text("path") != path && keys.Contains((row.Text("file"), row.Text("variation"),
                row.Text("downloadId"), row.Flag("localOnly")))) return null;
        return new(product, path, null, rows[0].Text("stamp"), editions[0]) { Group = new(bytes, editions) };
    }

    internal static bool Inside(string path, string root) =>
        Path.IsPathFullyQualified(root) && path.StartsWith(
            root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar,
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);

    internal static FilePanelSource? Capture(string product, JsonElement file, string? remoteRoot = null)
    {
        bool remote = remoteRoot != null;
        string path = file.Text(remote ? "remotePath" : "path");
        string stamp = file.Text(remote ? "remoteStamp" : "stamp");
        if (product == "" || !Path.IsPathFullyQualified(path) || stamp == "" ||
            file.Text("file") == "" || file.Flag("ambiguous")) return null;
        if (remoteRoot != null ? !Inside(path, remoteRoot) || !ProjectTransfer.IsRemoteSource(file) : !file.Flag("canUnityOpen"))
            return null;
        return new(product, path, remoteRoot, stamp, FileEdition.From("", file));
    }

    internal static JsonElement Resolve(string product, string path, JsonElement files, FilePanelSource? expected)
    {
        if (expected?.Group is { } group)
        {
            if (SharedFromFolder(product, path, files)?.Group is not { } fresh || group.Bytes != fresh.Bytes ||
                !group.Editions.SequenceEqual(fresh.Editions))
                throw new InvalidOperationException(SharedLocalFile.Changed);
            expected = expected with { Group = null };
        }
        var file = Unique(path, files, expected?.RemoteRoot);
        // Only a previously selected local edition can disambiguate a shared
        // archive. Resolve its identity across the whole fresh product listing.
        if (file.ValueKind != JsonValueKind.Undefined && file.Flag("sharedLocal") && expected?.RemoteRoot == null)
            file = default;
        if (file.ValueKind == JsonValueKind.Undefined && expected is { RemoteRoot: null } &&
            expected.Product == product && expected.DiskPath == path && files.ValueKind == JsonValueKind.Array)
        {
            var rows = SharedLocalFile.AtPath(files.EnumerateArray(), path);
            if (rows.Length > 1 && SharedLocalFile.Verified(rows) && expected.Edition.Resolve(files) is { } selected)
                file = selected;
        }
        if (Capture(product, file, expected?.RemoteRoot) is { } current && (expected == null || expected == current))
            return file;
        throw new InvalidOperationException("保存先・版・ファイルを特定できません。商品からファイルを選び直してください。");
    }

    private static JsonElement Unique(string path, JsonElement files, string? remoteRoot)
    {
        string key = remoteRoot == null ? "path" : "remotePath";
        if (files.ValueKind == JsonValueKind.Array &&
            files.EnumerateArray().Where(f => f.Text(key) == path).Take(2).ToArray() is [var file])
            return file;
        return default;
    }

    // Typed text is only a request to browse. Require a complete host listing of
    // the exact parent and one non-link entry before looking up any product.
    internal static (string Product, string? RemoteRoot)? ArchiveHint(string path, JsonElement directory)
    {
        if (!Path.IsPathFullyQualified(path) || !FilePlace.IsArchive(path) ||
            directory.ValueKind != JsonValueKind.Object || directory.Text("path") != Path.GetDirectoryName(path) ||
            !directory.TryGetProperty("truncated", out var truncated) || truncated.ValueKind != JsonValueKind.False ||
            directory.Rows("entries").Where(e => e.Text("name") == Path.GetFileName(path)).Take(2).ToArray()
                is not [var entry] || entry.Text("kind") != "file") return null;
        if (directory.Flag("insideLibrary"))
        {
            string id = entry.Text("unityProduct");
            return id != "" && Inside(path, directory.Text("library")) ? (id, null) : null;
        }
        if (!directory.TryGetProperty("insideLibrary", out var local) || local.ValueKind != JsonValueKind.False) return null;
        string remote = directory.Text("remote");
        string product = RemoteProduct(directory);
        return product != "" && Inside(path, remote) ? (product, remote) : null;
    }

    internal static FilePanelSource? FromHint(string path, (string Product, string? RemoteRoot) hint, JsonElement files) =>
        Capture(hint.Product, Unique(path, files, hint.RemoteRoot), hint.RemoteRoot);

    // Never infer a product from a bare filename or a manually typed path.
    // Only a labelled product folder can request its own remote file list.
    internal static string RemoteProduct(JsonElement directory)
    {
        string root = directory.Text("remote");
        if (root == "" || directory.Flag("insideLibrary") || !directory.TryGetProperty("label", out var label))
            return "";
        string id = label.Text("boothId");
        return id != "" && id.All(char.IsAsciiDigit) && directory.Text("path") == Path.Combine(root, id) ? id : "";
    }

    internal HashSet<string> ArchiveEntries(JsonElement listing)
    {
        if (listing.Text("path") != DiskPath ||
            RemoteRoot != null && Path.TrimEndingDirectorySeparator(listing.Text("remote")) != Path.TrimEndingDirectorySeparator(RemoteRoot) ||
            !listing.TryGetProperty("truncated", out var truncated) || truncated.ValueKind != JsonValueKind.False ||
            !Inside(DiskPath, listing.Text(RemoteRoot == null ? "library" : "remote"))) return [];
        return ImportableEntries(listing);
    }

    internal static HashSet<string> ImportableEntries(JsonElement listing)
    {
        var targets = new HashSet<string>(StringComparer.Ordinal);
        var paths = new HashSet<string>(StringComparer.Ordinal);
        foreach (var entry in listing.Rows("entries"))
        {
            string path = entry.Text("path");
            bool unique = paths.Add(path);
            bool target = !entry.Flag("dir") &&
                (entry.Flag("unityLoose") || path.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase));
            if (!unique && (target || targets.Contains(path))) return [];
            if (!target) continue;
            if (path.Contains('\\') || path.Split('/').Any(part => part is "" or "." or "..")) return [];
            targets.Add(path);
        }
        return targets;
    }
}

// Only DiskPath ever crosses the host boundary. Inner is an opaque archive
// identifier ("" at the root), never a name to resolve on the filesystem.
internal sealed record FilePlace(string DiskPath, string? Inner = null)
{
    internal FilePanelSource? Source { get; init; }
    internal LibraryFileSource? LibrarySource { get; init; }
    // Like the stamp, the destination belongs only to this archive history entry.
    // Navigating up to the disk folder creates a fresh, unscoped FilePlace.
    internal ProjectImport? Origin { get; init; }
    internal ProjectPanelTarget? ProjectTarget { get; init; }
    internal bool CanUseOrigin(ProjectPanelTarget? current) =>
        Origin == null || (current != null && ReferenceEquals(current, ProjectTarget) &&
            current.ProjectId == Origin.Project.Id && current.ProductId == Source?.Product);
    internal HashSet<string> ImportEntries(JsonElement listing)
    {
        if (LibrarySource != null)
        {
            if (!InArchive || Source != null || Origin != null || ProjectTarget != null ||
                listing.Text("path") != DiskPath || !listing.TryGetProperty("truncated", out var truncated) ||
                truncated.ValueKind != JsonValueKind.False || LibraryFileSource.Read(DiskPath, listing, listing) != LibrarySource)
                return [];
            return FilePanelSource.ImportableEntries(listing);
        }
        if (!InArchive || Source == null || Source.DiskPath != DiskPath) return [];
        var entries = Source.ArchiveEntries(listing);
        if (Origin?.Hit is not { Packages.Length: > 0 } hit) return entries;
        if (hit.Names is not [var name] || name != Source.Edition.Name) return [];
        var allowed = hit.PackagesFor(name).ToHashSet(StringComparer.Ordinal);
        entries.RemoveWhere(path => !allowed.Contains(Path.GetFileName(path)));
        if (!allowed.SetEquals(entries.Select(path => Path.GetFileName(path)))) return [];
        return entries;
    }
    internal bool InArchive => Inner != null;

    // A filtered toolbar action covers the current directory and the same
    // descendants as the results below it. A matching directory is not a
    // request to include all of its children.
    internal string[] FilteredImports(HashSet<string> importEntries, FileChild[] matches, string[] nested)
    {
        if (Inner == null) return [];
        string prefix = Inner.Length == 0 ? "" : Inner + "/";
        return matches.Where(row => row.Kind == "file").Select(row => prefix + row.Name)
            .Concat(nested).Where(importEntries.Contains).ToArray();
    }

    internal static JsonElement[] ResolveImports(JsonElement[] packages, string[] requested)
    {
        // Re-read host data in its original order. Never substitute a different
        // file with the same basename, or silently drop a missing result.
        var remaining = requested.ToHashSet(StringComparer.Ordinal);
        if (remaining.Count > 0 && remaining.Count == requested.Length && !remaining.Contains(""))
        {
            var subset = packages.Where(row => remaining.Contains(row.Text("entry"))).ToArray();
            if (subset.Length == requested.Length && subset.All(row => remaining.Remove(row.Text("entry"))))
                return subset;
        }
        throw new InvalidOperationException("検索結果のファイルを確認できません。書庫を読み直してください。");
    }

    // Include only deeper files offered by the current host listing. Keep the
    // original entry as the identity, even when two display labels look alike.
    internal string[] NestedImports(HashSet<string> importEntries, LibrarySearch search, bool unityOnly = false)
    {
        if (Inner == null || importEntries.Count == 0 || (!unityOnly && search.Terms.Length == 0)) return [];
        var prefix = Inner.Length == 0 ? "" : Inner + "/";
        return importEntries.Where(path => path.StartsWith(prefix, StringComparison.Ordinal) &&
                path.IndexOf('/', prefix.Length) >= 0 && (search.Terms.Length == 0 || search.Matches(path[prefix.Length..])))
            .Order(StringComparer.Ordinal).ToArray();
    }

    // Match exactly the row shortcuts, without probing the disk or inferring
    // support from the extension. The archive set already reflects project scope.
    internal bool HasUnityAction(FileChild row, bool insideLibrary, HashSet<string> importEntries) =>
        Inner == null
            ? row.Kind is "file" or "archive" && (row.LinkedForUnity(insideLibrary) || row.LibrarySource != null)
            : row.Kind == "file" && importEntries.Contains(Inner == "" ? row.Name : Inner + "/" + row.Name);

    internal static bool IsArchive(string name) =>
        Path.GetExtension(name).ToLowerInvariant() is ".zip" or ".7z" or ".rar";

    internal static FilePlace Parse(string input)
    {
        var path = input.Trim().Trim('"').Trim();
        if (OperatingSystem.IsWindows()) path = path.Replace('/', '\\');
        return new(path, IsArchive(path) ? "" : null);
    }

    // Enter on the displayed path is a refresh, including the inner directory
    // and any project-specific package restriction. Do not borrow another
    // project's destination from a hidden tab or a different file.
    internal static FilePlace Submitted(string input, FilePlace? displayed)
    {
        var typed = Parse(input);
        return displayed != null && displayed.DiskPath == typed.DiskPath ? displayed : typed;
    }

    internal bool CanLookUpArchive => InArchive && Source == null && LibrarySource == null && Origin == null && ProjectTarget == null &&
        Path.IsPathFullyQualified(DiskPath) &&
        !DiskPath.Split(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).Any(p => p is ".." or ".");

    // Only use verified archive paths here. Never resolve them against disk.
    internal FilePlace ContainingFolder(string entry)
    {
        int slash = entry.LastIndexOf('/');
        return this with { Inner = slash >= 0 ? entry[..slash] : "" };
    }

    internal FilePlace? Parent(JsonElement listing)
    {
        if (Inner is { Length: > 0 }) return ContainingFolder(Inner);
        var parent = InArchive ? Path.GetDirectoryName(DiskPath) : listing.Text("parent");
        return string.IsNullOrEmpty(parent) ? null : new(parent);
    }

    internal static int RootCrumb((string Name, FilePlace Place)[] trail, JsonElement listing)
    {
        // Keep the library and everything below it visible. Only compact the
        // machine-specific ancestors, and only if that saves space.
        int root = Array.FindIndex(trail, part => !part.Place.InArchive &&
            (part.Place.DiskPath == Path.TrimEndingDirectorySeparator(listing.Text("library")) ||
             part.Place.DiskPath == Path.TrimEndingDirectorySeparator(listing.Text("remote"))));
        return root > 1 ? root : 0;
    }

    internal IEnumerable<(string Name, FilePlace Place)> Breadcrumbs()
    {
        var parents = new Stack<(string, FilePlace)>();
        for (string? part = DiskPath; !string.IsNullOrEmpty(part); part = Path.GetDirectoryName(part))
        {
            var name = Path.GetFileName(part);
            parents.Push((name == "" ? part : name, InArchive && part == DiskPath ? this with { Inner = "" } : new(part)));
        }
        foreach (var parent in parents) yield return parent;
        if (Inner == null) yield break;
        string inner = "";
        foreach (var name in Inner.Split('/', StringSplitOptions.RemoveEmptyEntries))
        {
            inner = inner.Length == 0 ? name : inner + "/" + name;
            yield return (name, this with { Inner = inner });
        }
    }
}

internal sealed record FileChild(string Name, string Kind, long? Size, FilePlace? Opens,
    JsonElement Label = default, string UnityProduct = "", FilePanelSource? RemoteSource = null,
    LibraryFileSource? LibrarySource = null)
{
    internal bool LinkedForUnity(bool insideLibrary) =>
        (insideLibrary || RemoteSource != null) && UnityProduct.Length > 0;

    internal static FileChild[] List(FilePlace place, JsonElement listing, JsonElement remoteFiles = default)
    {
        var entries = listing.Rows("entries");
        if (place.Inner == null)
        {
            string remoteProduct = FilePanelSource.RemoteProduct(listing);
            var sources = new Dictionary<string, FilePanelSource>(StringComparer.Ordinal);
            if (remoteProduct != "" && remoteFiles.ValueKind == JsonValueKind.Array)
                foreach (var group in remoteFiles.EnumerateArray().GroupBy(f => f.Text("remotePath"), StringComparer.Ordinal))
                    if (group.Key != "" && group.Take(2).ToArray() is [var file] &&
                        FilePanelSource.Capture(remoteProduct, file, listing.Text("remote")) is { } source)
                        sources.Add(source.DiskPath, source);
            return entries.Select(entry =>
            {
                var name = entry.Text("name");
                var kind = entry.Text("kind");
                var path = Path.Combine(place.DiskPath, name);
                if (kind == "file" && FilePlace.IsArchive(name)) kind = "archive";
                entry.TryGetProperty("label", out var label);
                FilePlace? opens = kind switch
                {
                    "dir" => new(path), "archive" => new(path, ""), _ => null
                };
                bool isFile = kind is "file" or "archive";
                var remote = isFile ? sources.GetValueOrDefault(path) : null;
                var product = isFile ? remote?.Product ?? entry.Text("unityProduct") : "";
                var library = isFile && product == "" && name == Path.GetFileName(path)
                    ? LibraryFileSource.Read(path, entry, listing) : null;
                if (opens != null && library != null) opens = opens with { LibrarySource = library };
                return new FileChild(name, kind, isFile ? SizeOf(entry) : null, opens, label,
                    product, remote, library);
            }).ToArray();
        }

        // ZIP indices often omit explicit parent directories. Keep names case
        // sensitive, and prefer a directory if a file has the same name.
        var prefix = place.Inner.Length == 0 ? "" : place.Inner + "/";
        var children = new Dictionary<string, FileChild>(StringComparer.Ordinal);
        foreach (var entry in entries)
        {
            var path = entry.Text("path");
            if (!path.StartsWith(prefix, StringComparison.Ordinal)) continue;
            var tail = path[prefix.Length..];
            var slash = tail.IndexOf('/');
            var name = slash < 0 ? tail : tail[..slash];
            if (name.Length == 0) continue;
            bool folder = slash >= 0 || entry.Flag("dir");
            if (children.TryGetValue(name, out var prior) && (prior.Kind == "dir" || !folder)) continue;
            children[name] = folder ? new(name, "dir", null, place with { Inner = prefix + name }) :
                new(name, "file", SizeOf(entry), null);
        }
        return children.Values.OrderBy(e => e.Kind != "dir")
            .ThenBy(e => e.Name, StringComparer.Create(CultureInfo.GetCultureInfo("ja-JP"), true)).ToArray();
    }

    internal static long? SizeOf(JsonElement entry) =>
        entry.TryGetProperty("size", out var size) && size.ValueKind == JsonValueKind.Number &&
        size.TryGetInt64(out var bytes) ? bytes : null;
}

internal readonly record struct FileSearchHit(string Product, string Name, bool Folder, string? Edition);
internal sealed record FileNavigation(FilePlace Target, int Delta = 0, bool Reload = false, string? LocalProduct = null);

// One session per library. The initial root follows selection until the user
// chooses a location. A redraw must not turn that choice into a product link.
internal sealed class FileSessionState
{
    internal readonly FileHistory History = new();
    private (string Id, string Label)? baseline;
    internal event Action? BaselineChanged;
    internal (string Id, string Label)? Baseline
    {
        get => baseline;
        set
        {
            if (baseline == value) return;
            baseline = value;
            BaselineChanged?.Invoke();
        }
    }
    internal FileNavigation? Pending { get; private set; }
    internal bool ShowProducts { get; private set; }
    private bool browsing;
    private HashSet<FileSearchHit> searchHits = [];
    private ProjectPanelTarget? projectTarget;

    internal void FollowProducts()
    {
        Pending = null;
        browsing = false;
        ShowProducts = true;
    }

    internal void Navigate(FileNavigation request) => Pending = request;

    internal bool CanKeepListing(HashSet<FileSearchHit> hits) =>
        browsing && Pending == null && projectTarget == null && hits.SetEquals(searchHits);

    internal void Finish(FileNavigation request, bool success)
    {
        if (!ReferenceEquals(request, Pending)) return;
        Pending = null;
        if (!success) return;
        browsing = true;
        ShowProducts = false;
    }

    internal void UpdateSelection(bool selected, HashSet<FileSearchHit> hits, ProjectPanelTarget? project, bool fileTarget)
    {
        // Losing selection must not release the restrictions of a project ZIP.
        // Explicit edition, package and project changes override passive browsing.
        bool scopeChanged = !ReferenceEquals(project, projectTarget) || !hits.SetEquals(searchHits);
        projectTarget = project;
        searchHits = hits;
        if (Pending != null || !selected) ShowProducts = false;
        else if (fileTarget || scopeChanged || !browsing) FollowProducts();
    }
}

// One visit, not one path. Opening the same ZIP again starts unfiltered,
// even when another history entry points to exactly the same file.
internal sealed class FileVisit(FilePlace place)
{
    internal FilePlace Place { get; } = place;
    internal string Filter { get; private set; } = "";
    internal bool UnityOnly { get; private set; }
    internal double Offset { get; set; }
    internal int NestedCount { get; set; }
    internal int ChildCount { get; set; }

    internal void SetFilter(string value)
    {
        if (Filter == value) return;
        Filter = value;
        ResetPosition();
    }

    internal void SetUnityOnly(bool value)
    {
        if (UnityOnly == value) return;
        UnityOnly = value;
        ResetPosition();
    }

    private void ResetPosition()
    {
        Offset = 0;
        NestedCount = ChildCount = 0;
    }
}

internal sealed class FileHistory
{
    private readonly List<FileVisit> locations = [];
    private int index = -1;
    internal FileVisit Visit => locations[index];
    internal FilePlace? Current => index >= 0 ? Visit.Place : null;
    internal FilePlace? Back => index > 0 ? locations[index - 1].Place : null;
    internal FilePlace? Forward => index + 1 < locations.Count ? locations[index + 1].Place : null;

    // Do not advance the cursor when a drive disappears or a read fails.
    internal void Commit(FilePlace place, int delta = 0)
    {
        if (delta != 0)
        {
            index += delta;
            // A freshly resolved location can have a different stamp or scope.
            if (Visit.Place != place) locations[index] = new(place);
            return;
        }
        if (place == Current) return;
        locations.RemoveRange(index + 1, locations.Count - index - 1);
        locations.Add(new(place));
        if (locations.Count > 100) locations.RemoveAt(0);
        index = locations.Count - 1;
    }
}
