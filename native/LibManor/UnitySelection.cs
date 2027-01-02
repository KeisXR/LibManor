using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// A set can refer to the same archive from multiple folders. The plan comes
// from Rust; display paths never stand in for its file identity or eligibility.
internal sealed class UnitySelection
{
    internal sealed record Package(string Product, string Title, string PathKey, string Path,
        string File, string Entry, bool Recommended)
    {
        internal string Label => Entry.Length > 0 ? Entry : File;
        internal string EntryName { get; init; } = File;
        internal bool ShowEntryPath { get; set; }
        internal bool Selected { get; set; } = Recommended;
    }
    internal sealed record Group(string Product, string Title, string Status, string Reason, Package[] Packages)
    {
        internal bool Ambiguous => Status == "要確認" || Packages.Length > 1;
        internal bool DuplicateEntryNames { get; } = Packages.Select(p => p.EntryName.Trim())
            .Distinct(StringComparer.OrdinalIgnoreCase).Count() < Packages.Length;
        internal bool Duplicate { get; set; }
        internal string[] Recorded { get; set; } = [];
        internal string[] MissingRecorded { get; set; } = [];
        internal bool Matches(LibrarySearch search)
        {
            if (search.Terms.Length == 0) return true;
            var fields = new[] { Title, Product, Reason }.Concat(Recorded)
                .Concat(Packages.SelectMany(p => new[] { p.File, p.EntryName, p.Entry }));
            return search.Matches(string.Join("\n", fields));
        }
    }
    internal sealed record Summary(Package[] Ordered, int ProductCount, int FileCount, int HiddenCount, string LimitMessage);
    internal readonly Group[] Groups;
    internal readonly Package[] All;
    internal readonly string[] Statuses;
    internal int DuplicateCount { get; private set; }

    internal UnitySelection(JsonElement plan)
    {
        var seen = new HashSet<(string, string)>();
        var groups = new List<Group>();
        foreach (var product in plan.Rows("items"))
        {
            string id = product.Text("boothId"), title = product.Text("title"), status = product.Text("status");
            if (string.IsNullOrWhiteSpace(title)) title = "商品 #" + id;
            var packages = new List<Package>();
            bool duplicate = false;
            foreach (var file in product.Rows("files"))
            {
                var key = file.Text("pathKey");
                if (key.Length == 0 || file.Text("path").Length == 0 || id.Length == 0)
                    throw new InvalidOperationException("セットのファイルを特定できません。候補を読み直してください。");
                foreach (var entry in file.Rows("entries"))
                {
                    string path = entry.Text("entry"), name = entry.Text("name");
                    if (!seen.Add((key, path))) { duplicate = true; continue; }
                    if (string.IsNullOrWhiteSpace(name))
                        name = path.Length > 0 ? path[(path.LastIndexOf('/') + 1)..] : file.Text("name");
                    packages.Add(new(id, title, key, file.Text("path"), file.Text("name"),
                        path, status == "ready" && entry.Flag("selected")) { EntryName = name });
                }
            }
            string label = status switch
            {
                "ready" => "送信候補", "installed" => "導入済み", "missing" => "未取得",
                "unknown" => "判定不能", _ => "要確認"
            };
            var group = new Group(id, title, label, duplicate && packages.Count == 0
                ? "同じファイルを別の商品にまとめました。" : product.Text("reason"), packages.ToArray());
            foreach (var p in group.Packages)
                // Rust already uses the full path as the label for ambiguous
                // names inside one archive. Don't print the same path twice.
                p.ShowEntryPath = p.Entry.Length > 0 && p.Entry != p.EntryName &&
                    (group.DuplicateEntryNames || p.Entry.Contains('/'));
            groups.Add(group);
        }
        Groups = groups.ToArray();
        All = Groups.SelectMany(g => g.Packages).ToArray();
        Statuses = new[] { "送信候補", "要確認", "判定不能", "導入済み", "未取得" }
            .Where(status => Groups.Any(g => g.Status == status)).ToArray();
    }

