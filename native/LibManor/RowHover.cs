using System;

namespace LibManor;

// WinUI can report exit and re-entry in one input pass when an overlapping
// child takes over. Only a boundary change inside the row needs coalescing.
internal sealed class RowHover(Action<bool> changed, Func<Action, bool> afterInput,
    Func<Action, Action>? nextFrame = null, Func<bool?>? overItem = null,
    Func<Action, Action?>? waitForTemplate = null, Action? checkSurface = null,
    Func<uint, Action, Action, Action?>? waitForSize = null, Func<Action, Action>? waitForLoad = null)
{
    private uint? owner;
    private int revision;
    private bool checkingExit, confirmingRebind, waitingForTemplate;
    private Action? cancelExit, cancelRebind;
    internal bool Active => owner != null;
    internal uint? Owner => owner;
    internal Action? WaitForLoad(Action ready) => waitForLoad?.Invoke(ready);

    // Zero size can be a layout gap. It cannot prove that a pointer left.
    internal static bool? Contains(double width, double height, double x, double y) =>
        width > 0 && height > 0 ? x >= 0 && y >= 0 && x < width && y < height : null;

    private static bool Within<T>(T child, T ancestor, Func<T, T?> parent) where T : class
    {
        for (T? node = child; node != null; node = parent(node))
            if (ReferenceEquals(node, ancestor)) return true;
        return false;
    }

    // A replacement row is not known yet. Follow only the foremost branch,
    // even if the list or viewport comes before its children. A sibling ends
    // the search: never restore a row behind another control or overlay.
    internal static T? FrontHit<T>(System.Collections.Generic.IEnumerable<T> hits,
        Func<T, T?> parent) where T : class
    {
        T? front = null;
        foreach (var hit in hits)
        {
            if (front == null || Within(hit, front, parent)) front = hit;
            else if (!Within(front, hit, parent)) break;
        }
        return front;
    }

    // A panel can be reported before the row while the hit tree is being
    // rebuilt. Skip only ancestors of this row. Never see through a sibling,
    // an overlay or another row to find the old one further down the stack.
    internal static bool? ResolveHit<T>(T row, System.Collections.Generic.IEnumerable<T> hits,
        Func<T, T?> parent) where T : class
    {
        foreach (var hit in hits)
        {
            if (Within(hit, row, parent)) return true;
            if (!Within(row, hit, parent)) return false;
        }
        return null;
    }

    private void CancelExit()
    {
        revision++;
        checkingExit = false;
        cancelExit?.Invoke();
        cancelExit = null;
        // Fresh input supersedes the last hit test, but not a pending template.
        // Free its slot now so the next replacement can schedule its own paint.
        if (confirmingRebind)
        {
            confirmingRebind = false;
            cancelRebind?.Invoke();
            cancelRebind = null;
        }
    }

    internal bool Enter(uint id)
    {
        if (owner != null && owner != id) return false;
        CancelExit();
        if (Active)
        {
            // A template or brush can change without changing pointer ownership.
            // Repair only that surface, without replaying entry effects.
            checkSurface?.Invoke();
            return true;
        }
        owner = id;
        changed(true);
        return true;
    }

    // Virtualization can replace just the content while the pointer stays
    // still. Wait for the new root and verify this container is still under it.
    internal void Rebind()
    {
        if (!Active || nextFrame == null || overItem == null) return;
        // Another template can replace the provisional grid without any
        // pointer input. Its old hit test must not take the new grid's slot.
        if (confirmingRebind) CancelExit();
        if (cancelRebind != null) return;
        // A new template can exist before its row has any size. WinUI can
        // report the row underneath for multiple frames, with no routed exit.
        // In that case wait for layout, not for a fixed number of renders.
        bool AwaitRebindSize()
        {
            if (checkingExit || waitForSize == null || owner is not { } id) return false;
            int pending = revision;
            cancelRebind = waitForSize(id, () =>
            {
                if (pending != revision || !confirmingRebind) return;
                confirmingRebind = false;
                cancelRebind = null;
                Rebind();
            }, () => { if (pending == revision && confirmingRebind) Reset(); });
            confirmingRebind = cancelRebind != null;
            return confirmingRebind;
        }
        void Repaint()
        {
            waitingForTemplate = false;
            cancelRebind = null;
            if (!Active || AwaitRebindSize()) return;
            var hit = overItem();
            // During an internal exit, the replacement can be visible while
            // only its parent is hittable. Paint the new grid immediately,
            // leaving the pending exit probe as the only final hit test.
            if (hit == true || (checkingExit && hit == null)) { changed(true); return; }
            // An internal exit may be waiting for the very same overlay
            // to disappear. Its final hit test owns the decision to reset.
            if (checkingExit) return;
            if (hit == false) { Reset(); return; }
            // The new root can be visible one render before it is hittable.
            // Paint it now. A fresh pointer event supersedes this last probe.
            changed(true);
            int pending = revision;
            confirmingRebind = true;
            cancelRebind = nextFrame(() =>
            {
                if (!Active || pending != revision) return;
                confirmingRebind = false;
                cancelRebind = null;
                if (AwaitRebindSize()) return;
                if (overItem() == true) checkSurface?.Invoke();
                else Reset();
            });
        }
        cancelRebind = nextFrame(() =>
        {
            // A temporarily empty container can be absent from hit testing.
            // Check the replacement, never the hole left by the old template.
            cancelRebind = waitForTemplate?.Invoke(Repaint);
            waitingForTemplate = cancelRebind != null;
            if (!waitingForTemplate) Repaint();
        });
    }

    internal void Exit(uint id, Func<bool?>? stillOver = null)
    {
        if (owner != id) return;
        CancelExit();
        int pending = revision;
        checkingExit = true;
        void Retain()
        {
            checkingExit = false;
            checkSurface?.Invoke();
        }
        // A child can take the pointer without another Enter on the parent.
        // Recheck the visual under the pointer after layout has settled.
        if (stillOver == null || !afterInput(() =>
        {
            if (revision != pending) return;
            if (stillOver() == true) { Retain(); return; }
            if (nextFrame == null) { Reset(); return; }
            // A zero-size row can stay in layout for several renders. Wait
            // for its own size change, never poll a hidden row on every frame.
            bool AwaitSize()
            {
                if (waitForSize == null) return false;
                cancelExit = waitForSize(id, () =>
                {
                    if (revision != pending) return;
                    cancelExit = nextFrame(() => Verify(true));
                }, () => { if (revision == pending) Reset(); });
                return cancelExit != null;
            }
            // A definite obstruction ends the visit. If the tree still has
            // only the parent at render time, allow one final layout pass.
            void Verify(bool allowLayout)
            {
                if (revision != pending) return;
                cancelExit = null;
                var hit = stillOver();
                if (hit == true) Retain();
                else if (hit == null && AwaitSize()) return;
                else if (hit == null && allowLayout) cancelExit = nextFrame(() => Verify(false));
                // The unloaded grid has no hit surface. Let its existing
                // layout callback test the replacement against the latest
                // pointer position. Never keep a rendering loop running.
                else if (hit == null && waitingForTemplate) checkingExit = false;
                else Reset();
            }
            if (!AwaitSize()) cancelExit = nextFrame(() => Verify(true));
        }))
            Reset();
    }

    internal void Reset()
    {
        if (!Active) return;
        CancelExit();
        cancelRebind?.Invoke();
        cancelRebind = null;
        waitingForTemplate = false;
        owner = null;
        changed(false);
    }
}

