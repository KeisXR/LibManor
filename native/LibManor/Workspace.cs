using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text;

namespace LibManor;

public enum AssetScope { All, Recent, Missing, Saved, Updated, Manual }
public enum AssetSort { Title, Shop, Recent }

// Extended selection can raise both ItemClick and SelectionChanged for one
// gesture. Only the click identifies the requested end of a backwards range.
internal sealed class ExplorerGesture(bool toggle, bool range)
{
    internal string? Clicked { get; set; }
    internal string? Changed { get; set; }

    internal void Apply(Workspace workspace, IEnumerable<string> nativeSelection)
    {
        if (Clicked != null)
        {
            workspace.Select(Clicked, toggle, range);
            return;
        }
        // Accessibility selection can arrive without an ItemClick. A Ctrl
        // deselection still establishes an anchor outside the selected set.
        var anchor = range ? workspace.SelectionAnchor ?? Changed : Changed;
        workspace.RestoreSelection(nativeSelection, anchor);
    }
}

/// <summary>アセット、ワールド、開いたセットで検索・選択を独立して保持する。</summary>
public sealed class Workspace
{
    private sealed class Page
    {
        public string LinkId = "";
        public string Genre = "";
        public string Avatar = "";
        public string Query = "";
        public AssetScope Scope;
        public AssetSort Sort;
        public readonly HashSet<string> Checked = new();
        public string? Anchor;
    }

    private static readonly StringComparer Japanese = StringComparer.Create(
        CultureInfo.GetCultureInfo("ja-JP"), CompareOptions.NumericOrdering);
    private readonly Page library = new();
    private readonly Page worlds = new();
    private readonly List<string> recent = [];
    private Page origin;
    private Page page;
    private sealed class SearchRow(Asset item)
    {
        internal readonly Asset Item = item;
        internal readonly string Basic = Fold(string.Join("\n",
            [item.Title, item.Shop, item.Id, item.Genre, .. item.TargetLabels]));
        internal readonly string Files = Fold(string.Join("\n", item.Files));
        internal readonly string Extra = Fold(string.Join("\n", item.FolderNames
            .Concat(item.FileDetails.Select(f => f.EditionLabels))
            .Concat(item.FileDetails.Select(f => f.Name).Except(item.Files))));
        internal LibrarySearch.FileIndex? Index;
    }

    private Dictionary<string, SearchRow> search = new();
    private Dictionary<string, string> avatarNames = new();
    private LibrarySearch filter = new("");
    private readonly Dictionary<Asset, LibrarySearch.Product?> fileHits = [];
    private readonly Dictionary<string, long> remoteComplete = new();

    // This overlay only affects the explorer's missing filter and download
    // selection. A remote match is never a local save or an import capability.
    internal bool NeedsDownload(Asset item) => item.Missing &&
        (!State.RemoteConfigured || !remoteComplete.TryGetValue(item.Id, out long until) || until <= Environment.TickCount64);

    internal bool SetRemoteEditions(string id, long until, HashSet<(string File, string Variation)>? found)
    {
        if (!State.RemoteConfigured || !search.TryGetValue(id, out var row) || !row.Item.Missing ||
            found == null || found.Count == 0 || until <= Environment.TickCount64)
            return remoteComplete.Remove(id);

        bool matched = false;
        foreach (var file in row.Item.FileDetails)
        {
            if (file.Superseded || file.Status == "保存済み") continue;
            // A share has one slot per filename. Partial or same-name editions
            // cannot establish that every current download has been obtained.
            if (file.SharedName || file.Status != "未取得" || file.Name.Length == 0 ||
                !found.Contains((file.Name, file.Variation))) return remoteComplete.Remove(id);
            matched = true;
        }
        if (!matched) return remoteComplete.Remove(id);
        bool changed = NeedsDownload(row.Item);
        remoteComplete[id] = until;
        return changed;
    }

    internal bool ClearRemoteEditions()
    {
        if (remoteComplete.Count == 0) return false;
        remoteComplete.Clear();
        return true;
    }

    internal bool RefreshMissing()
    {
        if (Scope != AssetScope.Missing) return false;
        var previous = Visible;
        Refresh();
        return !previous.SequenceEqual(Visible);
    }

