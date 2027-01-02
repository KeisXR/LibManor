using System;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class FileActionFilterTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        using var data = JsonDocument.Parse("""
            [
              {"file":"Cape.zip","variation":"ライム版","path":"test-folder/a","stamp":"one","saved":true,"canUnityOpen":true},
              {"file":"Cape.zip","variation":"ミント版","path":"","stamp":"","saved":false,"copyAllowed":true,
               "remoteState":"remote","remotePath":"share/b","remoteStamp":"two","canRemoteUnityOpen":true},
              {"file":"Guide.txt","variation":"手順","path":"test-folder/c","stamp":"three","localOnly":true,"saved":true},
              {"file":"New.zip","path":"","stamp":"","saved":false,"remoteState":"missing"},
              {"file":"New.unitypackage","path":"","stamp":"","saved":false},
              {"file":"Stale.zip","path":"","stamp":"","saved":true},
              {"file":"Moved.zip","path":"test-folder/d","stamp":"","canUnityOpen":true},
              {"file":"Both.zip","path":"test-folder/e","stamp":"four","remoteState":"both","remotePath":"share/e",
               "remoteStamp":"five","canUnityOpen":true,"copyAllowed":true},
              {"file":"Old.zip","path":"","stamp":"","remoteState":"unreachable"},
              {"file":"Wrong.zip","path":"","stamp":"","remoteState":"mismatch"},
              {"file":"NoStamp.zip","path":"","stamp":"","remoteState":"remote","remotePath":"share/f",
               "canRemoteUnityOpen":true,"copyAllowed":true},
              {"file":"CopyOnly.zip","remoteState":"remote","remotePath":"share/g","remoteStamp":"six","copyAllowed":true},
              {"file":"Blocked.zip","remoteState":"remote","remotePath":"share/h","remoteStamp":"seven",
               "canRemoteUnityOpen":true,"copyAllowed":false}
            ]
            """);
        var files = data.RootElement.EnumerateArray().ToArray();
        var resume = new FileReviewReturn("123", "ケープ", DownloadIdentity.From("123", files[1]),
            [FileReviewKey.From("123", files[0]), FileReviewKey.From("123", files[1])],
            [], null, "ﾐﾝﾄ", FileActionScope.Unity);
        using var update = JsonDocument.Parse("""
            [
              {"file":"Cape.zip","variation":"ミント版","path":"new-place","stamp":"updated","canUnityOpen":true},
              {"file":"Cape.zip","variation":"ミント版","downloadId":"17"},
              {"file":"New.zip","downloadId":"17"},
              {"file":"Cape.zip","variation":"ミント版","downloadId":"17","ambiguous":true},
              {"file":"Cape.zip","variation":"ミント版","localOnly":true}
            ]
            """);
        var changedRows = update.RootElement.EnumerateArray().ToArray();
        var restored = resume.Resolve([changedRows[0], files[2], files[0]]);
        Check(restored.Length == 2 && restored[0].Equals(files[0]) && restored[1].Text("stamp") == "updated" &&
            restored[1].Text("path") == "new-place" && FileActionFilter.Matches(restored[1], resume.Query, resume.Scope),
            "設定から戻ると元の版と順序のみを復元し、保存状態は新しい応答から取る");
        static bool Rejects(FileReviewReturn previous, params JsonElement[] latest)
        {
            try { previous.Resolve(latest); return false; }
            catch (InvalidOperationException) { return true; }
        }
        var single = resume with { Anchor = DownloadIdentity.From("123", changedRows[1]),
            Keys = [FileReviewKey.From("123", changedRows[1])] };
        Check(Rejects(resume, files[0]) && Rejects(resume, files[0], files[1], files[1]) &&
            Rejects(resume, files[0], changedRows[4]) && Rejects(resume with { Anchor = single.Anchor }, files) &&
            Rejects(single, changedRows[1], changedRows[2]) && Rejects(single, changedRows[3]) &&
            Rejects(single, changedRows[2]) && Rejects(single, changedRows[0]) &&
            Rejects(single with { Keys = [] }, changedRows[1]),
            "元の版が欠落・重複・変更されたら他の版や商品全体には広げない");
        Check((resume with { Anchor = null, Keys = [] }).Resolve(files).Length == files.Length,
            "商品全体にファイル情報がなかった場合は設定中に届いた配布情報を表示");
        int[] Hits(FileActionScope scope, string query = "") => Enumerable.Range(0, files.Length)
            .Where(i => FileActionFilter.Matches(files[i], query, scope)).ToArray();

        Check(Hits(FileActionScope.All, " 　").Length == files.Length, "空白だけなら未確認の行も含めすべて表示");
        Check(FileActionFilter.MatchesName("衣装ライム Vol.2", "Ｖｏｌ．２　らいむ") &&
            !FileActionFilter.MatchesName("衣装ライム Vol.2", "ﾗｲﾑ vol.3") &&
            FileActionFilter.MatchesName("登録フォルダー", "　"), "登録フォルダーの表示名にも同じ正規化と AND 検索を使う");
        Check(Hits(FileActionScope.Local) is [0, 2, 7], "ローカルはパスと照合印が揃ったものだけ");
        Check(Hits(FileActionScope.Unity) is [0, 1, 7], "Unity は検査に進めるローカルとリモートに限定");
        Check(Hits(FileActionScope.Missing) is [3, 4], "保存記録・接続不可・不整合・リモートのみを未取得に含めない");
        Check(Hits(FileActionScope.Unity, "ＣａＰｅ　らいむ") is [0] &&
            Hits(FileActionScope.Unity, "ﾐﾝﾄ\tcape") is [1] &&
            Hits(FileActionScope.Local, "ﾐﾝﾄ cape") is [], "同名でも範囲とファイル名・版名を同じ行で AND 検索");
        Check(Hits(FileActionScope.All, "ライム ミント") is [] && Hits(FileActionScope.All, "zipライム") is [],
            "別の行や別の項目を連結して語を補わない");
        Check(Hits(FileActionScope.All, "test-folder") is [] && Hits(FileActionScope.All, "share/") is [] &&
            Hits(FileActionScope.All, "three") is [], "ローカルやリモートのパスと照合印を検索しない");
        Check(!FileActionFilter.Matches(default, "", FileActionScope.Missing) &&
            !FileActionFilter.Matches(files[0], "", (FileActionScope)99), "不明な行や範囲を有効な候補にしない");
        int[] Panel(FileActionScope scope, string text)
        {
            var query = new LibrarySearch(text);
            return Enumerable.Range(0, files.Length)
                .Where(i => FileActionFilter.Matches(files[i], query, scope, "波間のケープ")).ToArray();
        }
        Check(Panel(FileActionScope.Unity, "波間 ＣＡＰＥ らいむ") is [0] &&
            Panel(FileActionScope.Unity, "けーぷ ﾐﾝﾄ") is [1] &&
            Panel(FileActionScope.Local, "ミント") is [] &&
            Panel(FileActionScope.All, "ライム ミント") is [], "単品でも商品名・ファイル名・版名を同じ行で絞り込む");
        Check(Panel(FileActionScope.All, "test-folder") is [] &&
            Panel(FileActionScope.All, "share/") is [] &&
            Panel(FileActionScope.All, "three") is [], "パネルの検索にはパスと照合印を含めない");
        foreach (var scope in Enum.GetValues<FileActionScope>())
            Check(Panel(scope, "　").SequenceEqual(Hits(scope)), "単品パネルと配布ファイルで状態の判定を揃える");

        var product = new Asset { Title = "ケープ", FileDetails = [
            new() { Name = "Color.zip", Status = "保存済み" },
            new() { Name = "Light.zip", Status = "未取得" },
            new() { Name = "Readme.txt", Status = "保存済み" },
            new() { Name = "Both.zip", Status = "一部あり" },
            new() { Name = "Twin.zip", Status = "保存済み", SharedVariations = ["昼", "夜"] },
            new() { Name = "Old.zip", Status = "情報なし" }
        ] };
        var rows = SelectedFile.From(product, null).Append(new SelectedFile(product, null, "Folder.zip", false)).ToArray();
        string[] Multi(FileActionScope scope) => rows
            .Where(row => FileActionFilter.InScope(row, scope, name => name.EndsWith(".zip", StringComparison.Ordinal)))
            .Select(row => row.Name).ToArray();
        Check(Multi(FileActionScope.All).Length == 7 &&
            Multi(FileActionScope.Local) is ["Color.zip", "Readme.txt", "Both.zip", "Twin.zip"] &&
            Multi(FileActionScope.Unity) is ["Color.zip"] &&
            Multi(FileActionScope.Missing) is ["Light.zip"], "複数商品の Unity 対応は単独で開ける行に限る");
        var twins = product.FileDetails.Single(f => f.Name == "Twin.zip");
        twins.SharedEditions = [
            new() { Variation = "昼", Status = "未取得", Bytes = 120 },
            new() { Variation = "夜", Status = "保存済み", Bytes = 240 }
        ];
        var copies = SelectedFile.From(product, null).Where(f => f.Name == twins.Name).ToArray();
        Check(copies.Length == 2 && !copies[0].Direct(_ => true) && copies[1].Direct(_ => true) &&
            copies[0].Matches(new("昼")) && !copies[0].Matches(new("夜")) &&
            FileActionFilter.InScope(copies[0], FileActionScope.Missing, _ => true) &&
            copies[1].File?.Bytes == 240, "複数商品でも同じ名前の版ごとに保存状況と容量を分離");
        var chosen = copies[1].File!;
        var hit = new LibrarySearch.Product(product, null, false, 1, [twins.Name], [], true) { MatchedEdition = chosen };
        Check(SelectedFile.From(product, hit).Single().File?.Variation == "夜", "絞り込み後も検索に一致した版だけを表示");
        var scopeRows = ExplorerEntry.From(hit);
        Check(scopeRows is [{ Saved: true, Probe: false, Edition.Variation: "夜" }], "識別できた保存版のみ直接選択");
        var day = JsonElement.Parse("""{"file":"Twin.zip","variation":"昼","path":""}""");
        var night = JsonElement.Parse("""{"file":"Twin.zip","variation":"夜","path":"local/test"}""");
        Check(ExplorerEntry.ForStatus([day, night], [], scopeRows).Files.Single().Text("variation") == "夜",
            "検査前に最新の版名と照合する");
        var savedDay = JsonElement.Parse("""
            {"file":"Twin.zip","variation":"昼","path":"day/Twin.zip","stamp":"1","verifiedBytes":120,"canUnityOpen":true}
            """);
        var savedNight = JsonElement.Parse("""
            {"file":"Twin.zip","variation":"夜","path":"night/Twin.zip","stamp":"2","verifiedBytes":240,"canUnityOpen":true}
            """);
        Check(ExplorerEntry.ResolveCardFile([savedDay, savedNight], chosen).Text("stamp") == "2",
            "カードのファイル名から明示した版だけを開く");
        var standalone = new AssetFile { Name = "Star.unitypackage", Status = "保存済み", Variation = "星座", Bytes = 300 };
        var packageRow = JsonElement.Parse("""
            {"file":"Star.unitypackage","variation":"星座","path":"libs/Star.unitypackage","stamp":"4","verifiedBytes":300,"canUnityOpen":true}
            """);
        Check(ExplorerEntry.ResolveCardFile([packageRow], standalone).Text("stamp") == "4",
            "単体パッケージの検査に照合済みのファイルを使う");
        void RejectCard(AssetFile expected, params JsonElement[] current)
        {
            try { ExplorerEntry.ResolveCardFile(current, expected); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("カードで変化した版・保存状態・ファイルの種類を拒否");
        }
        RejectCard(chosen, savedDay);
        var offlineNight = JsonElement.Parse("""
            {"file":"Twin.zip","variation":"夜","path":"","saved":true,"downloadId":"12"}
            """);
        var review = ExplorerEntry.CardSelection([savedDay, offlineNight], chosen);
        Check(FileEdition.NeedsLocalCheck(review) && review.Text("downloadId") == "12" &&
            !FileEdition.NeedsLocalCheck(savedDay) && !FileEdition.NeedsLocalCheck(day),
            "保存済みの昼版に切り替えず、消えた夜版だけを再確認");
        RejectCard(chosen, savedDay, offlineNight);
        var checks = new LocalFileChecks();
        int changes = 0;
        checks.Changed += _ => changes++;
        checks.Observe(product.Id, product.Title, [savedDay, offlineNight]);
        checks.Observe(product.Id, product.Title, [savedDay]);
        checks.Observe(product.Id, product.Title, [offlineNight]);
        Check(checks.ForRow(product, scopeRows)?.Variation == "夜" && checks.ForFile(product.Id, chosen) != null &&
            checks.ForFile(product.Id, copies[0].File!) == null && checks.ForFile("別商品", chosen) == null && changes == 1,
            "夜版の再確認表示は昼版の応答では解除せず、同じ結果で再描画しない");
        checks.Observe(product.Id, product.Title, [JsonElement.Parse(offlineNight.GetRawText()
            .Replace("\"path\":\"\"", "\"path\":\"night/Twin.zip\",\"stamp\":\"2\""))]);
        Check(changes == 2 && checks.ForRow(product, scopeRows) == null && checks.ForFile(product.Id, chosen) == null,
            "同じ版が復旧すればカードも一覧も再確認を解除");
        RejectCard(copies[0].File!, savedDay, savedNight);
        RejectCard(standalone, packageRow, packageRow);
        foreach (var (key, value) in new (string, System.Text.Json.Nodes.JsonNode)[]
        {
            ("variation", "別版"), ("path", "libs/Star.zip"), ("path", ""),
            ("stamp", ""), ("verifiedBytes", 301), ("canUnityOpen", false)
        })
        {
            var stale = System.Text.Json.Nodes.JsonNode.Parse(packageRow.GetRawText())!;
            stale[key] = value;
            RejectCard(standalone, JsonElement.Parse(stale.ToJsonString()));
        }
        foreach (var siblings in new JsonElement[][] { [savedDay, savedNight], [savedNight, savedDay] })
        {
            var sources = ProjectTransfer.Sources(ExplorerEntry.ForStatus(siblings, [], scopeRows).Files);
            Check(sources is [var selected] && selected.Text("path") == "night/Twin.zip" &&
                selected.Text("stamp") == "2" && UnitySourceChoice.VerifiedBytes(selected) == chosen.Bytes,
                "同名の両版が保存済みでも順序によらず選択した版だけを使う");
        }
        Check(ProjectTransfer.Sources(new[] { ExplorerEntry.ResolveEdition([savedNight, day], copies[0].File!) }).Length == 0,
            "未取得の昼版に保存済みの夜版を代用しない");
        var catalog = JsonElement.Parse("""
            [
              {"file":"Twin.zip","variation":"昼","downloadId":"11","supported":true,"path":"a/Twin.zip","stamp":"s1"},
              {"file":"Twin.zip","variation":"夜","downloadId":"12","supported":true,"path":"b/Twin.zip","stamp":"s2"}
            ]
            """);
        var preview = new FilePanelTarget("1", "夜", FileActionScope.Local, Preview: true,
            Preferred: FileEdition.From("服", catalog[1]));
        Check(preview.Archive(catalog)?.Text("path") == "b/Twin.zip" &&
            (preview with { Scope = FileActionScope.Missing }).Archive(catalog) == null &&
            (preview with { Name = "昼" }).Archive(catalog) == null &&
            (preview with { Preferred = null }).Archive(catalog) == null,
            "プレビューから一致する保存済みの書庫だけを開く");
        var jump = new FilePanelTarget("1", "Twin.zip 夜", Download: DownloadIdentity.From("1", catalog[1]));
        Check(jump.DownloadRow([catalog[0], catalog[1]])?.Text("stamp") == "s2" &&
            jump.DownloadRow([catalog[0]]) == null && jump.DownloadRow([catalog[1], catalog[1]]) == null &&
            (jump with { Id = "2" }).DownloadRow([catalog[1]]) == null,
            "履歴に対応する配布 ID と版が一意のときだけ表示");
        foreach (var invalid in new JsonElement[][] {
            [day], [night, night], [night, JsonElement.Parse("""{"file":"Twin.zip","variation":"昼","path":"LOCAL/Test"}""")],
            [night, JsonElement.Parse("""{"file":"TWIN.ZIP","variation":"昼","path":"other/Test"}""")],
            [night, JsonElement.Parse("""{"file":"Twin.zip","variation":"","localOnly":true}""")] })
        {
            bool rejected = false;
            try { ExplorerEntry.ResolveEdition(invalid, chosen); } catch (InvalidOperationException) { rejected = true; }
            Check(rejected, "版の消失・重複や追加された手元ファイルへの置き換えを拒否");
        }
        twins.SharedEditions[0].Variation = "夜";
        Check(SelectedFile.From(product, null).Single(row => row.Name == twins.Name).Shared,
            "識別できない版は版確認を維持");
        Console.WriteLine("File action filter OK");
    }
}
