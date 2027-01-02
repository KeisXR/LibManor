using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace LibManor;

// Shared by the set library and panel for a single library snapshot.
internal sealed class SetBrowseIndex
{
    private static readonly StringComparer SetNames = StringComparer.Create(CultureInfo.GetCultureInfo("ja-JP"), false);
    private readonly ILookup<string, Asset> products;
    private readonly Dictionary<AssetSet, string> text = [];
    private readonly AssetSet[] browse;
    private readonly AssetSet[] recent;

    private static IOrderedEnumerable<AssetSet> StableOrder(IOrderedEnumerable<AssetSet> sets) =>
        sets.ThenByDescending(s => s.Created).ThenBy(s => s.Name, SetNames).ThenBy(s => s.Id, StringComparer.Ordinal);

    internal static IOrderedEnumerable<AssetSet> BrowseOrder(IEnumerable<AssetSet> sets) =>
        StableOrder(sets.OrderByDescending(s => s.Pinned));

    internal static string GenreLabel(Asset? item) =>
        item?.Genre is { Length: > 0 } label && label != "未分類" ? label : "未設定";

    // A replacement is one edit of the complete record, not remove + append.
    // Never invalidate a missing sibling or reorder files hidden by a filter.
    internal static string[]? ReplaceRecordedFile(string[] recorded, string oldName, string replacement)
    {
        int index = Array.IndexOf(recorded, oldName);
        if (index < 0 || Array.LastIndexOf(recorded, oldName) != index ||
            string.IsNullOrWhiteSpace(replacement) || recorded.Contains(replacement, StringComparer.Ordinal)) return null;
        var updated = recorded.ToArray();
        updated[index] = replacement;
        return updated;
    }

    // Only the Sets tab groups entries. Keep the insertion indices of the
    // adjacent visible entries for MoveSetProduct, which uses the flat list.
    internal sealed record GenreEntry(string Id, string Genre, int HeadingCount, int Above, int Below);

    internal static GenreEntry[] GroupEntries(LibraryState state, ILookup<string, Asset> products, string[] ids)
    {
        var genres = state.AssetGenres.Concat(state.WorldGenres).Distinct(StringComparer.Ordinal).ToArray();
        int Rank(string label)
        {
            if (label == "未設定") return genres.Length + 1;
            int index = Array.IndexOf(genres, label);
            return index < 0 ? genres.Length : index;
        }
        var groups = ids.Select((id, index) => (Id: id, Index: index))
            .GroupBy(entry => GenreLabel(products[entry.Id].FirstOrDefault()))
            .OrderBy(group => Rank(group.Key)).ThenBy(group => group.Key, SetNames);
        var rows = new List<GenreEntry>(ids.Length);
        foreach (var group in groups)
        {
            var entries = group.ToArray();
            for (int i = 0; i < entries.Length; i++)
                rows.Add(new(entries[i].Id, group.Key, i == 0 ? entries.Length : 0,
                    i > 0 ? entries[i - 1].Index : -1, i + 1 < entries.Length ? entries[i + 1].Index : -1));
        }
        return rows.ToArray();
    }

    internal IEnumerable<Asset> Products(AssetSet set) => set.Ids.SelectMany(id => products[id]);

    internal SetBrowseIndex(LibraryState state, ILookup<string, Asset>? catalog = null)
    {
        products = catalog ?? state.Items.Concat(state.Worlds).ToLookup(a => a.Id);
        var avatars = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
        var names = state.Sets.ToDictionary(s => s.Id, s => s.Name);
        browse = BrowseOrder(state.Sets).ToArray();
        // Recent uses the edit timestamp, with no pin preference even on ties.
        recent = StableOrder(state.Sets.OrderByDescending(s => s.Updated)).ToArray();
        foreach (var set in state.Sets)
        {
            var parts = new List<string> { set.Name };
            parts.AddRange(set.Tools.Select(tool => tool.Name));
            if (set.AvatarIds.Length == 0) parts.Add("汎用");
            foreach (var id in set.AvatarIds)
            {
                parts.Add(id);
                parts.Add(avatars.GetValueOrDefault(id, "未登録"));
            }
            foreach (var folder in set.Folders)
            {
                parts.Add(folder.Name);
                if (folder.ParentId is { } parent && names.TryGetValue(parent, out var name)) parts.Add(name);
            }
            // Ids includes folder members, including products absent from this catalog.
            parts.AddRange(set.Ids);
            foreach (var item in Products(set))
            {
                parts.Add(item.Title);
                parts.Add(item.Shop);
            }
            parts.AddRange(set.RecordedNames());
            text[set] = Workspace.Fold(string.Join("\n", parts));
        }
    }

    internal AssetSet[] Filter(string query, int tab = 0, string target = "")
    {
        var terms = Workspace.Fold(query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        bool Matches(AssetSet set)
        {
            if (tab == 1 && !set.Pinned) return false;
            if (tab == 3 || target == "*")
            {
                if (set.AvatarIds.Length != 0) return false;
            }
            else if (target.Length > 0 && !set.AvatarIds.Contains(target)) return false;
            return terms.Length == 0 || terms.All(text[set].Contains);
        }
        return (tab == 2 ? recent : browse).Where(Matches).ToArray();
    }
}