    public Workspace() => page = origin = library;
    public LibraryState State { get; private set; } = new();
    public AssetSet? CurrentSet { get; private set; }
    public bool IsWorld => CurrentSet == null && origin == worlds;
    private bool IsAssetList => CurrentSet == null && origin == library;
    internal string LinkId => page.LinkId;
    public Asset[] Source { get; private set; } = [];
    public string[] History => recent.ToArray();
    public void RestoreVisits(IEnumerable<string> ids)
    {
        recent.Clear();
        recent.AddRange(ids.Where(search.ContainsKey).Distinct().Take(100));
        Refresh();
    }
    public string[] RecentIds => recent.Intersect(Source.Select(a => a.Id)).ToArray();
    public Asset[] Visible { get; private set; } = [];
    public Asset[] Selected => Visible.Where(a => IsSelected(a.Id)).ToArray();
    public string[] SelectedIds => Visible.Where(a => IsSelected(a.Id)).Select(a => a.Id).ToArray();
    public bool IsSelected(string id) => page.Checked.Contains(id);
    internal string? SelectionAnchor => page.Anchor;

    // The snapshot is ordered by last edit. Use compareSetsStable's creation
    // order for quick destinations so adding an item doesn't reorder the menu.
    private static readonly StringComparer SetNames = StringComparer.Create(CultureInfo.GetCultureInfo("ja-JP"), false);
    internal static AssetSet[] DropTargets(IEnumerable<AssetSet> sets, string? editingId,
        string? avatarId, IEnumerable<string> compatibleIds, double width = 0, int? limit = null)
    {
        int count = limit ?? (width <= 0 || !double.IsFinite(width) ? 4 : width < 460 ? 2 : width < 680 ? 3 : 4);
        var compatible = compatibleIds.ToHashSet();
        (bool Editing, int Rank, bool Pinned, bool Matches) Priority(AssetSet set)
        {
            bool matches = avatarId == null ? set.AvatarIds.Any(compatible.Contains) : set.AvatarIds.Contains(avatarId);
            bool generic = set.AvatarIds.Length == 0;
            int rank = avatarId == null ? (set.Pinned ? 2 : matches ? 1 : 0) :
                matches && set.Pinned ? 3 : matches || generic && set.Pinned ? 2 : set.Pinned || generic ? 1 : 0;
            return (set.Id == editingId, rank, set.Pinned, matches);
        }
        return sets.Where(s => !s.ReadOnly).OrderByDescending(Priority)
            .ThenByDescending(s => s.Created).ThenBy(s => s.Name, SetNames)
            .ThenBy(s => s.Id, StringComparer.Ordinal).Take(count).ToArray();
    }

    public string Genre
    {
        get => page.Genre;
        set { if (value != page.Genre) { page.Genre = value; Refresh(); } }
    }

    public string Avatar
    {
        get => page.Avatar;
        set { if (value != page.Avatar) { page.Avatar = value; Refresh(); } }
    }

    public AssetScope Scope
    {
        get => page.Scope;
        set { if (value != page.Scope) { page.Scope = value; Refresh(); } }
    }

    public bool RecentOnly
    {
        get => Scope == AssetScope.Recent;
        set { if (value != RecentOnly) Scope = value ? AssetScope.Recent : AssetScope.All; }
    }

    // Report an actual visible reorder, not just a change to the visit history.
    public bool Visit(string id)
    {
        if (!search.ContainsKey(id) || (recent.Count > 0 && recent[0] == id)) return false;
        recent.Remove(id);
        recent.Insert(0, id);
        if (recent.Count > 100) recent.RemoveAt(100);
        if (!RecentOnly && Sort != AssetSort.Recent) return false;
        var previous = Visible;
        Refresh();
        return !previous.SequenceEqual(Visible);
    }

    public string Query
    {
        get => page.Query;
        set { if (value != page.Query) { page.Query = value; Refresh(); } }
    }

    public bool? Saved
    {
        get => Scope switch { AssetScope.Saved => true, AssetScope.Missing => false, _ => null };
        set { if (value != Saved) Scope = value switch { true => AssetScope.Saved, false => AssetScope.Missing, _ => AssetScope.All }; }
    }

