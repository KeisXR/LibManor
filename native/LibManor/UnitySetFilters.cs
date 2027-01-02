using System;
using System.Collections.Generic;
using System.Linq;

namespace LibManor;

// Lives for one destination in the set import dialog. A queue is a view
// of the complete request, independent of the product filters.
internal sealed class UnitySetFilters
{
    internal string Query = "";
    internal string? Status;
    internal bool SelectedOnly;
    internal bool Queue;
    internal readonly HashSet<string> Expanded = new(StringComparer.Ordinal);
    internal double Offset;
    internal int Rendered;
    internal double QueueOffset;
    internal int QueueRendered;
    internal readonly Dictionary<string, int> SourceCounts = new(StringComparer.Ordinal);
    internal readonly Dictionary<(string Product, string PathKey), int> PackageCounts = new();

    internal void ResetPosition() { Offset = 0; Rendered = 0; }

    internal bool TryClearHidden(UnitySelection selection, UnitySelection.Group[] visible)
    {
        // Keep every edition in matching products, including later batches.
        // Reject a stale view and leave clearing the entire order to its own button.
        if (Queue || !visible.Any(g => g.Packages.Any(p => p.Selected)) ||
            !selection.FilterProducts(Query, Status, SelectedOnly).SequenceEqual(visible, ReferenceEqualityComparer.Instance))
            return false;
        var keep = new HashSet<UnitySelection.Group>(visible, ReferenceEqualityComparer.Instance);
        var hidden = selection.Groups.Where(g => !keep.Contains(g)).SelectMany(g => g.Packages)
            .Where(p => p.Selected).ToArray();
        if (hidden.Length == 0) return false;
        foreach (var package in hidden) package.Selected = false;
        QueueOffset = 0;
        QueueRendered = 0;
        return true;
    }

    internal void Reconcile(UnitySelection selection)
    {
        if (Status != null && !selection.Statuses.Contains(Status)) Status = null;
        if (!selection.All.Any(p => p.Selected))
        {
            SelectedOnly = Queue = false;
            QueueOffset = 0;
            QueueRendered = 0;
        }
    }
}
