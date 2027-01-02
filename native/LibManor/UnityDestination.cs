using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Lives for one import, including trips back to the file and archive pickers.
// Window snapshots are hints for re-selection only, never permission to send.
internal sealed class UnityLaunchChoice(UnityProject? initial = null)
{
    private readonly bool fixedProject = initial != null;
    internal UnityFileDestination Files { get; } = new();
    internal UnityArchiveHistory Archives { get; } = new();
    internal UnityProject? Project { get; private set; } = initial;

    // Only the user choosing again for an unscoped file can release a
    // launch request. Never fall back to the first running editor afterwards.
    internal bool CanReselect => !fixedProject && Project != null;
    internal void Reselect()
    {
        if (!CanReselect) throw new InvalidOperationException("この操作では渡す先を変更できません。");
        Project = null;
        Files.RequireChoice();
    }

    internal void Choose(UnityProject project)
    {
        if (string.IsNullOrWhiteSpace(project.Id) || Project is { } current &&
            (current.Id != project.Id || current.Version != project.Version || current.Name != project.Name))
            throw new InvalidOperationException("渡す先のプロジェクトが変わりました。選び直してください。");
        Project = project;
    }

    internal void ScopeInspection(JsonObject command, JsonObject? target, bool useAssociation)
    {
        if (Project is not { } project) return;
        if (useAssociation || target == null || string.IsNullOrWhiteSpace(project.Id))
            throw new InvalidOperationException("選んだプロジェクトを開いている Unity を確認してください。");
        command["projectId"] = project.Id;
    }

    internal void CheckReview(JsonElement review)
    {
        if (Project is not { } project) return;
        if (string.IsNullOrWhiteSpace(project.Id) || review.ValueKind != JsonValueKind.Object ||
            review.EnumerateObject().Count(p => p.NameEquals("destinationProjectId")) != 1 ||
            review.Text("destinationProjectId") != project.Id)
            throw new InvalidOperationException("検査した宛先が選んだプロジェクトと一致しません。Unity には渡していません。");
    }
}

// A hint for the initial selection only. The transfer still uses the actual
// window/PID chosen in the dialog and checks it again before sending.
internal sealed record UnityDestination(int PreferredIndex, UnityProject[] LinkedProjects)
{
    private static bool SameProject(UnityProject current, UnityProject expected) =>
        current.Id == expected.Id && !string.IsNullOrWhiteSpace(expected.Id) &&
        current.Name == expected.Name && current.Version == expected.Version;

    private static string ProjectStatus(JsonElement data) =>
        data.ValueKind == JsonValueKind.Object &&
        data.EnumerateObject().Count(field => field.NameEquals("projectStatus")) == 1
            ? data.Text("projectStatus") : "";

    internal static string ProjectStatusMessage(JsonElement data, UnityProject expected) => ProjectStatus(data) switch
    {
        "ready" when ProjectWindow(data, expected) >= 0 =>
            "Unity で開いているプロジェクトのフォルダーが登録先と一致することを確認しました。",
        "ready" => "Unity のウィンドウと登録内容が一致しません。プロジェクト一覧を更新して、もう一度確認してください。",
        "closed" when LibraryClient.ReadProjects(data).Any(p => SameProject(p, expected) && p.Running == "closed") =>
            "このプロジェクトは開いていません。指定のバージョンの Unity で開いてください。",
        "closed" => "プロジェクト名または Unity の版が変わりました。一覧を更新して選び直してください。",
        "different" => "Unity のタイトルは同じですが、別のフォルダーが開いています。登録先のプロジェクトを開き直してください。",
        "ambiguous" => "同じ名前のプロジェクトが複数あります。開いている Unity と登録先を確認してください。",
        "unknown" => "Unity で開いているフォルダーを確認できません。起動が完了したら、もう一度確認してください。",
        "changed" => "プロジェクトの登録内容が変わりました。一覧を更新して選び直してください。",
        _ => "起動状況の確認に必要な情報がありません。LibManor を開き直して、もう一度確認してください。"
    };

