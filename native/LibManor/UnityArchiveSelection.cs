using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;

namespace LibManor;

// The complete search result must still match the ZIP, even when only two
// visible rows were checked. A null subset is the explicit "all" action.
internal sealed record UnityPreviewBatch(string[] Expected, string[]? Subset);

// Each source owns its draft for the lifetime of this picker. The draft
// never authorizes inspection. Batch records the exact click separately.
internal sealed class UnityPreviewChecks(string[] expected)
{
    private readonly HashSet<string> selected = new(StringComparer.Ordinal);
    internal int Count => selected.Count;
    internal int RequiredLimit => Array.FindLastIndex(expected, selected.Contains) + 1;
    internal bool Edited { get; private set; }
    internal bool ArchiveOnly { get; private set; }
    internal bool Contains(string path) => selected.Contains(path);
    internal void Check(string path, bool value)
    {
        if (ArchiveOnly || !expected.Contains(path, StringComparer.Ordinal)) return;
        if (value) selected.Add(path);
        else selected.Remove(path);
        Edited = true;
    }

    // Select only after the complete search result is on screen. A collapsed
    // preview can still clear checks if none would be removed out of sight.
    internal bool TrySetChecks(string[] visible, bool value)
    {
        if (ArchiveOnly || visible.Length == 0 || !visible.SequenceEqual(expected.Take(visible.Length)) ||
            (value ? visible.Length != expected.Length : !selected.IsSubsetOf(visible))) return false;
        if (value) selected.UnionWith(visible);
        else selected.Clear();
        Edited = true;
        return true;
    }

    internal UnityPreviewBatch? Batch(string[] visible)
    {
        if (ArchiveOnly || !selected.IsSubsetOf(visible)) return null;
        if (Count > 0) return new(expected, selected.ToArray());
        return visible.SequenceEqual(expected) ? new(expected, null) : null;
    }

    // A click on the ZIP heading opens the full picker. Apply edits made
    // since the last visit only after verifying every matching raw path.
    internal int[] Resolve(JsonElement[] rows, string query) =>
        Count == 0 ? [] : UnityArchiveSelection.ConfirmPreviewBatch(rows, query, new UnityPreviewBatch(expected, selected.ToArray()));

    internal void ReturnFromArchive(JsonElement[] rows, string query, int[] indices)
    {
        selected.Clear();
        Edited = false;
        ArchiveOnly = true;
        // The full picker can also check paths outside the source search.
        // Never present an incomplete subset as the user's whole selection.
        int[] visible;
        try { visible = UnityArchiveSelection.ConfirmPreviewBatch(rows, query, expected); }
        catch (InvalidOperationException) { return; }
        if (indices.Except(visible).Any()) return;
        selected.UnionWith(indices.Select(i => rows[i].Text("entry")));
        ArchiveOnly = false;
    }
}

internal sealed class UnityFileFilter
{
    internal string Query { get; set; } = "";
    internal double Offset { get; set; }
    internal int Rendered { get; set; }
    internal int Previous { get; set; } = -1;
    internal bool? RemoteOnly { get; set; }
    internal bool SelectedOnly { get; set; }
    internal (double Offset, int Rendered) SearchPage { get; set; }
    internal int[] Checked { get; set; } = [];
    internal string? ShortcutEntry { get; set; }
    internal UnityPreviewBatch? PreviewBatch { get; set; }
    private readonly Dictionary<int, UnityPreviewChecks> drafts = [];
    internal UnityPreviewChecks? Draft(int index) => drafts.GetValueOrDefault(index);
    internal UnityPreviewChecks? Draft(UnitySourceChoice choice, LibrarySearch search, int count, string[] actions)
    {
        if (!choice.CanPickBatch || count is < 2 or > 256) return null;
        if (drafts.TryGetValue(choice.Index, out var existing)) return existing;
        var expected = actions.Length == count ? actions : choice.PreviewActions(search, count);
        if (expected.Length != count) return null;
        return drafts[choice.Index] = new(expected);
    }
    internal void DropDraft(int index) => drafts.Remove(index);
    // Source indices belong only to this picker. A different query starts
    // from the compact preview again, while Back restores the previous rows.
    private readonly Dictionary<int, int> packageLimits = [];
    internal const int InitialPackages = 3;
    internal int PackageLimit(int index) => packageLimits.GetValueOrDefault(index, InitialPackages);
    internal void ShowMorePackages(int index) => packageLimits[index] = PackageLimit(index) + 12;
    internal void RevealChecked(int index, int count) => packageLimits[index] = Math.Max(PackageLimit(index), count);
    internal void ResetPackages()
    {
        packageLimits.Clear();
        drafts.Clear();
    }
}

// Local to one import. A return to the source list saves only picker state.
// Reuse indices only after the host has listed the exact same ordered entries.
internal sealed class UnityArchiveHistory
{
    internal sealed record Source(string Product, FileEdition Edition, string Path, bool Remote);
    internal sealed record Scope(Source File, string Stamp, string Kind, string Destination, string Seed, string? Project,
        bool ReviewArchive = false);
    private sealed record Page(Scope Scope, (string Entry, long Bytes)[] Entries, UnityFileFilter Filter);
    private readonly Dictionary<Source, Page> pages = new();