    public AssetSort Sort
    {
        get => page.Sort;
        set
        {
            if (value == page.Sort) return;
            page.Sort = value;
            if (IsAssetList) library.Sort = value;
            Refresh();
        }
    }

    internal void ReplaceAvatarFilter(string from, string replacement)
    {
        foreach (var view in new[] { library, worlds, page })
            if (view.Avatar == from) view.Avatar = replacement;
        Refresh();
    }

    public void Update(LibraryState state)
    {
        if (!ReferenceEquals(State, state)) ClearRemoteEditions();
        State = state;
        // Keep one folded name list per avatar, even for items that support
        // hundreds of avatars. A duplicate sample key cannot identify a target.
        avatarNames = state.Avatars.GroupBy(state.KeyFor, StringComparer.Ordinal)
            .Where(group => group.Count() == 1).ToDictionary(group => group.Key,
                group => Fold(LibrarySearch.AvatarNames(group.First())), StringComparer.Ordinal);
        search = state.Items.Concat(state.Worlds).ToDictionary(a => a.Id, a => new SearchRow(a));
        recent.RemoveAll(id => !search.ContainsKey(id));

        if (CurrentSet is { } open)
        {
            CurrentSet = state.Sets.FirstOrDefault(s => s.Id == open.Id);
            if (CurrentSet is null) page = origin;
        }
        RefreshSource();
    }

    public void OpenSet(string setId)
    {
        CurrentSet = State.Sets.FirstOrDefault(s => s.Id == setId)
            ?? throw new InvalidOperationException("セットが見つかりません。");
        page = new Page { Sort = origin.Sort };
        RefreshSource();
    }

    public void OpenWorlds() { origin = worlds; Back(); }
    public void OpenLibrary() { origin = library; Back(); }