    // A transfer from a project page is scoped to that registration. Even
    // the only editor on the desktop can be running a different project.
    internal static int ProjectWindow(JsonElement data, UnityProject expected)
    {
        if (ProjectStatus(data) != "ready") return -1;
        var projects = LibraryClient.ReadProjects(data);
        var windows = data.Rows("instances");
        var match = ForProduct(windows, projects, new[] { expected.Id });
        if (match.PreferredIndex < 0 || match.LinkedProjects is not [var project] || !SameProject(project, expected))
            return -1;
        // HWND is serialized by the host as a nonzero decimal usize.
        string handle = windows[match.PreferredIndex].Text("window");
        return nuint.TryParse(handle, NumberStyles.None, CultureInfo.InvariantCulture, out var hwnd) &&
            hwnd != 0 && hwnd.ToString(CultureInfo.InvariantCulture) == handle ? match.PreferredIndex : -1;
    }

    internal sealed record LaunchOption(UnityProject Project, bool Ambiguous)
    {
        internal bool Matches(UnityProject chosen) => !Ambiguous && SameProject(Project, chosen) &&
            Project.ProjectFolder == chosen.ProjectFolder;
    }

    internal static UnityProject[] LaunchProjects(JsonElement data, string[]? avatars, UnityProject? expected = null) =>
        LaunchOptions(data, avatars, expected).Where(row => !row.Ambiguous).Select(row => row.Project).ToArray();