// A refresh can recycle the container before a replacement exists. Carry only
// the pointer until a specific replacement is found under it.
internal sealed class HoverTransfer<T>(Func<Action, Action> nextFrame, Func<T, (RowHover? Row, bool Realizing)> hit)
{
    private Action? cancel;
    private RowHover? loading;
    private uint? pointer;
    private int revision;
    internal T Position { get; private set; } = default!;
    internal bool HasPosition => pointer.HasValue;
    internal bool Pending => cancel != null;

    internal void Move(uint id, T point)
    {
        Forget();
        pointer = id;
        Position = point;
    }

    // A routed move over empty space may arrive while the original row is
    // being replaced. Layout can also report a move at the unchanged point.
    internal void CheckMove(uint id, T point)
    {
        if (pointer == id && !System.Collections.Generic.EqualityComparer<T>.Default.Equals(Position, point))
            Forget();
    }

    internal void Forget(uint id)
    {
        if (pointer == id) Forget();
    }

    // WinUI can detach the visual and route an exit before Unloaded or the
    // recycle notification. Preserve the owner long enough to test the
    // replacement, but only for a stationary pointer over the old row.
    internal void ExitDetached(RowHover row, uint id, T point)
    {
        if (row.Owner != id) return;
        CheckMove(id, point);
        Recycle(row);
        row.Reset();
    }

    internal void Recycle(RowHover row)
    {
        if (loading == row) { Forget(); return; }
        if (pointer is not { } id || row.Owner != id || cancel != null) return;
        int pending = revision;
        void Restore(bool retry)
        {
            if (pending != revision) return;
            cancel = null;
            var (target, realizing) = hit(Position);
            if (loading != null)
            {
                // Loaded is not proof that the same row is still in front.
                if (realizing || target != loading) { Forget(); return; }
                loading = null;
            }
            else if (realizing && target != null)
            {
                // Only wait on an identified replacement. A gap in the list
                // still gets just one extra frame, never a rendering loop.
                loading = target;
                cancel = target.WaitForLoad(() =>
                {
                    if (pending == revision) cancel = nextFrame(() => Restore(false));
                });
                if (cancel == null) Forget();
                return;
            }
            // A container can be in the visual tree before the list gives it
            // an index. Recheck after one layout, never poll an empty list.
            if (realizing && retry)
            {
                cancel = nextFrame(() => Restore(false));
                return;
            }
            if (target == null || !target.Enter(id)) { Forget(); return; }
            // A transferred enter bypasses the routed event. The container can
            // already be under the pointer while its template still shows the
            // old root. Recheck and paint the replacement once after layout.
            target.Rebind();
        }
        cancel = nextFrame(() => Restore(true));
    }

    internal void CancelLoad()
    {
        if (loading != null) Forget();
    }

    internal void Forget()
    {
        revision++;
        cancel?.Invoke();
        cancel = null;
        loading = null;
        pointer = null;
        Position = default!;
    }
}