    // Product links show the full catalog with their own selection and filter.
    // Keep the ordinary page intact even if Back goes to a different screen.
    internal void OpenProductLink(string id, bool world)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(id);
        CurrentSet = null;
        origin = world ? worlds : library;
        page = new Page { LinkId = id, Sort = world ? AssetSort.Title : library.Sort };
        RefreshSource();
    }

    public void Back()
    {
        CurrentSet = null;
        page = origin;
        RefreshSource();
    }

    private void RefreshSource()
    {
        if (CurrentSet is { } set)
        {
            var members = set.Ids.ToHashSet();
            Source = State.Items.Concat(State.Worlds).Where(a => members.Contains(a.Id)).ToArray();
        }
        else Source = IsWorld ? State.Worlds : State.Items;
        Refresh();
    }

    public void ResetFilters() => ApplyFilters("");

    // Switching genres replaces the entire filter in one pass. Intermediate
    // combinations would prune checked rows before the destination is visible.
    internal void ApplyFilters(string genre, string avatar = "", string query = "", AssetScope scope = AssetScope.All)
    {
        page.Genre = genre;
        page.Avatar = avatar;
        page.Query = query;
        page.Scope = scope;
        Refresh();
    }

    // 2.x の searchUtils.ts と同様、英数・カナの全半角、英字の大小、ひらがなをまとめる。
    internal static string Fold(string text)
    {
        var chars = text.Normalize(NormalizationForm.FormKC).ToLowerInvariant().ToCharArray();
        for (var i = 0; i < chars.Length; ++i)
            if (chars[i] is >= 'ぁ' and <= 'ゖ') chars[i] = (char)(chars[i] + 0x60);
        return new string(chars);
    }

    private bool MatchesAvatar(Asset item, string term)
    {
        if (!IsAssetList || item.Coverage?.Generic == true) return false;
        foreach (string key in item.AvatarKeys)
            if (avatarNames.TryGetValue(key, out var names) && names.Contains(term)) return true;
        return false;
    }

    private bool MatchesQuery(Asset item)
    {
        if (filter.Terms.Length == 0) return true;
        var row = search[item.Id];
        bool fileHit = false;
        foreach (var term in filter.Terms)
        {
            if (row.Basic.Contains(term)) continue;
            if (!row.Files.Contains(term) && (!IsAssetList || !row.Extra.Contains(term)))
            {
                if (MatchesAvatar(item, term)) continue;
                return false;
            }
            fileHit = true;
        }
        // Sets and worlds retain their existing filters and actions. Only the
        // asset list needs to distinguish a file hit from a product name hit.
        if (fileHit && IsAssetList) fileHits[item] = null;
        return true;
    }

    internal LibrarySearch.Product? MatchFor(Asset item)
    {
        // The reference must belong to this visible snapshot, even if a new
        // item with the same product ID replaced it during a library reload.
        if (!fileHits.TryGetValue(item, out var match)) return null;
        if (match != null) return match;
        var row = search[item.Id];
        var index = row.Index ??= new(item, includeProductVariations: false);
        return fileHits[item] = filter.MatchFiles(item, row.Basic, index,
            matchesAvatar: term => MatchesAvatar(item, term));
    }

    private void Refresh()
    {
        var order = RecentOnly || Sort == AssetSort.Recent ? recent.Index().ToDictionary(pair => pair.Item, pair => pair.Index) : null;
        filter = new LibrarySearch(Query);
        fileHits.Clear();
        var matches = Source.Where(a =>
            (!RecentOnly || order!.ContainsKey(a.Id)) &&
            (Avatar.Length == 0 || a.AvatarKeys.Contains(Avatar)) &&
            (Genre.Length == 0 || Genre == a.Genre) &&
            (Scope switch
            {
                AssetScope.Saved => a.Saved, AssetScope.Missing => NeedsDownload(a),
                AssetScope.Manual => a.Manual, AssetScope.Updated => a.Updated, _ => true
            }) &&
            MatchesQuery(a));
        Visible = (order != null ? matches.OrderBy(a => order.GetValueOrDefault(a.Id, recent.Count)).ThenBy(a => a.Title, Japanese)
            : Sort == AssetSort.Shop
            ? matches.OrderBy(a => a.Shop, Japanese).ThenBy(a => a.Title, Japanese)
            : matches.OrderBy(a => a.Title, Japanese)).ToArray();

        // 絞り込みで消えた行を、選択や範囲選択の起点として残さない。
        if (page.Checked.Count != 0) page.Checked.IntersectWith(Visible.Select(a => a.Id));
        if (page.Anchor != null && !Visible.Any(a => a.Id == page.Anchor)) page.Anchor = null;
    }

    // Both grid and list follow the reading order used by nextPreviewId in 2.x.
    public string? NextPreviewId(string? current, bool forward)
    {
        if (Visible.Length == 0) return current;
        int index = Array.FindIndex(Visible, a => a.Id == current);
        if (index < 0) return (forward ? Visible[0] : Visible[^1]).Id;
        return Visible[Math.Clamp(index + (forward ? 1 : -1), 0, Visible.Length - 1)].Id;
    }

    public void Select(string id, bool toggle = false, bool range = false)
    {
        var end = Array.FindIndex(Visible, a => a.Id == id);
        if (end < 0) return;
        var start = range ? Array.FindIndex(Visible, a => a.Id == page.Anchor) : -1;
        if (!toggle) page.Checked.Clear();
        if (start >= 0)
        {
            for (var i = Math.Min(start, end); i <= Math.Max(start, end); ++i)
                page.Checked.Add(Visible[i].Id);
            return;
        }
        page.Anchor = id;
        if (!page.Checked.Add(id)) page.Checked.Remove(id);
    }

    public void RestoreSelection(IEnumerable<string> ids)
    {
        var visible = Visible.Select(a => a.Id).ToHashSet();
        ClearSelection();
        foreach (var id in ids)
            if (visible.Contains(id) && page.Checked.Add(id)) page.Anchor = id;
    }

    // Shift starts from the last direct choice, even for a backwards range or
    // a Ctrl-toggled item that is no longer checked. Select all has no anchor.
    internal void RestoreSelection(IEnumerable<string> ids, string? anchor)
    {
        RestoreSelection(ids);
        page.Anchor = anchor != null && Visible.Any(a => a.Id == anchor) ? anchor : null;
    }

    public void ClearSelection() => SelectAll(false);
    public void SelectAll(bool select = true)
    {
        page.Anchor = null;
        page.Checked.Clear();
        if (select) page.Checked.UnionWith(Visible.Select(a => a.Id));
    }
}
