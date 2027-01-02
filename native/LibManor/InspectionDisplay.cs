using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace LibManor;

// Apply only to labels. File paths, lookup keys, and entries sent to the host
// always retain their original spelling.
internal static class InspectionDisplay
{
    internal static bool Inside(string path, string root)
    {
        var comparison = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;
        return root != "" && (path.Equals(root, comparison) ||
            path.StartsWith(root.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar) + Path.DirectorySeparatorChar, comparison));
    }

    // Summary lookups are cache-only, but reading a detailed report also
    // probes the file. Never wake a share for an automatic refresh.
    internal static bool CanRefresh(string path, JsonElement location) =>
        !path.StartsWith(@"\\", StringComparison.Ordinal) && !path.StartsWith("//", StringComparison.Ordinal) &&
        Inside(path, location.Text("folder")) && !Inside(path, location.Text("remote"));

    internal static string Label(string value)
    {
        var plain = Regex.Replace(value, @"[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F\u061C\u200E\u200F\u2028-\u202E\u2066-\u2069\uFEFF]", "");
        return Regex.Replace(plain, @"[\r\n\t]+", " ");
    }

    internal static string Date(long seconds)
    {
        if (seconds is <= 0 or > 253402300799) return "日時不明";
        return DateTimeOffset.FromUnixTimeSeconds(seconds).ToLocalTime().ToString("yyyy/MM/dd HH:mm");
    }

    internal static int Order(JsonElement report) =>
        report.Text("action") == "stop" ? 0 : report.Text("level") == "high" ? 1 :
        report.Text("action") == "review" ? 2 : report.Text("level") == "notice" ? 3 : 4;

    internal enum FindingGroup { Urgent, Editor, Info }
    internal const int InlinePathLimit = 5;
    internal sealed record Finding(FindingGroup Group, string Label, long Count, string[] InlinePaths,
        string[] RemainingPaths, long Omitted);

    // Presentation only. Keep unrecognised review findings visible even if the
    // host gains new kinds before the client does.
    internal static ILookup<FindingGroup, Finding> Findings(JsonElement report) =>
        report.Rows("findings").Select(row =>
        {
            var group = !row.Flag("review") ? FindingGroup.Info :
                row.Text("kind") is "editor_script" or "assembly_editor" or "edit_callback" or "build_callback"
                    ? FindingGroup.Editor : FindingGroup.Urgent;
            var count = row.Number("count");
            var paths = row.Rows("paths").Select(path => Label(path.GetString() ?? "")).ToArray();
            var split = Math.Min(InlinePathLimit, paths.Length);
            return new Finding(group, Label(row.Text("label")), count, paths[..split], paths[split..],
                Math.Max(0, count - paths.Length));
        }).ToLookup(finding => finding.Group);

    internal static string Outcome(JsonElement report) => report.Text("action") switch
    {
        "stop" => "渡せません", "review" => "要確認", "proceed" => "追加確認なし", _ => "判定不明"
    };

    internal static string RiskAndCoverage(JsonElement report)
    {
        string risk = report.Text("level") switch
        {
            "info" => "情報", "notice" => "注意", "high" => "高リスク", _ => "不明"
        };
        return risk + " ・ " + (report.Text("coverage") == "complete" ? "対象範囲の検査完了" : "未確認の部分あり");
    }

    internal static string Verdict(JsonElement report) => Outcome(report) + " ・ " + RiskAndCoverage(report);

    internal static string Explanation(string state) => state switch
    {
        "ready" => "",
        "missing" => "まだ静的検査の記録がありません。",
        "outdated" => "検査規則などが変わりました。もう一度検査してください。",
        "empty" => "この書庫には Unity パッケージがありません。素材を包んで渡すときは、その場で検査します。",
        "unlisted" => "書庫の一覧を確認できず、パッケージ数は不明です。",
        "failed" => "ファイルの読み取りに失敗しました。検査は未完了です。",
        "limit" => "件数または容量の上限を超えたため、検査は未完了です。",
        "timeout" => "時間の上限に達したため、検査は未完了です。",
        _ => "検査結果を確認できません。記録を読み直してください。"
    };

    internal sealed class Counts
    {
        private long total, done, review, blocked;
        internal int Unknown { get; set; }
        internal void Add(JsonElement page)
        {
            long count = page.Number("total");
            if (page.Text("state") == "unlisted" || count == 0 && page.Text("state") != "empty") Unknown++;
            total += count;
            foreach (var entry in page.Rows("items"))
            {
                if (!entry.TryGetProperty("report", out var report)) continue;
                if (report.Text("coverage") == "complete") done++;
                if (report.Text("action") == "review") review++;
                if (report.Text("action") == "stop") blocked++;
            }
        }
        internal string Summary => $"対象 {total:N0} 件 ・ 完了 {done:N0} 件 ・ 未完了 {Math.Max(0, total - done):N0} 件\n要確認 {review:N0} 件 ・ 停止 {blocked:N0} 件" +
            (Unknown == 0 ? "" : $" ・ 件数不明 {Unknown:N0} ファイル");
    }
}
