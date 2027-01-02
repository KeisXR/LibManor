using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class DownloadJournalTests
{
    private static void Check(bool ok, string name)
    {
        if (!ok) throw new InvalidOperationException(name);
    }

    private static void AgentTransfers()
    {
        var progress = new AgentDownloadProgress();
        void Apply(JsonNode id, string phase, long? received = null, long? total = null)
        {
            var packet = new JsonObject { ["id"] = id, ["phase"] = phase, ["received"] = received, ["total"] = total };
            using var json = JsonDocument.Parse(packet.ToJsonString());
            progress.Apply(json.RootElement);
        }

        using var malformed = JsonDocument.Parse("""
            [null, [], {}, {"id":"1","phase":"moving"}, {"id":1.5,"phase":"queued"},
             {"id":2,"phase":false}, {"id":18446744073709551616,"phase":"receiving"}]
            """);
        foreach (var row in malformed.RootElement.EnumerateArray()) progress.Apply(row);
        Apply(0, "queued");
        Apply(-1, "moving");
        Apply(1, "error");
        Apply(2, "end");
        Check(progress.Summary == default, "不正な ID や状態、未登録の終了通知で件数を増やさない");
        Apply(ulong.MaxValue, "queued");
        Check(progress.Summary.Queued == 1, "ホストの符号なし 64 ビット ID を保つ");
        Apply(ulong.MaxValue, "end");

        Apply(1, "receiving", 12, 60);
        Apply(2, "queued", 10, 20);
        Check(progress.Summary == new AgentTransferSummary(2, 1, 0, 12, 0), "待機中があれば総量は未確定");
        Apply(2, "receiving", 8);
        Apply(1, "receiving", 21);
        Check(progress.Summary == new AgentTransferSummary(2, 0, 0, 29, 0), "総量不明でも受信量を合計する");
        Apply(2, "receiving", total: 40);
        Apply(1, "receiving", -1, -1);
        Check(progress.Summary == new AgentTransferSummary(2, 0, 0, 29, 100), "各 ID の不足した値だけを前回値で補う");
        Apply(1, "receiving", 0, 0);
        Check(progress.Summary == new AgentTransferSummary(2, 0, 0, 8, 0), "明示したゼロは欠落と区別する");
        Apply(1, "receiving", 20, 10);
        Apply(2, "moving");
        Apply(2, "receiving", 39, 40);
        Apply(1, "queued");
        Check(progress.Summary == new AgentTransferSummary(2, 0, 1, 10, 0), "受信量を総量に制限し、遅い通知で段階を戻さない");
        Apply(2, "end");
        Apply(2, "end");
        Check(progress.Summary == new AgentTransferSummary(1, 0, 0, 10, 10), "終了した ID だけを取り除く");
        Apply(1, "end");
        Check(progress.Summary == default, "最後の終了で空になる");
        Apply(1, "receiving", long.MaxValue, long.MaxValue);
        Apply(2, "receiving", 1, 1);
        Check(progress.Summary == new AgentTransferSummary(2, 0, 0, long.MaxValue, 0), "合算の桁あふれで誤った割合を出さない");
        progress.Clear();
        Apply(1, "receiving", 5);
        Check(progress.Summary == new AgentTransferSummary(1, 0, 0, 5, 0), "再接続後に以前の ID の総量を持ち越さない");
    }

    internal static void Run()
    {
        AgentTransfers();
        var missing = new AssetFile { Name = "Dress.zip", Variation = "軽量版", Status = "未取得" };
        var product = new Asset { Id = "501", FileDetails = [missing] };
        var hit = new ExplorerEntry(missing.Name, false, missing.Status, false);
        bool Receiving(params ExplorerEntry[] scope) =>
            ExplorerEntry.MatchesTransfer(product, scope, "501", missing.Name, "軽量版");
        Check(Receiving() && Receiving(hit), "product and exact file show the transfer");
        Check(!ExplorerEntry.MatchesTransfer(product, [], "502", missing.Name, "軽量版") &&
            !ExplorerEntry.MatchesTransfer(product, [], "501", "", "軽量版") &&
            !ExplorerEntry.MatchesTransfer(product, [hit], "501", missing.Name, "通常版"),
            "other products, unresolved names and different variations stay unchanged");
        Check(!Receiving(hit with { Folder = true }) && !Receiving(hit with { Ambiguous = true }) &&
            !Receiving(hit with { Status = "保存済み" }) && !Receiving(hit with { Name = "dress.zip" }),
            "folders, ambiguous, saved and unrelated matches stay unchanged");
        product.FileDetails = [missing, new AssetFile { Name = "DRESS.zip", Variation = "通常版" }];
        Check(!Receiving(hit), "case collision is ambiguous");
        missing.SharedVariations = ["通常版", "軽量版"];
        missing.SharedEditions = [new() { Variation = "通常版", Status = "未取得" },
            new() { Variation = "軽量版", Status = "未取得" }];
        product.FileDetails = [missing];
        var editions = missing.Editions();
        Check(!Receiving(hit) && !Receiving(hit with { Edition = editions[0] }) &&
            Receiving(hit with { Edition = editions[1] }), "only the selected edition shows the transfer");

        using var data = JsonDocument.Parse("""
        [
            {"file":"Dress.zip","downloadId":"80001","variation":"衣装単品","supported":true},
            {"file":"Dress.zip","downloadId":"80001","variation":"別の版","supported":true},
            {"file":"Dress.zip","downloadId":"80002","variation":"衣装単品","supported":true},
            {"file":"Old.zip","downloadId":"80001","variation":"衣装単品","supported":true},
            {"file":"Dress.zip","downloadId":"80001","variation":"衣装単品","supported":true,"saved":true,"path":"C:\\private\\Dress.zip"},
            {"file":"Dress.zip","downloadId":"80001","variation":"衣装単品","supported":true,"saved":true},
            {"file":"Dress.zip","downloadId":"80001","variation":"衣装単品","supported":true,"ambiguous":true},
            {"file":"https://example.org/file?token=private","variation":"cookie","downloadId":"90001","supported":true}
        ]
        """);
        var rows = data.RootElement.EnumerateArray().ToArray();
        var original = DownloadIdentity.From("6001", rows[0]);
        Check(original.Valid && original.Resolve([rows[0]], out var candidate) == DownloadMatch.Available &&
            candidate.Text("file") == "Dress.zip", "一致した一件を再確認に回せる");
        foreach (var key in new[] {1, 2, 3, 6})
            Check(original.Resolve([rows[key]], out _) == DownloadMatch.Changed, "版・ID・ファイル名・曖昧な配布情報は再試行しない");
        Check(original.Resolve([rows[0], rows[1]], out _) == DownloadMatch.Changed, "同じ配布IDが複数あれば再選択");
        Check(original.Resolve([rows[4]], out _) == DownloadMatch.Saved, "整理済みの再取得を防ぐ");
        Check(original.Resolve([rows[5]], out _) == DownloadMatch.CheckStorage, "所在不明の保存記録を無視しない");
        JsonElement Saved(string path = "C:/private/Dress.zip", string stamp = "v1", bool unity = true,
            string edition = "衣装単品", string id = "80001")
        {
            var row = System.Text.Json.Nodes.JsonNode.Parse(rows[4].GetRawText())!.AsObject();
            row["path"] = path;
            row["stamp"] = stamp;
            row["canUnityOpen"] = unity;
            row["variation"] = edition;
            row["downloadId"] = id;
            using var doc = JsonDocument.Parse(row.ToJsonString());
            return doc.RootElement.Clone();
        }
        var savedRow = Saved();
        var local = SavedDownload.From(original, savedRow)!;
        Check(local.CanUnityOpen && local.Recheck([Saved(id: "80002"), savedRow], true).Text("downloadId") == "80001",
            "同名の別版があっても履歴の配布 ID に限定");
        Check(SavedDownload.From(original, rows[4]) == null && SavedDownload.From(original, Saved(path: "")) == null,
            "最新の保存場所と更新情報のない履歴に操作を出さない");
        static bool Reject(SavedDownload action, JsonElement[] files, bool unity = true)
        {
            try { action.Recheck(files, unity); return false; }
            catch (InvalidOperationException) { return true; }
        }
        Check(Reject(local, []) && Reject(local, [savedRow, savedRow]) && Reject(local, [rows[5]]) &&
            Reject(local, [Saved(id: "80002")]) && Reject(local, [Saved(edition: "別の版")]) &&
            Reject(local, [Saved(path: "C:/other/Dress.zip")], false) && Reject(local, [Saved(stamp: "v2")]) &&
            Reject(local, [Saved(unity: false)]), "消失、重複、版や保存先、更新情報、Unity 対応の変化で中止");
        var revealOnly = SavedDownload.From(original, Saved(unity: false))!;
        Check(Reject(revealOnly, [Saved(unity: false)]) &&
            revealOnly.Recheck([Saved(unity: false)], false).Text("path") == revealOnly.Path,
            "Unity 非対応のファイルは保存先の表示だけに限定");
        Check(DownloadJournal.Failure("BOOTH にこのファイルがありません。", false) == DownloadOutcome.Gone, "差し替え時は配布情報へ");
        Check(DownloadJournal.Failure("C:\\private\\token", true) == DownloadOutcome.Placement, "移動エラーは整理待ちへ");
        const string routing = "「インポート」でダウンロードの自動整理をオンにしてください。";
        Check(DownloadJournal.Failure(routing, false) == DownloadOutcome.Routing &&
            DownloadJournal.Failure("ダウンロードの自動整理はオフです", false) == DownloadOutcome.Routing,
            "自動整理がオフの場合は保存先の変更を案内しない");
        Check(DownloadJournal.Failure("ライブラリのフォルダを選んでから、自動整理をオンにしてください", false) == DownloadOutcome.Folder &&
            DownloadJournal.Failure("アプリとの接続と「ダウンロードを自動整理」を設定してください", false) == DownloadOutcome.Connection &&
            DownloadJournal.Failure(routing, true) == DownloadOutcome.Placement,
            "保存先未指定・接続未確認・移動中は自動整理の切り替えより先に確認する");

        var path = Path.Combine(Path.GetTempPath(), $"libmanor-test-{Guid.NewGuid():N}.json");
        try
        {
            var partial = DownloadIdentity.From("6002", rows[7]);
            var done = DownloadIdentity.From("6003", rows[4]);
            DownloadJournal.Save(path, [
                new(original, DownloadOutcome.Receiving),
                new(partial, DownloadOutcome.Moving),
                new(done, DownloadOutcome.Done),
                new(done, DownloadOutcome.Login),
                new(new("unsafe", "bad-id", ""), DownloadOutcome.Unknown)
            ]);
            string saved = File.ReadAllText(path);
            foreach (var term in new[] { "Dress", "cookie", "token", "private", "example.org", "unsafe", "bad-id" })
                Check(!saved.Contains(term), "履歴には名称・秘密・パス・URLを残さない");
            var loaded = DownloadJournal.Read(path);
            Check(loaded.Count == 3 && loaded[0].Outcome == DownloadOutcome.Interrupted &&
                loaded[1].Outcome == DownloadOutcome.Placement && loaded[2].Outcome == DownloadOutcome.Done,
                "未完了・整理中・完了を区別して復旧");
            Check(loaded[0].Target == original && loaded[1].Target == partial && loaded[2].Target == done, "再起動後も版を取り違えない");
            DownloadJournal.Save(path, [new(original, DownloadOutcome.Routing), new(partial, DownloadOutcome.Folder)]);
            Check(DownloadJournal.Read(path) is [{ Outcome: DownloadOutcome.Routing }, { Outcome: DownloadOutcome.Folder }],
                "再起動後も自動整理の設定と保存先の設定を区別する");
            DownloadJournal.Save(path, Enumerable.Range(1, 40).Select(i => new DownloadRecord(
                DownloadIdentity.From(i.ToString(), rows[0]), DownloadOutcome.Login)));
            loaded = DownloadJournal.Read(path);
            Check(loaded.Count == 30 && loaded[^1].Target.Id == "30", "履歴は直近30件まで");
            File.WriteAllText(path, """[{"product":"1","download":"2","edition":"unsafe","state":"Done"}]""");
            Check(DownloadJournal.Read(path).Count == 0, "破損した履歴は操作対象にしない");
        }
        finally { if (File.Exists(path)) File.Delete(path); }
    }
}
