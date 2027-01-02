using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;

namespace LibManor;

// Persist only the identity of the requested edition and a closed set of outcomes.
// A name, path, URL, title or error payload from BOOTH must never reach this file.
internal enum DownloadOutcome
{
    Receiving, Moving, Interrupted, Done, Login, Age, Gone, Connection, Folder, Placement, Changed, Cancelled, Unknown, Routing
}

internal enum DownloadMatch { Changed, Saved, CheckStorage, Available }

// Like applyFileStatus in downloads.ts, a missing count in a receiving event
// keeps the last observation for this attempt. A reported zero is meaningful.
internal readonly record struct DownloadBytes(long Received, long Total)
{
    internal static long? Read(JsonElement data, string key) =>
        data.ValueKind == JsonValueKind.Object && data.TryGetProperty(key, out var field) &&
        field.ValueKind == JsonValueKind.Number && field.TryGetInt64(out var n) && n >= 0 ? n : null;

    internal DownloadBytes Apply(string phase, long? received, long? total)
    {
        if (phase != "receiving") return default;
        long size = total ?? Total;
        long amount = received ?? Received;
        return new(size > 0 ? Math.Min(amount, size) : amount, size);
    }
}

internal readonly record struct AgentTransferSummary(int Count, int Queued, int Moving, long Received, long Total);

// Session-local MCP progress. DesktopHost owns synchronization and clears
// the active IDs when the host exits. Nothing here belongs in the journal.
internal sealed class AgentDownloadProgress
{
    private readonly Dictionary<ulong, (string Phase, DownloadBytes Bytes)> active = new();

    internal void Clear() => active.Clear();

    internal void Apply(JsonElement data)
    {
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty("id", out var key) ||
            key.ValueKind != JsonValueKind.Number || !key.TryGetUInt64(out var id) || id == 0) return;
        var phase = data.Text("phase");
        if (phase == "end")
        {
            active.Remove(id);
            return;
        }
        if (phase is not ("queued" or "receiving" or "moving")) return;
        var prior = active.GetValueOrDefault(id);
        if (prior.Phase == "moving" || prior.Phase == "receiving" && phase == "queued") return;
        active[id] = (phase, prior.Bytes.Apply(phase, DownloadBytes.Read(data, "received"), DownloadBytes.Read(data, "total")));
    }

    internal AgentTransferSummary Summary
    {
        get
        {
            int queued = 0, moving = 0;
            long received = 0, total = 0;
            bool known = true;
            foreach (var (phase, bytes) in active.Values)
            {
                if (phase == "queued") queued++;
                if (phase == "moving") moving++;
                received += Math.Min(bytes.Received, long.MaxValue - received);
                // Queued and moving rows also have no total. Never show a
                // misleading percentage if the denominator would overflow.
                if (bytes.Total == 0 || bytes.Total > long.MaxValue - total) known = false;
                else total += bytes.Total;
            }
            return new(active.Count, queued, moving, received, known ? total : 0);
        }
    }
}

internal sealed record DownloadIdentity(string Id, string DownloadId, string Edition)
{
    internal bool Valid => Id.Length is > 0 and <= 20 && Id.All(char.IsAsciiDigit) &&
        DownloadId.Length is > 0 and <= 12 && DownloadId.All(char.IsAsciiDigit) &&
        Edition.Length == 64 && Edition.All(char.IsAsciiHexDigit);

    internal static DownloadIdentity From(string id, JsonElement file)
    {
        var variation = file.Text("variation");
        var name = file.Text("file");
        var downloadId = file.Text("downloadId");
        // Length prefixes prevent two different (edition, name) pairs from sharing a key.
        var text = FormattableString.Invariant($"{id}:{downloadId}:{variation.Length}:{variation}{name.Length}:{name}");
        return new(id, downloadId, Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))));
    }

    internal DownloadMatch Resolve(IEnumerable<JsonElement> files, out JsonElement current)
    {
        current = default;
        if (!Valid) return DownloadMatch.Changed;
        var rows = files.Where(f => f.Text("downloadId") == DownloadId).Take(2).ToArray();
        if (rows.Length != 1 || rows[0].Flag("ambiguous") || rows[0].Flag("localOnly") ||
            !rows[0].Flag("supported") || rows[0].Text("file") == "" || From(Id, rows[0]) != this)
            return DownloadMatch.Changed;
        current = rows[0];
        if (current.Text("path") != "") return DownloadMatch.Saved;
        return current.Flag("saved") ? DownloadMatch.CheckStorage : DownloadMatch.Available;
    }
}

internal sealed record DownloadRecord(DownloadIdentity Target, DownloadOutcome Outcome);

