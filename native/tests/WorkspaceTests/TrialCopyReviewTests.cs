using System;
using System.Text.Json;
using LibManor;

internal static class TrialCopyReviewTests
{
    private static JsonElement Read(string json)
    {
        using var doc = JsonDocument.Parse(json);
        return doc.RootElement.Clone();
    }

    private static void Check(bool ok, string reason)
    {
        if (!ok) throw new InvalidOperationException(reason);
    }

    private static void Reject(Action action, string reason)
    {
        try { action(); }
        catch (InvalidOperationException error) when (error.Message.Contains("確認できません")) { return; }
        throw new InvalidOperationException(reason);
    }

    // Supply raw JSON literals so malformed numbers and booleans reach the parser unchanged.
    private static JsonElement Review(string products = "0", string files = "1", string bytes = "1048576",
        string available = "1048576", string shortfall = "0", string images = "0", string canCopy = "true",
        string source = "\"libmanor\"") =>
        Read($$"""
            {
                "products":{{products}}, "files":{{files}}, "bytes":{{bytes}}, "availableBytes":{{available}},
                "shortfallBytes":{{shortfall}}, "imageBytes":{{images}}, "canCopy":{{canCopy}}, "source":{{source}}
            }
            """);

    internal static void Run()
    {
        CheckSourceChanges();
        var stable = TrialCopySource.LibManor;
        var copied = TrialCopyReview.Parse(Review("42", "9"), stable);
        const string counts = """{"orders":205,"items":207,"sets":3,"projects":1,"excluded":2,"localFiles":7}""";
        TrialCopyReview WithCounts(string body) => TrialCopyReview.Parse(
            Read(Review("42", "9").GetRawText().TrimEnd()[..^1] + ",\"counts\":" + body + "}"), stable);
        var detailed = WithCounts(counts);
        Check(copied.Counts == null && detailed.Counts == new TrialCopyReview.RegistrationCounts(205,207,3,1,2,7) &&
            detailed.Counts.Summary.Contains("注文 205 件") && detailed.Counts.Summary.Contains("明細 207 件") &&
            detailed.CopyRequest().Count == 3, "コピー前の内訳は表示だけに使う");
        foreach (var malformed in new[] { "null", "[]", "{}", counts.Replace("205", "-1"),
            counts.Replace("205", "0"), counts.Replace("207", "1.5"), counts.Replace("projects", "sets"),
            counts.Replace("localFiles", "paths"), counts.Replace("excluded\":2", "excluded\":43"),
            counts + ",\"counts\":" + counts })
            Reject(() => WithCounts(malformed), "不正な登録件数は表示しない");
        foreach (var (source, key, label) in new[] {
            (stable, "libmanor", "LibManor 2.x"), (TrialCopySource.Legacy, "legacy", "VRCLibMan"),
            (TrialCopySource.Preview, "preview", "LibManor Preview")
        })
        {
            var inspection = source.InspectRequest();
            Check(inspection.Count == 3 && inspection["includeCounts"]?.GetValue<bool>() == true &&
                inspection["op"]?.GetValue<string>() == "trialInspect" &&
                inspection["source"]?.GetValue<string>() == key, "選んだ版だけを照会する");
            var response = Review(source: "\"" + key + "\"");
            var reviewed = TrialCopyReview.Parse(response, source);
            var start = reviewed.CopyRequest();
            Check(start.Count == 3 && start["op"]?.GetValue<string>() == "trialStart" &&
                start["mode"]?.GetValue<string>() == "copy" && start["source"]?.GetValue<string>() == key &&
                TrialCopyReview.OpeningMessage(reviewed, false)?.StartsWith(label + " から") == true,
                "確認した版をコピーと完了の表示に使う");
            foreach (var other in new[] { stable, TrialCopySource.Legacy, TrialCopySource.Preview })
                if (other != source) Reject(() => TrialCopyReview.Parse(response, other), "他の版を確認した応答を拒否");
        }
        Reject(() => (copied with { CanCopy = false }).CopyRequest(), "空き容量が不足した場合はコピーを作らない");
        var message = TrialCopyReview.OpeningMessage(copied, false);
        Check(message != null && message.Contains("商品 42 件と画像 8 件") && message.Contains("元のデータ") &&
            message.Contains("登録済みのファイルは元の場所を参照") && message.Contains("一覧の「Unityで開く」"),
            "完了後は確認した商品・画像の件数、参照先と一覧からの保存先指定を案内する");
        Check(TrialCopyReview.OpeningMessage(null, false) == null &&
            TrialCopyReview.OpeningMessage(copied with { CanCopy = false }, false) == null,
            "通常起動や未確定のコピーでは完了を表示しない");
        var recovered = TrialCopyReview.OpeningMessage(null, true);
        Check(recovered != null && recovered.Contains("再確認") && recovered.Contains("繰り返していません") &&
            recovered == TrialCopyReview.OpeningMessage(copied, true) && !recovered.Contains("引き継ぎました"),
            "再接続後に既存のライブラリがあっても前の処理の成功とは扱わない");
        Check(TrialCopyReview.Parse(Review(), stable) == new TrialCopyReview(stable, 0, 1, 1048576, 1048576, 0, 0, true),
            "商品も画像もない DB だけのコピーと空き容量の一致");
        Check(TrialCopyReview.Parse(Review("351", "28", "1048576", "1048575", "1", "32768", "false"), stable) ==
            new TrialCopyReview(stable, 351, 28, 1048576, 1048575, 1, 32768, false), "画像込みで 1 バイト不足する場合は開始不可");
        Check(TrialCopyReview.Parse(Review(files: "2", available: "9223372036854775807"), stable).CanCopy,
            "空の画像の集計と 64 ビットの空き容量");
        Check(TrialCopyReview.Parse(Review("2147483648", "4294967295", "9223372036854775807", "0",
            "9223372036854775807", "1", "false"), stable) is
            { Products: 2147483648, Files: 4294967295, ShortfallBytes: long.MaxValue, CanCopy: false },
            "件数・必要容量・不足量を 32 ビットに縮めない");

        foreach (var value in new[]
        {
            default(JsonElement), Read("null"), Read("[]"), Read("{}"),
            Read(Review().GetRawText().Replace(", \"source\":\"libmanor\"", "")),
            Review(source: "null"), Review(source: "1"), Review(source: "\"unknown\""),
            Review(source: "\"LibManor\""), Review(source: "\"libmanor \""),
            Review(source: "\"legacy\",\"source\":\"libmanor\""),
            Read(Review().GetRawText().Replace("products", "other")),
            Review(products: "-1"), Review(files: "0"), Review(files: "4294967296"),
            Review(files: "1.5"), Review(files: "\"1\""), Review(bytes: "9223372036854775808"),
            Review(bytes: "0"), Review(available: "null"), Review(available: "-1"),
            Review(images: "1"), Review(files: "2", images: "1048576"), Review(files: "2", images: "1048577"),
            Review(available: "1048575", shortfall: "2", canCopy: "false"),
            Review(available: "1048575", shortfall: "1"), Review(canCopy: "false"),
            Review(canCopy: "1"), Review(canCopy: "\"true\""), Review(canCopy: "false,\"canCopy\":true")
        }) Reject(() => TrialCopyReview.Parse(value, stable), "不正なコピー情報を拒否");

        TrialCopyReview.RequireReady(Read("""{"ready":true}"""));
        Reject(() => TrialCopyReview.RequireReady(default), "未定義の完了応答を拒否");
        foreach (var value in new[]
        {
            "true", "null", "{}", """{"ready":false}""", """{"ready":1}""", """{"ready":"true"}""",
            """{"ready":false,"ready":true}""", """{"ready":true,"error":"failed"}"""
        }) Reject(() => TrialCopyReview.RequireReady(Read(value)), "準備完了が確定しない応答を拒否");

        Check(TrialCopyReview.FormatBytes(0) == "0 B" && TrialCopyReview.FormatBytes(1023) == "1,023 B" &&
            TrialCopyReview.FormatBytes(1024) == "1 KiB" && TrialCopyReview.FormatBytes(1536) == "1.5 KiB" &&
            TrialCopyReview.FormatBytes(1L << 20) == "1 MiB" && TrialCopyReview.FormatBytes(1L << 30) == "1 GiB" &&
            TrialCopyReview.FormatBytes(1L << 40) == "1 TiB", "容量は 1024 ごとに単位を切り替える");
        Check(TrialCopyReview.FormatBytes(1048575) == "約 1 MiB（1,048,575 B）" &&
            TrialCopyReview.FormatBytes(long.MaxValue) == "約 8,388,608 TiB", "丸めを明示し、桁あふれしない");
        const string zip = """{"assets":2,"avatars":1,"sets":3,"orders":4,"reviewId":"0123456789abcdef0123456789abcdef"}""";
        var transfer = TrialTransferReview.Parse(Read(zip));
        const string totals = """{"assets":2,"avatars":1,"sets":3,"orders":4}""";
        var pair = $$"""{"source":"libmanor","current":{{totals}},"selected":{{totals}}}""";
        var comparison = TrialComparison.Parse(Read(pair), stable);
        Check(comparison.Current == comparison.Selected && comparison.Current == new RegistrationSummary(2, 1, 3, 4),
            "試用版と選択した版の同じ 4 項目を比較");
        Check(RegistrationSummary.ComparedCount(2, null, "件") == "—" &&
            RegistrationSummary.ComparedCount(2, 2, "件") == "2 件" &&
            RegistrationSummary.ComparedCount(0, 2, "体") == "2 体\n2 体多い" &&
            RegistrationSummary.ComparedCount(7, 3, "件") == "3 件\n4 件少ない" &&
            RegistrationSummary.ComparedCount(long.MaxValue, 0, "件") == $"0 件\n{long.MaxValue:N0} 件少ない",
            "試用版を基準に比較先の件数差を表示し、未確認と 0 件を区別する");
        Reject(() => TrialComparison.Parse(Read(pair), TrialCopySource.Legacy), "別の版を拒否");
        Reject(() => TrialComparison.Parse(Read(pair), stable, transfer), "ZIP と他の版の取り違えを拒否");
        foreach (var malformed in new[] { "null", "{}", zip, totals.Replace(":2,", ":-2,"), totals.Replace("orders", "missing") })
            Reject(() => TrialComparison.Parse(Read(pair.Replace(totals, malformed)), stable), "不正な比較件数を拒否");
        var own = Read($$"""{"source":"current","current":{{totals.Replace(":3,", ":7,")}},"selected":null}""");
        var comparedZip = TrialComparison.Parse(own, null, transfer);
        Check(TrialComparison.CurrentOnly(own) == comparedZip.Current, "選択前は試用版だけを表示");
        Reject(() => TrialComparison.CurrentOnly(Read(pair)), "選択前の応答に別の版を含めない");
        Check(comparedZip.Current.Sets == 7 && comparedZip.Selected.Sets == 3 &&
            TrialComparison.Request(null)["source"]!.GetValue<string>() == "current" &&
            TrialComparison.Request(stable)["source"]!.GetValue<string>() == stable.Key, "検査済み ZIP との比較");
        Reject(() => TrialComparison.Parse(own, null), "ZIP の検査結果が必要");
        Check(transfer.Assets == 2 && transfer.Avatars == 1 && transfer.Sets == 3 && transfer.Orders == 4,
            "引き継ぎ用 ZIP の検査件数を区別する");
        var restore = transfer.RestoreRequest();
        Check(restore.Count == 4 && restore["confirmed"]!.GetValue<bool>() && !restore.ContainsKey("path") &&
            restore["reviewId"]!.GetValue<string>() == "0123456789abcdef0123456789abcdef" &&
            restore["transferId"]!.GetValue<string>() != transfer.RestoreRequest()["transferId"]!.GetValue<string>(),
            "復元は検査済みの確認番号だけを使い、中止する操作を区別する");
        Reject(() => TrialTransferReview.Parse(Read(zip.Replace("01234567", "xxxxxxxx"))), "不正な ZIP 確認番号");
        Reject(() => TrialTransferReview.Parse(Read(zip.Replace(":2,", ":-1,"))), "負の件数");
        Reject(() => TrialTransferReview.Parse(Read(zip.Replace("orders", "other"))), "注文件数の欠落");
        const string filename = "LibManor-Transfer-20261230-102030-12ac34ef.zip";
        string exported = zip.Replace("reviewId", "filename").Replace("0123456789abcdef0123456789abcdef", filename);
        var receipt = TrialTransferReview.ParseExport(Read(exported));
        Check(receipt.Filename == filename && receipt.Summary == transfer.Summary,
            "検査と書き出しで同じ件数を示す");
        Reject(() => TrialTransferReview.ParseExport(Read(zip)), "復元の確認番号を出力名に流用しない");
        Reject(() => TrialTransferReview.Parse(Read(exported)), "書き出しの結果は復元の承認ではない");
        Reject(() => TrialTransferReview.ParseExport(Read(exported.Replace(filename, "../" + filename))), "出力名にパスは使えない");
        Reject(() => TrialTransferReview.ParseExport(Read(exported.Replace("20261230", "20261301"))), "不正な書き出し日");
        Reject(() => TrialTransferReview.ParseExport(Read(exported.Replace("12ac34ef", "12AC34ef"))), "不正な識別子");
        var folder = System.IO.Path.GetTempPath();
        var request = TrialTransferReview.ExportRequest(folder);
        Check(request.Count == 4 && request["op"]!.GetValue<string>() == "trialTransferExport" &&
            request["confirmed"]!.GetValue<bool>() && request["folder"]!.GetValue<string>() == folder &&
            request["transferId"]!.GetValue<string>() != TrialTransferReview.ExportRequest(folder)["transferId"]!.GetValue<string>(),
            "保存先のフォルダーと確認済みの操作だけを渡す");
        Console.WriteLine("Trial copy review OK");
    }

