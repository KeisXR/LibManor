using System;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class SyncLockActionTests
{
    public static void Run()
    {
        static JsonElement Data(JsonObject row)
        {
            using var doc = JsonDocument.Parse(row.ToJsonString());
            return doc.RootElement.Clone();
        }
        static void Reject(Action action)
        {
            try { action(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("確認内容と異なるロック操作が受け付けられました。");
        }

        const string token = "0123456789abcdef0123456789abcdef", key = token + token;
        foreach (var (op, flag) in new[] { ("wait", "canWait"), ("cancel", "waitingLaunch"),
            ("takeover", "canTakeover"), ("acknowledge", "canAcknowledge") })
        {
            bool locked = op is "wait" or "takeover";
            string owner = locked ? "pc-b" : "";
            string heartbeat = locked ? "2026-12-29T10:00:00Z" : "";
            JsonObject Row() => new()
            {
                ["name"] = "衣装", ["lockOwner"] = owner, ["lockHeartbeatAt"] = heartbeat,
                ["lockKey"] = key, ["locked"] = locked, ["stale"] = op == "takeover",
                ["lockSeen"] = op == "wait", ["lockLost"] = op == "acknowledge", [flag] = true
            };
            JsonObject Plan() => new()
            {
                ["name"] = "衣装", ["owner"] = owner, ["heartbeatAt"] = heartbeat,
                ["operation"] = op, ["lockKey"] = key, ["review"] = token,
                ["version"] = op == "wait" ? "2022.3.22f1" : ""
            };
            JsonObject Result() => new() { ["operation"] = op, ["success"] = true, ["message"] = "受付済み" };
            var row = Data(Row());
            var plan = Data(Plan());
            if (SyncLockAction.Review(row, op, plan) != token || SyncLockAction.Result(op, Data(Result())) != "受付済み")
                throw new InvalidOperationException("ロック操作の確認結果が一致しません。");
            foreach (var field in new[] { "name", "owner", "heartbeatAt", "operation", "lockKey", "review", "version" })
            {
                var missing = Plan();
                missing.Remove(field);
                Reject(() => SyncLockAction.Review(row, op, Data(missing)));
            }
            foreach (var (field, value) in new[] {
                ("name", "別の名前"), ("owner", "pc-c"), ("heartbeatAt", "2026-12-29T10:01:00Z"),
                ("operation", "other"), ("lockKey", new string('b', 64)), ("review", token.ToUpperInvariant()),
                ("review", "abcd"), ("version", op == "wait" ? "" : "2022.3.22f1") })
            {
                var changed = Plan();
                changed[field] = value;
                Reject(() => SyncLockAction.Review(row, op, Data(changed)));
            }
            foreach (var field in op switch
            {
                "takeover" => new[] { flag, "stale", "locked" },
                "acknowledge" => new[] { flag, "lockLost" },
                _ => new[] { flag }
            })
            {
                var blocked = Row();
                blocked[field] = false;
                Reject(() => SyncLockAction.Review(Data(blocked), op, plan));
            }
            var badKey = Row();
            badKey["lockKey"] = key.ToUpperInvariant();
            var badPlan = Plan();
            badPlan["lockKey"] = key.ToUpperInvariant();
            Reject(() => SyncLockAction.Review(Data(badKey), op, Data(badPlan)));
            if (op == "takeover")
            {
                var absent = Row();
                var invalid = Plan();
                absent["lockOwner"] = "";
                invalid["owner"] = "";
                Reject(() => SyncLockAction.Review(Data(absent), op, Data(invalid)));
            }
            if (op == "wait")
            {
                var invalid = Plan();
                invalid["version"] = "2022.3.22f1\n6000.0.23f1";
                Reject(() => SyncLockAction.Review(row, op, Data(invalid)));
            }
            var failed = Result();
            failed["success"] = false;
            Reject(() => SyncLockAction.Result(op, Data(failed)));
            var empty = Result();
            empty["message"] = "";
            Reject(() => SyncLockAction.Result(op, Data(empty)));
            Reject(() => SyncLockAction.Result(op == "cancel" ? "wait" : "cancel", Data(Result())));
        }
        Console.WriteLine("Project sync lock actions OK");
    }
}