    // The Rust plan already merges products across set locations. Use the
    // source set only for labels, including recorded editions without a match.
    internal void Annotate(AssetSet set)
    {
        var duplicates = set.RootIds.Concat(set.Folders.SelectMany(f => f.Ids))
            .GroupBy(id => id).Where(g => g.Count() > 1).Select(g => g.Key).ToHashSet();
        DuplicateCount = duplicates.Count;
        var recorded = set.FilesByProduct.Concat(set.Folders.SelectMany(f => f.FilesByProduct))
            .GroupBy(pair => pair.Key).ToDictionary(g => g.Key, g => g.SelectMany(pair => pair.Value)
                .Select(name => name.Trim()).Where(name => name.Length > 0).Distinct(StringComparer.OrdinalIgnoreCase).ToArray());
        var available = All.ToLookup(p => p.Product, p => p.File.Trim());
        foreach (var group in Groups)
        {
            group.Duplicate = duplicates.Contains(group.Product);
            group.Recorded = recorded.GetValueOrDefault(group.Product) ?? [];
            group.MissingRecorded = group.Recorded.Except(available[group.Product], StringComparer.OrdinalIgnoreCase).ToArray();
        }
    }

    // The set picker filters whole products, so checking one edition still
    // leaves its alternatives in view. Never match the local source path.
    internal Group[] FilterProducts(string query, string? status, bool selectedOnly)
    {
        var search = new LibrarySearch(query);
        return Groups.Where(g => (status == null || g.Status == status) &&
            (!selectedOnly || g.Packages.Any(p => p.Selected)) && g.Matches(search)).ToArray();
    }

    // The filtered groups share the original package objects. Hidden checks
    // are still included in the count and final review.
    internal Group[] Filter(string query, string? status, bool selectedOnly)
    {
        var search = new LibrarySearch(query);
        var matches = new List<Group>();
        foreach (var group in Groups)
        {
            if (status != null && group.Status != status) continue;
            bool title = search.Terms.Length == 0 || search.Matches(group.Title);
            var packages = group.Packages.Where(p => (!selectedOnly || p.Selected) &&
                (title || search.Matches(p.Title + " " + p.File + " " + p.Label))).ToArray();
            if (packages.Length != 0 || (!selectedOnly && title && group.Packages.Length == 0))
                matches.Add(group with { Packages = packages });
        }
        return matches.ToArray();
    }

    // GroupBy preserves the first selected occurrence of each file and the
    // order within it, even when the same archive appears in separate folders.
    private (IGrouping<(string, string), Package>[] Files, string LimitMessage) SelectedFiles()
    {
        var files = All.Where(p => p.Selected).GroupBy(p => (p.Product, p.PathKey)).ToArray();
        bool overLimit = files.Length > 100 || files.Sum(f => f.Count()) > 256;
        return (files, overLimit ? "1回につき配布ファイル100件、パッケージ256件まで選べます。" : "");
    }

    internal Summary Summarize(Group[] visible)
    {
        var (files, limit) = SelectedFiles();
        var ordered = files.SelectMany(f => f).ToArray();
        int shown = visible.Sum(g => g.Packages.Count(p => p.Selected));
        return new(ordered, ordered.Select(p => p.Product).Distinct(StringComparer.Ordinal).Count(),
            files.Length, Math.Max(0, ordered.Length - shown), limit);
    }

    // Never substitute an edition just because the display name still matches.
    internal void RestoreChoices(UnitySelection previous)
    {
        var keep = previous.All.Where(p => p.Selected).Select(p => (p.Product, p.PathKey, p.Entry)).ToHashSet();
        foreach (var p in All) p.Selected = keep.Contains((p.Product, p.PathKey, p.Entry));
    }

    internal (JsonArray Files, string[] Names) Request()
    {
        var (selected, limit) = SelectedFiles();
        if (selected.Length == 0) throw new InvalidOperationException("渡すパッケージを選んでください。");
        if (limit.Length > 0) throw new InvalidOperationException(limit);
        var files = new JsonArray();
        var labels = new List<string>();
        foreach (var group in selected)
        {
            var first = group.First();
            files.Add(new JsonObject { ["boothId"] = first.Product, ["path"] = first.Path,
                ["entries"] = ProjectTransfer.Values(group.Select(p => p.Entry)) });
            labels.AddRange(group.Select(p => p.Title + "　" + p.File + (p.Entry.Length == 0 ? "" : "　" + p.Entry)));
        }
        return (files, labels.ToArray());
    }
}
