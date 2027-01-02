using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// A plan is tied to the visible project. The host retains the actual choices,
// filesystem snapshot and server settings until the final, one-use approval.
internal sealed record SyncFirstSend
{
    private const string Stale = "確認した内容が変わりました。初回送信の内容をもう一度確認してください。";
    private readonly string projectId;
    private readonly HashSet<string> offered = new(StringComparer.Ordinal);
    private readonly HashSet<string> selected = new(StringComparer.Ordinal);

    internal string Mode { get; }
    internal string RepoName { get; }
    internal string SuggestedDest { get; }
    internal string AlternativeName { get; }
    internal string Server { get; }
    internal string Username { get; }
    internal string Revision { get; }
    internal bool CanSend { get; }
    internal bool CanSwitch { get; }
    internal bool FixedName { get; }
    internal bool RetryInPlace { get; }
    internal bool Abandoned { get; }
    internal bool LockHeld { get; }
    internal string[] Selected => selected.ToArray();

    private static string Token(JsonElement row)
    {
        string revision = row.Text("revision");
        if (revision.Length != 32 || !revision.All(char.IsAsciiHexDigitLower))
            throw new InvalidOperationException(Stale);
        return revision;
    }

    internal static SyncFirstSend Read(string projectId, JsonElement report) => new(projectId, report);

    private SyncFirstSend(string id, JsonElement report)
    {
        projectId = id;
        Mode = report.Text("mode");
        if (string.IsNullOrWhiteSpace(id) || report.Text("id") != id || Mode is not ("copy" or "in-place" or "onboard" or "retry"))
            throw new InvalidOperationException(Stale);
        Revision = Token(report);
        if (Mode == "retry")
        {
            bool RequiredFlag(string key) => report.TryGetProperty(key, out var value) &&
                value.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? value.GetBoolean() : throw new InvalidOperationException(Stale);
            FixedName = RequiredFlag("fixedName");
            RetryInPlace = RequiredFlag("retryInPlace");
            Abandoned = RequiredFlag("abandoned");
            LockHeld = RequiredFlag("lockHeld");
            if (!report.TryGetProperty("remaining", out var remaining) || remaining.ValueKind != JsonValueKind.Array ||
                remaining.EnumerateArray().Any(item => item.ValueKind != JsonValueKind.String))
                throw new InvalidOperationException(Stale);
        }
        RepoName = report.Text("repoName");
        SuggestedDest = Mode == "retry" ? "" : report.Text("suggestedDest");
        AlternativeName = FixedName ? "" : report.Text("alternativeName");
        Server = report.Text("server");
        Username = report.Text("username");
        CanSwitch = Mode is "copy" or "in-place" && report.Flag("canSwitch");
        if (!report.TryGetProperty("choices", out var choices) || choices.ValueKind != JsonValueKind.Array)
            throw new InvalidOperationException(Stale);
        foreach (var choice in choices.EnumerateArray())
        {
            string key = choice.Text("key");
            if (string.IsNullOrWhiteSpace(key) || !offered.Add(key) ||
                !choice.TryGetProperty("selected", out var enabled) ||
                enabled.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
                throw new InvalidOperationException(Stale);
            if (enabled.GetBoolean()) selected.Add(key);
        }
        CanSend = report.Flag("canRun") && report.Flag("serverOk") &&
            report.TryGetProperty("nameTaken", out var taken) && taken.ValueKind == JsonValueKind.False &&
            report.TryGetProperty("choicesTruncated", out var more) && more.ValueKind == JsonValueKind.False &&
            report.TryGetProperty("blockCount", out var blocks) && blocks.ValueKind == JsonValueKind.Number &&
            blocks.TryGetInt64(out long count) && count == 0 &&
            !string.IsNullOrWhiteSpace(RepoName) && !string.IsNullOrWhiteSpace(Server) && !string.IsNullOrWhiteSpace(Username);
    }

    internal bool Changed(string name, bool inPlace, IEnumerable<string> choices) =>
        name.Trim() != RepoName || inPlace != (Mode == "in-place") || !selected.SetEquals(choices);

    private JsonObject Request(string action, string revision) => new()
    {
        ["op"] = "syncWork", ["action"] = action, ["id"] = projectId, ["revision"] = revision
    };

    internal JsonObject Recheck(string name, bool inPlace, IEnumerable<string> choices)
    {
        // RetryInPlace describes the prior attempt. The engine restores that
        // mode from its journal, so a retry must never request a new one.
        if ((!CanSwitch && inPlace != (Mode == "in-place")) || (FixedName && name.Trim() != RepoName))
            throw new InvalidOperationException(Stale);
        var keys = new HashSet<string>(StringComparer.Ordinal);
        var values = new JsonArray();
        foreach (string key in choices)
        {
            if (!offered.Contains(key) || !keys.Add(key)) throw new InvalidOperationException(Stale);
            values.Add(JsonValue.Create(key));
        }
        var request = Request("onboardRecheck", Revision);
        request["repoName"] = name.Trim();
        request["inPlace"] = inPlace;
        request["choices"] = values;
        request["confirmed"] = true;
        return request;
    }

    internal JsonObject Prepare(string dest)
    {
        if (!CanSend) throw new InvalidOperationException(Stale);
        var request = Request("onboardPrepare", Revision);
        if (Mode == "copy")
        {
            if (string.IsNullOrWhiteSpace(dest)) throw new InvalidOperationException("コピー先を指定してください。");
            request["dest"] = dest;
        }
        return request;
    }

    internal JsonObject Apply(JsonElement confirmation, string dest)
    {
        var revision = Token(confirmation);
        if (!CanSend || revision == Revision || confirmation.Text("id") != projectId ||
            confirmation.Text("mode") != Mode || confirmation.Text("repoName") != RepoName ||
            confirmation.Text("server") != Server || confirmation.Text("username") != Username)
            throw new InvalidOperationException(Stale);
        if (Mode == "copy")
        {
            if (string.IsNullOrWhiteSpace(dest) || confirmation.Text("dest") != dest)
                throw new InvalidOperationException(Stale);
        }
        else if (confirmation.TryGetProperty("dest", out var path) &&
            !(path.ValueKind == JsonValueKind.Null || (path.ValueKind == JsonValueKind.String && path.GetString() == "")))
            throw new InvalidOperationException(Stale);
        var request = Request("onboardApply", revision);
        request["confirmed"] = true;
        return request;
    }
}
