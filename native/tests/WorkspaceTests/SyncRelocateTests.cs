using System;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class SyncRelocateTests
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
            throw new InvalidOperationException("確認内容と異なる同期登録の変更が受け付けられました。");
        }

        const string dest = @"D:\Projects\衣装 A", revision = "0123456789abcdef0123456789abcdef";
        const string key = revision + revision;
        foreach (bool enabled in new[] { false, true })
        {
            string source = enabled ? @"C:\Unity\旧" : @"\\server\share\旧";
            JsonObject Row() => new()
            {
                ["canRelocate"] = true, ["available"] = false, ["enabled"] = enabled, ["relocateKey"] = key
            };
            JsonObject Review() => new()
            {
                ["key"] = key, ["revision"] = revision, ["enabled"] = enabled, ["source"] = source, ["dest"] = dest
            };
            JsonObject Result() => new() { ["key"] = key, ["success"] = true, ["enabled"] = enabled };
            var row = Data(Row());
            var request = SyncRelocate.Request(row, dest);
            var plan = SyncRelocate.Read(row, dest, Data(Review()));
            var apply = plan.Apply();
            if (request.Count != 4 || request["op"]!.GetValue<string>() != "syncWork" ||
                request["action"]!.GetValue<string>() != "relocatePlan" || request["key"]!.GetValue<string>() != key ||
                request["dest"]!.GetValue<string>() != dest ||
                plan.Source != source || plan.Dest != dest || plan.Enabled != enabled ||
                apply.Count != 5 || apply["op"]!.GetValue<string>() != "syncWork" ||
                apply["action"]!.GetValue<string>() != "relocateApply" || apply["key"]!.GetValue<string>() != key ||
                apply["revision"]!.GetValue<string>() != revision || !apply["confirmed"]!.GetValue<bool>())
                throw new InvalidOperationException("同期の移動先の確認と変更要求が一致しません。");
            plan.ValidateResult(Data(Result()));
            foreach (string field in new[] { "canRelocate", "available", "enabled", "relocateKey" })
            {
                var invalid = Row();
                invalid.Remove(field);
                Reject(() => SyncRelocate.Request(Data(invalid), dest));
                Reject(() => SyncRelocate.Read(Data(invalid), dest, Data(Review())));
            }
            foreach (string field in new[] { "enabled", "key", "source", "dest", "revision" })
            {
                var invalid = Review();
                invalid.Remove(field);
                Reject(() => SyncRelocate.Read(row, dest, Data(invalid)));
            }
            foreach (string field in new[] { "enabled", "key", "success" })
            {
                var invalid = Result();
                invalid.Remove(field);
                Reject(() => plan.ValidateResult(Data(invalid)));
            }
            var stale = Review();
            stale["enabled"] = !enabled;
            Reject(() => SyncRelocate.Read(row, dest, Data(stale)));
            var other = Review();
            other["key"] = new string('a', 64);
            Reject(() => SyncRelocate.Read(row, dest, Data(other)));
            var outcome = Result();
            outcome["key"] = new string('a', 64);
            Reject(() => plan.ValidateResult(Data(outcome)));
            outcome["key"] = key;
            outcome["enabled"] = !enabled;
            Reject(() => plan.ValidateResult(Data(outcome)));
            var refused = Result();
            refused["success"] = false;
            Reject(() => plan.ValidateResult(Data(refused)));
            var blocked = Row();
            blocked["canRelocate"] = false;
            Reject(() => SyncRelocate.Request(Data(blocked), dest));
            var available = Row();
            available["available"] = true;
            Reject(() => SyncRelocate.Request(Data(available), dest));
            foreach (string bad in new[] { "", "x", revision.ToUpperInvariant(), new string('g', 32) })
            {
                var invalid = Review();
                invalid["revision"] = bad;
                Reject(() => SyncRelocate.Read(row, dest, Data(invalid)));
                var invalidRow = Row();
                invalidRow["relocateKey"] = bad + bad;
                Reject(() => SyncRelocate.Request(Data(invalidRow), dest));
            }
            Reject(() => SyncRelocate.Read(row, @"D:\Projects\衣装 B", Data(Review())));
            foreach (string path in new[] { "", "missing", @"C:relative", @"..\", "C:/old/../project", "d:/Projects/衣装 A/" })
            {
                var invalid = Review();
                invalid["source"] = path;
                Reject(() => SyncRelocate.Read(row, dest, Data(invalid)));
            }
            foreach (string path in new[] { "", "project", @"C:\", @"C:\..\other", @"\\host\share\new", @"C:\new:other" })
                Reject(() => SyncRelocate.Request(row, path));
        }
        Console.WriteLine("Project sync relocate OK");
    }
}
