using System;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal enum FileActionScope { All, Local, Unity, Missing }

// Selection keys only. Never carry a host row, local path, timestamp, launch
// permission or callback through the navigation stacks.
internal sealed record FileReviewReturn(string Id, string Title, DownloadIdentity? Anchor,
    FileReviewKey[] Keys, string[] Folders, ProjectPanelTarget? Project, string Query, FileActionScope Scope,
    string? DestinationId = null)
{
    internal JsonElement[] Resolve(JsonElement[] fresh)
    {
        // The empty state is a whole-product lookup. New file data may have
        // arrived while pairing. A scoped edition must never become unscoped.
        if (Anchor == null && Keys.Length == 0) return fresh;
        var index = fresh.ToLookup(f => FileReviewKey.From(Id, f));
        var result = Keys.Select(key => index[key].Take(2).ToArray()).ToArray();
        if (Anchor == null || Anchor.Id != Id || Keys.Distinct().Count() != Keys.Length ||
            Keys.Count(key => key.Identity == Anchor) != 1 || result.Any(rows => rows.Length != 1) ||
            Anchor.DownloadId.Length > 0 && fresh.Count(f => f.Text("downloadId") == Anchor.DownloadId) != 1 ||
            index[new FileReviewKey(Anchor, false)].Any(f => f.Flag("ambiguous")))
            throw new InvalidOperationException("配布ファイルが変わりました。商品の配布ファイルから版を選び直してください。");
        return result.Select(rows => rows[0]).ToArray();
    }
}

internal sealed record FileReviewKey(DownloadIdentity Identity, bool LocalOnly)
{
    internal static FileReviewKey From(string id, JsonElement file) =>
        new(DownloadIdentity.From(id, file), file.Flag("localOnly"));
}

// A navigation entry must not keep a path, stamp or a previous host response.
internal sealed record FilePanelTarget(string Id, string Name, FileActionScope Scope = FileActionScope.All,
    bool Preview = false, DownloadIdentity? Download = null, FileEdition? Preferred = null)
{
    internal JsonElement? DownloadRow(JsonElement[] files) =>
        Download is { } target && target.Id == Id && target.Resolve(files, out var row) != DownloadMatch.Changed
            ? row : null;

    internal JsonElement? Archive(JsonElement listing)
    {
        if (!Preview || Preferred?.Resolve(listing) is not { } file ||
            !FileActionFilter.Matches(file, new LibrarySearch(Name), Scope, Preferred.Title)) return null;
        return file;
    }
}

// Visibility only. The action still uses the original host row and rechecks
// the file and destination independently of this filter.
internal static class FileActionFilter
{
    internal static bool Matches(JsonElement file, string query, FileActionScope scope) =>
        InScope(file, scope) && MatchesName(file.Text("file") + "\n" + file.Text("variation"), query);

    internal static bool Matches(JsonElement file, LibrarySearch query, FileActionScope scope, string title) =>
        InScope(file, scope) && (query.Terms.Length == 0 ||
            query.Matches(title + "\n" + file.Text("file") + "\n" + file.Text("variation")));

    // Multi-selection uses the current snapshot. Only a row with an unambiguous
    // local shortcut belongs in the Unity filter. No remote probes per product.
    internal static bool InScope(SelectedFile row, FileActionScope scope, Func<string, bool> supported) => scope switch
    {
        FileActionScope.All => true,
        FileActionScope.Local => row.File?.Status is "保存済み" or "一部あり",
        FileActionScope.Unity => row.Direct(supported),
        FileActionScope.Missing => row.File?.Status == "未取得",
        _ => false
    };

    internal static bool InScope(JsonElement file, FileActionScope scope)
    {
        if (file.ValueKind != JsonValueKind.Object) return false;
        string name = file.Text("file");
        string path = file.Text("path");
        string stamp = file.Text("stamp");
        bool local = path.Length > 0 && stamp.Length > 0;
        return scope switch
        {
            FileActionScope.All => true,
            FileActionScope.Local => local,
            FileActionScope.Unity => (local && file.Flag("canUnityOpen")) ||
                (file.Flag("copyAllowed") && ProjectTransfer.IsRemoteSource(file)),
            // A stale registration or an unreachable share needs a recheck.
            // The host omits remoteState when remote storage isn't in use.
            FileActionScope.Missing => name.Length > 0 && path.Length == 0 && stamp.Length == 0 &&
                !file.Flag("saved") && !file.Flag("localOnly") &&
                file.Text("remoteState") is "" or "missing" &&
                file.Text("remotePath") == "" && file.Text("remoteStamp") == "",
            _ => false
        };
    }

    internal static bool MatchesName(string text, string query)
    {
        if (string.IsNullOrWhiteSpace(query)) return true;
        var folded = Workspace.Fold(text);
        return Workspace.Fold(query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries).All(folded.Contains);
    }
}