    internal static LaunchOption[] LaunchOptions(JsonElement data, string[]? avatars, UnityProject? expected = null)
    {
        // A missing list (old host, unavailable registry) is not permission.
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("instances", out var windows) ||
            windows.ValueKind != JsonValueKind.Array || (expected == null && windows.GetArrayLength() != 0)) return [];
        if (expected != null && (ProjectStatus(data) != "closed" ||
            windows.EnumerateArray().Any(w => w.Text("projectId") == expected.Id))) return [];
        var allowed = data.Rows("launchProjectIds").Where(id => id.ValueKind == JsonValueKind.String)
            .Select(id => id.GetString()!).ToHashSet(StringComparer.Ordinal);
        if (allowed.Count == 0) return [];
        var projects = LibraryClient.ReadProjects(data);
        var candidates = expected != null ? ForProduct([], projects, new[] { expected.Id }) : avatars == null
            ? ForProduct([], projects, data.Rows("linkedProjectIds")
                .Where(id => id.ValueKind == JsonValueKind.String).Select(id => id.GetString()!))
            : ForSet([], projects, avatars);
        // Match before filtering. A linked project that cannot be launched
        // must not cause an avatar set to fall back to unrelated projects.
        var ids = projects.GroupBy(p => p.Id).ToDictionary(g => g.Key, g => g.Count());
        var titles = projects.GroupBy(p => (p.Name, p.Version)).ToDictionary(g => g.Key, g => g.Count());
        return candidates.LinkedProjects.Where(p =>
            (expected == null || SameProject(p, expected)) &&
            allowed.Contains(p.Id) && !p.SyncBlocked && p.CanOpen && p.Running == "closed" &&
            !string.IsNullOrWhiteSpace(p.Name) && !string.IsNullOrWhiteSpace(p.Version) &&
            ids[p.Id] == 1)
            .Select(p => new LaunchOption(p, p.LaunchAmbiguous || titles[(p.Name, p.Version)] != 1))
            .ToArray();
    }

    internal static UnityDestination ForProduct(IReadOnlyList<JsonElement> instances,
        IEnumerable<UnityProject> projects, IEnumerable<string> linkedProjectIds)
    {
        // Avatar and world compatibility are decided by projects_for_product.
        var linked = linkedProjectIds.ToHashSet(StringComparer.Ordinal);
        return Choose(instances, projects, p => linked.Contains(p.Id), allowFallback: false);
    }

    internal static UnityDestination ForSet(IReadOnlyList<JsonElement> instances,
        IEnumerable<UnityProject> projects, IEnumerable<string> avatarIds)
    {
        var targets = avatarIds.Where(id => !string.IsNullOrWhiteSpace(id)).ToHashSet(StringComparer.Ordinal);
        return Choose(instances, projects, p => p.Kind != "world" && p.AvatarIds.Any(targets.Contains),
            allowFallback: true);
    }

    private static UnityDestination Choose(IReadOnlyList<JsonElement> instances,
        IEnumerable<UnityProject> projects, Func<UnityProject, bool> linked, bool allowFallback)
    {
        // LibraryClient.ReadProjects excludes hidden rows. Keep the project's
        // original order and expose missing editors for the UI to explain.
        var usable = projects.Where(p => p.State == "ok" && !string.IsNullOrWhiteSpace(p.Id)).ToArray();
        var preferred = usable.Where(linked).ToArray();
        if (preferred.Length == 0) return new(-1, allowFallback ? usable : []);
        return new(Preferred(instances, usable, preferred), preferred);
    }

    private static int Preferred(IReadOnlyList<JsonElement> instances, UnityProject[] usable, UnityProject[] preferred)
    {
        // The host resolves the full heading (including names containing
        // " - ") against all projects. Never guess from the shortened caption.
        int index = -1;
        for (int i = 0; i < instances.Count; i++)
        {
            var window = instances[i];
            var id = window.Text("projectId");
            var project = preferred.FirstOrDefault(p => p.Id == id);
            if (project == null) continue;
            if (index >= 0) return -1;
            if (project.Running != "open" ||
                string.IsNullOrWhiteSpace(project.Name) || string.IsNullOrWhiteSpace(project.Version) ||
                window.Text("version") != project.Version ||
                usable.Count(p => p.Id == id || (p.Name == project.Name && p.Version == project.Version)) != 1)
                return -1;
            index = i;
        }
        if (index < 0) return -1;
        var selected = instances[index];
        var handle = selected.Text("window");
        var process = Pid(selected);
        if (string.IsNullOrWhiteSpace(handle) || handle == "0" || process == 0 ||
            instances.Count(w => w.Text("window") == handle || Pid(w) == process) != 1)
            return -1;
        return index;
    }

    private static uint Pid(JsonElement window) =>
        window.ValueKind == JsonValueKind.Object && window.TryGetProperty("pid", out var pid) &&
        pid.ValueKind == JsonValueKind.Number && pid.TryGetUInt32(out var value) ? value : 0;
}

// Discovery is a snapshot. A refresh may change both the order and the
// recommended project, but must never silently replace a chosen window.
internal sealed record UnityTargets(UnityTargets.Window[] Windows, int Preferred, int Selected)
{
    internal sealed record Window(string Handle, uint Pid, string ProjectId, string Name, string Version, string Scene)
    {
        // A tooltip only. The executable path can be unreadable and must
        // never be used to select, authorize or launch a destination.
        internal string EditorPathLabel { get; init; } = "";
        internal JsonObject Target => new() { ["window"] = Handle, ["pid"] = (long)Pid };

        internal bool SameDestination(Window? other) => other != null &&
            Handle == other.Handle && Pid == other.Pid && ProjectId == other.ProjectId &&
            Name == other.Name && Version == other.Version;
    }

    internal static UnityTargets Read(JsonElement data, string[] avatars, Window? previous = null) =>
        ReadCore(data, previous, (rows, projects) => UnityDestination.ForSet(rows, projects, avatars));

    internal static UnityTargets ReadProduct(JsonElement data, Window? previous = null)
    {
        // A partial list of links could turn an ambiguous recommendation
        // into an apparently unique one. Ignore malformed hints as a whole.
        var ids = data.Rows("linkedProjectIds");
        string[] linked = ids.All(id => id.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(id.GetString()))
            ? ids.Select(id => id.GetString()!).ToArray() : [];
        return ReadCore(data, previous, (rows, projects) => UnityDestination.ForProduct(rows, projects, linked));
    }

