using System.Collections.Generic;
using System.Linq;

namespace LibManor;

// Mirror the host's post-change section for display across reloads. Only the
// host can restore the previous entries, using its one-use session revision.
internal sealed class SetEditUndo
{
    private readonly LibraryClient owner;
    private readonly string? folderId;
    private readonly (string Id, string[] Files)[] entries;
    internal string SetId { get; }
    internal string Message { get; }
    internal ulong Revision { get; }

    private SetEditUndo(LibraryClient owner, string setId, string? folderId, string message, ulong revision,
        string[] ids, Dictionary<string, string[]> files)
    {
        this.owner = owner;
        this.folderId = folderId;
        SetId = setId;
        Message = message;
        Revision = revision;
        entries = ids.Select(id => (id, files.GetValueOrDefault(id)?.ToArray() ?? [])).ToArray();
    }

    private static (string[] Ids, Dictionary<string, string[]> Files)? Section(AssetSet set, string? folderId)
    {
        if (set.ReadOnly) return null;
        if (folderId == null) return (set.RootIds, set.FilesByProduct);
        if (folderId.Length == 0 || set.Folders.FirstOrDefault(f => f.Id == folderId) is not { } folder) return null;
        return (folder.Ids, folder.FilesByProduct);
    }

    internal static SetEditUndo? Capture(LibraryClient owner, LibraryState state, string? folderId, string message)
    {
        if (state.ChangedId is not { Length: > 0 } id || state.UndoRevision is not { } revision ||
            state.Sets.FirstOrDefault(s => s.Id == id) is not { } set ||
            Section(set, folderId) is not { } section) return null;
        return new(owner, id, folderId, message, revision, section.Ids, section.Files);
    }

    internal bool Matches(LibraryClient owner, AssetSet set, string? folderId)
    {
        if (!ReferenceEquals(this.owner, owner) || set.Id != SetId || folderId != this.folderId ||
            Section(set, folderId) is not { } section || section.Ids.Length != entries.Length) return false;
        for (int i = 0; i < entries.Length; i++)
        {
            var (id, files) = entries[i];
            if (id != section.Ids[i] || !files.SequenceEqual(section.Files.GetValueOrDefault(id) ?? [])) return false;
        }
        return true;
    }
}