    private static IEnumerable<(string, long)> Entries(JsonElement[] rows) =>
        rows.Select(p => (p.Text("entry"), p.Number("size")));

    internal void Save(Scope scope, JsonElement[] rows, UnityFileFilter filter)
    {
        if (pages.Count >= 8 && !pages.ContainsKey(scope.File)) pages.Remove(pages.Keys.First());
        pages[scope.File] = new(scope, Entries(rows).ToArray(), filter);
    }

    internal UnityFileFilter? Take(Scope scope, JsonElement[] rows) =>
        pages.Remove(scope.File, out var page) && scope == page.Scope && scope.Stamp.Length > 0 &&
        page.Entries.SequenceEqual(Entries(rows)) ? page.Filter : null;
}

// Review rows can be sorted by risk. Keep display paths in the original
// inspection order, independent of the visible rows and the final checkboxes.
internal sealed record UnityFileReview(bool HasFilePicker, bool HasTargetPicker, string[]? ArchivePaths)
{
    internal string Distribution { get; init; } = "";
    internal bool CanGoBack => HasFilePicker || HasTargetPicker;
    internal bool OfferFileShortcut => HasFilePicker && HasTargetPicker;

    internal string? Entry(int index, int count)
    {
        if (ArchivePaths == null || ArchivePaths.Length != count || index < 0 || index >= count) return null;
        var path = UnityArchiveSelection.DisplayEntry(ArchivePaths[index]);
        return path.Length == 0 ? null : path;
    }
}

// Keep the indices from the host listing. Names can repeat, and the view
// renders only a batch of results even when "すべて選択" applies to all.
internal sealed class UnityArchiveSelection
{
    private readonly string[] searchable;
    private readonly bool materials;
    private readonly SortedSet<int> selected = [];
    private int[] searchMatches = [];
    private bool hasTerms;
    internal int[] Visible { get; private set; } = [];
    internal bool SelectedOnly { get; private set; }
    internal bool Filtering => SelectedOnly || hasTerms;
    internal int Count => selected.Count;
    internal int HiddenCount { get; private set; }
    internal int VisibleSelected => Count - HiddenCount;
    internal bool CanSelect => VisibleSelected < Visible.Length;
    internal bool CanClear => VisibleSelected > 0;
    internal bool CanSelectResultsOnly =>
        !SelectedOnly && HiddenCount > 0 && Visible.Length > 0 && (materials || Visible.Length <= 256);
    internal bool CanClearHidden => !SelectedOnly && HiddenCount > 0 && VisibleSelected > 0;

    internal static int[] ConfirmPreviewBatch(JsonElement[] packages, string query, UnityPreviewBatch batch)
    {
        var visible = ConfirmPreviewBatch(packages, query, batch.Expected);
        if (batch.Subset is not { } subset) return visible;
        var wanted = subset.ToHashSet(StringComparer.Ordinal);
        var result = visible.Where(index => wanted.Contains(packages[index].Text("entry"))).ToArray();
        if (result.Length == 0 || result.Length != subset.Length)
            throw new InvalidOperationException("選んだパッケージを確認できません。配布ファイルから選び直してください。");
        return result;
    }

