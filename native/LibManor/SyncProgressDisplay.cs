using System;
using System.Text.Json;

namespace LibManor;

// Mirrors progressTrackProps in projectSyncProgress.ts. A project is identified
// by the host's index within one reviewed snapshot, never by its display name.
internal readonly record struct SyncProgressDisplay(string Label, double Value, double Maximum)
{
    internal static SyncProgressDisplay? Read(JsonElement step)
    {
        if (step.ValueKind != JsonValueKind.Object || step.Flag("done")) return null;
        string label = step.Text("label") is { Length: > 0 } text ? text : "同期中";
        if (step.Text("detail") is { Length: > 0 } detail) label += "　" + detail;
        if (Number(step, "percent") is double percent)
            return new(label, Math.Clamp(Math.Floor(percent + .5), 0, 100), 100);
        if (Number(step, "total") is double total && total > 0)
            return new(label, Math.Clamp(Number(step, "current") ?? 0, 0, total), total);
        return new(label, 0, 0);
    }

    private static double? Number(JsonElement step, string key) =>
        step.TryGetProperty(key, out var value) && value.ValueKind == JsonValueKind.Number &&
        value.TryGetDouble(out var n) && double.IsFinite(n) ? n : null;

    internal static string State(JsonElement row)
    {
        var state = row.Flag("syncing") ? "送受信中" : row.Text("state");
        if (row.Flag("stale")) state += " ・ ロックの更新が止まっています";
        else if (row.Flag("locked")) state += " ・ ロック中";
        if (row.Flag("dirty")) state += " ・ 未送信の変更あり";
        return state;
    }
}