// A short-lived snapshot for the open flyout. Never include paths or stamps
// in DownloadRecord or infer a target from a filename shared by two editions.
internal sealed record SavedDownload(DownloadIdentity Target, string Path, string Stamp, bool CanUnityOpen)
{
    internal static SavedDownload? From(DownloadIdentity target, JsonElement file)
    {
        var path = file.Text("path");
        var stamp = file.Text("stamp");
        if (!file.Flag("saved") || string.IsNullOrWhiteSpace(path) || string.IsNullOrWhiteSpace(stamp)) return null;
        return new(target, path, stamp, file.Flag("canUnityOpen"));
    }

    internal JsonElement Recheck(IEnumerable<JsonElement> files, bool unity)
    {
        if (Target.Resolve(files, out var file) != DownloadMatch.Saved ||
            From(Target, file) != this || unity && !CanUnityOpen)
            throw new InvalidOperationException("配布ファイルの版または保存状況が変わりました。ダウンロード履歴を開き直してください。");
        return file;
    }
}

internal static class DownloadJournal
{
    internal const int Limit = 30;
    private const int MaxBytes = 16384;

    internal static DownloadOutcome Failure(string message, bool moving)
    {
        if (moving) return DownloadOutcome.Placement;
        if (message.Contains("このファイルがありません")) return DownloadOutcome.Gone;
        if (message.Contains("年齢確認")) return DownloadOutcome.Age;
        if (message.Contains("ログイン")) return DownloadOutcome.Login;
        if (message.Contains("中止")) return DownloadOutcome.Cancelled;
        // A missing folder must be fixed before routing can be enabled.
        if (message.Contains("保存先") || message.Contains("フォルダ")) return DownloadOutcome.Folder;
        if (message.Contains("自動整理をオン") || message.Contains("自動整理はオフ")) return DownloadOutcome.Routing;
        if (message.Contains("自動整理") && message.Contains("接続")) return DownloadOutcome.Connection;
        if (message.Contains("移動") || message.Contains("移せ") || message.Contains("整理")) return DownloadOutcome.Placement;
        if (message.Contains("配布") || message.Contains("除外") || message.Contains("項目がありません")) return DownloadOutcome.Changed;
        if (message.Contains("接続") || message.Contains("応答") || message.Contains("拡張機能")) return DownloadOutcome.Connection;
        return DownloadOutcome.Unknown;
    }

    internal static List<DownloadRecord> Read(string path)
    {
        var rows = new List<DownloadRecord>();
        if (!File.Exists(path)) return rows;
        var info = new FileInfo(path);
        if (info.Length > MaxBytes || info.Attributes.HasFlag(System.IO.FileAttributes.ReparsePoint)) throw new InvalidDataException();
        using var json = JsonDocument.Parse(File.ReadAllBytes(path));
        if (json.RootElement.ValueKind != JsonValueKind.Array) throw new InvalidDataException();
        var seen = new HashSet<DownloadIdentity>();
        foreach (var row in json.RootElement.EnumerateArray())
        {
            var key = new DownloadIdentity(row.Text("product"), row.Text("download"), row.Text("edition"));
            if (!key.Valid || !Enum.TryParse<DownloadOutcome>(row.Text("state"), out var state) ||
                !Enum.IsDefined(state) || state.ToString() != row.Text("state") || !seen.Add(key)) continue;
            // A lost response is never proof of failure or permission to send the request again.
            if (state == DownloadOutcome.Receiving) state = DownloadOutcome.Interrupted;
            if (state == DownloadOutcome.Moving) state = DownloadOutcome.Placement;
            rows.Add(new(key, state));
            if (rows.Count >= Limit) break;
        }
        return rows;
    }

    internal static void Save(string path, IEnumerable<DownloadRecord> rows)
    {
        var tmp = path + "." + Guid.NewGuid().ToString("N");
        bool created = false;
        try
        {
            using (var file = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                created = true;
                Write(file, rows);
                file.Flush(true);
            }
            File.Move(tmp, path, true);
        }
        finally { if (created && File.Exists(tmp)) File.Delete(tmp); }

        static void Write(Stream file, IEnumerable<DownloadRecord> rows)
        {
            using var writer = new Utf8JsonWriter(file);
            writer.WriteStartArray();
            foreach (var row in rows.Where(r => r.Target.Valid && Enum.IsDefined(r.Outcome))
                .DistinctBy(r => r.Target).Take(Limit))
            {
                writer.WriteStartObject();
                writer.WriteString("product", row.Target.Id);
                writer.WriteString("download", row.Target.DownloadId);
                writer.WriteString("edition", row.Target.Edition);
                writer.WriteString("state", row.Outcome.ToString());
                writer.WriteEndObject();
            }
            writer.WriteEndArray();
            writer.Flush();
        }
    }
}
