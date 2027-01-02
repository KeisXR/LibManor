using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

internal sealed record UnlinkedProduct(string Id, string Title, string Shop)
{
    internal string Label => $"{Title}　{Shop}　{Id}";

    internal static UnlinkedProduct[] Options(JsonElement managed) =>
        managed.EnumerateArray().Where(p => !p.Flag("excluded") && p.Text("boothId").Length > 0)
            .Select(p => new UnlinkedProduct(p.Text("boothId"), p.Text("title"), p.Text("shop"))).ToArray();

    internal static UnlinkedProduct[] Search(UnlinkedProduct[] options, string query, int offset = 0, int limit = UnlinkedPicker.Limit)
    {
        var search = new LibrarySearch(query);
        return options.Where(p => search.Terms.Length == 0 || search.Matches(p.Label)).Skip(offset).Take(limit).ToArray();
    }
}

// Keep only the user's draft for this file. A refresh can reorder the
// products, so a ComboBox index must never identify the previous selection.
internal sealed class UnlinkedPicker
{
    internal const int Limit = 30;
    internal bool Expanded { get; set; }
    internal string Query { get; private set; } = "";
    internal int Offset { get; private set; }
    internal UnlinkedProduct? Selected { get; set; }
    internal bool HasNext { get; private set; }

    internal UnlinkedProduct[] Page(UnlinkedProduct[] options, string text, int offset)
    {
        var matches = UnlinkedProduct.Search(options, text, offset, Limit + 1);
        if (matches.Length == 0 && offset > 0) return Page(options, text, 0);
        HasNext = matches.Length > Limit;
        var visible = HasNext ? matches[..Limit] : matches;
        if (Query != text || Offset != offset || !visible.Contains(Selected)) Selected = null;
        Query = text;
        Offset = offset;
        return visible;
    }
}

internal sealed record UnlinkedEntry(string Path, string Name, bool Folder, long Size, string Candidate)
{
    internal bool IsPackage => !Folder && Name.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase);

    internal JsonObject OpenRequest(string operation) => new()
    {
        ["op"] = operation, ["path"] = Path,
        ["unlinked"] = new JsonObject { ["filename"] = Name, ["size"] = Size, ["isDir"] = Folder }
    };

    // A candidate is a suggestion only. After linking, resolve the exact
    // path again against the chosen product before offering a Unity action.
    internal FilePanelSource? UnitySource(string product, JsonElement files)
    {
        if (Folder || files.ValueKind != JsonValueKind.Array ||
            files.EnumerateArray().Where(f => f.Text("path") == Path).Take(2).ToArray() is not [var row] ||
            row.Text("file") != Name || UnitySourceChoice.VerifiedBytes(row) is long bytes && bytes != Size)
            return null;
        return FilePanelSource.Capture(product, row);
    }
}

internal sealed record UnlinkedPage(long Offset, long Total, UnlinkedEntry[] Files)
{
    internal const int Limit = 100;
    internal long Previous => Math.Max(0, Offset - Limit);
    internal long Next => Offset + Files.Length;
    internal long Last => Math.Max(0, Total - 1) / Limit * Limit;
    internal UnlinkedEntry[] Filter(string query)
    {
        var search = new LibrarySearch(query);
        return search.Terms.Length == 0 ? Files : Files.Where(f => search.Matches(f.Name + " " + f.Path)).ToArray();
    }
    internal bool StillListed(UnlinkedEntry entry) =>
        Files.Where(f => f.Path == entry.Path).Take(2).ToArray() is [var current] && entry == current;

    internal static UnlinkedPage Read(long offset, JsonElement page) =>
        new(offset, page.Number("total"), page.Rows("files").Select(file =>
            new UnlinkedEntry(file.Text("path"), file.Text("filename"), file.Flag("isDir"),
                file.Number("size"), file.Text("candidateProductId"))).ToArray());
}
