using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal sealed record SyncAlert(string Session, long? TargetIndex, bool Conflict, string Title, string Message);

// DesktopHost serializes changes and takes under the same lock as child replacement.
// Keep only the first three descriptions, even if a worker emits a long burst.
internal sealed class SyncNoticeBatch
{
    internal string? Session { get; private set; }
    private string? summary, foreground;
    internal string? TrayLabel => foreground ?? summary;

    // Summary updates are not notices. They neither advance the notice ID
    // nor start a new batch. Remember the latest one during a manual send.
    internal void ReceiveTray(JsonElement row)
    {
        if (Session == null || row.Text("session") != Session) return;
        string label = row.Text("label");
        if (label.Length is > 0 and <= 96 && !string.IsNullOrWhiteSpace(label) && !label.Any(char.IsControl))
            summary = label;
    }

    internal void ReceiveProgress(JsonElement step)
    {
        // Manual setup and initial send can also run before the hub starts.
        if (step.ValueKind != JsonValueKind.Object || !step.TryGetProperty("background", out var bg) ||
            bg.ValueKind != JsonValueKind.False || !step.TryGetProperty("done", out var done)) return;
        if (done.ValueKind == JsonValueKind.True) { EndProgress(); return; }
        if (done.ValueKind != JsonValueKind.False) return;
        // The host clears the project and free text before formatting this verb.
        string verb = step.Text("label");
        if (verb.Length is 0 or > 48 || verb.Any(char.IsControl)) return;
        foreground = step.TryGetProperty("percent", out var field) && field.ValueKind == JsonValueKind.Number &&
            field.TryGetInt32(out var percent) ? $"{verb} {Math.Clamp(percent, 0, 100)}%" : verb;
    }

    internal void EndProgress() => foreground = null;
    private ulong seen;
    private readonly List<string> lines = [];
    private SyncAlert? first;
    private long? target;
    private bool conflict;
    private int count;

    private void Clear()
    {
        lines.Clear();
        first = null;
        target = null;
        conflict = false;
        count = 0;
    }

    internal void Reset()
    {
        Session = null;
        foreground = summary = null;
        seen = 0;
        Clear();
    }

    // Signal only lifecycle changes and the first arrival of each batch.
    internal bool Receive(JsonElement row)
    {
        string session = row.Text("session");
        if (session.Length != 32 || !session.All(char.IsAsciiHexDigit)) return false;
        string phase = row.Text("phase");
        if (phase == "start" && session != Session)
        {
            Reset();
            Session = session;
            return true;
        }
        if (session != Session) return false;
        if (phase == "stop")
        {
            Reset();
            return true;
        }
        string kind = row.Text("kind"), title = row.Text("title"), headline = row.Text("headline");
        if (phase != "notice" || kind is not ("conflict" or "error") || string.IsNullOrWhiteSpace(title) ||
            !row.TryGetProperty("id", out var id) || id.ValueKind != JsonValueKind.Number ||
            !id.TryGetUInt64(out ulong number) || number <= seen) return false;
        seen = number;
        long? index = row.TryGetProperty("targetIndex", out var field) && field.ValueKind == JsonValueKind.Number &&
            field.TryGetInt64(out long value) && value >= 0 ? value : null;
        if (first == null)
        {
            target = index;
            first = new(session, index, index.HasValue && kind == "conflict", title,
                (headline + "\n" + row.Text("message")).Trim());
        }
        else if (index != target) target = null;
        conflict |= kind == "conflict";
        if (lines.Count < 3) lines.Add((title + "：" + headline).TrimEnd('：'));
        return ++count == 1;
    }

    internal bool Pending => first != null;

    internal SyncAlert? Take(string session)
    {
        if (first == null || Session != session) return null;
        var result = count == 1 ? first : new SyncAlert(session, target, target.HasValue && conflict,
            $"プロジェクト同期：確認が必要な知らせが {count:N0} 件あります",
            string.Join("\n", lines) + (count > 3 ? $"　ほか {count - 3:N0} 件" : ""));
        Clear();
        return result;
    }
}
