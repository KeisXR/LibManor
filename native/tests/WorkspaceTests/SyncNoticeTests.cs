using System;
using System.Text.Json;
using LibManor;

internal static class SyncNoticeTests
{
    internal static void Run()
    {
        TraySummary();
        var batch = new SyncNoticeBatch();
        const string a = "00000000000000000000000000000001", b = "00000000000000000000000000000002";
        bool Emit(string phase, string session = a, int id = 1, string kind = "error", string row = "0")
        {
            using var doc = JsonDocument.Parse($$"""
                {"phase":"{{phase}}","session":"{{session}}","id":{{id}},"kind":"{{kind}}","targetIndex":{{row}},
                "title":"test{{id}}","headline":"head","message":"detail"}
                """);
            return batch.Receive(doc.RootElement);
        }
        if (Emit("notice") || Emit("start", "bad") || !Emit("start") || Emit("notice", kind: "offline") ||
            !Emit("notice") || Emit("notice") || Emit("notice", b) || Emit("start") ||
            batch.Take(a) != new SyncAlert(a, 0, false, "test1", "head\ndetail") ||
            batch.Take(a) != null || Emit("notice"))
            throw new Exception("通知の重複・対象外・不正な世代を無視");
        if (!Emit("notice", a, 2) || Emit("notice", a, 3, "conflict") ||
            batch.Take(a) is not { TargetIndex: 0, Conflict: true } same || !same.Title.Contains("2 件"))
            throw new Exception("同じプロジェクトの競合に復帰");
        Emit("notice", a, 4, "conflict");
        Emit("notice", a, 5, row: "2");
        Emit("notice", a, 6);
        Emit("notice", a, 7);
        if (batch.Take(a) is not { TargetIndex: null, Conflict: false } many ||
            !many.Title.Contains("4 件") || many.Message.Split('\n').Length != 3 || many.Message.Contains("test7"))
            throw new Exception("複数プロジェクトは概要へ、見出しは3件まで");
        Emit("notice", a, 8);
        if (!Emit("stop") || batch.Pending || batch.Session != null || Emit("notice", a, 9) ||
            !Emit("start", b) || !Emit("notice", b, 1, "conflict", "null") || Emit("stop", a) ||
            batch.Take(a) != null || batch.Take(b) is not { TargetIndex: null, Conflict: false })
            throw new Exception("停止時に破棄し、前のタイマーで新しい通知を消さない");
    }

    private static void TraySummary()
    {
        var batch = new SyncNoticeBatch();
        const string a = "00000000000000000000000000000001", b = "00000000000000000000000000000002";
        static JsonElement Data(string json) => JsonElement.Parse(json);
        void State(string session, string phase) => batch.Receive(Data($$"""{"session":"{{session}}","phase":"{{phase}}"}"""));
        void Summary(string session, string label) => batch.ReceiveTray(Data($$"""{"session":"{{session}}","label":"{{label}}"}"""));
        void Expect(string? text)
        {
            if (batch.TrayLabel != text) throw new Exception("トレイに古い同期状況が残っています。");
        }
        Summary(a, "要対応 1 件");
        Expect(null);
        State(a, "start");
        Summary(a, "同期済み 2 件");
        Summary(b, "要対応 1 件");
        batch.ReceiveTray(Data($$"""{"session":"{{a}}","label":"複数\n行"}"""));
        Expect("同期済み 2 件");
        batch.Receive(Data($$"""{"session":"{{a}}","phase":"notice","kind":"conflict","title":"競合","targetIndex":0,"id":1}"""));
        batch.ReceiveProgress(Data("""{"background":false,"done":false,"label":"同期中","percent":32,"detail":"private"}"""));
        Summary(a, "オフライン");
        batch.ReceiveProgress(Data("""{"background":true,"done":true}"""));
        Expect("同期中 32%");
        if (batch.Take(a) is not { Conflict: true }) throw new Exception("集計で通知を失いました。");
        batch.ReceiveProgress(Data("""{"background":false,"done":true}"""));
        Expect("オフライン");
        State(b, "start");
        Summary(a, "要対応 1 件");
        Expect(null);
        Summary(b, "同期オン 1 件");
        batch.ReceiveProgress(Data("""{"background":false,"done":false,"label":"復元中","percent":null}"""));
        Expect("復元中");
        batch.EndProgress();
        Expect("同期オン 1 件");
        State(b, "stop");
        Summary(b, "同期済み 1 件");
        Expect(null);
        batch.ReceiveProgress(Data("""{"background":false,"done":false,"label":"取り込み中","percent":105}"""));
        Expect("取り込み中 100%");
        batch.Reset();
        Expect(null);
        Console.WriteLine("Sync tray session, progress, stop and disconnect OK");
    }
}
