using System;
using System.Text.Json;
using LibManor;

internal static class SyncReceiveTests
{
    public static void Run()
    {
        static JsonElement Data(string json)
        {
            using var doc = JsonDocument.Parse(json);
            return doc.RootElement.Clone();
        }
        static void Reject(Action action)
        {
            try { action(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("一覧、取得先、または確認結果が不正な操作を受け付けました。");
        }
        const string revision = "abcdef0123456789abcdef0123456789", key = "0123456789abcdef0123456789abcdef";
        const string dest = @"D:\Unity\衣装 A";
        const string row = """{"key":"0123456789abcdef0123456789abcdef","name":"avatar","dest":"C:\\Unity\\avatar","sizeKb":2048,"createdBy":"member","updatedAt":"2026-12-30T10:00:00Z"}""";
        var source = Data("""{"revision":"abcdef0123456789abcdef0123456789"}""");
        var list = SyncReceive.List(source);
        var rows = SyncReceive.Rows(Data("{\"projects\":[" + row + "]}"));
        if (rows.Length != 1 || rows[0].Key != key || rows[0].Name != "avatar" ||
            rows[0].Destination != @"C:\Unity\avatar" || !rows[0].Details.Contains("member") ||
            !rows[0].Details.Contains("MB") || !rows[0].Details.Contains("2026/12/") ||
            SyncReceive.Rows(Data("""{"projects":[]}""")).Length != 0 ||
            list["action"]!.GetValue<string>() != "receiveList" || !list["confirmed"]!.GetValue<bool>() ||
            list["revision"]!.GetValue<string>() != revision)
            throw new InvalidOperationException("一覧の読み込みと表示内容が一致しません。");
        var selected = rows[0];
        var request = selected.Plan(revision, dest);
        const string reviewed = """{"key":"0123456789abcdef0123456789abcdef","name":"avatar","dest":"D:\\Unity\\衣装 A","revision":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}""";
        const string outcome = """{"key":"0123456789abcdef0123456789abcdef","name":"avatar","dest":"D:\\Unity\\衣装 A","done":true,"enabled":true}""";
        var apply = selected.Apply(Data(reviewed), dest);
        if (request["dest"]!.GetValue<string>() != dest || request["key"]!.GetValue<string>() != key ||
            request.ContainsKey("confirmed") || request["action"]!.GetValue<string>() != "receivePlan" ||
            apply["action"]!.GetValue<string>() != "receiveApply" || !apply["confirmed"]!.GetValue<bool>() ||
            apply["revision"]!.GetValue<string>() != new string('a', 32) || apply["dest"]!.GetValue<string>() != dest ||
            selected.VerifiedPath(Data(outcome), dest) != dest ||
            selected.VerifiedPath(Data(outcome.Replace("true", "false")), dest) != dest)
            throw new InvalidOperationException("選択した取得先、確認内容、取得結果が一致しません。");
        Reject(() => SyncReceive.Rows(Data("{}")));
        Reject(() => SyncReceive.Rows(Data("{\"projects\":[" + row + "," + row + "]}")));
        Reject(() => SyncReceive.List(default));
        Reject(() => selected.Plan("bad", dest));
        Reject(() => selected.Apply(Data(reviewed.Replace("aaaa", "zzzz")), dest));
        Reject(() => selected.VerifiedPath(Data(outcome.Replace("\"done\":true", "\"done\":false")), dest));
        Reject(() => selected.VerifiedPath(Data(reviewed), dest));
        foreach (var part in new[] { key, "avatar", "衣装" })
        {
            Reject(() => selected.Apply(Data(reviewed.Replace(part, "other")), dest));
            Reject(() => selected.VerifiedPath(Data(outcome.Replace(part, "other")), dest));
        }
        foreach (var path in new[] { "", "folder", @"C:\", @"C:relative", @"\\server\project", @"\\?\C:\project",
            @"D:\Unity\..\project", "D:/./project", @"D:\Unity\project.", @"D:\Unity\project:stream",
            @"D:\Unity\COM1.txt", @"D:\nul", @"D:\Unity\LPT¹", "D:\\Unity\\\nproject" })
            Reject(() => selected.Plan(revision, path));
        Console.WriteLine("Project sync receive OK");
    }
}