    // The index is sorted by path. Actual import order follows the archive,
    // just like selecting the same entries in the full picker. Do not accept
    // a partial match, a new matching entry or two visually identical paths.
    internal static int[] ConfirmPreviewBatch(JsonElement[] packages, string query, string[] expected)
    {
        const string changed = "書庫の検索結果が変わりました。配布ファイルから選び直してください。";
        if (expected.Length is < 2 or > 256 ||
            expected.Any(p => p != DisplayEntry(p) || !p.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase)) ||
            expected.Select(Workspace.Fold).Distinct(StringComparer.Ordinal).Count() != expected.Length)
            throw new InvalidOperationException(changed);
        var search = new LibrarySearch(query);
        var remaining = expected.ToHashSet(StringComparer.Ordinal);
        var selected = new List<int>();
        for (int i = 0; i < packages.Length; i++)
        {
            string path = packages[i].Text("entry");
            if (search.Terms.Length > 0 && !search.Matches(DisplayEntry(path))) continue;
            if (!remaining.Remove(path)) throw new InvalidOperationException(changed);
            selected.Add(i);
        }
        if (remaining.Count != 0) throw new InvalidOperationException(changed);
        return selected.ToArray();
    }

    internal static bool ConfirmsEntry(JsonElement[] packages, string query, string expected)
    {
        var search = new LibrarySearch(query);
        if (search.Terms.Length == 0 || !expected.EndsWith(".unitypackage", StringComparison.OrdinalIgnoreCase) ||
            expected != DisplayEntry(expected)) return false;
        var hits = packages.Select(p => p.Text("entry")).Where(entry => search.Matches(DisplayEntry(entry))).Take(2);
        return hits.ToArray() is [var actual] && actual == expected;
    }

    internal UnityArchiveSelection(IEnumerable<(string Name, string Entry)> entries, int[]? previous, string query,
        bool materials = false)
    {
        this.materials = materials;
        searchable = entries.Select(e => Workspace.Fold(e.Name + "\n" + e.Entry)).ToArray();
        // A sole package has a name button but no checkbox or confirm button.
        // Restoring its click as a check would make the next click just uncheck it.
        // Count all candidates before searching so hidden choices survive Back.
        if (previous != null && (materials || searchable.Length > 1))
            selected.UnionWith(previous.Where(i => i >= 0 && i < searchable.Length));
        Filter(query);
    }

    // Match displayEntry in unityOpen.ts. Truncate by Unicode scalar, never
    // in the middle of a surrogate pair. This is for the picker text only.
    internal static string DisplayEntry(string text)
    {
        string label = InspectionDisplay.Label(text);
        if (label.Length <= 400) return label;
        int count = 0, length = 0;
        foreach (var rune in label.EnumerateRunes())
        {
            if (++count > 400) return label[..length] + "…";
            length += rune.Utf16SequenceLength;
        }
        return label;
    }

    internal void Filter(string query)
    {
        // Keep the original result even if a pending TextChanged arrives
        // while the picker is displaying the selection.
        if (SelectedOnly) return;
        var terms = new LibrarySearch(query).Terms;
        hasTerms = terms.Length > 0;
        var indices = Enumerable.Range(0, searchable.Length);
        searchMatches = hasTerms ? indices.Where(i => terms.All(searchable[i].Contains)).ToArray() : indices.ToArray();
        ShowSelected(false);
    }

    internal void ShowSelected(bool value)
    {
        SelectedOnly = value && Count > 0;
        Visible = SelectedOnly ? Chosen() : searchMatches;
        HiddenCount = !SelectedOnly && hasTerms ? Count - Visible.Count(selected.Contains) : 0;
    }

    internal bool IsSelected(int index) => selected.Contains(index);
    internal int[] Chosen() => selected.ToArray();

    // Removing a checked row advances to the next original entry, or the
    // preceding entry at the end. Don't jump to another row after restoring
    // the search if the removed entry was hidden by that search.
    internal int FocusAfterRemoval(int index)
    {
        int position = Array.BinarySearch(Visible, index);
        if (position >= 0) return index;
        if (!SelectedOnly || Visible.Length == 0) return -1;
        return Visible[Math.Min(~position, Visible.Length - 1)];
    }

    internal static string ProjectLabel(string verdict) => verdict switch
    {
        "installed" => "導入済み",
        "partial" => "一部導入済み",
        "sharedMatch" => "一致するファイルあり",
        "missing" => "未導入",
        "bundled" => "共通パッケージの同梱版",
        "unknown" => "判定できません",
        _ => ""
    };

    internal void SetVisible(bool value)
    {
        if (SelectedOnly)
        {
            if (!value)
            {
                selected.Clear();
                ShowSelected(false);
            }
            return;
        }
        if (value) selected.UnionWith(Visible);
        else selected.ExceptWith(Visible);
    }

    // Keep the user's subset, including matches beyond the rendered batch.
    // A query with no checked match must never turn this into a global clear.
    internal bool TryClearHidden()
    {
        if (!CanClearHidden) return false;
        selected.IntersectWith(Visible);
        HiddenCount = 0;
        return true;
    }

    // Replacing hidden checks requires its own explicit action. Use the
    // complete filtered listing, including rows beyond the rendered batch.
    internal bool TrySelectResultsOnly()
    {
        if (!CanSelectResultsOnly) return false;
        selected.Clear();
        selected.UnionWith(Visible);
        HiddenCount = 0;
        return true;
    }

    internal void Check(int index, bool value)
    {
        if (Array.BinarySearch(Visible, index) < 0) return;
        if (value) selected.Add(index);
        else if (selected.Remove(index) && SelectedOnly) ShowSelected(true);
    }

    // A shortcut on a separate button must never bypass a selection, even
    // if all checked rows are hidden by the search.
    internal bool CanOpenSingle(int index) =>
        !materials && searchable.Length > 1 && Count == 0 && Array.BinarySearch(Visible, index) >= 0;

    // This explicitly replaces even the checks hidden by a filter. The
    // material destination remains on screen until the user confirms.
    internal bool CanSelectOnlyMaterial(int index) =>
        materials && searchable.Length > 1 && !(Count == 1 && IsSelected(index)) &&
        Array.BinarySearch(Visible, index) >= 0;

    internal bool TrySelectOnlyMaterial(int index)
    {
        if (!CanSelectOnlyMaterial(index)) return false;
        selected.Clear();
        selected.Add(index);
        ShowSelected(SelectedOnly);
        return true;
    }

    // Only a package without a checkbox doubles as a confirmation button.
    // Filtering a multi-entry list down to one result keeps its checkbox.
    internal bool ClickName(int index)
    {
        if (!materials && searchable.Length == 1 && Count == 0)
            return Array.BinarySearch(Visible, index) >= 0;
        Check(index, !IsSelected(index));
        return false;
    }
}
