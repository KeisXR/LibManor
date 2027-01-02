using System;
using System.Collections.Generic;
using System.Linq;

namespace LibManor;

internal sealed class SetDestination(AssetSet set, AssetSetFolder? folder, string avatars, string[] selected)
{
    internal AssetSet Set { get; } = set;
    internal AssetSetFolder? Folder { get; } = folder;
    internal string? FolderId => Folder?.Id;
    internal string Title => Folder?.Name ?? Set.Name;
    internal string Subtitle { get; } = folder == null ? avatars : $"{set.Name} ／ {avatars}";
    internal string SearchText { get; } = Workspace.Fold($"{set.Name} {folder?.Name} {avatars}");

    // Compute only for displayed destinations. Ids includes the entire set,
    // whereas each folder and the root have independent file selections.
    private string[]? missing;
    internal string[] MissingIds => missing ??= selected.Except(Folder?.Ids ?? Set.RootIds).ToArray();
    internal bool Added => MissingIds.Length == 0;
}

internal sealed class SetDestinations
{
    private readonly List<SetDestination> rows = [];
    internal int Count => rows.Count;

    internal SetDestinations(LibraryState state, IEnumerable<Asset> selected, string? excludeSetId = null)
    {
        var ids = selected.Select(a => a.Id).Distinct().ToArray();
        var names = state.Avatars.ToDictionary(a => a.Id, a => a.Name);
        // Without an editing or avatar preference this gives comparePinnedSets
        // order, including every writable set instead of just the shortcuts.
        foreach (var set in Workspace.DropTargets(state.Sets, null, null, [], limit: state.Sets.Length))
        {
            if (set.Id == excludeSetId) continue;
            var avatars = set.AvatarIds.Length == 0 ? "汎用"
                : string.Join("、", set.AvatarIds.Select(id => names.GetValueOrDefault(id, id)));
            rows.Add(new(set, null, avatars, ids));
            foreach (var folder in set.Folders) rows.Add(new(set, folder, avatars, ids));
        }
    }

    // An editing folder is a distinct destination. If it disappeared, never
    // fall back to its parent, an identically named folder or the first pin.
    internal SetDestination? EditingTarget(string? setId, string? folderId)
    {
        if (setId == null) return null;
        var current = rows.FirstOrDefault(row => row.Set.Id == setId && row.FolderId == folderId);
        return current is { Added: false } ? current : null;
    }

    internal SetDestination[] Filter(string query)
    {
        var terms = Workspace.Fold(query).Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        return terms.Length == 0 ? rows.ToArray() : rows.Where(row => terms.All(row.SearchText.Contains)).ToArray();
    }
}
