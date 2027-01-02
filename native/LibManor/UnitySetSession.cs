using System;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace LibManor;

// Keep a selection tied to the exact destination whose plan produced it.
// A missing target is only valid when no editor was running from the start.
internal sealed class UnitySetSession(string[] avatars, Func<UnityProject?, Task<JsonElement>> discover,
    Func<JsonObject?, Task<JsonElement>> getPlan, Func<Task<JsonElement>>? readEditors = null)
{
    internal sealed record Plan(UnityTargets.Window? Window, string ProjectName, UnitySelection Selection,
        string? EditorAdvice = null);
    internal readonly UnityLaunchChoice Launch = new();
    internal UnitySetFilters Filters { get; private set; } = new();
    internal UnityTargets? Targets { get; private set; }
    internal Plan? Ready { get; private set; }
    internal string Message { get; private set; } = "";
    private Plan? previous;
    private UnityTargets.Window? chosen;
    private bool requireWindowChoice;
    private int generation;

    internal void CancelPending() => generation++;

    // Preserve the last choices for exact matches only, never the old destination.
    internal void EditorChanged()
    {
        CancelPending();
        Ready = null;
    }

    internal void Opening(UnityProject project)
    {
        Launch.Choose(project);
        CancelPending();
        // Keep a draft only for a return to the same no-editor plan.
        // It cannot supply files to the new project's plan.
        if (previous?.Window != null) previous = null;
        Ready = null;
        Targets = null;
        chosen = null;
    }

    internal void ReselectProject()
    {
        Launch.Reselect();
        CancelPending();
        Ready = null;
        Targets = null;
        chosen = null;
        requireWindowChoice = true;
    }

    private UnityTargets Read(JsonElement data)
    {
        var windows = UnityTargets.Read(data, avatars, chosen);
        if (Launch.Project is not { } expected)
            return requireWindowChoice ? windows with { Selected = -1 } : windows;
        int index = UnityDestination.ProjectWindow(data, expected);
        if (index < 0) throw new InvalidOperationException(UnityDestination.ProjectStatusMessage(data, expected));
        return windows with { Selected = index };
    }

    internal async Task Load(int? index = null)
    {
        int token = ++generation;
        Ready = null;
        Message = "";
        UnityTargets windows;
        JsonElement instances = default;
        if (index is int selected)
        {
            if (Launch.Project != null || Targets == null || (uint)selected >= Targets.Windows.Length)
                throw new InvalidOperationException("起動中の Unity を再確認してください。");
            requireWindowChoice = false;
            windows = Targets with { Selected = selected };
        }
        else
        {
            Targets = null;
            var data = await discover(Launch.Project);
            if (token != generation) return;
            windows = Read(data);
            instances = data.ValueKind == JsonValueKind.Object ? data.GetProperty("instances") : data;
        }
        Targets = windows;
        if (windows.Selected < 0 && (windows.Windows.Length > 0 || chosen != null))
        {
            Message = chosen == null ? "渡す先を選ぶと、導入状況と送信候補を確認できます。" :
                windows.Windows.Length > 0 ? "選んだ Unity が見つかりません。渡す先を選び直してください。" :
                "選んだ Unity が閉じられました。起動後に再確認してください。";
            return;
        }
        chosen = windows.Selected < 0 ? null : windows.Windows[windows.Selected];
        var window = chosen;
        string? advice = null;
        if (window == null && readEditors != null)
        {
            // Reuse the validated discovery pass. The sample has no editor reader.
            advice = await UnityFileDestination.EditorAdvice(op =>
                op == "instances" ? Task.FromResult(instances) : readEditors());
            if (token != generation) return;
        }
        var plan = await getPlan(window?.Target);
        if (token != generation) return;
        if (plan.ValueKind != JsonValueKind.Object || !plan.TryGetProperty("items", out var items) ||
            items.ValueKind != JsonValueKind.Array)
            throw new InvalidOperationException("セットの候補を読み取れません。起動中の Unity を再確認してください。");
        var name = plan.Text("projectName");
        var selection = new UnitySelection(plan);
        if (previous != null && previous.ProjectName == name &&
            (window == null ? previous.Window == null : window.SameDestination(previous.Window)))
            selection.RestoreChoices(previous.Selection);
        else Filters = new();
        Ready = previous = new(window, name, selection, advice);
    }

    // The host also checks the window when inspecting and handing off.
    // Recheck here so a new sole editor cannot inherit an unscoped selection.
    internal async Task<bool> StillCurrent()
    {
        if (Ready is not { EditorAdvice: null } plan) return false;
        var token = generation;
        var data = await discover(Launch.Project);
        if (token != generation || !ReferenceEquals(Ready, plan)) return false;
        var windows = Read(data);
        return plan.Window == null
            ? windows.Windows.Length == 0
            : windows.Selected >= 0 && plan.Window.SameDestination(windows.Windows[windows.Selected]);
    }
}
