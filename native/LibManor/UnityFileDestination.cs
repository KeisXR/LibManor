using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace LibManor;

// Scoped to a single showing of the material / archive picker. Never save
// the application choice with the filter or a previous Unity destination.
internal sealed class UnityPickerAssociation
{
    internal bool Requested { get; private set; }

    internal bool Select(bool hasSelection)
    {
        if (!hasSelection || Requested) return false;
        Requested = true;
        return true;
    }
}

// Retain the choice across the archive, inspection and destination dialogs.
// A refresh may suggest a destination only on first discovery. A previous
// choice is evidence for comparison, never authority to use an old handle.
internal sealed class UnityFileDestination
{
    // Only the unscoped file chooser uses this hint. Do not update the
    // destination snapshot or carry a window from this probe into inspection.
    internal static async Task<string?> EditorAdvice(Func<string, Task<JsonElement>> read)
    {
        try
        {
            var running = await read("instances");
            if (running.ValueKind != JsonValueKind.Array || running.GetArrayLength() != 0) return null;
            var status = await read("editors");
            if (status.ValueKind != JsonValueKind.Object ||
                !status.TryGetProperty("selectedPath", out var path) || path.ValueKind != JsonValueKind.String ||
                !status.TryGetProperty("selectedMissing", out var missing) ||
                missing.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) return null;
            if (string.IsNullOrWhiteSpace(path.GetString())) return "既定の Unity が設定されていません。";
            return missing.GetBoolean() ? "設定した Unity が見つかりません。" : null;
        }
        catch (InvalidOperationException) { return null; } // Discovery is repeated before inspection.
    }

    internal UnityTargets? Targets { get; private set; }
    internal UnityTargets.Window? Selected => Targets is { Selected: >= 0 } t ? t.Windows[t.Selected] : null;
    internal bool NeedsPicker { get; private set; }
    internal bool Missing { get; private set; }
    private UnityTargets.Window? last;

    internal void RequireChoice()
    {
        Targets = null;
        last = null;
        NeedsPicker = true;
        Missing = false;
    }

    // True only when the selection *before* a confirmation is still valid.
    internal bool Update(JsonElement data)
    {
        var prior = Selected;
        Targets = null;
        var current = UnityTargets.ReadProduct(data, last);
        if (NeedsPicker && last == null) current = current with { Selected = -1 };
        Missing = last != null && current.Selected < 0;
        NeedsPicker |= Missing || current.Windows.Length > 1;
        Targets = current;
        if (Selected is not { } selection) return false;
        last = selection;
        return selection.SameDestination(prior);
    }

    // A row belongs to one discovery pass. A radio selection changes the
    // selected index, but only a fresh discovery replaces the window array.
    internal bool TrySelectRow(UnityTargets rendered, int index)
    {
        if (Targets?.Windows != rendered.Windows || (uint)index >= rendered.Windows.Length) return false;
        Select(index);
        return true;
    }

    internal void Select(int index)
    {
        if (Targets is not { } targets || (uint)index >= targets.Windows.Length)
            throw new InvalidOperationException("渡す先の Unity を選び直してください。");
        Targets = targets with { Selected = index };
        last = targets.Windows[index];
        Missing = false;
    }
}
