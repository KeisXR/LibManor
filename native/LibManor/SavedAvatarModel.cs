using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

// Only choose among the host's candidates. Keep product and tool selections
// separate, in the original order, even if a filter hides some of the rows.
internal sealed class SavedAvatarModel
{
    internal sealed record Product(string Id, string Title, string Reason, string[] Files, string Hint,
        string[] Evidence, bool Body, bool Recommended)
    {
        internal string Description => string.Join(" ・ ", new[] { Reason, string.Join("、", Files),
            Hint.Length > 0 ? Hint : Files.Length == 0 ? "ファイル指定なし" : "" }.Where(s => s.Length > 0));
        internal bool Matches(string query) => Match(query, Title, Id, Reason, string.Join(" ", Files));
    }

    internal readonly string Id, Name, Target;
    internal readonly Product[] Products;
    internal readonly SetTool[] Tools;
    internal readonly HashSet<string> Chosen = [], Recorded = [];
    internal readonly string[] Warnings;
    internal readonly string Unmatched;
    internal static bool Match(string query, params string[] fields)
    {
        var text = Workspace.Fold(string.Join(" ", fields));
        return Workspace.Fold(query).Split(' ', StringSplitOptions.RemoveEmptyEntries).All(t => text.Contains(t));
    }

    internal static string[] Strings(JsonElement obj, string key) =>
        obj.Rows(key).Select(v => v.GetString() ?? "").Where(v => v.Length != 0).ToArray();

    internal SavedAvatarModel(JsonElement draft)
    {
        Id = draft.Text("id");
        Name = draft.Text("name");
        Target = draft.Text("avatarId");
        Products = draft.Rows("items").Select(p => new Product(p.Text("boothId"), p.Text("title"),
            p.Text("reason"), Strings(p, "files"), p.Text("fileHint"), Strings(p, "evidence"),
            p.Flag("body"), p.Flag("selected") && !p.Flag("body"))).ToArray();
        Tools = draft.Rows("tools").Select(t => new SetTool(t.Text("kind"), t.Text("name"),
            t.Text("relation"), t.Text("boothId") is { Length: > 0 } id ? id : null)).ToArray();
        Chosen.UnionWith(Products.Where(p => p.Recommended).Select(p => p.Id));
        Recorded.UnionWith(Tools.Where(t => t.Relation == "both").Select(t => t.Kind));
        Warnings = Strings(draft, "warnings");
        var counts = new List<string>();
        if (draft.TryGetProperty("unmatchedByKind", out var totals))
        {
            void Add(string title, string[] kinds)
            {
                var total = kinds.Sum(k => totals.Number(k));
                if (total > 0) counts.Add($"{title} {total} 件");
            }
            Add("モデル・素材", ["mesh", "prefab", "material", "texture"]);
            Add("動き・表情", ["controller", "clip"]);
        }
        if (counts.Count == 0 && draft.Number("unmatched") > 0) counts.Add($"未照合の素材 {draft.Number("unmatched")} 件");
        Unmatched = string.Join(" ／ ", counts);
    }

    internal JsonObject Create(string name, string? avatarId, bool fromEditor = false)
    {
        if (Id.Length == 0 || string.IsNullOrWhiteSpace(name) || Chosen.Count == 0)
            throw new InvalidOperationException("保存するセット名と商品を確認してください。");
        return new JsonObject
        {
            ["op"] = fromEditor ? "editorCreate" : "savedAvatarCreate",
            ["selection"] = new JsonObject
            {
                ["id"] = Id, ["name"] = name.Trim(), ["avatarId"] = avatarId,
                ["boothIds"] = ProjectTransfer.Values(Products.Where(p => Chosen.Contains(p.Id)).Select(p => p.Id)),
                ["toolKinds"] = ProjectTransfer.Values(Tools.Where(t => Recorded.Contains(t.Kind)).Select(t => t.Kind))
            }
        };
    }
}
