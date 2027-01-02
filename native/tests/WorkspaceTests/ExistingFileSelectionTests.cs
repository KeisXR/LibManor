using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class ExistingFileSelectionTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }
        using var preview = JsonDocument.Parse("""
            [
              {"path":"a/coat.zip","size":100,"status":"matched","choices":[
                {"boothId":"1","variation":"青","filename":"coat.zip","sizeBytes":100}]},
              {"path":"b/coat.zip","size":100,"status":"matched","choices":[
                {"boothId":"1","variation":"青","filename":"coat.zip","sizeBytes":100}]},
              {"path":"c/coat (1).zip","size":100,"stamp":"100:time","status":"review","choices":[
                {"boothId":"1","variation":"青","filename":"coat.zip","sizeBytes":100},
                {"boothId":"1","variation":"赤","filename":"coat.zip","sizeBytes":null},
                {"boothId":"1","variation":"黒","filename":"coat.zip","sizeBytes":150},
                {"boothId":"1","variation":"白","filename":"coat.zip","registered":true}]},
              {"path":"d/coat.zip","size":100,"status":"matched","choices":[
                {"boothId":"2","variation":"青","filename":"coat.zip"}]},
              {"path":"old.zip","size":100,"status":"registered","choices":[
                {"boothId":"2","filename":"old.zip","registered":true}]}
            ]
            """);
        var files = new ExistingFileSelection(preview.RootElement.EnumerateArray().ToArray());
        Check(!files.CanAddMatches && files.HasMatches && files.Single == null,
            "同じ配布先で選べない行だけ残れば一致をまとめて外せる");
        var remaining = files.RemainingReviews();
        Check(remaining.SetEquals([("c/coat (1).zip", 100L, "100:time")]),
            "重複した一致と登録済みは再提示せず、選べる版のある要確認だけを残す");
        var refreshed = ExistingFileSelection.RefreshReviews(preview.RootElement.EnumerateArray().ToArray(), remaining);
        Check(refreshed is { Count: 0, Rows.Length: 1 } && refreshed.Rows[0].Status == "review" &&
            refreshed.Choose(refreshed.Rows[0], 1) && refreshed.RemainingReviews().Count == 0,
            "追加分は未選択で開き、版を選択したら再び開かない");
        foreach (var changed in new[] { ("stamp", "100:time", "100:new"), ("size", "\"size\":100", "\"size\":101"),
            ("status", "review", "matched"), ("path", "c/coat", "new/coat") })
        {
            using var next = JsonDocument.Parse(preview.RootElement.GetRawText().Replace(changed.Item2, changed.Item3));
            Check(ExistingFileSelection.RefreshReviews(next.RootElement.EnumerateArray().ToArray(), remaining) == null,
                $"照合後に {changed.Item1} が変わった行は再提示しない");
        }
        Check(!files.CanCopyOrMove, "更新時刻がないファイルはコピー・移動できない");
        Check(files.Options.Length == 6 && files.Count == 2 && files.Selected(0) && files.Selected(5),
            "一致は配布先ごとに1件だけ選び、登録済みと要確認は選ばない");
        Check(files.BlockedReason(1).Contains("a/coat.zip") && files.BlockedReason(4).Contains("大きさ"),
            "重複相手とサイズ不一致を選択前に説明する");
        files.Set(1, true);
        files.Set(4, true);
        files.Set(3, true);
        Check(files.RemainingReviews().Count == 0, "今回登録するファイルの別の版を再提示しない");
        Check(files.Count == 3 && files.Selected(0) && files.Selected(3), "同じ商品の別の版は共存できる");
        files.Set(0, false);
        Check(!files.Selected(1) && files.BlockedReason(1) == "" && files.BlockedReason(2).Contains("赤"),
            "解除しても代替候補は自動で選ばず、同じパスの別候補を止める");
        files.Set(2, true);
        Check(!files.Selected(2) && files.Selected(3), "同じパスの候補を暗黙に差し替えない");
        files.SetMatched(false);
        Check(files.Count == 1 && files.Selected(3), "一致の解除で手動選択を失わない");
        Check(files.CanCopyOrMove && files.Selections(requireStamp: true)[0]!["stamp"]!.GetValue<string>() == "100:time" &&
            files.Selections()[0]!["stamp"] == null, "コピー・移動には選んだ版の照合時刻を付ける");
        files.Set(3, false);
        files.Set(2, true);
        files.SetMatched(true);
        Check(files.Count == 2 && files.Selected(2) && files.Selected(5),
            "一括選択でも要確認の手動選択を優先する");
        bool rejected = false;
        try { files.Selections(requireStamp: true); }
        catch (InvalidOperationException) { rejected = true; }
        Check(!files.CanCopyOrMove && rejected && files.Count == 2,
            "更新時刻がないファイルが混ざったら全体のコピー・移動を止めて選択を保つ");
        var rows = files.Selections();
        Check(rows.Count == 2 && rows[0]!["path"]!.GetValue<string>() == "c/coat (1).zip" &&
            rows[0]!["size"]!.GetValue<long>() == 100 && rows[0]!["filename"]!.GetValue<string>() == "coat.zip" &&
            rows[0]!["variation"]!.GetValue<string>() == "青" && rows[1]!["boothId"]!.GetValue<string>() == "2",
            "実ファイル名と配布名が異なっても、明示した手元のパスと版だけを送る");
        files.Set(2, false);
        files.SetMatched(false);
        Check(files.Selections().Count == 0, "選択なしのときは登録対象が空になる");
        var review = files.Rows[2];
        Check(review.Registered.Single() == "白　ID 1" && files.Rows[0].Registered.Length == 0,
            "同名の登録済みの版を未選択の候補と区別して表示する");
        Check(files.Rows.Length == 5 && review.Choices.SequenceEqual(new[] { 2, 3, 4 }) &&
            files.Rows[4].Status == "registered" && files.Rows[4].Choices.Length == 0,
            "複数候補は同じ行で選び、対象外のファイルは残す");
        Check(files.Choose(review, 2) && files.Choose(review, 3) && !files.Selected(2) && files.Count == 1,
            "要確認の版を同じ行で選び直せる");
        Check(files.CanAddMatches && !files.HasMatches && files.Single?.Variation == "赤",
            "手動の選択は一致の一括操作に数えない");
        var disk = System.IO.Path.GetFullPath("coat (1).zip");
        var red = files.Single! with { Path = OperatingSystem.IsWindows() ? @"\\?\" + disk : disk };
        JsonElement Listing(string? change = null, JsonNode? value = null, bool duplicate = false)
        {
            var row = new JsonObject { ["path"] = disk, ["file"] = "coat.zip", ["variation"] = "赤",
                ["stamp"] = "100:Some(time)", ["verifiedBytes"] = 100, ["saved"] = true, ["canUnityOpen"] = true };
            if (change != null) row[change] = value;
            var rows = new JsonArray(row);
            if (duplicate) rows.Add(row.DeepClone());
            using var data = JsonDocument.Parse(rows.ToJsonString());
            return data.RootElement.Clone();
        }
        Check(red.RegisteredSource(Listing()) is { Product: "1", Edition.Variation: "赤" } source && source.DiskPath == disk,
            "実際の保存名が違っても登録した配布名と版、実体が一致すれば Unity 候補にできる");
        Check(new[] { Listing(duplicate: true), Listing("variation", "青"), Listing("file", "wrong.zip"),
            Listing("verifiedBytes", 101), Listing("stamp", "100:Some(new)"), Listing("stamp", ""),
            Listing("path", disk + ".zip"), Listing("canUnityOpen", false), Listing("saved", false),
            Listing("localOnly", true), Listing("sharedLocal", true), Listing("ambiguous", true) }
            .All(listing => red.RegisteredSource(listing) == null) &&
            (red with { Stamp = "" }).RegisteredSource(Listing()) == null,
            "同一パスが重複、別版、更新、確認不能の場合は Unity 候補を作らない");
        files.SetMatched(true);
        Check(!files.Choose(review, 2) && !files.Choose(review, 4) && !files.Choose(review, 5) && files.Selected(3),
            "別の行で選択中、大きさ違い、他の行の候補を指定したときは直前の選択を保つ");
        files.ClearMatched(0, sameProduct: true);
        Check(!files.Selected(0) && files.Selected(3) && files.Selected(5), "同じ商品の一致だけを外す");
        Check(!files.CanClearMatched(0, true) && files.CanClearMatched(0, false),
            "要確認だけ残っている商品では同じ商品の一括解除を無効にする");
        files.SetMatched(true);
        files.ClearMatched(5, sameProduct: false);
        Check(!files.CanClearMatched(5, false) && files.CanClearMatched(0, false),
            "前の行だけが選択済みの場合は残りの一括解除を無効にする");
        Check(files.Selected(0) && files.Selected(3) && !files.Selected(5), "指定位置より前の一致と要確認は残す");
        Check(files.Choose(review, -1) && files.Count == 1, "選ばないに戻せる");
        using var different = JsonDocument.Parse("""
            [{"path":"same.zip","size":10,"status":"review","choices":[
              {"boothId":"11","filename":"same.zip","registered":true},
              {"boothId":"22","filename":"same.zip","sizeBytes":10},
              {"boothId":"33","filename":"same.zip","sizeBytes":12}]}]
            """);
        var mixed = new ExistingFileSelection(different.RootElement.EnumerateArray().ToArray());
        var same = mixed.Rows.Single();
        Check(mixed.ProductId(same) == "11" && mixed.Choose(same, 0) && mixed.ProductId(same) == "22" &&
            !mixed.Choose(same, 1) && mixed.ProductId(same) == "22" && mixed.Choose(same, -1) &&
            mixed.ProductId(same) == "11", "BOOTH は選択した商品を開き、スキップ時は先頭の商品に戻す");
        var root = System.IO.Path.GetFullPath("Wardrobe");
        JsonObject Entry(string dir, string variation, string id, string status = "matched") => new()
        {
            ["path"] = System.IO.Path.Combine(root, dir, "Palette.zip"), ["size"] = 100, ["stamp"] = "100:time",
            ["status"] = status, ["choices"] = new JsonArray(new JsonObject
            {
                ["title"] = "星空のコート", ["boothId"] = id, ["variation"] = variation, ["filename"] = "Palette.zip"
            })
        };
        var manual = Entry("extra", "赤", "11", "review");
        manual["choices"]!.AsArray().Add(Entry("extra", "紫", "11")["choices"]![0]!.DeepClone());
        using var batchData = JsonDocument.Parse(new JsonArray(Entry("first", "青", "11"),
            Entry("another", "青", "12"), manual).ToJsonString());
        var batch = new ExistingFileSelection(batchData.RootElement.EnumerateArray().ToArray());
        var matches = batch.RegisteredCandidates(2, true, 0, _ => true, []);
        var library = System.IO.Path.GetFullPath("CopiedLibrary");
        JsonElement Placed(string product, string variant = "青", string? path = null, string stamp = "100:new")
        {
            var data = new JsonObject
            {
                ["boothId"] = product, ["filename"] = "Palette.zip", ["variation"] = variant, ["stamp"] = stamp,
                ["path"] = path ?? System.IO.Path.Combine(library, product, "Palette.zip")
            };
            using var json = JsonDocument.Parse(data.ToJsonString());
            return json.RootElement.Clone();
        }
        ExistingFileSelection.Option[] Copied(params JsonElement[] placements) =>
            batch.RegisteredCandidates(2, false, 0, _ => true, [], placements, library);
        var copied = Copied(Placed("12"), Placed("11"));
        Check(copied.Length == 2 && copied[0].BoothId == "11" && copied.All(o =>
            o.Path == System.IO.Path.Combine(library, o.BoothId, "Palette.zip") && o.Stamp == "100:new"),
            "コピー・移動後は応答順に依存せず商品と版を照合し、移動先の実体を使う");
        Check(Copied(Placed("11")).Length == 0 &&
            Copied(Placed("11"), Placed("11")).Length == 0 &&
            Copied(Placed("11"), Placed("12","紫")).Length == 0 &&
            Copied(Placed("11"), Placed("12", path: matches[1].Path)).Length == 0 &&
            Copied(Placed("11"), Placed("12", path: copied[0].Path)).Length == 0 &&
            Copied(Placed("11"), Placed("12", stamp: "101:new")).Length == 0 &&
            Copied(Placed("11"), Placed("12", stamp: "")).Length == 0,
            "欠落・重複・別版・保存先外・サイズ違い・スタンプなしでコピー元に戻らない");
        Check(matches.Length == 2 && matches.All(o => o.Matched) &&
            batch.RegisteredCandidates(1, true, 0, _ => true, []).Length == 0 &&
            batch.RegisteredCandidates(2, false, 0, _ => true, []).Length == 0 &&
            batch.RegisteredCandidates(2, true, 1, _ => true, []).Length == 0 &&
            batch.RegisteredCandidates(2, true, 0, _ => false, []).Length == 0,
            "全件その場で登録できたとき、選択した対応形式だけを残す");
        Check(batch.Choose(batch.Rows[2], 2), "追加分の赤を選べる");
        var together = batch.RegisteredCandidates(3, true, 0, _ => true, []);
        batch.SetMatched(false);
        var bothPasses = batch.RegisteredCandidates(1, true, 0, _ => true, matches);
        Check(bothPasses.SequenceEqual(together) && bothPasses.Length == 3 && bothPasses[2].Variation == "赤",
            "追加確認でも先に登録した候補が残り、選ばなかった紫は含めない");
        Check(batch.RegisteredCandidates(1, true, 0, _ => true, [bothPasses[2] with { Variation = "紫" }]).Length == 0 &&
            batch.RegisteredCandidates(1, true, 0, _ => true, [bothPasses[2] with { Path = disk }]).Length == 0,
            "複数回の照合で同じ保存先または同じ配布先が重複した場合は両方とも除く");
        var picker = ExistingFileSelection.RegistrationChoices(bothPasses);
        Check(picker.All(c => c.SharedName && !c.Remote && c.Bytes == 100) &&
            picker.Single(c => c.Matches(new LibrarySearch("星空 青 12"))).Index == 1 &&
            picker.Single(c => c.Matches(new LibrarySearch("Palette extra 赤"))).Index == 2 &&
            !picker.Any(c => c.Matches(new LibrarySearch("紫"))),
            "商品、版、保存先を組み合わせた検索結果が元の候補と結び付く");
        Check(ExistingFileSelection.UnderFolder(root, root) && ExistingFileSelection.UnderFolder(root + "/Dresses", root) &&
            !ExistingFileSelection.UnderFolder(root + "-other", root) && !ExistingFileSelection.UnderFolder(root, ""),
            "保存先の配下と別の同名接頭辞のフォルダーを区別する");
    }
}
