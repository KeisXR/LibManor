using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// The host owns the path and validates the registry again at commit.
// The UI only confirms the exact visible project it originally selected.
internal sealed record SyncRegistration(string ProjectId, string Folder, string Operation)
{
    internal bool Adding => Operation == "add";
    internal string Action => Adding ? "フォルダを追加" : "設定から外す";

    internal static SyncRegistration? Read(string id, string folder, JsonElement session, JsonElement snapshot)
    {
        if (id == "" || folder == "" || !session.Flag("readable") || !snapshot.Flag("readable") ||
            snapshot.Flag("blocked") || session.Flag("isolated") ||
            !session.TryGetProperty("active", out var active) || active.ValueKind != JsonValueKind.False ||
            !session.TryGetProperty("registration", out var info) || info.ValueKind != JsonValueKind.Object)
            return null;
        var rows = snapshot.Rows("projects");
        return info.Text("operation") switch
        {
            "add" when rows.Length == 0 => new(id, folder, "add"),
            "remove" when rows is [var row] && row.Flag("available") && !row.Flag("enabled") &&
                !row.Flag("blocked") && !row.Flag("interrupted") && !row.Flag("releasePending") &&
                row.Number("unpushed") == 0 => new(id, folder, "remove"),
            _ => null
        };
    }

    internal JsonObject Request(string? revision = null)
    {
        var request = new JsonObject
        {
            ["op"] = "syncWork", ["id"] = ProjectId, ["operation"] = Operation,
            ["action"] = revision == null ? "registrationPlan" : "registrationApply"
        };
        if (revision != null)
        {
            request["revision"] = revision;
            request["confirmed"] = true;
        }
        return request;
    }

    internal string Verify(JsonElement plan)
    {
        var revision = plan.Text("revision");
        if (plan.Text("id") != ProjectId || plan.Text("operation") != Operation || plan.Text("path") != Folder ||
            revision.Length != 32 || !revision.All(char.IsAsciiHexDigit))
            throw new InvalidOperationException("登録先が変わりました。プロジェクトを選び直してください。");
        return revision;
    }
}
