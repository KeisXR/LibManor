using System;
using System.Collections.Generic;
using System.Linq;

namespace LibManor;

// The library snapshot is replaced after a download. Keep user choices, never
// file handles, action callbacks or results from the previous snapshot.
internal sealed class ActivityView
{
    public string Query = "", Year = "", Status = "", Avatar = "";
    public int Tab, Sort, Offset;
    public string? ReturnKey;
    public bool Filters { get; set; }
    public double Scroll;
    public int FilterCount => (Year == "" ? 0 : 1) + (Status == "" ? 0 : 1) + (Avatar == "" ? 0 : 1);
    internal HashSet<string> Expanded { get; private set; } = new(StringComparer.Ordinal);

    internal ActivityView Snapshot()
    {
        var copy = (ActivityView)MemberwiseClone();
        copy.Expanded = new(Expanded, StringComparer.Ordinal);
        return copy;
    }

    internal int RestorePage(string[] ids, int pageSize)
    {
        int index = ReturnKey == null ? -1 : Array.IndexOf(ids, ReturnKey);
        if (index < 0) ReturnKey = null;
        int offset = (index >= 0 ? index : Math.Min(Offset, Math.Max(0, ids.Length - 1))) / pageSize * pageSize;
        if (offset != Offset) Scroll = 0;
        return offset;
    }
}

internal sealed record InventoryFiles(AssetFile[] Files, string[] Folders)
{
    internal int Count => Files.Length + Folders.Length;

    // Keep the shortcut and the visible filename together even if the first
    // catalog entry is unavailable. The expander retains the original order.
    internal string? SavedEditionSummary(Func<string, bool> supported)
    {
        if (Count < 2 || Files.Where(f => supported(f.Name) && f.Status is "保存済み" or "一部あり")
            .Take(2).ToArray() is not [{ IsEdition: true, Status: "保存済み" } saved]) return null;
        return $"{saved.Variation}　{saved.Name}　保存済み　ほか {Count - 1:N0}件";
    }

    internal string Summary()
    {
        static string Label(AssetFile file) => file.IsEdition ? $"{file.Name}（{file.Variation}）" : file.Name;
        var names = Files.Select(Label).Concat(Folders.Select(folder => folder + "（フォルダ）"));
        return Count > 2 ? $"{names.First()}　ほか {Count - 1:N0}件" : string.Join("、", names);
    }

    // A folder and an archive can share the same name. Keep the two kinds
    // separate, and never widen an unresolved file search to the whole item.
    internal static InventoryFiles Resolve(Asset item, ExplorerEntry[] entries, bool wholeProduct)
    {
        if (!wholeProduct && entries.Length == 0) return new([], []);
        var files = SelectedFile.FromScope(item, wholeProduct ? [] : entries)
            .Select(row => row.File).OfType<AssetFile>().ToArray();
        if (wholeProduct) return new(files, item.FolderNames);
        var dirs = entries.Where(e => e.Folder).Select(e => e.Name).ToHashSet(StringComparer.Ordinal);
        return new(files, item.FolderNames.Where(dirs.Contains).ToArray());
    }
}
