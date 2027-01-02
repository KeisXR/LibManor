using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

// Display metadata comes from the library. Every command and every return
// target still uses the original row from the current host listing.
internal sealed class DownloadChoices
{
    internal enum Kind { Available, Missing, Previous }
    internal sealed record Row(JsonElement File, Kind Group, bool IsNew, long? Bytes);
    internal sealed record Section(Kind Group, Row[] Rows)
    {
        internal bool Fold => Group == Kind.Previous || Group == Kind.Missing && Rows.Length >= 4;
    }

    private readonly string title;
    private readonly Row[] rows;

    internal DownloadChoices(Asset item, JsonElement[] files)
    {
        title = item.Title;
        var catalog = new Dictionary<(string Name, string Variation), AssetFile>();
        foreach (var group in item.FileDetails.GroupBy(f => f.Name, StringComparer.OrdinalIgnoreCase))
        {
            if (group.Take(2).ToArray() is not [var detail]) continue;
            if (!detail.SharedName) catalog[(detail.Name, detail.Variation)] = detail;
            else
            {
                foreach (var edition in detail.Editions())
                    catalog[(edition.Name, edition.Variation)] = edition;
            }
        }
        var counts = files.ToLookup(f => (Workspace.Fold(f.Text("file")), Workspace.Fold(f.Text("variation"))));
        AssetFile? Hint(JsonElement file)
        {
            string name = file.Text("file"), variation = file.Text("variation");
            if (file.Flag("localOnly") || file.Flag("ambiguous") ||
                counts[(Workspace.Fold(name), Workspace.Fold(variation))].Count() != 1) return null;
            return catalog.GetValueOrDefault((name, variation));
        }

        rows = files.Select(file =>
        {
            var hint = Hint(file);
            var group = !FileActionFilter.InScope(file, FileActionScope.Missing) ? Kind.Available :
                hint?.Superseded == true ? Kind.Previous : Kind.Missing;
            return new Row(file, group, hint?.IsNew == true, hint?.Bytes);
        }).OrderBy(row => row.Group).ThenByDescending(row => row.IsNew)
            .ThenByDescending(row => ulong.TryParse(row.File.Text("downloadId"), out var id) ? id : 0UL)
            .ThenBy(row => row.File.Text("file"), StringComparer.Ordinal).ToArray();
    }

    internal Section[] Filter(LibrarySearch query, bool missingOnly) => rows
        .Where(row => (!missingOnly || row.Group != Kind.Available) &&
            FileActionFilter.Matches(row.File, query, FileActionScope.All, title))
        .GroupBy(row => row.Group).Select(group => new Section(group.Key, group.ToArray())).ToArray();

    // Consult the catalog for products beyond the first page. Never combine
    // two different editions to satisfy the same search.
    internal static bool MightMatch(Asset item, LibrarySearch query)
    {
        if (query.Terms.Length == 0 || query.Matches(item.Title)) return true;
        bool Matches(string name, string variation) => query.Matches(item.Title + "\n" + name + "\n" + variation);
        return item.FileDetails.Any(file => file.SharedName
            ? file.SharedVariations.Any(v => Matches(file.Name, v)) : Matches(file.Name, file.Variation)) ||
            item.Files.Any(name => Matches(name, "")) || item.FileDetails.Length == 0;
    }
}
