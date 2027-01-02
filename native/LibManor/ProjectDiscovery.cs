using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;

namespace LibManor;

internal sealed record ProjectListSource(bool Found, string Path);

internal sealed record ProjectListing(UnityProject[] Visible, JsonElement[] Hidden, ProjectListSource? Source = null)
{
    internal static ProjectListing Read(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("projects", out var rows)
            || rows.ValueKind != JsonValueKind.Array)
            throw new InvalidOperationException("プロジェクトの一覧を確認できませんでした。");
        // A snapshot without discovery metadata says nothing about ALCOM.
        var source = data.TryGetProperty("alcomFound", out var found) &&
            found.ValueKind is JsonValueKind.True or JsonValueKind.False
            ? new ProjectListSource(found.GetBoolean(), InspectionDisplay.Label(data.Text("alcomPath")))
            : null;
        return new(LibraryClient.ReadProjects(data), rows.EnumerateArray().Where(p => p.Flag("hidden")).ToArray(), source);
    }
}

// One per library, used on the UI thread. Discovery for the sidebar can finish
// while a project page opens. Only the page publishes actionable project data.
internal sealed class ProjectDiscovery
{
    // The Rust host also defers automatic scans for 90 seconds. Its in-memory
    // hold disappears on disconnect, so retain the boundary with this library.
    internal ProjectDeliveryHolds Deliveries { get; } = new();
    private Task<ProjectListing>? pending;
    internal ProjectListing? Latest { get; private set; }
    private ProjectListing? published;

    // Keep a notification received on another page until the project list is
    // visible. A pin lookup may replace Latest without changing that list.
    internal bool CountsPending { get; set; }

    internal void ApplyCounts(UnityProject[] projects, JsonElement data)
    {
        if (published == null || !ReferenceEquals(projects, published.Visible) ||
            data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("counts", out var counts) ||
            counts.ValueKind != JsonValueKind.Object) return;
        var values = new Dictionary<string, uint>(StringComparer.Ordinal);
        foreach (var row in counts.EnumerateObject())
        {
            if (row.Name.Length == 0 || row.Value.ValueKind != JsonValueKind.Number ||
                !row.Value.TryGetUInt32(out var count) || !values.TryAdd(row.Name, count)) return;
        }
        CountsPending = false;
        foreach (var project in projects)
        {
            // An absent or stale scan is distinct from a verified count of zero.
            // A count alone cannot establish that a delivery was rescanned.
            project.InstalledCount = project.State == "ok" && !Deliveries.Pending(project.Id) &&
                values.TryGetValue(project.Id, out var count) ? count : null;
        }
    }

    // A background pin lookup can advance Latest without replacing the visible list.
    internal ProjectListSource? SourceFor(UnityProject[] projects) =>
        published != null && ReferenceEquals(projects, published.Visible) ? published.Source : null;

    internal async Task<ProjectListing?> ReadAsync(Func<Task<JsonElement>> load)
    {
        static async Task<ProjectListing> Read(Func<Task<JsonElement>> fetch) =>
            ProjectListing.Read(await fetch());

        var request = pending is { IsCompleted: false } ? pending : pending = Read(load);
        ProjectListing result;
        try { result = await request; }
        catch when (request != pending) { return null; }
        if (request != pending) return null;
        Deliveries.Mask(result.Visible);
        Latest = result;
        return result;
    }

    internal void Replace(ProjectListing result)
    {
        // A hide, edit or explicit reload may supersede an older pin lookup.
        pending = null;
        Deliveries.Mask(result.Visible);
        Latest = published = result;
    }

    internal (string Id, string Name)[] Pinned(IReadOnlyList<string> ids, UnityProject[] registered)
    {
        if (ids.Count == 0) return [];
        var available = Latest?.Visible ?? registered;
        var hints = ProjectBrowseModel.FolderHints(available);
        return ids.Select(id => available.FirstOrDefault(p => p.Id == id))
            .OfType<UnityProject>().Select(p => (p.Id, PinTitle(p, hints))).ToArray();
    }

    // Keep the distinguishing folder visible even if the rail truncates the name.
    internal static string PinTitle(UnityProject project, IReadOnlyDictionary<UnityProject, string> hints) =>
        hints.TryGetValue(project, out var hint) && hint.Length > 0 ? $"{hint} ／ {project.Name}" : project.Name;
}

internal sealed class ProjectDeliveryHolds
{
    private readonly Dictionary<string, (long Sent, long Until)> pending = new(StringComparer.Ordinal);

    internal void Mark(string id, long sent, long now)
    {
        if (id.Length > 0) pending[id] = (sent, now + 90_000);
    }

    internal bool Cooling(string id, long now) =>
        pending.TryGetValue(id, out var hold) && now < hold.Until;

    internal bool Pending(string id) => pending.ContainsKey(id);

    // A send whose reply was lost may not have marked the host's cache stale.
    // Ignore those destinations here just as we do in the project list.
    internal JsonElement[] VisibleInstalls(JsonElement places) =>
        places.EnumerateArray().Where(p => p.Text("projectId") is { Length: > 0 } id &&
            !Pending(id) && p.Text("verdict") is "installed" or "partial").ToArray();

    // A cached result, unlike a successful manual rescan, has to be newer
    // than the delivery. A stale or incomplete response cannot lift the hold.
    internal bool Accept(string id, JsonElement data, bool manual, long now)
    {
        if (!pending.TryGetValue(id, out var hold)) return true;
        var scan = ProjectScan.Read(data);
        if (!scan.Current || data.Flag("deferred") ||
            !data.TryGetProperty("products", out var products) || products.ValueKind != JsonValueKind.Array ||
            !manual && (now < hold.Until || scan.Time <= hold.Sent)) return false;
        pending.Remove(id);
        return true;
    }

    internal void Mask(UnityProject[] projects)
    {
        if (pending.Count == 0) return;
        foreach (var project in projects)
        {
            if (!pending.ContainsKey(project.Id)) continue;
            project.InstalledCount = null;
            project.ScannedAt = 0;
        }
    }
}
