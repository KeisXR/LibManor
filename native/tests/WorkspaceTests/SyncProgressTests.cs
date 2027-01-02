using System;
using System.Text.Json;
using LibManor;

internal static class SyncProgressTests
{
    public static void Run()
    {
        static SyncProgressDisplay? Read(string json)
        {
            using var document = JsonDocument.Parse(json);
            return SyncProgressDisplay.Read(document.RootElement);
        }
        if (Read("""{"label":"送信中","detail":"転送 4/8","percent":51.5,"current":4,"total":8}""")
            != new SyncProgressDisplay("送信中　転送 4/8", 52, 100) ||
            Read("""{"percent":-1}""")?.Value != 0 || Read("""{"percent":101}""")?.Value != 100 ||
            Read("""{"current":9,"total":8,"percent":null}""") != new SyncProgressDisplay("同期中", 8, 8) ||
            Read("""{"current":11,"total":0}""")?.Maximum != 0 ||
            Read("""{"current":11,"total":null,"message":"private"}""") != new SyncProgressDisplay("同期中", 0, 0) ||
            Read("""{"done":true,"percent":100}""") != null || SyncProgressDisplay.Read(default) != null)
            throw new InvalidOperationException("同期進捗の割合、件数、完了または不明な総数の扱いが不正です。");
        Console.WriteLine("Project sync progress OK");
        static JsonElement Data(string json) => JsonDocument.Parse(json).RootElement.Clone();
        const string idle = """{"readable":true,"active":false,"registration":{"operation":"add"}}""";
        var empty = Data("""{"readable":true,"blocked":false,"projects":[]}""");
        var stored = Data("""{"readable":true,"blocked":false,"projects":[{"available":true}]}""");
        var add = SyncRegistration.Read("p", "folder", Data(idle), empty)!;
        var remove = SyncRegistration.Read("p", "folder", Data(idle.Replace("add","remove")), stored)!;
        if (!add.Adding || remove.Adding || add.Request().ContainsKey("confirmed") ||
            SyncRegistration.Read("p","folder",Data(idle), stored) != null ||
            SyncRegistration.Read("p","folder",Data(idle.Replace("false","true")), empty) != null ||
            SyncRegistration.Read("p","folder",Data(idle.Replace("add","remove")), empty) != null ||
            SyncRegistration.Read("p","folder",Data(idle.Replace("false","false,\"isolated\":true")), empty) != null)
            throw new InvalidOperationException("登録済み、稼働中、隔離中の操作を区別できません。");
        const string plan = """{"revision":"abcdef0123456789abcdef0123456789","id":"p","operation":"add","path":"folder"}""";
        var apply = add.Request(add.Verify(Data(plan)));
        if (!apply["confirmed"]!.GetValue<bool>() || apply["action"]!.GetValue<string>() != "registrationApply" ||
            apply.ContainsKey("path")) throw new InvalidOperationException("確認した設定だけを反映できません。");
        foreach (var changed in new[] { plan.Replace("folder","other"), plan.Replace("add","remove"),
            plan.Replace("\"p\"","\"q\""), plan.Replace("abcdef","x") })
        {
            try { add.Verify(Data(changed)); }
            catch (InvalidOperationException) { continue; }
            throw new InvalidOperationException("別の対象の確認が使われました。");
        }
        Console.WriteLine("Project sync registration OK");
    }
}
