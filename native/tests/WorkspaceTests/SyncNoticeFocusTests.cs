using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class SyncNoticeFocusTests
{
    public static void Run()
    {
        const string sessionId = "0123456789abcdef0123456789abcdef";
        var session = new JsonObject
        {
            ["noticeSession"] = sessionId, ["active"] = true, ["readable"] = true, ["revision"] = "fresh"
        };
        JsonElement Snapshot() => JsonElement.Parse(session.ToJsonString());
        static JsonElement[] Rows() => JsonElement.Parse("""
            [{"name":"World","targetIndex":2,"conflict":true},
             {"name":"World","targetIndex":0,"conflict":false},
             {"name":"World","targetIndex":1,"conflict":true}]
            """).EnumerateArray().ToArray();

        var focus = new SyncNoticeFocus(sessionId, 1, true);
        var rows = Rows();
        if (!focus.TryFocus(Snapshot(), rows, out bool review) || !review ||
            rows[0].Number("targetIndex") != 1 || rows[1].Number("targetIndex") != 2 ||
            rows[2].Number("targetIndex") != 0)
            throw new InvalidOperationException("同名のプロジェクトから通知対象だけを先頭に移動できません。");
        session["revision"] = "refreshed";
        if (!focus.TryFocus(Snapshot(), Rows(), out review) || review ||
            !new SyncNoticeFocus(sessionId, 0, true).TryFocus(Snapshot(), Rows(), out review) || review ||
            !new SyncNoticeFocus(sessionId, 2, false).TryFocus(Snapshot(), Rows(), out review) || review)
            throw new InvalidOperationException("読み直しや解決済みの通知から競合確認を開きました。");

        void Reject(SyncNoticeFocus notice, JsonElement[] current)
        {
            var first = current[0];
            if (notice.TryFocus(Snapshot(), current, out bool open) || open || !first.Equals(current[0]))
                throw new InvalidOperationException("通知対象を特定できないのに行が選択されました。");
        }
        Reject(new SyncNoticeFocus("other", 1, true), Rows());
        Reject(new SyncNoticeFocus(null, 1, true), Rows());
        Reject(new SyncNoticeFocus(sessionId, 3, true), Rows());
        Reject(new SyncNoticeFocus(sessionId, 1, true), [rows[1], rows[0], rows[0]]);
        Reject(new SyncNoticeFocus(sessionId, 0, true), [JsonElement.Parse("""{"conflict":true}""")]);
        foreach (string key in new[] { "active", "readable", "revision", "noticeSession", "changed" })
        {
            var previous = session[key];
            session[key] = key == "changed";
            Reject(new SyncNoticeFocus(sessionId, 1, true), Rows());
            session[key] = previous;
        }
    }
}
