using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Keep consent tied to the exact comparison and direction shown in the dialog.
internal sealed class SetSyncPlan(JsonElement comparison)
{
    internal sealed record Row(string Id, string Description, bool Risk, bool Remove, bool Conflict);
    private readonly HashSet<string> selected = [];
    internal bool Pull { get; private set; } = true;
    internal string Parent => comparison.Text("parentName");
    internal Row[] Rows { get; private set; } = Read(comparison, true);
    internal int Count => selected.Count;
    internal bool Includes(Row row) => selected.Contains(row.Id);
    internal Row[] SelectedRisks() => Rows.Where(row => row.Risk && Includes(row)).ToArray();

    internal void Direction(bool pull)
    {
        if (pull == Pull) return;
        Clear();
        Pull = pull;
        Rows = Read(comparison, pull);
    }

    internal void Clear() => selected.Clear();
    internal void SelectSafe()
    {
        Clear();
        selected.UnionWith(Rows.Where(row => !row.Risk).Select(row => row.Id));
    }
    internal void Toggle(Row row, bool value)
    {
        if (value) selected.Add(row.Id);
        else selected.Remove(row.Id);
    }

    internal string Warning()
    {
        var risks = SelectedRisks();
        if (risks.Length == 0) return "";
        return $"削除 {risks.Count(row => row.Remove)} 件 ／ 上書き {risks.Count(row => !row.Remove || row.Conflict)} 件";
    }

    internal JsonObject Request(string setId, string folderId)
    {
        if (Count == 0) throw new InvalidOperationException("反映する商品を選んでください。");
        var chosen = Rows.Where(Includes).ToArray();
        return new JsonObject
        {
            ["op"] = "setSync", ["setId"] = setId, ["folderId"] = folderId,
            ["direction"] = Pull ? "pull" : "push",
            ["revision"] = JsonNode.Parse(comparison.GetProperty("revision").GetRawText()),
            ["boothIds"] = ProjectTransfer.Values(chosen.Select(r => r.Id)),
            ["confirmRisks"] = ProjectTransfer.Values(chosen.Where(r => r.Risk).Select(r => r.Id))
        };
    }

    private static Row[] Read(JsonElement diff, bool pull) => diff.Rows("changes").Select(change =>
    {
        var before = change.GetProperty(pull ? "child" : "parent");
        var after = change.GetProperty(pull ? "parent" : "child");
        bool removal = after.ValueKind == JsonValueKind.Null;
        bool risky = change.GetProperty(pull ? "pullRisk" : "pushRisk").GetBoolean();
        var add = pull ? "このフォルダに追加" : "親セットに追加";
        var operation = removal ? (pull ? "このフォルダから外す" : "親セットから外す")
            : (before.ValueKind == JsonValueKind.Null ? add : "使用ファイルを変更") + $"（{Describe(after)}）";
        return new Row(change.Text("boothId"), $"{Describe(before)} → {operation}", risky, removal, change.Flag("conflict"));
    }).ToArray();

    private static string Describe(JsonElement entry)
    {
        if (entry.ValueKind == JsonValueKind.Null) return "未登録";
        var names = string.Join("、", entry.Rows("files").Select(file => file.GetString()));
        return names == "" ? "ファイル指定なし" : names;
    }
}
