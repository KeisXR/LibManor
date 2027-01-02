using System;
using System.Linq;

namespace LibManor;

// A protected set may contain structures this client does not understand.
// Use the exact entry, never infer a choice from the product's other files.
internal static class ReadOnlySetFile
{
    internal static AssetFile? Resolve(AssetSet set, string? folderId, Asset item, LibrarySearch.SetFiles? selection)
    {
        if (!set.ReadOnly || string.IsNullOrWhiteSpace(set.Id) || string.IsNullOrWhiteSpace(item.Id) ||
            selection == null || selection.SetId != set.Id || selection.FolderId != folderId ||
            folderId != null && (string.IsNullOrWhiteSpace(folderId) || set.Folders.Count(f => f.Id == folderId) != 1) ||
            set.IdsIn(folderId).Count(id => id == item.Id) != 1 ||
            set.FilesFor(folderId, item.Id) is not [var name] || string.IsNullOrWhiteSpace(name) ||
            selection.Resolve([set], item)?.File != name) return null;
        bool Matches(string candidate) => string.Equals(candidate, name, StringComparison.OrdinalIgnoreCase);
        if (item.FolderNames.Any(Matches) || item.Files.Count(Matches) > 1) return null;
        return item.FileDetails.Where(f => Matches(f.Name)).Take(2).ToArray() is
            [{ Status: "保存済み", SharedName: false, SharedEditions.Length: 0 } file] && file.Name == name ? file : null;
    }
}
