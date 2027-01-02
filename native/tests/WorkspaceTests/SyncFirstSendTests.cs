using System;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class SyncFirstSendTests
{
    public static void Run()
    {
        static JsonElement Data(JsonObject obj)
        {
            using var doc = JsonDocument.Parse(obj.ToJsonString());
            return doc.RootElement.Clone();
        }
        static void Reject(Action action)
        {
            try { action(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("確認した初回送信の内容と異なる要求が通りました。");
        }
        const string id = "project-a", rev = "0123456789abcdef0123456789abcdef", fresh = "abcdef0123456789abcdef0123456789";
        const string dest = @"D:\Projects\衣装";
        static JsonObject Plan(string mode = "copy") => new()
        {
            ["id"] = id, ["revision"] = rev, ["server"] = "https://forge.example.test/", ["username"] = "member",
            ["repoName"] = "project", ["mode"] = mode, ["canSwitch"] = true, ["canRun"] = true,
            ["serverOk"] = true, ["nameTaken"] = false, ["blockCount"] = 0, ["choicesTruncated"] = false,
            ["suggestedDest"] = dest, ["alternativeName"] = "project-2",
            ["choices"] = new JsonArray(
                new JsonObject { ["key"] = "attributes", ["selected"] = true },
                new JsonObject { ["key"] = "ignore", ["selected"] = false },
                new JsonObject { ["key"] = "lfs", ["selected"] = true })
        };
        static JsonObject Approval(string mode = "copy")
        {
            var result = Plan(mode);
            result["revision"] = fresh;
            if (mode == "copy") result["dest"] = dest;
            return result;
        }
        var send = SyncFirstSend.Read(id, Data(Plan()));
        var selected = send.Selected;
        if (!send.CanSend || !send.CanSwitch || selected.Length != 2 ||
            send.Changed(" project ", false, ["lfs", "attributes"]) ||
            !send.Changed("project-2", false, selected) || !send.Changed("project", true, selected) ||
            !send.Changed("project", false, ["lfs", "ignore"]))
            throw new InvalidOperationException("初回送信の変更点を検出できません。");
        var check = send.Recheck(" project-2 ", true, ["ignore"]);
        var prepare = send.Prepare(dest);
        var apply = send.Apply(Data(Approval()), dest);
        if (check["action"]!.GetValue<string>() != "onboardRecheck" || !check["confirmed"]!.GetValue<bool>() ||
            check["repoName"]!.GetValue<string>() != "project-2" || !check["inPlace"]!.GetValue<bool>() ||
            check["choices"]!.AsArray()[0]!.GetValue<string>() != "ignore" ||
            prepare["action"]!.GetValue<string>() != "onboardPrepare" || prepare.ContainsKey("confirmed") ||
            prepare["revision"]!.GetValue<string>() != rev || prepare["dest"]!.GetValue<string>() != dest ||
            apply.Count != 5 || apply["action"]!.GetValue<string>() != "onboardApply" ||
            apply["op"]!.GetValue<string>() != "syncWork" || apply["id"]!.GetValue<string>() != id ||
            apply["revision"]!.GetValue<string>() != fresh || !apply["confirmed"]!.GetValue<bool>())
            throw new InvalidOperationException("初回送信に必要な確認と送信項目が一致しません。");
        Reject(() => send.Recheck("project", false, ["unknown"]));
        Reject(() => send.Recheck("project", false, ["lfs", "lfs"]));
        Reject(() => send.Prepare(""));
        Reject(() => SyncFirstSend.Read("project-b", Data(Plan())));
        Reject(() => SyncFirstSend.Read(id, Data(Plan("unknown"))));
        foreach (string key in new[] { "serverOk", "canRun", "nameTaken", "blockCount", "choicesTruncated", "username", "server", "repoName" })
        {
            var missing = Plan();
            missing.Remove(key);
            var blocked = SyncFirstSend.Read(id, Data(missing));
            Reject(() => blocked.Prepare(dest));
            Reject(() => blocked.Apply(Data(Approval()), dest));
        }
        foreach (string key in new[] { "id", "repoName", "mode", "server", "username", "dest", "revision" })
        {
            var changed = Approval();
            changed[key] = key == "revision" ? rev : "other";
            Reject(() => send.Apply(Data(changed), dest));
        }
        var taken = Plan();
        taken["nameTaken"] = true;
        var conflict = SyncFirstSend.Read(id, Data(taken));
        Reject(() => conflict.Prepare(dest));
        conflict.Recheck(conflict.AlternativeName, false, conflict.Selected);
        foreach (string mode in new[] { "onboard", "in-place" })
        {
            var direct = SyncFirstSend.Read(id, Data(Plan(mode)));
            if (direct.Prepare(dest).ContainsKey("dest")) throw new InvalidOperationException("コピー先が不要な確認です。");
            direct.Apply(Data(Approval(mode)), "");
            var wrong = Approval(mode);
            wrong["dest"] = dest;
            Reject(() => direct.Apply(Data(wrong), dest));
            if (mode == "onboard") Reject(() => direct.Recheck("project", true, []));
        }
        var interrupted = Plan("retry");
        interrupted["fixedName"] = true;
        interrupted["retryInPlace"] = true;
        interrupted["abandoned"] = false;
        interrupted["lockHeld"] = true;
        interrupted["remaining"] = new JsonArray(".git", ".gitignore（追記）");
        var retry = SyncFirstSend.Read(id, Data(interrupted));
        if (!retry.CanSend || retry.CanSwitch || !retry.FixedName || !retry.RetryInPlace ||
            retry.Abandoned || !retry.LockHeld || retry.SuggestedDest != "" || retry.AlternativeName != "" ||
            retry.Changed("project", false, retry.Selected) || !retry.Changed("project", true, retry.Selected) ||
            !retry.Changed("other", false, retry.Selected))
            throw new InvalidOperationException("中断した初回送信の再開条件が一致しません。");
        Reject(() => retry.Recheck("project", true, retry.Selected));
        Reject(() => retry.Recheck("other", false, retry.Selected));
        var recheck = retry.Recheck("project", false, ["lfs"]);
        var approval = Approval("retry");
        approval["dest"] = null;
        if (recheck["inPlace"]!.GetValue<bool>() || recheck.ContainsKey("dest") ||
            retry.Prepare(dest).ContainsKey("dest") || retry.Apply(Data(approval), "").Count != 5)
            throw new InvalidOperationException("再開時に同期方式やコピー先を指定することはできません。");
        approval["dest"] = dest;
        Reject(() => retry.Apply(Data(approval), dest));
        Reject(() => retry.Apply(Data(Approval("in-place")), ""));
        foreach (string key in new[] { "fixedName", "retryInPlace", "abandoned", "lockHeld", "remaining" })
        {
            var invalid = interrupted.DeepClone().AsObject();
            invalid.Remove(key);
            Reject(() => SyncFirstSend.Read(id, Data(invalid)));
            invalid[key] = "false";
            Reject(() => SyncFirstSend.Read(id, Data(invalid)));
        }
        interrupted["remaining"] = new JsonArray(1);
        Reject(() => SyncFirstSend.Read(id, Data(interrupted)));
        interrupted["fixedName"] = false;
        interrupted["retryInPlace"] = false;
        interrupted["abandoned"] = true;
        interrupted["lockHeld"] = false;
        interrupted["remaining"] = new JsonArray();
        var rename = SyncFirstSend.Read(id, Data(interrupted));
        if (rename.FixedName || rename.RetryInPlace || !rename.Abandoned || rename.LockHeld || rename.CanSwitch ||
            rename.Recheck("project-2", false, rename.Selected)["repoName"]!.GetValue<string>() != "project-2")
            throw new InvalidOperationException("リポジトリ作成前の再確認で名前を変更できません。");
        Console.WriteLine("Project sync first send OK");
    }
}
