using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal static class ProjectBrowseModel
{
    internal sealed record Group(string Title, UnityProject[] Items);

    // Use the complete footer width even when actions already occupy a second
    // row. Measuring the freed column would alternate between the two layouts.
    internal static (bool Wrap, bool Compact) CardFooter(double width, double history, double commands,
        double insetsAndCount, double fontSize)
    {
        double available = width - history - insetsAndCount;
        bool wrap = available - commands < "導入済み".Length * fontSize;
        return (wrap, available - (wrap ? 0 : commands) < "導入済みアセット".Length * fontSize);
    }

    // Keep a unique name unchanged. For namesakes, include just enough of
    // the parent folders to distinguish e.g. East/Work and West/Work.
    internal static Dictionary<UnityProject, string> FolderHints(IEnumerable<UnityProject> projects)
    {
        var result = new Dictionary<UnityProject, string>();
        foreach (var group in projects.GroupBy(p => p.Name, StringComparer.OrdinalIgnoreCase))
        {
            if (!group.Skip(1).Any()) continue;
            var rows = group.Select(p =>
            {
                var parts = InspectionDisplay.Label(p.ProjectFolder).Split(['/', '\\'], StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length > 0 && string.Equals(parts[^1], p.Name, StringComparison.OrdinalIgnoreCase))
                    parts = parts[..^1];
                return (Project: p, Parts: parts);
            }).ToArray();
            for (int depth = 1; ; depth++)
            {
                var hints = rows.Select(r => string.Join("/", r.Parts[Math.Max(0, r.Parts.Length - depth)..])).ToArray();
                if (hints.Distinct(StringComparer.OrdinalIgnoreCase).Count() < rows.Length && rows.Any(r => r.Parts.Length > depth))
                    continue;
                for (int i = 0; i < rows.Length; i++)
                    result[rows[i].Project] = hints[i].Length > 0 ? hints[i] : InspectionDisplay.Label(rows[i].Project.Version);
                break;
            }
        }
        return result;
    }

    // The list prompt covers the detected, non-hidden inventory, independent
    // of the current search, grouping and kind filter.
    internal static UnityProject[] MissingEditor(IEnumerable<UnityProject> visible) =>
        visible.Where(p => p.Id.Length > 0 && p.State == "ok" && !p.BridgeInstalled && !p.BridgeNeedsRepair).ToArray();

    // A refreshed plan can include additional projects, or change an addition
    // into a repair. Neither can expand the scope of the original choice.
    internal static JsonElement[] EditorAdditions(JsonElement[] rows, string[] requested)
    {
        var ids = new HashSet<string>(requested, StringComparer.Ordinal);
        if (ids.Count != requested.Length || ids.Contains("")) return [];
        var chosen = rows.Where(row => ids.Contains(row.Text("id"))).ToArray();
        if (chosen.Length != ids.Count || chosen.Any(row => row.Text("action") != "add" || !ids.Remove(row.Text("id"))))
            return [];
        return chosen;
    }

    // The trial registry has already been matched to the live inventory by
    // the host. Never infer a link from a copied name, a path or a store.
    internal static Dictionary<string, string> HistoryLabels(JsonElement settings)
    {
        var labels = new Dictionary<string, string>(StringComparer.Ordinal);
        if (!settings.Flag("supported") || !settings.Flag("enabled") ||
            settings.Text("locationError") != "" || settings.Text("registryError") != "") return labels;
        foreach (var group in settings.Rows("projects").GroupBy(p => p.Text("id"), StringComparer.Ordinal))
        {
            if (group.Key.Length == 0 || group.Skip(1).Any()) continue;
            string label = group.First().Text("state") switch
            {
                "active" => "記録中", "paused" => "一時停止中",
                "initializing" => "初回作成中", "needs_relink" => "再紐付け待ち",
                _ => ""
            };
            if (label.Length > 0) labels.Add(group.Key, label);
        }
        return labels;
    }

    internal sealed record HistorySummary(uint? History, uint? Backups, uint? Unresolved,
        string Captured, string Reason, bool Warning, string LocationKey, bool Automatic)
    {
        internal static HistorySummary Read(JsonElement row)
        {
            uint? Count(string field) => row.TryGetProperty(field, out var value) &&
                value.ValueKind == JsonValueKind.Number && value.TryGetUInt32(out var count) ? count : null;
            return new(Count("history"), Count("backups"), Count("unresolved"), row.Text("lastCapturedAt"),
                row.Text("lastReason"), row.Flag("captureWarning"), row.Text("locationKey"), row.Flag("automatic"));
        }

        internal bool Matches(JsonElement status, bool pause) => LocationKey.Length > 0 &&
            status.Flag("supported") && status.Flag("enabled") && status.Text("locationKey") == LocationKey &&
            status.Text("state") == (pause ? "active" : "paused") &&
            status.TryGetProperty("automatic", out var mode) && mode.ValueKind is JsonValueKind.True or JsonValueKind.False &&
            mode.GetBoolean() == Automatic;
    }

    internal sealed record HistoryRow(UnityProject Project, string Status, string Mode, string Store, bool CanOpen,
        int Rank, HistorySummary? Summary = null);

    // Only match the chosen folder, never a display name or the most recent addition.
    internal static UnityProject? HistoryFolder(UnityProject[] projects, string folder)
    {
        string Key(string path) => path.Replace('/', '\\').TrimEnd('\\');
        string key = Key(folder);
        if (key.Length == 0) return null;
        var matches = projects.Where(p => string.Equals(Key(p.ProjectFolder), key, StringComparison.OrdinalIgnoreCase))
            .Take(2).ToArray();
        if (matches.Length > 1 || matches is [var only] &&
            (only.State != "ok" || only.Id.Length == 0 || projects.Count(p => p.Id == only.Id) != 1))
            throw new InvalidOperationException("フォルダに対応するプロジェクトを特定できません。プロジェクト一覧で確認してください。");
        return matches.SingleOrDefault();
    }

    // Use only the host's visible, checked IDs. A missing or ambiguous
    // registration must never be resolved by matching a displayed name.
    internal static HistoryRow[] HistoryRows(IEnumerable<UnityProject> visible, JsonElement settings)
    {
        if (!settings.Flag("supported") || !settings.Flag("enabled") ||
            settings.Text("locationError") != "" || settings.Text("registryError") != "" ||
            !settings.TryGetProperty("projects", out var data) || data.ValueKind != JsonValueKind.Array) return [];
        var labels = HistoryLabels(settings);
        var tracked = settings.Rows("projects").ToLookup(p => p.Text("id"), StringComparer.Ordinal);
        var rows = new List<HistoryRow>();
        foreach (var group in visible.GroupBy(p => p.Id, StringComparer.Ordinal))
        {
            if (group.Key.Length == 0 || group.Skip(1).Any()) continue;
            var project = group.First();
            if (project.State != "ok")
                rows.Add(new(project, "プロジェクトを確認", "", "", false, 5));
            else if (!tracked.Contains(group.Key))
                rows.Add(new(project, "未開始", "", "", true, 4));
            else if (labels.TryGetValue(group.Key, out var label))
            {
                var record = tracked[group.Key].Single();
                int rank = record.Text("state") switch
                {
                    "needs_relink" => 0, "initializing" => 1, "active" => 2, _ => 3
                };
                string mode = rank >= 2 ? (record.Flag("automatic") ? "自動" : "手動") : "";
                rows.Add(new(project, label, mode, record.Text("storePath"), true, rank,
                    rank >= 2 ? HistorySummary.Read(record) : null));
            }
            else rows.Add(new(project, "記録状態を確認", "", "", false, 5));
        }
        return rows.OrderBy(row => row.Rank)
            .ThenBy(row => row.Project.Name, StringComparer.Create(CultureInfo.GetCultureInfo("ja-JP"), true)).ToArray();
    }

    // Group headers and the last, shorter row of each group break the
    // position +/- columns shortcut. Retain the intended column across them.
    internal static int Vertical(IReadOnlyList<int> starts, int count, int index, int delta, ref int column)
    {
        if (index < 0 || index >= count || starts.Count == 0) return -1;
        int row = 0;
        while (row + 1 < starts.Count && starts[row + 1] <= index) row++;
        if (column < 0) column = index - starts[row];
        int target = row + delta;
        if (target < 0 || target >= starts.Count) return -1;
        int end = target + 1 == starts.Count ? count : starts[target + 1];
        return Math.Min(starts[target] + column, end - 1);
    }

    private static readonly CultureInfo Japanese = CultureInfo.GetCultureInfo("ja-JP");
    private static readonly StringComparer AvatarNames = StringComparer.Create(Japanese, CompareOptions.None);
    private static readonly StringComparer CopyNames = StringComparer.Create(Japanese, CompareOptions.NumericOrdering);

    // unity_projects.rs breaks modification-time ties with Rust str::cmp.
    // Unicode scalar order matches UTF-8 byte order, including supplementary characters.
    private static readonly IComparer<string> TieNames = Comparer<string>.Create((left, right) =>
    {
        var a = left.EnumerateRunes();
        var b = right.EnumerateRunes();
        while (a.MoveNext())
        {
            if (!b.MoveNext()) return 1;
            int difference = a.Current.Value.CompareTo(b.Current.Value);
            if (difference != 0) return difference;
        }
        return b.MoveNext() ? -1 : 0;
    });

    internal static string Index(UnityProject p, IReadOnlyDictionary<string, Avatar> avatars)
    {
        string path = p.ProjectFolder;
        var fields = new List<string> { p.Name, path, "Unity", p.Version };
        if (path.Contains('\\')) fields.Add(path.Replace('\\', '/'));
        if (path.Contains('/')) fields.Add(path.Replace('/', '\\'));
        fields.AddRange(p.AvatarIds.Select(id => avatars.GetValueOrDefault(id)?.Name ?? id));
        return Workspace.Fold(string.Join("\n", fields));
    }

    internal static Group[] Groups(IEnumerable<UnityProject> projects, IReadOnlyDictionary<string, Avatar> avatars,
        bool byAvatar, bool hasDates)
    {
        var ordered = hasDates
            ? projects.OrderByDescending(p => p.Modified).ThenBy(p => p.Name, TieNames)
            : projects.OrderBy(p => p.Name, CopyNames);
        if (!byAvatar)
        {
            var groups = ordered.GroupBy(p => p.Running == "open").OrderByDescending(g => g.Key).ToArray();
            return groups.Select(g => new Group(g.Key ? "いま開いているプロジェクト" :
                groups.Length > 1 ? "そのほかのプロジェクト" : "", g.ToArray())).ToArray();
        }

        // As in groupProjects, a project belongs to its first linked avatar only.
        static (int Rank, string Id) Key(UnityProject p) => p.Kind == "world" ? (2, "") :
            p.AvatarIds.Length == 0 ? (1, "") : (0, p.AvatarIds[0]);
        string Title((int Rank, string Id) key) => key.Rank switch
        {
            1 => "アバター未設定", 2 => "ワールド",
            _ => avatars.GetValueOrDefault(key.Id)?.Name ?? "登録のないアバター"
        };
        return ordered.GroupBy(Key).OrderBy(g => g.Key.Rank).ThenBy(g => Title(g.Key), AvatarNames)
            .Select(g => new Group(Title(g.Key), g.ToArray())).ToArray();
    }

    internal static string ModifiedLabel(long seconds, DateTimeOffset now)
    {
        if (seconds <= 0 || seconds > DateTimeOffset.MaxValue.ToUnixTimeSeconds()) return "";
        // The React label counts complete 24-hour periods, including across midnight.
        long days = (now.ToUnixTimeSeconds() - seconds) / 86400;
        return days switch
        {
            <= 0 => "今日",
            1 => "昨日",
            < 30 => $"{days} 日前",
            _ => DateTimeOffset.FromUnixTimeSeconds(seconds).ToOffset(now.Offset)
                .ToString("yyyy/M/d", CultureInfo.InvariantCulture)
        };
    }
}