    private static UnityTargets ReadCore(JsonElement data, Window? previous,
        Func<JsonElement[], UnityProject[], UnityDestination> recommend)
    {
        static InvalidOperationException Invalid() =>
            new("起動中の Unity の情報を確認できません。ウィンドウを確認して、もう一度検出してください。");
        static void CheckObject(JsonElement row)
        {
            var fields = new HashSet<string>(StringComparer.Ordinal);
            if (row.ValueKind != JsonValueKind.Object || row.EnumerateObject().Any(field => !fields.Add(field.Name)))
                throw Invalid();
        }

        var instances = data;
        if (data.ValueKind == JsonValueKind.Object)
        {
            CheckObject(data);
            if (!data.TryGetProperty("instances", out instances) ||
                data.TryGetProperty("projects", out var registry) && registry.ValueKind != JsonValueKind.Array)
                throw Invalid();
        }
        if (instances.ValueKind != JsonValueKind.Array) throw Invalid();
        var rows = instances.EnumerateArray().ToArray();
        var projects = LibraryClient.ReadProjects(data);
        var handles = new HashSet<string>(StringComparer.Ordinal);
        var processes = new HashSet<uint>();
        var windows = new Window[rows.Length];
        for (int i = 0; i < rows.Length; i++)
        {
            var row = rows[i];
            CheckObject(row);
            string handle = row.Text("window");
            // Rust serializes HWND as usize.to_string(), and returns at most
            // one main editor window per nonzero process ID.
            if (!nuint.TryParse(handle, NumberStyles.None, CultureInfo.InvariantCulture, out var hwnd) ||
                hwnd == 0 || hwnd.ToString(CultureInfo.InvariantCulture) != handle || !handles.Add(handle) ||
                !row.TryGetProperty("pid", out var pid) || pid.ValueKind != JsonValueKind.Number ||
                !pid.TryGetUInt32(out uint process) || process == 0 || !processes.Add(process))
                throw Invalid();

            // The old array reply has no registry. The current host can also
            // omit projectId for a single window, or return null if unresolved.
            string caption = row.Text("project");
            string id = row.Text("projectId");
            // A project-scoped reply deliberately omits the window title and
            // scene. Only its one verified, running registration can name it.
            if (!row.TryGetProperty("project", out _))
            {
                if (rows.Length != 1 || data.Rows("projects") is not [var registration] ||
                    projects is not [var resolved] || UnityDestination.ProjectWindow(data, resolved) != 0)
                    throw Invalid();
                CheckObject(registration);
                caption = resolved.Name;
            }
            if (string.IsNullOrWhiteSpace(caption) ||
                !row.TryGetProperty("version", out var version) || version.ValueKind != JsonValueKind.String ||
                row.TryGetProperty("scene", out var scene) && scene.ValueKind != JsonValueKind.String ||
                row.TryGetProperty("projectId", out var projectId) && projectId.ValueKind != JsonValueKind.Null &&
                    string.IsNullOrWhiteSpace(id)) throw Invalid();
            var matches = projects.Where(p => id.Length > 0 && p.Id == id).Take(2).ToArray();
            string name = matches is [var match] && !string.IsNullOrWhiteSpace(match.Name) ? match.Name : caption;
            windows[i] = new(handle, process, id, name, row.Text("version"), row.Text("scene"))
            {
                EditorPathLabel = UnityArchiveSelection.DisplayEntry(row.Text("editorPath"))
            };
        }

        int preferred = recommend(rows, projects).PreferredIndex;
        int selected = previous != null ? Array.FindIndex(windows, w => w.SameDestination(previous)) :
            windows.Length == 1 ? 0 : preferred;
        return new(windows, preferred, selected);
    }
}
