using System;
using System.Collections.Generic;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

internal sealed record AgentAccess(bool Library, bool Files, bool Projects, string Download, bool Import, bool Adult)
{
    internal static readonly AgentAccess Default = new(true, true, true, "off", false, false);
    internal static readonly AgentAccess None = new(false, false, false, "off", false, false);

    internal static AgentAccess Read(JsonElement status)
    {
        var p = status.GetProperty("permissions");
        return new(p.Flag("allowLibrary"), p.Flag("allowFiles"), p.Flag("allowUnityProject"),
            status.Flag("extensionEnabled") && p.Text("download") is "ask" or "auto" ? p.Text("download") : "off",
            p.Flag("allowUnityImport"), p.Flag("includeAdult"));
    }

    internal string Summary()
    {
        var operations = new List<string>();
        if (Library) operations.Add("ライブラリの閲覧");
        if (Files) operations.Add("ファイル・パス");
        if (Projects) operations.Add("Unity プロジェクト");
        if (Download == "ask") operations.Add("ダウンロード（確認あり）");
        if (Download == "auto") operations.Add("ダウンロード（確認なし）");
        if (Import) operations.Add("Unity へのインポート");
        if (Adult) operations.Add("R-18 を含む");
        return operations.Count == 0 ? "すべて制限中" : "許可中　" + string.Join("、", operations);
    }

    internal JsonObject Save() => new()
    {
        ["op"] = "mcpSettings", ["confirmed"] = true, ["enabled"] = true,
        ["permissions"] = new JsonObject
        {
            ["allowLibrary"] = Library, ["allowFiles"] = Files, ["allowUnityProject"] = Projects,
            ["download"] = Download, ["allowUnityImport"] = Import, ["includeAdult"] = Adult
        }
    };

    internal static string Configuration(JsonElement status) => new JsonObject
    {
        ["mcpServers"] = new JsonObject
        {
            ["vrclibman"] = new JsonObject
            {
                ["command"] = status.Text("command"), ["args"] = new JsonArray(JsonValue.Create(status.Text("argument")))
            }
        }
    }.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
}