    private static void CheckSourceChanges()
    {
        const string id = "0123456789abcdef0123456789abcdef";
        var none = TrialSourceStatus.Parse(Read("""{"state":"none"}"""));
        Check(none.State == "none" && none.Message.Contains("比較記録"), "記録のない既存試用版");
        Reject(() => none.AcknowledgeRequest(), "記録のない試用版は承認しない");
        foreach (var source in new[] { TrialCopySource.LibManor, TrialCopySource.Legacy, TrialCopySource.Preview })
        {
            foreach (var state in new[] { "missing", "unavailable", "unchanged" })
            {
                var normal = TrialSourceStatus.Parse(Read($$"""{"state":"{{state}}","source":"{{source.Key}}"}"""));
                Check(normal.State == state && normal.Message.Contains(source.Label), "確認した引き継ぎ元を通知");
                Reject(() => normal.AcknowledgeRequest(), "確認できない場合と変更なしの場合は承認しない");
            }
            var changed = TrialSourceStatus.Parse(Read($$"""{"state":"changed","source":"{{source.Key}}","reviewId":"{{id}}"}"""));
            var ack = changed.AcknowledgeRequest();
            Check(changed.State == "changed" && changed.Message.Contains(source.Label) && !changed.Message.Contains(id) &&
                ack.Count == 4 && ack["op"]?.GetValue<string>() == "trialSourceAcknowledge" &&
                ack["source"]?.GetValue<string>() == source.Key && ack["reviewId"]?.GetValue<string>() == id &&
                ack["confirmed"]?.GetValue<bool>() == true, "画面に識別子を出さず確認した変更だけを承認する");
        }

        foreach (var invalid in new[] {
            "null", "[]", "{}", """{"state":1}""", """{"state":"none","source":"legacy"}""",
            """{"state":"none","state":"none"}""", """{"state":"unknown","source":"legacy"}""",
            """{"state":"unchanged","source":"other"}""", """{"state":"missing","source":null}""",
            """{"state":"changed","source":"legacy"}""", """{"state":"changed","source":"legacy","reviewId":1}""",
            $$"""{"state":"missing","source":"legacy","reviewId":"{{id}}"}""",
            $$"""{"state":"changed","source":"legacy","source":"preview","reviewId":"{{id}}"}""",
            $$"""{"state":"changed","source":"preview","reviewId":"{{id}}","path":"unexpected"}"""
        }) Reject(() => TrialSourceStatus.Parse(Read(invalid)), "不正な引き継ぎ元の応答を拒否");
        foreach (var value in new[] { "", id[1..], id + "a", id.ToUpperInvariant(), id[1..] + "g" })
            Reject(() => TrialSourceStatus.Parse(Read($$"""{"state":"changed","source":"libmanor","reviewId":"{{value}}"}""")),
                "不正な確認識別子を拒否");
        TrialSourceStatus.RequireAcknowledged(Read("""{"acknowledged":true}"""));
        foreach (var invalid in new[] {
            "true", "null", "{}", """{"acknowledged":false}""", """{"acknowledged":"true"}""",
            """{"acknowledged":false,"acknowledged":true}""", """{"acknowledged":true,"error":"failed"}"""
        }) Reject(() => TrialSourceStatus.RequireAcknowledged(Read(invalid)), "承認が確定しない応答を拒否");
    }
}
