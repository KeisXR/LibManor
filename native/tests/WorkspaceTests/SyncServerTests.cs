using System;
using System.Text.Json;
using LibManor;

internal static class SyncServerTests
{
    public static void Run()
    {
        const string rev = "abcdef0123456789abcdef0123456789";
        const string secret = "sample-only";
        var pair = new SyncServer(SyncServer.Pair, "https://example.invalid", "", true);
        var connect = pair with { Operation = SyncServer.Connect };
        var save = pair with { Operation = SyncServer.Save, Username = "member" };
        var forget = save with { Operation = SyncServer.Forget };
        foreach (var input in new[] { pair, connect, save })
        {
            var plan = input.Request(rev, secret, false);
            var commit = input.Request(rev, secret, true);
            if (plan["action"]!.GetValue<string>() != "serverPreview" ||
                plan["operation"]!.GetValue<string>() != input.Operation || plan.ContainsKey("confirmed") ||
                plan.ContainsKey("passphrase") || plan.ToJsonString().Contains(secret) != (input == connect) ||
                commit["action"]!.GetValue<string>() != input.Operation || commit.ContainsKey("operation") ||
                !commit["confirmed"]!.GetValue<bool>() || !commit["allowPlainHttp"]!.GetValue<bool>() ||
                commit["revision"]!.GetValue<string>() != rev ||
                commit.ContainsKey("connection") != (input == connect) ||
                commit.ContainsKey("passphrase") != (input == pair) ||
                commit.ContainsKey("serverUrl") != (input != connect) ||
                commit.ContainsKey("username") != (input != connect) ||
                (input == save && commit.ToJsonString().Contains(secret)))
                throw new InvalidOperationException("登録方法と確認段階に必要な項目を確認できません。");
        }
        if (forget.Request(rev, secret, true).Count != 4 || pair.Ready(false) || connect.Ready(false) ||
            (save with { Username = "" }).Ready(true) || !save.Ready(false))
            throw new InvalidOperationException("登録方法の入力制限が不正です。");
        foreach (var call in new Action[] { () => pair.Request("", secret, true), () => forget.Request(rev, "", false),
            () => connect.Request(rev, "", true), () => pair.Request(rev, "", false) })
        {
            try { call(); }
            catch (InvalidOperationException) { continue; }
            throw new InvalidOperationException("入力が不足した要求を送信できました。");
        }
        using var response = JsonDocument.Parse("""{"check":"offline","token":"sample-only","transport":"lan-http"}""");
        if (connect.Result(response.RootElement).Contains(secret) ||
            !connect.Result(response.RootElement).Contains("接続を確認できない") ||
            !SyncServer.Transport(response.RootElement).Contains("暗号化なし"))
            throw new InvalidOperationException("接続未確認・暗号化なしの表示が不正です。");
        Console.WriteLine("Project sync server OK");
    }
}
