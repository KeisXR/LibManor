using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;

namespace LibManor;

internal static class ProjectTests
{
    private static void VisualHistory()
    {
        var trial = Directory.CreateTempSubdirectory("LibManor-Visual-Test-");
        try
        {
            var directory = trial.CreateSubdirectory(Path.Combine("uno-live", "local_history_visual_cache", "store_1"));
            string name = new string('a', 64);
            string path = Path.Combine(directory.FullName, name + ".webp");
            File.WriteAllBytes(path, [1]);
            Uri? Cache(string? input) => HistoryVisualDisplay.CacheImage(input, trial.FullName);
            if (Cache(path) == null || Cache(null) != null || Cache(@"\\server\share\file.webp") != null ||
                Cache("https://example.invalid/file.webp") != null || Cache(Path.Combine("..", path.Substring(3))) != null ||
                Cache(Path.Combine(directory.FullName, name + ".png")) != null)
                throw new Exception("History cache URL");
            foreach (var invalid in new[] { name + ".jpg", "photo.png", name.ToUpperInvariant() + ".webp" })
            {
                string file = Path.Combine(directory.FullName, invalid);
                File.WriteAllBytes(file, [1]);
                if (Cache(file) != null) throw new Exception("Unexpected history cache filename");
            }
            if (HistoryVisualDisplay.CacheImage(path, directory.FullName) != null)
                throw new Exception("Unexpected trial root");
        }
        finally { trial.Delete(true); }

        using var data = JsonDocument.Parse("""
            {"left":{"fullBodyPath":"body","faceCloseupPath":"face"},"right":{"uncapturedPoint":true},
             "leftFullBodyPath":"original","rightFullBodyPath":"obsolete",
             "floatChanges":[{"property":"_Scale","before":0,"after":1}],
             "textureChanges":[{"label":"布","beforeOffset":[0,0],"afterOffset":[0,1]}]}
            """);
        if (HistoryVisualDisplay.Images(data.RootElement, false) != ("original","") ||
            HistoryVisualDisplay.Images(data.RootElement, true) != ("face","") ||
            !HistoryVisualDisplay.Changes(data.RootElement).SequenceEqual(["_Scale　0 → 1","布・位置　[0,0] → [0,1]"]))
            throw new Exception("Visual comparison");
        Console.WriteLine("History visual comparison OK");
        TimelineGroups();
        RestorePhotos();
    }

    private static void RestorePhotos()
    {
        using var album = JsonDocument.Parse("""
          [
            {"avatarId":"a","pointId":"one","visualId":"placeholder","kind":"auto_capture","uncapturedPoint":true,"fullBodyPath":"stale"},
            {"avatarId":"a","pointId":"one","visualId":"old","kind":"manual_photo","capturedAt":"2026-12-01T00:00:00Z","fullBodyThumbPath":"blue"},
            {"avatarId":"a","pointId":"two","visualId":"new","kind":"manual_photo","capturedAt":"2026-12-10T00:00:00Z","fullBodyPath":"coral"},
            {"avatarId":"b","pointId":"one","visualId":"foreign","kind":"auto_capture","capturedAt":"2026-12-23T00:00:00Z"},
            {"avatarId":"a","pointId":"one","visualId":"first","kind":"auto_capture","capturedAt":"2026-12-02T00:00:00Z","framingRevision":2,"evalMode":"saved_assets"},
            {"avatarId":"a","pointId":"two","visualId":"second","kind":"auto_capture","capturedAt":"2026-12-03T00:00:00Z","framingRevision":3,"evalMode":"post_build","faceCloseupThumbPath":"face"},
            {"avatarId":"a","pointId":"three","visualId":"third","kind":"auto_capture","capturedAt":"2026-12-04T00:00:00Z","framingRevision":2,"evalMode":"post_build"},
            {"avatarId":"a","pointId":"other","visualId":"deleted","pointStatus":"missing","kind":"manual_photo"}
          ]
          """);
        var rows = album.RootElement.EnumerateArray().ToArray();
        var pair = HistoryVisualDisplay.RestorePhotos(rows[..4], "one", "a", null)!;
        if (pair.Target.Text("visualId") != "old" || pair.Latest.Text("visualId") != "new" ||
            HistoryVisualDisplay.RestoreImage(pair.Target, false) != "blue" ||
            HistoryVisualDisplay.RestoreImage(pair.Latest, false) != "coral" ||
            HistoryVisualDisplay.RestoreImage(rows[0], false) != "")
            throw new Exception("Manual photos with an uncaptured placeholder");
        pair = HistoryVisualDisplay.RestorePhotos(rows[..6], "one", "a", null)!;
        if (pair.Target.Text("visualId") != "first" || pair.Latest.Text("visualId") != "second" ||
            HistoryVisualDisplay.RestoreImage(pair.Latest, true) != "face" ||
            !HistoryVisualDisplay.RestoreNote(pair).Contains("基準構図"))
            throw new Exception("Prefer captured images and warn for changed framing");
        pair = HistoryVisualDisplay.RestorePhotos(rows, "one", "a", rows[4])!;
        if (pair.Latest.Text("visualId") != "third" || !HistoryVisualDisplay.RestoreNote(pair).Contains("NDMF") ||
            HistoryVisualDisplay.RestorePhotos(rows, "one", "a", rows[1])!.Target.Text("visualId") != "old" ||
            HistoryVisualDisplay.RestorePhotos(rows, "one", "a", rows[2]) != null ||
            HistoryVisualDisplay.RestorePhotos(rows, "one", "a", rows[3]) != null ||
            HistoryVisualDisplay.RestorePhotos(rows, "other", "a", null) != null ||
            HistoryVisualDisplay.RestorePhotos([rows[1], rows[1]], "one", "a", rows[1]) != null)
            throw new Exception("Restore image selection and avatar/point isolation");
        Console.WriteLine("Restore image selection, framing and evaluation warnings OK");
    }

    private static void TimelineGroups()
    {
        static JsonElement Capture(string group = "", string blob = "", string full = "", string face = "",
            string avatar = "a", string mode = "saved_assets", bool manual = false, bool missing = false,
            bool starred = false, bool protect = false, int day = 1)
        {
            var capture = new JsonObject
            {
                ["kind"] = manual ? "manual_photo" : "auto_capture", ["avatarId"] = avatar, ["evalMode"] = mode,
                ["sameLookGroupId"] = group, ["visualBlobSha256"] = blob,
                ["fullBodySha256"] = full, ["faceCloseupSha256"] = face, ["uncapturedPoint"] = missing,
                ["starred"] = starred, ["protected"] = protect, ["capturedAt"] = $"2026-11-{day:00}T10:00:00Z"
            };
            using var document = JsonDocument.Parse(capture.ToJsonString());
            return document.RootElement.Clone();
        }

        var rows = new[]
        {
            Capture(" x ", "1"), Capture("x", "2", starred:true), Capture("x", "3"),
            Capture("x", manual:true), Capture("x"), Capture("x", missing:true),
            Capture("x"), Capture("x", avatar:"b"), Capture("x", mode:"scene"),
            Capture(), Capture(), Capture(" ", "b"), Capture(blob:"b", protect:true),
            Capture(full:"body",face:"a"), Capture(full:"body", face:"b"), Capture(full:"body", face:"b"),
            Capture(face:"body"), Capture(full:"body")
        };
        var groups = HistoryVisualDisplay.GroupLooks(rows);
        if (!groups.Select(g => g.Count).SequenceEqual([3,1,1,1,1,1,1,1,1,2,1,2,1,1]) ||
            !groups.Where(g => g.HiddenFavorite).Select(g => g.Start).SequenceEqual([0,11]) ||
            !groups.SelectMany(g => Enumerable.Range(g.Start, g.Count)).SequenceEqual(Enumerable.Range(0, rows.Length)))
            throw new Exception("Consecutive auto captures, missing images, mode, avatar and favorites");
        var longGroup = HistoryVisualDisplay.GroupLooks(Enumerable.Repeat(Capture("a"), 26).ToArray());
        if (longGroup.Length != 1 || longGroup[0].Count != 26 || HistoryVisualDisplay.GroupLooks([]).Length != 0)
            throw new Exception("Do not split a look across pages");

        var order = HistoryVisualDisplay.ComparisonOrder([Capture(day:3), Capture(day:1), Capture(manual:true), Capture(day:2)]);
        if (!order.SequenceEqual([1,3,0]) ||
            HistoryVisualDisplay.ComparisonPair(order, 0, 0, 3) != (1,3) ||
            HistoryVisualDisplay.ComparisonPair(order, 0, 0, 2) != (3,0) ||
            HistoryVisualDisplay.ComparisonPair(order, 1, 3, 1) != (1,0) ||
            HistoryVisualDisplay.ComparisonPair(order, 1, 3, 2) != (1,2) ||
            HistoryVisualDisplay.ComparisonPair(order, 2, 0, 1) != (3,0) ||
            HistoryVisualDisplay.ComparisonPair(order, 2, 2, 1) != (2,0) ||
            HistoryVisualDisplay.ComparisonPair([0], 2, 0, 1) != (0,1))
            throw new Exception("Previous, initial and latest photo comparison");
        using var neighbors = JsonDocument.Parse("""
            [{"pointId":"a","status":"unverified","available":false},
             {"pointId":"b","status":"verified","available":true},
             {"pointId":"c","status":"missing","available":false},
             {"pointId":"d","status":"verified","available":true},
             {"pointId":"","status":"verified","available":true}]
            """);
        var ids = neighbors.RootElement.EnumerateArray().Where(p => HistoryVisualDisplay.CanOfferNeighbor(p, "d"))
            .Select(p => p.Text("pointId"));
        if (!ids.SequenceEqual(["a", "b"])) throw new Exception("Unverified neighbors should remain selectable");
        Console.WriteLine("Timeline groups, comparison presets and unverified neighbors OK");
    }

    private static void DirectHandoff()
    {
        var response = JsonNode.Parse("""
          {"operationId":"token","destinationLabel":"Example","directHandoff":true,"skipReview":false,
           "dependencies":{"checked":true,"installed":false,"missing":[],"bundled":[]},
           "packages":[{"name":"Hat","size":2,"action":"proceed","level":"info","coverage":"complete",
             "avScan":"noTargets","reason":"","findings":[]}]}
          """)!.AsObject();
        response["expiresAtMs"] = DateTimeOffset.UtcNow.AddMinutes(5).ToUnixTimeMilliseconds();
        static bool Direct(JsonObject data, int count = 1, bool librarySource = false)
        {
            using var doc = JsonDocument.Parse(data.ToJsonString());
            return ProjectTransfer.CanDeliverDirectly(doc.RootElement, count, librarySource);
        }
        static void Assert(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }
        Assert(Direct(response) && !Direct(response, 2), "件数の一致した通常の検査だけを渡す");
        foreach (string key in new[] { "operationId", "destinationLabel", "directHandoff", "skipReview", "expiresAtMs", "dependencies" })
        {
            var copy = response.DeepClone().AsObject();
            copy.Remove(key);
            Assert(!Direct(copy), key + " を返さないホストでは確認する");
        }
        foreach (string key in new[] { "installed", "incomplete", "missing", "bundled" })
        {
            var copy = response.DeepClone().AsObject();
            copy["dependencies"]![key] = key is "installed" or "incomplete" ? JsonValue.Create(true) : new JsonArray(new JsonObject());
            Assert(!Direct(copy), "導入先の注意を見落とさない " + key);
        }
        response["dependencies"] = JsonNode.Parse("""{"checked":false,"uncheckedReason":"destination"}""");
        Assert(Direct(response), "未登録の窓へも選択した通常の素材を渡せる");
        response["destinationProjectId"] = "registered";
        Assert(!Direct(response), "登録先と照合できない応答を拒否");
        var local = response.DeepClone().AsObject();
        local["dependencies"] = JsonNode.Parse("""
            {"checked":false,"uncheckedReason":"package","librarySource":true,"installed":false,"bundled":[],"missing":[]}
            """);
        Assert(Direct(local, librarySource: true) && !Direct(local), "未索引を許すのは手元の未関連ファイルだけ");
        foreach (string key in new[] { "checked", "uncheckedReason", "librarySource", "installed", "bundled", "missing" })
        {
            var copy = local.DeepClone().AsObject();
            copy["dependencies"]!.AsObject().Remove(key);
            Assert(!Direct(copy, librarySource: true), "未索引の照合に必要な情報がない " + key);
        }
        foreach (string key in new[] { "installed", "incomplete", "missing", "bundled" })
        {
            var copy = local.DeepClone().AsObject();
            copy["dependencies"]![key] = key is "installed" or "incomplete" ? JsonValue.Create(true) : new JsonArray(new JsonObject());
            Assert(!Direct(copy, librarySource: true), "商品未関連でも導入先の注意を見落とさない " + key);
        }
        foreach (string reason in new[] { "project", "unavailable", "destination" })
        {
            local["dependencies"]!["uncheckedReason"] = reason;
            Assert(!Direct(local, librarySource: true), "プロジェクトの照合不備は省略しない " + reason);
        }
        response.Remove("destinationProjectId");
        var packages = response["packages"]!.AsArray();
        var second = packages[0]!.DeepClone().AsObject();
        packages.Add(second);
        second["action"] = "review";
        second["level"] = "notice";
        second["findings"] = JsonNode.Parse("""[{"kind":"editor_script","label":"Editor","count":1,"paths":[],"review":true}]""");
        Assert(!Direct(response, 2), "要確認は後続でも止める");
        response["skipReview"] = true;
        Assert(Direct(response, 2), "Rust が許可した全件だけを渡す");
        foreach (var (key,value) in new[] { ("action","stop"), ("action","proceed"), ("level","high"),
            ("coverage","partial"), ("avScan","blocked"), ("avScan","review"), ("avScan","unavailable"),
            ("avScan","partial"), ("avScan","unknown"), ("size","bad"), ("findings","unknown") })
        {
            var copy = response.DeepClone().AsObject();
            copy["packages"]![1]![key] = value;
            Assert(!Direct(copy, 2), key + " " + value);
        }
        second["findings"]![0]!["review"] = false;
        Assert(!Direct(response, 2), "要確認の根拠なしに省略しない");
        second["findings"]![0]!["review"] = true;
        response["expiresAtMs"] = 1;
        Assert(!Direct(response, 2), "期限切れでは進めない");
    }

    private static void ProjectFileSearch()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        using var data = JsonDocument.Parse("""
            {"scannedAt":123,"stale":false,"complete":true,"suggestedIds":["52"],"products":[
              {"boothId":"51","title":"星のドレス","verdict":"installed","packages":[
                {"name":"Shared.unitypackage","sourcePath":"D:\\private\\Summer.zip"},
                {"name":"Shared.unitypackage","sourcePath":"/private/Spring.zip"},
                {"name":"Cloud_Main.unitypackage","sourcePath":"D:\\private\\Spring.zip"},
                {"name":"Cloud_Plus.unitypackage","sourcePath":"D:\\private\\Spring.zip"},
                {"name":"Cloud_Main.unitypackage","sourcePath":"D:\\private\\Spring.zip"},
                {"name":"共通版_雨音_夏.unitypackage","sourcePath":"/private/Summer.zip"},
                {"name":"雨音_予備.unitypackage","sourcePath":"/private/Summer.zip"},
                {"name":"共通版_装飾.unitypackage","sourcePath":"/private/Spring.zip"},
                {"name":"雨音_春.unitypackage","sourcePath":"/private/Spring.zip"},
                {"name":"NoSource.unitypackage"},
                {"name":"Moved.unitypackage","sourcePath":"D:\\private\\spring.zip"}]},
              {"boothId":"52","title":"長靴","verdict":"missing","packages":[]},
              {"boothId":"53","title":"月の服","verdict":"installed","packages":[
                {"name":"銀色.unitypackage","sourcePath":"/private/Twin.zip","verdict":"installed"},
                {"name":"Ribbon.unitypackage","sourcePath":"/private/Twin.zip","verdict":"partial"}]}]}
            """);
        var assets = new Dictionary<string, Asset>
        {
            ["51"] = new()
            {
                Id = "51", Files = ["Spring.zip", "Summer.zip", "星.zip", "Guide.txt"],
                FileDetails = [
                    new() { Name = "Spring.zip", Variation = "春仕様 共通版" },
                    new() { Name = "Summer.zip", Variation = "夏仕様 共通版" },
                    new() { Name = "Summer.zip", Variation = "限定仕様" }
                ]
            },
            ["52"] = new()
            {
                Id = "52", Files = ["Other.zip"],
                FileDetails = [new() { Name = "Rain.zip", Variation = "ライム版", Status = "未取得" }]
            },
            ["53"] = new()
            {
                Id = "53", Files = ["Twin.zip", "Readme.txt"],
                FileDetails = [new()
                {
                    Name = "Twin.zip", Status = "一部あり",
                    SharedVariations = ["共通 昼版", "共通 夜版 Twin 月 銀色 衣装"],
                    SharedEditions = [
                        new() { Variation = "共通 昼版", Status = "未取得" },
                        new() { Variation = "共通 夜版 Twin 月 銀色 衣装", Status = "保存済み" }
                    ]
                }]
            }
        };
        var rows = ProjectMatch.Read(data.RootElement, new Dictionary<string, string> { ["51"] = "こよみ商店" }, assets);
        ProjectMatch Find(string query) => ProjectMatch.Filter(rows, query, "すべて").Single();
        var dress = Find("星 ドレス ｺﾖﾐ ＳＨＡＲＥＤ");
        Check(dress.MatchFiles("") == null && dress.MatchFiles("星　ドレス ５１ ｺﾖﾐ") == null,
            "商品名・ID・ショップだけで説明できる語は同名のファイルに絞らない");
        Check(dress.MatchFiles("星 ｓｈａｒｅｄ") is
            { Names: ["Spring.zip", "Summer.zip"], Packages: ["Shared.unitypackage"] },
            "同じ内部名を含む両方の書庫を配布順に返す");
        Check(Find("夏仕様　Shared").MatchFiles("夏仕様　Shared") is
            { Names: ["Summer.zip"], Packages: ["Shared.unitypackage"] },
            "版名と内部名が両方一致する配布に限定する");
        Check(Find("限定仕様").MatchFiles("限定仕様") is { Names: ["Summer.zip"], Packages: [], MatchedEdition: null },
            "同名の複数版は配布名を重複させず、どの版かを決めない");
        Check(dress.MatchFiles("Ｃｌｏｕｄ main") is { Names: ["Spring.zip"], Packages: ["Cloud_Main.unitypackage"] },
            "双方の語に一致する内部名だけを残し、同名を重複させない");
        Check(dress.MatchFiles("Guide 夏仕様") is { Names: ["Summer.zip", "Guide.txt"], Packages: [] },
            "検索語が複数の配布に分かれていれば関係する名前をすべて返す");
        var project = new UnityProject { Id = "studio" };
        var shared = new ProjectImport(project, dress.MatchFiles("Shared"));
        Check(shared.Narrow("Spring.zip").Hit is { Names: ["Spring.zip"], Packages: ["Shared.unitypackage"] } &&
            shared.Narrow("Summer.zip").Hit is { Names: ["Summer.zip"], Packages: ["Shared.unitypackage"] },
            "同じ内部名が両方の配布にある場合は選んだ配布の一致だけを残す");
        var rain = new ProjectImport(project, Find("共通版 雨音").MatchFiles("共通版 雨音"));
        var spring = rain.Narrow("Spring.zip");
        var summer = rain.Narrow("Summer.zip");
        Check(spring.Hit is { Names: ["Spring.zip"], Packages: ["雨音_春.unitypackage"] } &&
            summer.Hit is { Names: ["Summer.zip"], Packages: ["共通版_雨音_夏.unitypackage"] },
            "版名だけに部分一致した内部名や別の書庫の完全一致を混ぜず、書庫ごとに内部名を絞る");
        var packages = dress.Product.Rows("packages");
        Check(spring.Packages(packages).Single().Text("name") == "雨音_春.unitypackage" &&
            summer.Packages(packages).Single().Text("name") == "共通版_雨音_夏.unitypackage",
            "選んだ書庫にほかの版と同名のパッケージが増えても選択を広げない");
        var mixed = new ProjectImport(project, dress.MatchFiles("Guide Shared"));
        Check(mixed.Narrow("Guide.txt").Hit is { Names: ["Guide.txt"], Packages: [] } &&
            mixed.Narrow("Summer.zip").Hit is { Names: ["Summer.zip"], Packages: ["Shared.unitypackage"] },
            "配布名だけが一致した候補は別の配布の内部名を引き継がない");
        Check(!dress.Search.Contains("private") && !dress.Search.Contains("D:", StringComparison.OrdinalIgnoreCase) &&
            dress.MatchFiles("NoSource") is { Names: [], Packages: ["NoSource.unitypackage"] } &&
            dress.MatchFiles("Moved") is { Names: [], Packages: ["Moved.unitypackage"] },
            "未登録・不明な配布は実パスや似た名前で補完しない");
        Check(ProjectMatch.Filter(rows, "雲 外れ", "すべて").Length == 0 &&
            ProjectMatch.Filter(rows, "Spring ライム版", "すべて").Length == 0, "別商品の語で AND 条件を補わない");
        var missing = ProjectMatch.Filter(rows, "長靴　ﾗｲﾑ版 Rain", "未導入の対応アセット").Single();
        var suggestion = missing with { Search = missing.Search + " " + Workspace.Fold("衣装 ライムに対応") };
        Check(suggestion.MatchFiles("衣装 ライム") == null &&
            suggestion.MatchFiles("長靴　衣装 対応 Rain") is { Names: ["Rain.zip"], Packages: [] } &&
            missing.MatchFiles("ﾗｲﾑ版") is { Names: ["Rain.zip"], Packages: [] },
            "推薦理由とジャンルは商品情報として扱い、未取得の版も検索できる");

        var twin = Find("月　夜版 ＲＩＢＢＯＮ");
        var night = twin.MatchFiles("月　夜版 ＲＩＢＢＯＮ");
        Check(night is { Names: ["Twin.zip"], MatchedEdition: { IsEdition: true, Name: "Twin.zip",
                Variation: "共通 夜版 Twin 月 銀色 衣装", Status: "保存済み" }, Packages: ["Ribbon.unitypackage"] } &&
            night.PackagesFor("Twin.zip") is ["Ribbon.unitypackage"],
            "版名が一意なら同名の配布ファイルでも内部名の指定を保持する");
        Check(twin.MatchFiles("昼版") is { MatchedEdition: { Variation: "共通 昼版", Status: "未取得" } } &&
            !twin.VisiblePackages(night).Any() && !twin.VisiblePackages(twin.MatchFiles("昼版")).Any() &&
            twin.VisiblePackages(twin.MatchFiles("Twin")).Count() == 2,
            "未取得の版も選べるが、同名の配布に対する導入判定を個々の版に流用しない");
        foreach (var query in new[] { "月 Twin", "銀色", "共通", "昼版 夜版", "夜版 Readme" })
            Check(twin.MatchFiles(query) is { MatchedEdition: null },
                $"商品名・配布名・内部名で説明できる語や複数の版・配布にまたがる語では版を限定しない（{query}）");
        var genre = twin with { Search = twin.Search + " " + Workspace.Fold("衣装") };
        Check(genre.MatchFiles("衣装 Twin") is { MatchedEdition: null },
            "候補で追加したジャンルの一致を版名とは扱わない");
    }

    private static void ProjectEditionPackages()
    {
        using var data = JsonDocument.Parse("""
            {"scannedAt":123,"stale":false,"complete":true,"products":[
              {"boothId":"54","title":"星空","verdict":"installed","packages":[
                {"name":"Sun.unitypackage","file":"Twin.zip","variation":"昼版","sourcePath":"/private/a.zip","verdict":"installed"},
                {"name":"Moon.unitypackage","file":"Twin.zip","variation":"夜版","sourcePath":"/private/b.zip","verdict":"missing"},
                {"name":"Star_A.unitypackage","file":"Twin.zip","variation":"昼版","verdict":"partial"},
                {"name":"Star_B.unitypackage","file":"Twin.zip","variation":"夜版","verdict":"installed"},
                {"name":"Common.unitypackage","file":"Twin.zip","variation":"昼版","verdict":"installed"},
                {"name":"Common.unitypackage","file":"Twin.zip","variation":"夜版","verdict":"missing"},
                {"name":"Legacy.unitypackage","variation":"夜版","sourcePath":"/private/Twin.zip"},
                {"name":"Unmarked.unitypackage","file":"Twin.zip","sourcePath":"/夜版/Twin.zip"},
                {"name":"Removed.unitypackage","file":"Twin.zip","variation":"旧版"},
                {"name":"Elsewhere.unitypackage","file":"Other.zip","variation":"夜版","sourcePath":"/private/Twin.zip"}]}]}
            """);
        var assets = new Dictionary<string, Asset>
        {
            ["54"] = new()
            {
                Id = "54", Files = ["Twin.zip", "Other.zip"],
                FileDetails = [new()
                {
                    Name = "Twin.zip", Status = "保存済み", SharedVariations = ["昼版", "夜版"],
                    SharedEditions = [
                        new() { Variation = "昼版", Status = "保存済み" },
                        new() { Variation = "夜版", Status = "保存済み" }
                    ]
                }]
            }
        };
        var row = ProjectMatch.Read(data.RootElement, new Dictionary<string, string>(), assets).Single();
        var moon = row.MatchFiles("星空　ＭＯＯＮ");
        if (moon is not { Names: ["Twin.zip"], MatchedEdition.Variation: "夜版", Packages: ["Moon.unitypackage"] } ||
            row.VisiblePackages(moon).Single().Text("verdict") != "missing" ||
            row.Search.Contains("private") || row.Search.Contains("b.zip"))
            throw new InvalidOperationException("登録名と版に結び付いた内部名だけで検索し、実パスの名前や親フォルダは使わない");
        if (!row.VisiblePackages(row.MatchFiles("夜版")).Select(p => p.Text("name")).SequenceEqual(
            ["Moon.unitypackage", "Star_B.unitypackage", "Common.unitypackage"]))
            throw new InvalidOperationException("同名の別版・別ファイル・版が不明な照合結果は混ぜない");
        if (row.MatchFiles("昼版 Star") is not { MatchedEdition.Variation: "昼版", Packages: ["Star_A.unitypackage"] } ||
            row.MatchFiles("Star Moon") is not { MatchedEdition.Variation: "夜版", Packages: ["Moon.unitypackage", "Star_B.unitypackage"] } ||
            row.VisiblePackages(row.MatchFiles("夜版 Common")).Single().Text("verdict") != "missing")
            throw new InvalidOperationException("同じ版の内部名だけを残し、共通の内部名でも版ごとの判定を維持する");
        foreach (var query in new[] { "Common", "Star", "Legacy", "Unmarked" })
            if (row.MatchFiles(query) is not { Names: ["Twin.zip"], MatchedEdition: null })
                throw new InvalidOperationException($"複数の版にある内部名や旧形式の記録から版を特定しない（{query}）");
        foreach (var query in new[] { "昼版 Moon", "Sun 夜版", "Moon Sun", "昼版 夜版", "Removed" })
            if (row.MatchFiles(query) is not { Names.Length: 0, MatchedEdition: null, EditionConflict: true })
                throw new InvalidOperationException($"同時に一致する版がなければ別の配布ファイルを開かない（{query}）");
    }

    private static void PrecheckSelection()
    {
        static JsonObject Object(string text) => JsonNode.Parse(text)!.AsObject();
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }
        static void Reject(Action act)
        {
            try { act(); }
            catch (InvalidOperationException e) when (e.Message.Contains("選び直して")) { return; }
            throw new InvalidOperationException("不一致や不正な順番の事前選択を受け付けました。");
        }

        var single = Object("""{"op":"inspect","id":"1","path":"C:\\Private\\direct.unitypackage","stamp":"s","entries":[""]}""");
        var direct = UnityPrecheck.Create(single, null, new(false, true, null), 1).Keep([0]);
        Check(direct.Labels is ["direct.unitypackage"] && direct.FileReview is { ArchivePaths: null, HasTargetPicker: true } &&
            JsonNode.DeepEquals(single, direct.Command), "単体の空 entry をそのまま保ち、ファイル名だけを表示する");
        var zip = Object("""
            {"op":"inspect","id":"1","path":"/private/coat.zip","stamp":"s","remoteSource":{"stamp":"remote"},
             "entries":["A/Twin.unitypackage","B/Twin.unitypackage","Other.unitypackage"]}
            """);
        var review = new UnityFileReview(true, true, ["A/Twin.unitypackage", "B/Twin.unitypackage", "Other.unitypackage"])
            { Distribution = "冬版" };
        var original = zip.DeepClone();
        var all = UnityPrecheck.Create(zip, null, review, 3);
        var kept = all.Keep([1, 2]);
        int[] sparse = [2, 5, 9];
        var entries = review.ArchivePaths!;
        var retained = kept.FileReview!.ArchivePaths!;
        var returned = UnityPrecheck.RestoreArchiveChoices(sparse, entries, retained);
        Check(returned is [5, 9] && sparse is [2, 5, 9] &&
            UnityPrecheck.RestoreArchiveChoices(returned, retained,
                kept.Keep([1]).FileReview!.ArchivePaths!) is [9],
            "検査からファイル選択に戻るときは同名ファイルを区別し、当初の一覧位置でチェックを復元する");
        var archive = Enumerable.Range(0, 10).Select(i => $"Extra{i}.unitypackage").ToArray();
        for (int i = 0; i < sparse.Length; i++) archive[sparse[i]] = entries[i];
        var picker = new UnityArchiveSelection(archive.Select(path => (Path.GetFileName(path), path)), returned, "Twin");
        Check(picker.Chosen() is [5, 9] && !picker.IsSelected(2) && picker.HiddenCount == 1,
            "検索で見えない選択を保持し、事前確認で外したパッケージを選択し直さない");
        picker.ShowSelected(true);
        Check(picker.Visible is [5, 9], "選択中のみの表示で事前確認後の対象を確認できる");
        Check(UnityPrecheck.RestoreArchiveChoices([1, 6], ["A/P.unitypackage", "a/P.unitypackage"],
            ["a/P.unitypackage"]) is [6], "書庫内パスの大文字小文字を区別する");
        Reject(() => UnityPrecheck.RestoreArchiveChoices(sparse, entries, []));
        Reject(() => UnityPrecheck.RestoreArchiveChoices(sparse, entries, ["Twin.unitypackage"]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices(sparse, entries, [entries[1], entries[0]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices(sparse, entries, [entries[0], entries[0]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([1, 2], [entries[0], entries[0]], [entries[0]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([2, 5], entries, [entries[1]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([2, 2, 9], entries, [entries[0]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([5, 2, 9], entries, [entries[1]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([-1, 2, 9], entries, [entries[1]]));
        Reject(() => UnityPrecheck.RestoreArchiveChoices([0], [""], [""]));
        Check(kept.Labels.Length == 2 && kept.Labels[0].Contains("coat.zip") &&
            kept.Labels[0].Contains("B/Twin.unitypackage") && !kept.Labels[0].Contains("private") &&
            kept.FileReview is { ArchivePaths: ["B/Twin.unitypackage", "Other.unitypackage"], OfferFileShortcut: true,
                Distribution: "冬版" } && JsonNode.DeepEquals(kept.Command, Object("""
            {"op":"inspect","id":"1","path":"/private/coat.zip","stamp":"s","remoteSource":{"stamp":"remote"},
             "entries":["B/Twin.unitypackage","Other.unitypackage"]}
            """)), "同名の ZIP 内パッケージを元の位置で選び、配布版とリモート識別情報を残す");
        kept.Command["remoteSource"]!["stamp"] = "changed";
        Check(JsonNode.DeepEquals(zip, original) && JsonNode.DeepEquals(all.Command, original) &&
            review.ArchivePaths is { Length: 3 } && all.Keep([0]).Labels[0].Contains("A/Twin.unitypackage"),
            "選び直しの元データを変更しない");
        foreach (var invalid in new int[][] { [], [-1], [3], [1, 0], [1, 1], [0, 3] })
            Reject(() => all.Keep(invalid));
        Reject(() => UnityPrecheck.Create(zip, null, null, 2));
        Reject(() => UnityPrecheck.Create(zip, null, null, 4));
        Reject(() => UnityPrecheck.Create(zip, null, review with { ArchivePaths = ["Other.unitypackage"] }, 3));
        Reject(() => UnityPrecheck.Create(zip, null, review with
            { ArchivePaths = ["B/Twin.unitypackage", "A/Twin.unitypackage", "Other.unitypackage"] }, 3));

        var set = Object("""
            {"op":"inspectSet","setId":"s","files":[
                {"boothId":"1","path":"/private/a.zip","entries":["Twin.unitypackage","Keep.unitypackage"],"extra":"a"},
                {"boothId":"2","path":"/private/remove.unitypackage","entries":[""]},
                {"boothId":"3","path":"/private/b.zip","entries":["Twin.unitypackage"],"extra":"b"}]}
            """);
        UnitySelection.Package[] packages = [
            new("1", "衣装", "a", "/private/a.zip", "a.zip", "Twin.unitypackage", true),
            new("1", "衣装", "a", "/private/a.zip", "a.zip", "Keep.unitypackage", true),
            new("2", "髪", "r", "/private/remove.unitypackage", "remove.unitypackage", "", true),
            new("3", "靴", "b", "/private/b.zip", "b.zip", "Twin.unitypackage", true)
        ];
        var plan = UnityPrecheck.Create(set, packages, null, 4);
        var pair = plan.Keep([1, 3]);
        Check(pair.Packages is [{ Product: "1", Entry: "Keep.unitypackage" }, { Product: "3", Entry: "Twin.unitypackage" }] &&
            pair.Labels[1].Contains("靴") && pair.Labels[1].Contains("b.zip") && pair.Labels[1].Contains("Twin.unitypackage") &&
            !plan.Labels.Any(s => s.Contains("private")) && plan.Labels[2].Contains("remove.unitypackage") &&
            JsonNode.DeepEquals(pair.Command, Object("""
            {"op":"inspectSet","setId":"s","files":[
                {"boothId":"1","path":"/private/a.zip","entries":["Keep.unitypackage"],"extra":"a"},
                {"boothId":"3","path":"/private/b.zip","entries":["Twin.unitypackage"],"extra":"b"}]}
            """)), "空になった配布を外し、別の ZIP の同名パッケージと商品名・送信順を一致させる");
        pair.Packages![0].Selected = false;
        Check(packages[1].Selected && plan.Packages![1].Selected && JsonNode.DeepEquals(plan.Command, set) &&
            pair.Keep([1]).Packages is [{ Product: "3" }], "絞り込みの前後で候補や選択状態を共有しない");
        Reject(() => UnityPrecheck.Create(set, null, null, 4));
        Reject(() => UnityPrecheck.Create(set, packages[..3], null, 4));
        foreach (var changed in new[] { packages[0] with { Product = "3" }, packages[0] with { Path = "/private/b.zip" },
                     packages[0] with { Entry = "Keep.unitypackage" } })
            Reject(() => UnityPrecheck.Create(set, [changed, .. packages[1..]], null, 4));
        Reject(() => UnityPrecheck.Create(Object("""{"op":"inspect","path":"a","entries":[null]}"""), null, null, 1));
    }

    internal static async Task Run()
    {
        PrecheckSelection();
        var storeListing = Read("""
            {"projects":[{"storePath":"D:/Trial/A/"}],"stores":[
              {"displayName":"同名","storeId":"a","projectId":"p","storePath":"\\\\?\\D:\\Trial\\a"},
              {"displayName":"同名","storeId":"b","projectId":"q","storePath":"D:/Trial/B"},
              {"displayName":"同名","storeId":"c","storePath":"D:/Trial/C"}]}
            """);
        var savedOptions = storeListing.Rows("stores");
        var outside = HistoryStoreTarget.Outside(storeListing.Rows("projects"), savedOptions).Single();
        Check(outside.Target.StoreId == "b" && outside.Target.Resolve(savedOptions).Text("projectId") == "q",
            "登録済み保存先と識別情報が欠けた履歴を除き、同名の履歴を区別する");
        Check(outside.Target.Resolve([savedOptions[0]]).ValueKind == JsonValueKind.Undefined &&
            outside.Target.Resolve([..savedOptions, outside.Store]).ValueKind == JsonValueKind.Undefined &&
            (outside.Target with { ProjectId = "p" }).Resolve(savedOptions).ValueKind == JsonValueKind.Undefined &&
            (outside.Target with { StorePath = "D:/Trial/A" }).Resolve(savedOptions).ValueKind == JsonValueKind.Undefined,
            "再取得時に保存先の消失・重複・入れ替えがあれば先頭の履歴に切り替えない");
        UnityDestinationTests.Run();
        await UnitySetSessionTests.Run();
        await UnityFileDestinationTests.Run();
        ProjectFileSearch();
        ProjectEditionPackages();
        DirectHandoff();
        VisualHistory();
        const string tracked = """
            {"supported":true,"enabled":true,"projects":[
                {"id":"a","state":"active"},{"id":"b","state":"paused"},
                {"id":"c","state":"initializing"},{"id":"d","state":"needs_relink"},
                {"id":"e","state":"unknown"},{"name":"a","state":"active"},
                {"id":"dup","state":"active"},{"id":"dup","state":"paused"}]}
            """;
        var trackedLabels = ProjectBrowseModel.HistoryLabels(Read(tracked));
        var inventory = new[] { "b", "a", "c", "d", "untouched", "e", "dup", "missing", "second", "second" }
            .Select(key => new UnityProject { Id = key, Name = "衣装部屋", State = key == "missing" ? "missing" : "ok" }).ToArray();
        var historyRows = ProjectBrowseModel.HistoryRows(inventory, Read(tracked));
        var overview = ProjectBrowseModel.HistoryRows(inventory, Read("""
            {"supported":true,"enabled":true,"projects":[
                {"id":"a","state":"active","locationKey":"location","automatic":false,
                 "history":0,"backups":3,"lastReason":"manual","unresolved":1,"captureWarning":true},
                {"id":"b","state":"paused","history":-1,"unresolved":null},
                {"id":"c","state":"initializing","history":9,"automatic":true},
                {"id":"d","state":"needs_relink","history":8}]}
            """));
        var historySummary = overview.Single(r => r.Project.Id == "a").Summary!;
        Check(historySummary is { History: 0, Backups: 3, Unresolved: 1, Reason: "manual", Warning: true } &&
            overview.Single(r => r.Project.Id == "b").Summary is { History: null, Backups: null, Unresolved: null } &&
            overview.Where(r => r.Project.Id is not ("a" or "b")).All(r => r.Summary == null),
            "件数不明と 0 件、作業中バックアップ、未確認の導入を区別し、照合前の件数を表示しない");
        const string active = """{"supported":true,"enabled":true,"locationKey":"location","state":"active","automatic":false}""";
        Check(historySummary.Matches(Read(active), true) && !historySummary.Matches(Read(active), false) &&
            !historySummary.Matches(Read(active.Replace("location\"", "moved\"")), true) &&
            !historySummary.Matches(Read(active.Replace("false", "true")), true) &&
            !historySummary.Matches(Read(active.Replace("automatic", "missing")), true),
            "確認中に保存先・記録状態・自動設定が変わった場合は処理しない");
        var folders = new[] {
            new UnityProject { Id = "1", Name = "同名", State = "ok", ProjectFolder = @"D:\A\同名" },
            new UnityProject { Id = "2", Name = "同名", State = "ok", ProjectFolder = @"D:\B\同名" } };
        Check(ProjectBrowseModel.HistoryFolder(folders, "d:/B/同名/")?.Id == "2" &&
            ProjectBrowseModel.HistoryFolder(folders, @"D:\C\同名") == null, "選択したフォルダから同名の別プロジェクトを開かない");
        bool ambiguous = false;
        try { ProjectBrowseModel.HistoryFolder([folders[0], folders[0]], @"D:\A\同名"); }
        catch (InvalidOperationException) { ambiguous = true; }
        Check(ambiguous, "重複したフォルダは開かない");
        Check(historyRows.Select(r => r.Project.Id).SequenceEqual(["d", "c", "a", "b", "untouched", "e", "dup", "missing"]),
            "同名プロジェクトを ID で区別し、要再紐付け・初回作成・記録・停止・未開始の順に並べる");
        Check(historyRows[4].Status == "未開始" && historyRows[4].CanOpen &&
            historyRows.Skip(5).All(r => !r.CanOpen && r.Store == ""),
            "状態不明、重複した登録、見つからないプロジェクトは未開始と区別し、操作を出さない");
        Check(ProjectBrowseModel.HistoryRows(inventory, Read(tracked.Replace("enabled", "disabled"))).Length == 0 &&
            ProjectBrowseModel.HistoryRows(inventory, Read(tracked.Replace("projects", "other"))).Length == 0,
            "オフと一覧未取得を未開始に変えない");
        Check(trackedLabels.Count == 4 && trackedLabels["a"] == "記録中" &&
            trackedLabels["b"] == "一時停止中" && trackedLabels["c"] == "初回作成中" &&
            trackedLabels["d"] == "再紐付け待ち", "履歴ボタンは状態が分かる一意の記録対象だけに表示する");
        foreach (var unavailable in new[] { tracked.Replace("supported", "other"), tracked.Replace("enabled", "other"),
            tracked.Replace("true", "false"), tracked.Replace("\"projects\"", "\"registryError\":\"error\",\"projects\""),
            tracked.Replace("\"projects\"", "\"locationError\":\"error\",\"projects\""), "{}" })
            Check(ProjectBrowseModel.HistoryLabels(Read(unavailable)).Count == 0, "無効・非対応・照合不能なら履歴リンクを出さない");
        Check(ProjectTransfer.CanOfferAssociation("既定の Unity が設定されていません。") &&
              ProjectTransfer.CanOfferAssociation("設定した Unity が見つかりません。") &&
              !ProjectTransfer.CanOfferAssociation("Unity が起動していません。") &&
              !ProjectTransfer.CanOfferAssociation("検査対象が変更されました。"), "関連付けは既定エディター不明時のみ案内");
        static JsonElement Read(string text) => JsonDocument.Parse(text).RootElement.Clone();
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }

        Check(ProjectTransfer.EditorHint("既定の Unity が設定されていません。設定の「Unity」で選んでください") is { } editorHint &&
            editorHint.Contains("既定の Unity が設定されていません") && editorHint.Contains("Unity を選択"),
            "渡す先が未設定のときはファイルを保持して再試行できる");
        Check(ProjectTransfer.EditorHint("ファイルが変更されました。再度調べてください") == null &&
            ProjectTransfer.EditorHint("Unity パッケージを検査できません") == null, "ファイルの不整合・検査失敗で宛先の再試行を出さない");
        var files = Read("""
            [{"file":"A.zip","path":"one","stamp":"1","variation":"A","downloadId":"11","canUnityOpen":true},
             {"file":"A.zip","path":"two","stamp":"2","variation":"B","downloadId":"22","canUnityOpen":true},
             {"file":"B.zip","path":"three","stamp":"3","canUnityOpen":true},
             {"file":"moved.zip","path":"","stamp":"4","canUnityOpen":true},
             {"file":"stale.zip","path":"changed","canUnityOpen":true},
             {"file":"readme.txt","path":"four","stamp":"5","canUnityOpen":false}]
            """);
        var share = Read("""
            [{"file":"coat.zip","path":"","remotePath":"shared","remoteStamp":"2","canRemoteUnityOpen":true,"remoteState":"remote","downloadId":"512","variation":"青"},
             {"file":"missing.zip","remotePath":"shared","remoteStamp":"","canRemoteUnityOpen":true,"remoteState":"remote"},
             {"file":"local.zip","path":"local","remotePath":"shared","remoteStamp":"2","canRemoteUnityOpen":true,"remoteState":"both"},
             {"file":"bad.zip","remotePath":"shared","remoteStamp":"2","canRemoteUnityOpen":false,"remoteState":"remote"}]
            """);
        var remoteChoice = ProjectTransfer.RemoteSources(share.EnumerateArray()).Single();
        var selectedShare = ProjectTransfer.RemoteSelection(remoteChoice, "share");
        Check(selectedShare["file"]!.GetValue<string>() == "coat.zip" &&
            selectedShare["downloadId"]!.GetValue<string>() == "512" &&
            selectedShare["variation"]!.GetValue<string>() == "青" &&
            ProjectTransfer.Sources(share.EnumerateArray()).Length == 0, "リモートの版を保持し、ローカルの操作とは分ける");
        var editions = ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, "A.zip"));
        Check(editions.Select(f => f.Text("variation")).SequenceEqual(new[] { "A", "B" }), "同名の異なる配布版を選べる");
        Check(ProjectTransfer.MatchingFiles(files, "A.zip", update:("22","B")).Single().Text("variation") == "B" &&
            ProjectTransfer.MatchingFiles(files, "A.zip", update:("33","B")).Length == 0 &&
            ProjectTransfer.MatchingFiles(files, "A.zip", update:("22","A")).Length == 0 &&
            ProjectTransfer.MatchingFiles(files, "B.zip", update:("11","A")).Length == 0 &&
            ProjectTransfer.MatchingFiles(files, "B.zip", update:("","")).Length == 0,
            "更新記録からは同じファイル名・配布 ID・バリエーションの版だけを渡す");
        Check(ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, null)).Length == 3, "保存先・照合印・形式の再確認");
        Check(ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, "B.zip")).Single().Text("stamp") == "3", "ファイル名で選択した1件に固定");
        Check(ProjectTransfer.MatchingFiles(files, "a.zip").Length == 0, "検索結果が消えても別ファイルを選ばない");
        Check(ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, null, ["B.zip"])).Single().Text("stamp") == "3",
            "セットの商品行からは指定した版だけを開く");
        Check(ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, null, ["A.zip"])).Length == 2,
            "セットで同名の版を指定した場合は選択肢を残す");
        Check(ProjectTransfer.MatchingFiles(files, null, ["gone.zip"]).Length == 0 &&
            ProjectTransfer.MatchingFiles(files, "A.zip", ["B.zip"]).Length == 0, "指定の欠落や不一致で別の版を開かない");
        Check(ProjectTransfer.Sources(ProjectTransfer.MatchingFiles(files, null, [])).Length == 3, "指定解除後は全候補に戻す");
        const string archive = """{"kind":"zip","truncated":false,"packages":[{"entry":"A/Dress.unitypackage"},{"entry":"B/Dress.unitypackage"}]}""";
        var single = Read("""{"kind":"zip","truncated":false,"packages":[{"entry":"Dress.unitypackage"}]}""");
        Check(ProjectTransfer.DirectEntry(single, null) == 0, "単一のパッケージは選び直さず検査");
        Check(ProjectTransfer.CanOpenAssociated(Read("""{"path":"A.UNITYPACKAGE","stamp":"s","canUnityOpen":true}""")) &&
            !ProjectTransfer.CanOpenAssociated(Read("""{"remotePath":"A.unitypackage","stamp":"s","canUnityOpen":true}""")) &&
            !ProjectTransfer.CanOpenAssociated(Read("""{"path":"A.unitypackage","canUnityOpen":true}""")) &&
            !ProjectTransfer.CanOpenAssociated(Read("""{"path":"A.unitypackage","stamp":"s","canUnityOpen":false}""")) &&
            !ProjectTransfer.CanOpenAssociated(Read("""{"path":"A.unitypackage.zip","stamp":"s","canUnityOpen":true}""")),
            "関連付けの入口は照合済みのローカル単体に限定");
        const string standalone = """{"stamp":"s","kind":"package","truncated":false,"packages":[{"entry":""}]}""";
        Check(ProjectTransfer.SinglePackage(Read(standalone), "s") &&
            !ProjectTransfer.SinglePackage(Read(standalone), "old") &&
            !ProjectTransfer.SinglePackage(Read(standalone.Replace("false", "true")), "s") &&
            !ProjectTransfer.SinglePackage(Read(standalone.Replace("\"package\"", "\"zip\"")), "s") &&
            !ProjectTransfer.SinglePackage(Read(standalone.Replace("entry", "missing")), "s") &&
            !ProjectTransfer.SinglePackage(Read(standalone.Replace("\"\"", "\"A.unitypackage\"")), "s"),
            "単体パッケージの関連付けでは検査前に種別と目次とスタンプを再確認");
        Check(ProjectTransfer.DirectEntry(Read("""{"kind":"looseZip","truncated":false,"destination":"Assets/Test","packages":[{"entry":"Hair.png"}]}"""), null) == -1 &&
            ProjectTransfer.DirectEntry(Read("""{"kind":"loose","truncated":false,"destination":"Assets/Test.png","packages":[{"entry":""}]}"""), null) == -1,
            "単体素材も素材 ZIP も配置先を表示してから検査");
        Check(ProjectTransfer.InitialEntries("looseZip", 3, -1) is [0,1,2] &&
            ProjectTransfer.InitialEntries("looseZip", 3, 1) is [1] &&
            ProjectTransfer.InitialEntries("zip", 3, -1).Length == 0, "素材 ZIP のみ初回に全選択し明示した選択を尊重する");
        Check(ProjectTransfer.DirectEntry(Read("""{"kind":"looseZip","truncated":false,"packages":[{"entry":"Hair.png"}]}"""), null) == -1,
            "配置先が不明な素材は自動選択しない");
        Check(ProjectTransfer.DirectEntry(Read("""{"kind":"package","truncated":false,"packages":[{"entry":""}]}"""), null) == 0, "単体のパッケージ");
        Check(ProjectTransfer.DirectEntry(Read(archive), null) == -1, "書庫内が複数なら選択");
        Check(ProjectTransfer.DirectEntry(Read(archive), "B/Dress.unitypackage") == 1, "書庫内の階層まで正確に指定");
        const string originalRow = """{"file":"A.zip","variation":"春","downloadId":"1","path":"Old","stamp":"past"}""";
        var edition = FileEdition.From("衣装", Read(originalRow));
        var local = originalRow.Replace("{", "{\"canUnityOpen\":true,");
        Check(edition.MatchesLocal(Read("[" + local + "]"), "Old", "past"), "保存先設定後も同じ版、同じパス、同じ内容なら候補に進む");
        foreach (var rows in new[] { originalRow, local + "," + local, local.Replace("Old", "Other"),
            local.Replace("past", "new"), local.Replace("春", "夏"), local.Replace("true", "false") })
            Check(!edition.MatchesLocal(Read("[" + rows + "]"), "Old", "past"), "版やファイルが変わった場合と不明な場合は再確認");
        if (OperatingSystem.IsWindows())
        {
            Check(ProjectTransfer.LocalParent(@"C:\Wardrobe\Cape.zip") == @"C:\Wardrobe", "登録済みファイルの親を入力候補にできる");
            foreach (var path in new[] { @"C:\Cape.zip", @"\\server\share\Cape.zip", "Cape.zip", @"C:\Wardrobe\" })
                Check(ProjectTransfer.LocalParent(path) == null, "ドライブ全体、共有、相対パス、フォルダーは候補にしない");
        }
        var movedRow = originalRow.Replace("Old", "New").Replace("past", "now");
        var anotherRow = originalRow.Replace("春", "夏").Replace("1", "2");
        var fresh = edition.Resolve(Read("[" + anotherRow + "," + movedRow + "]"));
        Check(fresh?.Text("path") == "New" && fresh?.Text("stamp") == "now", "再照合後は同じ版の新しい保存先と現在の情報だけを表示");
        foreach (var wrong in new[] { "[]", "[" + anotherRow + "]", "[" + movedRow + "," + movedRow + "]",
            "[" + movedRow.Replace("春", "夏") + "]", "[" + movedRow.Replace("1", "2") + "]",
            "[" + movedRow.Replace("A.zip", "B.zip") + "]", "[" + movedRow.Replace("{", "{\"localOnly\":true,") + "]" })
            Check(edition.Resolve(Read(wrong)) == null, "欠落・同名の別版・別 ID・別ファイル・手元のみ・重複は代替しない");
        Check(ProjectTransfer.SourceChanged("ファイルが変わりました。もう一度選択してください。") &&
            !ProjectTransfer.SourceChanged("受け渡し結果を確認できません。再送せず、Unity の状態を確認してください。"),
            "検査前の配布ファイル変更と送信結果不明を区別する");
        Check(ProjectTransfer.DirectEntry(Read("""{"kind":"zip","truncated":true,"packages":[{"entry":"one"}]}"""), null) == -1,
            "目次が途中で切れたら唯一の候補とみなさない");
        foreach (var invalid in new[] { archive.Replace("A/", "B/"), archive.Replace("B/", "b/"), archive.Replace("false", "true") })
        {
            bool blocked = false;
            try { ProjectTransfer.DirectEntry(Read(invalid), "B/Dress.unitypackage"); }
            catch (InvalidOperationException) { blocked = true; }
            Check(blocked, "書庫内の指定先の重複・変更・欠落は止める");
        }
        const string data = """
            {"scannedAt":123,"stale":false,"complete":true,"suggestedIds":["2"],"products":[
               {"boothId":"1","title":"リボン","verdict":"installed","packages":[{"name":"Red_set.unitypackage"}]},
               {"boothId":"2","title":"ドレス","verdict":"missing"},
               {"boothId":"3","title":"シャツ","verdict":"missing"}]}
            """;
        var shops = new Dictionary<string, string> { ["1"] = "おみせ" };
        var matches = ProjectMatch.Read(Read(data), shops);
        Check(ProjectMatch.Filter(matches, "りぼん ｒｅｄ １ オミセ", "導入済み").Length == 1, "導入済み検索");
        Check(ProjectMatch.Filter(matches, "ドレス", "導入済み").Length == 0, "導入済み絞り込み");
        Check(ProjectMatch.Filter(matches, "", "未導入の対応アセット").Single().Product.Text("boothId") == "2", "対応アセット");
        Check(ProjectMatch.Filter(matches, "", "未導入").Length == 2, "未導入");
        var display = Read("""
            {"scannedAt":123,"stale":false,"complete":true,"packageNames":{"lil":"lilToon"},"products":[
              {"title":"ほし","verdict":"installed","packages":[
                {"name":"Blue","verdict":"installed","uniqueMatched":2,"uniqueTotal":3,"loose":true},
                {"name":"Coral","verdict":"missing"}]},
              {"title":"あめ","verdict":"installed","packages":[{"name":"Shader","verdict":"bundled","bundledWith":"lil"}]},
              {"title":"ゆき","verdict":"missing","packages":[{"name":"White","verdict":"missing"}]}]}
            """);
        var sorted = ProjectMatch.Filter(ProjectMatch.Read(display, shops), "", "すべて");
        var scan = ProjectScan.Read(display);
        Check(sorted.Select(r => r.Product.Text("title")).SequenceEqual(["あめ", "ほし", "ゆき"]), "導入状況を商品名順で表示");
        Check(scan.PackageLine(sorted[0].VisiblePackages().Single(), display) == "Shader — lilToon の同梱版", "同梱元を表示");
        Check(scan.PackageLine(sorted[1].VisiblePackages().Single(), display) == "Blue — 導入済み（2 / 3 ファイル、名前と大きさで照合）" &&
            sorted[1].Product.Rows("packages").Length == 2, "未導入の版は内訳に残し、行では導入済みの判定方法と数を表示");
        var white = sorted[2].VisiblePackages().Single();
        var lite = Read("""{"file":"Lite.zip","variation":"軽量版","sourcePath":"remote/private/actual.zip"}""");
        var fallback = Read("""{"sourcePath":"remote\\private\\Colors.zip","variation":"未確定"}""");
        Check(ProjectMatch.SourceCaption(lite, true) == "軽量版　Lite.zip" &&
            ProjectMatch.SourceCaption(lite, false) == "軽量版" &&
            ProjectMatch.SourceCaption(fallback, true) == "Colors.zip" &&
            ProjectMatch.SourceCaption(fallback, false) == "",
            "配布元の表記には登録済みの版とファイル名を使い、索引のパスからは名前だけを表示する");
        var editionMatch = sorted[1] with { Product = Read("""
            {"verdict":"installed","packages":[
                {"name":"Blue","sourcePath":"local/Colors.zip","verdict":"installed"},
                {"name":"Coral","sourcePath":"local/Colors.zip","verdict":"missing"},
                {"name":"Coral","sourcePath":"remote\\Lite.zip","verdict":"missing"}]}
            """) };
        Check(editionMatch.VisiblePackages().Single().Text("name") == "Blue" &&
            editionMatch.VisiblePackages(new(["Colors.zip"], [])).Count() == 2 &&
            editionMatch.VisiblePackages(new([], ["Coral"])).Count() == 0 &&
            ProjectMatch.SourceName(editionMatch.VisiblePackages(new(["Lite.zip"], ["Coral"])).Single()) == "Lite.zip",
            "検索した版にだけ絞り、同じ名前のパッケージは元の zip 名で区別する");
        Check(scan.PackageLine(white, display) == "White — 未導入" &&
            (scan with { Complete = false }).PackageLine(white, display) == "White — 不明" &&
            default(ProjectScan).PackageLine(white, display) == "", "途中・古い照合から未導入と断定しない");
        var partial = ProjectMatch.Read(Read(data.Replace("true", "false")), shops);
        Check(ProjectMatch.Filter(partial, "", "不明").Length == 2 && !partial.Any(p => p.Suggested), "部分照合");
        Check(ProjectMatch.Read(Read(data.Replace("false", "true")), shops).Length == 0, "古い照合結果");
        Check(ProjectTransfer.DependencyLines(default).Single().Text.Contains("確認できません"), "不明な依存関係");
        const string review = """
            {"operationId":"abc","destinationLabel":"example","packages":[{"name":"sample","action":"review",
            "level":"high","coverage":"partial","avScan":"review"}]}
            """;
        Check(ProjectTransfer.CanConfirm(Read(review)), "検査済み");
        var pair = System.Text.Json.Nodes.JsonNode.Parse(review)!;
        var reports = pair["packages"]!.AsArray();
        reports.Add(reports[0]!.DeepClone());
        Check(ProjectTransfer.CanConfirm(Read(pair.ToJsonString()), 2) && !ProjectTransfer.CanConfirm(Read(pair.ToJsonString())) &&
            !ProjectTransfer.CanConfirm(Read(review), 2), "全件を検査しないと送れない");
        reports[1]!["avScan"] = "blocked";
        Check(!ProjectTransfer.CanConfirm(Read(pair.ToJsonString()), 2), "後続パッケージの脅威を見逃さない");
        var mixed = Read(pair.ToJsonString());
        Check(!ProjectTransfer.InitiallyChecked(mixed.Rows("packages")[0]) &&
            ProjectTransfer.CanConfirm(mixed, 2, [0]) && !ProjectTransfer.CanConfirm(mixed, 2, [1]) &&
            !ProjectTransfer.CanConfirm(mixed, 2, []) && !ProjectTransfer.CanConfirm(mixed, 2, [0,0]) &&
            !ProjectTransfer.CanConfirm(mixed, 2, [-1]) && !ProjectTransfer.CanConfirm(mixed, 2, [2]),
            "高リスクは明示選択のみ。ブロック対象、空、重複、範囲外を受け付けない");
        reports[1]!["avScan"] = "clean";
        reports[1]!["level"] = "notice";
        mixed = Read(pair.ToJsonString());
        Check(ProjectTransfer.InitiallyChecked(mixed.Rows("packages")[1]) &&
            !ProjectTransfer.CanConfirm(mixed, 2, [1,0]) && ProjectTransfer.CanConfirm(mixed, 2, [1]),
            "選択した元の番号を昇順で送る");
        var command = System.Text.Json.Nodes.JsonNode.Parse("""
            {"op":"inspectSet","files":[{"boothId":"one","entries":["a","b"]},{"boothId":"two","entries":["c"]}]}
            """)!.AsObject();
        Check(ProjectTransfer.SetProducts(command).SequenceEqual(["one", "one", "two"]), "商品名をパッケージの元の順に対応させる");
        Check(ProjectTransfer.ReviewedProducts(command, [2]).SequenceEqual(new[] { "two" }) &&
            ProjectTransfer.ReviewedProducts(command, [0,1]).SequenceEqual(new[] { "one" }), "送った商品のみ再照合する");
        Check(ProjectTransfer.DeliveredProducts(command, [1,2], 1) is ["one"] &&
            ProjectTransfer.DeliveredProducts(command, [2], 1) is ["two"] &&
            ProjectTransfer.DeliveredProducts(command, [0,1,2], 2) is ["one"] &&
            ProjectTransfer.DeliveredProducts(command, [1,2], 2) is ["one", "two"] &&
            ProjectTransfer.DeliveredProducts(command, [1,2], 3).Length == 0,
            "途中終了後の照合は選択した元の番号のうち確認済みの件数だけ");
        var singleCommand = JsonNode.Parse("""{"op":"inspect","id":"one"}""")!.AsObject();
        Check(ProjectTransfer.DeliveredProducts(singleCommand, [1], 0).Length == 0 &&
            ProjectTransfer.DeliveredProducts(singleCommand, [1], 1) is ["one"], "単品を渡す前の取り消しでは照合を表示しない");
        Check(InspectionDisplay.Label("a\u202E\u2067b\t\n\u0000c") == "ab c" &&
            InspectionDisplay.Order(mixed.Rows("packages")[0]) < InspectionDisplay.Order(mixed.Rows("packages")[1]),
            "表示用は方向制御を除き、高リスクの検査を先に表示する");
        var counts = new InspectionDisplay.Counts();
        counts.Add(Read("""{"state":"ready","total":2,"items":[{"report":{"action":"stop","coverage":"complete"}},{"report":{"action":"review","coverage":"partial"}}]}"""));
        counts.Add(Read("""{"state":"unlisted","total":0,"items":[]}"""));
        Check(counts.Summary.Contains("未完了 1 件") && counts.Summary.Contains("停止 1 件") &&
            counts.Summary.Contains("件数不明 1 ファイル"), "一括検査はファイル数とパッケージ数を区別する");
        var selection = new UnitySelection(Read("""
            {"items":[
              {"boothId":"a","title":"衣装","status":"ready","files":[
                {"name":"a.zip","pathKey":"a1","path":"a.zip","entries":[
                  {"entry":"basic/one","selected":true},{"entry":"extra/one","selected":false}]}]},
              {"boothId":"a","title":"衣装","status":"ready","files":[
                {"name":"a.zip","pathKey":"a1","path":"a.zip","entries":[{"entry":"basic/one","selected":true}]}]},
              {"boothId":"b","title":"髪","status":"installed","files":[
                {"name":"b","pathKey":"b1","path":"b","entries":[{"entry":"","selected":true}]}]},
              {"boothId":"c","title":"靴","status":"unknown","files":[
                {"name":"c","pathKey":"c1","path":"c","entries":[{"entry":"","selected":true}]}]},
              {"boothId":"d","title":"小物","status":"missing","files":[]}
            ]}
            """));
        Check(selection.All.Length == 4 && selection.All.Single(p => p.Selected).Entry == "basic/one",
            "同じ書庫の候補は1回だけ。導入済み・判定不能は選択しない");
        var extra = selection.Filter("extra", null, false).Single().Packages.Single();
        Check(extra.Entry == "extra/one" && selection.Filter("", null, true).Single().Packages.Single().Entry == "basic/one",
            "ファイルの検索と選択中の表示で同じ商品の別ファイルを含めない");
        Check(selection.Filter("", "未取得", false).Single().Title == "小物", "未取得はパッケージなしでも絞り込める");
        var catalogPlan = new UnitySelection(Read("""
            {"items":[
              {"boothId":"51","title":"","status":"missing","reason":"保存先なし","files":[]},
              {"boothId":"52","title":"靴","status":"installed","files":[
                {"name":"Boots.unitypackage","pathKey":"boots","path":"private/Boots.unitypackage","entries":[
                  {"entry":"","selected":true}]}]},
              {"boothId":"53","title":"髪","status":"unknown","files":[]},
              {"boothId":"54","title":"眼鏡","status":"review","files":[
                {"name":"Glass.zip","pathKey":"gls","path":"private/Glass.zip","entries":[
                  {"entry":"Glass.unitypackage","name":"丸眼鏡","selected":false}]}]},
              {"boothId":"55","title":"コート","status":"ready","files":[
                {"name":"Winter.zip","pathKey":"win","path":"private/Winter.zip","entries":[
                  {"entry":"A/Red.unitypackage","name":"Red.unitypackage","selected":true},
                  {"entry":"B/RED.unitypackage","name":"RED.unitypackage","selected":false}]}]},
              {"boothId":"56","title":"帽子","status":"future","files":[
                {"name":"Hat.zip","pathKey":"hat","path":"private/Hat.zip","entries":[
                  {"entry":"hat/base.unitypackage","selected":true}]}]}
            ]}
            """));
        catalogPlan.Annotate(new AssetSet
        {
            Ids = ["51", "52", "53", "54", "55", "56"], RootIds = ["51", "52", "53", "55"],
            FilesByProduct = new() { ["55"] = [" winter.ZIP ", " "] },
            Folders = [new("1", "冬", ["54", "55", "56"]) { FilesByProduct = new() { ["55"] = ["Winter.zip", "Spring.zip"] } }]
        });
        Check(catalogPlan.Statuses is ["送信候補", "要確認", "判定不能", "導入済み", "未取得"] &&
            catalogPlan.FilterProducts("保存先", "未取得", false) is [{ Title: "商品 #51" }] &&
            catalogPlan.FilterProducts("丸眼鏡", "要確認", false) is [{ Ambiguous: true }] &&
            catalogPlan.FilterProducts("帽子", "要確認", true).Length == 0,
            "状態ボタンを標準順に並べ、未取得理由、商品 ID、表示名でも検索する。未定義の状態を推奨しない");
        var pickedGroup = catalogPlan.FilterProducts("５５ spring", null, true).Single();
        var labeled = new UnitySelection(Read("""
            {"items":[{"boothId":"72","title":"瞳","status":"review","files":[
              {"name":"Eyes.zip","pathKey":"eyes","path":"Eyes.zip","entries":[
                {"entry":"A/Main.unitypackage","name":"A/Main.unitypackage","selected":false}]},
              {"name":"Lite.zip","pathKey":"lite","path":"Lite.zip","entries":[
                {"entry":"A/Main.unitypackage","name":"A/Main.unitypackage","selected":false}]}]}]}
            """));
        Check(labeled.Groups[0].DuplicateEntryNames && labeled.All.All(p => !p.ShowEntryPath),
            "同じ書庫内パスが別の版にもあるとき、表示名と同じパスを二度表示しない");
        Check(catalogPlan.DuplicateCount == 1 && pickedGroup is
            { Duplicate: true, Ambiguous: true, DuplicateEntryNames: true, Recorded: ["winter.ZIP", "Spring.zip"], MissingRecorded: ["Spring.zip"] } &&
            pickedGroup.Packages.All(p => p.ShowEntryPath) && catalogPlan.All.Count(p => p.Selected) == 1 &&
            catalogPlan.All[0] is { EntryName: "Boots.unitypackage", ShowEntryPath: false } &&
            catalogPlan.All[^1] is { EntryName: "base.unitypackage", ShowEntryPath: true },
            "重複登録はセット直下とフォルダ別に数え、指定ファイルは前後の空白と大小文字を無視して突合する");
        Check(catalogPlan.FilterProducts("private", null, false).Length == 0 &&
            catalogPlan.FilterProducts("B/RED", null, true).Single().Packages is [{ Selected: true }, { Selected: false }] &&
            catalogPlan.Summarize(catalogPlan.FilterProducts("丸眼鏡", null, false)).HiddenCount == 1 &&
            catalogPlan.Request().Files[0]!["entries"]!.ToJsonString() == """["A/Red.unitypackage"]""",
            "商品単位の検索は別版のチェックを見せ、実ディスクのパスを検索せず、送信内容を変えない");
        pickedGroup.Packages[0].Selected = false;
        Check(catalogPlan.FilterProducts("", null, true).Length == 0,
            "選択中の絞り込みで最後のチェックを解除すると対象商品が消える");
        selection.All[2].Selected = extra.Selected = true;
        var refreshed = new UnitySelection(Read("""
            {"items":[
              {"boothId":"a","title":"衣装","status":"ready","files":[
                {"name":"a.zip","pathKey":"a1","path":"a.zip","entries":[
                  {"entry":"extra/one"},{"entry":"new","selected":true}]},
                {"name":"a.zip","pathKey":"new","path":"new/a.zip","entries":[{"entry":"basic/one","selected":true}]}]},
              {"boothId":"d","title":"衣装","status":"ready","files":[
                {"name":"b","pathKey":"b1","path":"b","entries":[{"entry":"","selected":true}]}]}
            ]}
            """));
        refreshed.RestoreChoices(selection);
        Check(refreshed.All.Single(p => p.Selected).Entry == "extra/one",
            "宛先再確認では以前選んだ同じ商品・配布ファイル・書庫内パスだけにチェックを戻す");
        var (picked, names) = selection.Request();
        Check(names.Length == 3 && picked.Count == 2 &&
            picked[0]!["entries"]!.ToJsonString() == """["basic/one","extra/one"]""" &&
            picked[1]!["entries"]!.ToJsonString() == """[""]""", "配布ファイルごとにまとめて検査");
        var summary = selection.Summarize(selection.Filter("extra", null, true));
        Check(summary is { ProductCount: 2, FileCount: 2, HiddenCount: 2, LimitMessage: "" } &&
            summary.Ordered.Select(p => p.Label).SequenceEqual(["basic/one", "extra/one", "b"]) &&
            selection.Summarize(selection.Filter("", "未取得", false)).HiddenCount == 3,
            "絞り込みで隠れた選択も重複を除いて送信順と件数に含める");

        var interleaved = new UnitySelection(Read("""
            {"items":[
              {"boothId":"a","title":"服","status":"ready","files":[
                {"name":"a.zip","pathKey":"x","path":"x","entries":[{"entry":"one","selected":true}]},
                {"name":"b.zip","pathKey":"y","path":"y","entries":[{"entry":"two","selected":true}]}]},
              {"boothId":"a","title":"服","status":"ready","files":[
                {"name":"a.zip","pathKey":"x","path":"x","entries":[{"entry":"three","selected":true}]}]}
            ]}
            """));
        var ordered = interleaved.Summarize(interleaved.Groups);
        Check(ordered is { ProductCount: 1, FileCount: 2, HiddenCount: 0 } &&
            ordered.Ordered.Select(p => p.Entry).SequenceEqual(["one", "three", "two"]) &&
            interleaved.Request().Names is ["服　a.zip　one", "服　a.zip　three", "服　b.zip　two"],
            "別の場所にある同じ書庫の選択は最初の位置にまとめ、表示と送信の順を揃える");
        ordered.Ordered[0].Selected = false;
        Check(interleaved.Summarize(interleaved.Filter("", null, true)).Ordered is [{ Entry: "two" }, { Entry: "three" }] &&
            interleaved.Request().Names is ["服　b.zip　two", "服　a.zip　three"],
            "選択を外した後は最初に選択が残るファイルから送信する");

        static string SelectionError(UnitySelection value)
        {
            try { value.Request(); }
            catch (InvalidOperationException ex) { return ex.Message; }
            throw new Exception("送信できない選択を受理した");
        }
        foreach (var p in interleaved.All) p.Selected = false;
        Check(interleaved.Summarize([]) is { Ordered: [], ProductCount: 0, FileCount: 0, HiddenCount: 0, LimitMessage: "" } &&
            SelectionError(interleaved) == "渡すパッケージを選んでください。", "未選択は上限警告を出さず送信だけ拒否する");

        static UnitySelection SizedSelection(int fileCount, int packageCount)
        {
            var archives = Enumerable.Range(0, fileCount).Select(i =>
            {
                int count = i == 0 ? packageCount - fileCount + 1 : 1;
                var entries = Enumerable.Range(0, count).Select(j => $$"""{"entry":"{{j}}","selected":true}""");
                return $$"""{"name":"a.zip","pathKey":"{{i}}","path":"{{i}}","entries":[{{string.Join(",", entries)}}]}""";
            });
            return new(Read($$"""{"items":[{"boothId":"a","status":"ready","files":[{{string.Join(",", archives)}}]}]}"""));
        }
        var boundary = SizedSelection(100, 256);
        Check(boundary.Summarize(boundary.Groups) is { ProductCount: 1, FileCount: 100, Ordered.Length: 256, LimitMessage: "" } &&
            boundary.Request().Names.Length == 256, "同名でも別の配布ファイルとして数え、両方の上限ちょうどまで送信できる");
        foreach (var overLimit in new[] { SizedSelection(101, 256), SizedSelection(100, 257) })
        {
            var hidden = overLimit.Summarize(overLimit.Filter("", "未取得", false));
            Check(hidden.HiddenCount == overLimit.All.Length && hidden.LimitMessage.Length > 0 &&
                SelectionError(overLimit) == hidden.LimitMessage, "非表示の選択を含むどちらの上限超過も同じ理由で拒否する");
        }
        Check(ProjectTransfer.ImportCompleted("completed") && !ProjectTransfer.ImportCompleted("manual") &&
              !ProjectTransfer.ImportCompleted("pending"), "通知なしで続行しない");
        foreach (var state in new[] { "failed", "cancelled", "other" })
        {
            bool stopped = false;
            try { ProjectTransfer.ImportCompleted(state); }
            catch (InvalidOperationException) { stopped = true; }
            Check(stopped, "Import 失敗・取消・不明なら停止");
        }
        var calls = new List<string>();
        var responses = new Queue<string>([
            """{"launched":1,"waiting":true}""", """{"launched":0,"waiting":true}""",
            """{"launched":1,"waiting":true}""", """{"launched":1,"waiting":false}"""
        ]);
        int sent = await ProjectTransfer.Deliver(3, left =>
        {
            calls.Add(ProjectTransfer.Values(left).ToJsonString());
            return Task.FromResult(Read(responses.Dequeue()));
        }, i => { calls.Add("retry" + i); return Task.FromResult(true); },
           i => { calls.Add("wait" + i); return Task.FromResult(true); });
        Check(sent == 3 && calls.SequenceEqual(["[0,1,2]", "wait1", "[1,2]", "retry1", "[1,2]", "wait2", "[2]"]),
            "送信済みを除外し、応答待ちでは同じ残りだけを再試行");
        int launches = 0;
        sent = await ProjectTransfer.Deliver(2, _ =>
        {
            launches++;
            return Task.FromResult(Read("""{"launched":1,"waiting":true}"""));
        }, _ => throw new Exception(), _ => Task.FromResult(false));
        Check(sent == 1 && launches == 1, "残りを取り消した後に送信しない");
        var choice = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        var late = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        bool offered = false;
        int polls = 0;
        var waiting = ProjectTransfer.WaitForReceipt(choice.Task, () => false,
            () => { polls++; return late.Task; }, delayed => offered = delayed, Task.CompletedTask, TimeSpan.Zero);
        Check(offered && !waiting.IsCompleted && polls == 1, "初回の照会が遅れても手動続行を案内し、二重照会しない");
        choice.SetResult(false);
        Check(!await waiting.WaitAsync(TimeSpan.FromSeconds(2)), "照会が返る前に残りを中止できる");
        late.SetException(new InvalidOperationException("終了後の応答"));
        var cancelled = new TaskCompletionSource<bool>();
        var race = ProjectTransfer.WaitForReceipt(cancelled.Task, () => true,
            () => Task.FromResult("completed"), _ => throw new Exception(), Task.CompletedTask, TimeSpan.Zero);
        cancelled.SetResult(false);
        Check(!await race, "閉じている間に通知が届いても続行しない");
        var never = new TaskCompletionSource<bool>();
        var receipts = new Queue<string>(["pending", "completed"]);
        Check(await ProjectTransfer.WaitForReceipt(never.Task, () => false,
            () => Task.FromResult(receipts.Dequeue()), _ => throw new Exception(), never.Task, TimeSpan.Zero),
            "完了通知を受けて一度だけ続行する");
        var manual = new TaskCompletionSource<bool>();
        Check(await ProjectTransfer.WaitForReceipt(manual.Task, () => false,
            () => Task.FromResult("manual"), delayed => manual.SetResult(!delayed), never.Task, TimeSpan.Zero),
            "通知に非対応なら明示操作でのみ続行する");
        var script = """{"avScan":"disabled","findings":[{"kind":"editor_script"}]}""";
        Check(ProjectTransfer.NeedsWindowsAvHint(Read(script)) &&
            !ProjectTransfer.NeedsWindowsAvHint(Read(script.Replace("disabled", "unsupported"))) &&
            !ProjectTransfer.NeedsWindowsAvHint(Read(script.Replace("disabled", "clean"))) &&
            !ProjectTransfer.NeedsWindowsAvHint(Read(script.Replace("editor_script", "texture"))),
            "Windows の追加検査がオフのコード検出だけを案内する");
        var cancelledMessage = ProjectTransfer.DeliverySummary("Project", 3, 1);
        Check(ProjectTransfer.DeliverySummary("OS", 1, 1, true) == "関連付けで 1 件開きました。" &&
            ProjectTransfer.DeliverySummary("OS", 2, 1, true).Contains("残り 1 件を中止") &&
            !ProjectTransfer.DeliverySummary("OS", 1, 0, true).Contains("開きました"),
            "関連付けの完了、中断、取り消しを Unity への送信と区別");
        var materials = ProjectTransfer.Values(new[] { "Blue/Trim.png", "Red/Trim.png" });
        var layout = ProjectTransfer.MaterialLayout.From("Assets/衣装/配色/", materials);
        materials[0] = "elsewhere.png";
        Check(layout is { Destination: "Assets/衣装/配色/", Folder: "Assets/衣装/配色/",
            Entries: ["Blue/Trim.png", "Red/Trim.png"] }, "同名素材も選択順と書庫内のフォルダーを保持");
        Check(ProjectTransfer.MaterialLayout.From("Assets/音声/試聴.wav", null) is
            { Destination: "Assets/音声/試聴.wav", Folder: "Assets/音声/", Entries.Length: 0 },
            "単体素材の配置先と通知のフォルダーを区別");
        Check(ProjectTransfer.MaterialLayout.From("C:/source/音声.wav", null) == null &&
            ProjectTransfer.MaterialLayout.From("Assets/../音声.wav", null) == null &&
            ProjectTransfer.MaterialLayout.From("Assets/配色/", new JsonArray("../external.png")) == null &&
            ProjectTransfer.MaterialLayout.From("Assets/配色/", new JsonArray("D:/source/real.png")) == null &&
            ProjectTransfer.MaterialLayout.From("", materials) == null,
            "ディスクのパスや親ディレクトリ参照を送信履歴の配置先や素材に含めない");
        var associated = ProjectTransfer.DeliveryReceipt.From("OS", ["Palette"], 1, false)
            with { Materials = layout, Association = true };
        Check(associated.Guidance.Contains("Unity で開いた場合") &&
            ProjectTransfer.DeliveryReceipt.From("見本", ["Palette"], 0, true).Guidance.Contains("未確認") &&
            !ProjectTransfer.DeliveryReceipt.From("見本", ["Palette"], 0, false).Guidance.Contains("Import"),
            "履歴は送信の確定状況に応じて次の手順を案内");
        string[] queueNames = ["衣装", "髪", "帽子"];
        var recent = new ProjectTransfer.RecentDeliveries();
        var editionLabel = new FileEdition("ドレス", "folder/Twin.zip", "夜\u202e版", "secret-id", false).DisplayLabel;
        Check(editionLabel == "ドレス ／ 夜版 ／ Twin.zip", "送信結果には商品名・版・ファイル名だけを表示");
        for (int i = 0; i < 11; ++i)
            recent.Record(ProjectTransfer.DeliveryReceipt.From("同じ宛先", [$"帽子{i}"], 1, false));
        var lost = ProjectTransfer.DeliveryReceipt.From("同じ宛先", queueNames, 1, true);
        string[] reviewed = ["衣装", "髪"];
        var checkable = lost.WithScanTarget("studio", reviewed);
        var coral = ProjectTransfer.DeliveryReceipt.From("同じ宛先", ["Cape/Coral.unitypackage"], 1, false)
            with { Distribution = "波間のケープ ／ ブルー・コーラル ／ Cape_Colors.zip" };
        var blue = coral with { Acknowledged = ["Cape/Blue.unitypackage"] };
        Check(coral.HistoryLabel(true).Contains("1 件　Cape/Coral.unitypackage　波間のケープ") &&
            blue.HistoryLabel(true) != coral.HistoryLabel(true) && !coral.HistoryLabel(true).Contains("同じ宛先") &&
            coral.HistoryLabel(false).EndsWith("同じ宛先") && checkable.HistoryLabel(true).Contains("未確認") &&
            ProjectTransfer.DeliveryReceipt.From("見本", queueNames, 0, false).HistoryLabel(true).Contains("中断　衣装"),
            "同じ ZIP を同じ時刻に渡しても選んだパッケージと送信状態を先に表示し、全体の履歴だけに宛先を加える");
        string blueKey = new('a', 64), coralKey = new('b', 64), hatKey = new('c', 64);
        string[] deliveryKeys = [coralKey, blueKey, hatKey];
        var attemptedReceipt = lost.WithScanTarget("studio", reviewed, deliveryKeys);
        deliveryKeys[0] = hatKey;
        var facts = new JsonObject
        {
            ["scannedAt"] = 10, ["complete"] = true, ["stale"] = false,
            ["deliveryChecks"] = new JsonObject { [blueKey] = "installed", [coralKey] = "missing", [hatKey] = "partial" }
        };
        JsonElement DeliveryScan() => Read(facts.ToJsonString());
        Check(attemptedReceipt.EntrySummary(attemptedReceipt.EntryLabels(DeliveryScan())) == "未導入 1 件" &&
            attemptedReceipt.EntrySummary([]) == "", "送信が未確認の一致や未送信分を送信済みの内訳に含めない");
        var mixedReceipt = ProjectTransfer.DeliveryReceipt.From("studio", ["赤", "青", "白", "黒"], 4, false);
        Check(mixedReceipt.EntrySummary(["導入済み", "一部", "導入済み", "不明"]) == "導入済み 2 件　一部 1 件　不明 1 件" &&
            mixedReceipt.EntrySummary(["未導入"]) == "", "選んだ版の状態を集計し、数が足りない時は集計しない");
        Check(attemptedReceipt.EntryLabels(DeliveryScan()) is ["未導入", "導入済み"] && attemptedReceipt.Unconfirmed == "髪" &&
            attemptedReceipt.Unsent is ["帽子"], "同じ商品でも選択順で照合し、送信結果が未確認の行は残す。未送信の行を照合しない");
        Check(checkable.EntryLabels(DeliveryScan()).Length == 0 &&
            lost.WithScanTarget("studio",reviewed,[blueKey]).EntryLabels(DeliveryScan()).Length == 0 &&
            lost.WithScanTarget("studio", reviewed, ["not-a-key", hatKey, blueKey]).EntryLabels(DeliveryScan()) is ["不明", "一部"],
            "前のホストや件数不一致で別の版を使わず、不明なキーでも次の版をずらさない");
        facts["complete"] = false;
        Check(attemptedReceipt.EntryLabels(DeliveryScan()) is ["不明", "不明"], "一部しか確認できなかった結果で導入を断定しない");
        facts["complete"] = true;
        facts["stale"] = true;
        Check(attemptedReceipt.EntryLabels(DeliveryScan()) is ["不明", "不明"], "古い結果から今回の版を判定しない");
        facts["stale"] = false;
        facts["deliveryChecks"] = new JsonObject { [coralKey] = "sharedMatch" };
        Check(attemptedReceipt.EntryLabels(DeliveryScan()) is ["一致するファイルあり", "不明"], "一部のファイルの一致や失効した版を区別する");
        reviewed[1] = "変更後";
        Check(checkable.Target is { Project: "studio", Products: ["衣装", "髪"] } && lost.Target == null &&
            associated.WithScanTarget("studio", reviewed).Target == null &&
            lost.WithScanTarget("", reviewed).Target == null && lost.WithScanTarget("studio", []).Target == null &&
            ProjectTransfer.DeliveryReceipt.From("未送信", queueNames, 0, false).WithScanTarget("studio", reviewed).Target == null &&
            ProjectTransfer.DeliveryReceipt.From("不明", queueNames, 0, true).WithScanTarget("studio", ["衣装"]).Target != null,
            "送信履歴の再照合は宛先と対象を保持し、関連付け・未送信・未登録を除く");
        recent.Record(lost);
        recent.Record(lost);
        var saved = recent.Snapshot();
        Check(saved.Length == 10 && saved[0] == lost && saved[1] == lost &&
            saved[0].Unconfirmed == "髪" && saved[0].Unsent is ["帽子"] &&
            saved[2].Acknowledged is ["帽子10"] && saved[^1].Acknowledged is ["帽子3"],
            "直近 10 件を同じ宛先や同じ表示名でもまとめずに保持");
        recent.Clear();
        Check(recent.Snapshot().Length == 0, "ライブラリ切り替え後に元の送信履歴は残らない");
        recent.Record(checkable);
        recent.Record(lost.WithScanTarget("other", reviewed));
        recent.Record(associated.WithScanTarget("studio", reviewed));
        recent.Record(ProjectTransfer.DeliveryReceipt.From("同じ宛先", queueNames, 0, false).WithScanTarget("studio", reviewed));
        Check(recent.ForProject("studio").Length == 2 && recent.ForProject("").Length == 0 &&
            ReferenceEquals(recent.LatestAttempt("studio"), checkable), "同名別プロジェクトや関連付けを除外し、全件未送信で直前の送信を隠さない");
        var unlinked = lost.WithScanTarget("studio", []);
        recent.Record(unlinked);
        Check(ReferenceEquals(recent.LatestAttempt("studio"), unlinked) && unlinked.Target == null,
            "登録のないファイルの後で同じプロジェクトの古い版に照合を誘導しない");
        for (int i = 0; i < 10; i++) recent.Record(lost);
        Check(recent.ForProject("studio").Length == 0 && recent.LatestAttempt("studio") == null, "宛先別の履歴も全体の直近 10 件に限る");
        for (int delivered = 0; delivered <= queueNames.Length; delivered++)
        {
            var receipt = ProjectTransfer.DeliveryReceipt.From("見本", queueNames, delivered, false);
            Check(receipt.Destination == "見本" && receipt.Interrupted == (delivered < queueNames.Length) &&
                receipt.Acknowledged.SequenceEqual(queueNames.Take(delivered)) && receipt.Unconfirmed == null &&
                receipt.Unsent.SequenceEqual(queueNames.Skip(delivered)), "取り消し後の内訳は選択順で送信済みと未送信を区別");
        }
        Check(cancelledMessage.Contains("残り 2 件の送信を中止") && cancelledMessage.Contains("自動では戻りません") &&
            !ProjectTransfer.DeliverySummary("Project", 3, 0).Contains("自動では戻りません") &&
            !ProjectTransfer.DeliverySummary("Project", 3, 3).Contains("自動では戻りません"),
            "一部を渡した後の中止だけ、渡した分は取り消せないと説明する");
        try
        {
            await ProjectTransfer.Deliver(1, _ => Task.FromResult(Read("{}")),
                _ => throw new Exception(), _ => throw new Exception(), _ => "Palette", association: true);
            throw new Exception("関連付けの応答喪失を成功と判定");
        }
        catch (ProjectTransfer.DeliveryStopped error)
        {
            Check(error.Unconfirmed && error.Sent == 0 && error.Message.Contains("関連付け先を確認") &&
                !error.Message.Contains("Unity の状態"), "開いたアプリが不明な場合は関連付け先の確認を案内");
        }
        foreach (bool disconnectedBeforeWrite in new[] { false, true })
        {
            int launchCalls = 0;
            try
            {
                await ProjectTransfer.Deliver(1, _ =>
                {
                    launchCalls++;
                    if (disconnectedBeforeWrite) throw new DesktopHost.NotSentException();
                    return Task.FromResult(Read("{}"));
                }, _ => throw new Exception(), _ => throw new Exception(), _ => "Star.unitypackage");
                throw new Exception("失われた単品の結果を成功と判定");
            }
            catch (ProjectTransfer.DeliveryStopped error)
            {
                var receipt = ProjectTransfer.DeliveryReceipt.From("見本", ["Star.unitypackage"], error.Sent, error.Unconfirmed);
                Check(receipt.Interrupted && receipt.Acknowledged.Length == 0 &&
                    (disconnectedBeforeWrite ? receipt.Unsent is ["Star.unitypackage"] && receipt.Unconfirmed == null :
                        receipt.Unconfirmed == "Star.unitypackage" && receipt.Unsent.Length == 0),
                    "送信前の切断だけを未送信とし、応答喪失は未確認に残す");
                Check(launchCalls == 1 && error.Sent == 0 && error.Unconfirmed != disconnectedBeforeWrite &&
                    error.Message.Contains("Star.unitypackage") && !error.Message.Contains("0 件を渡しました") &&
                    error.Message.Contains(disconnectedBeforeWrite ? "渡していません" : "再送せず"),
                    "書き込み前の停止と単品の応答喪失を区別し、再試行しない");
            }
        }
        foreach (bool unknown in new[] { false, true })
        {
            int attempted = 0;
            try
            {
                await ProjectTransfer.Deliver(3, _ => ++attempted == 1
                    ? Task.FromResult(Read("""{"launched":1,"waiting":true}"""))
                    : Task.FromResult(Read("{}")), _ => throw new Exception(),
                    _ => unknown ? Task.FromResult(true) : throw new InvalidOperationException("Import 失敗"),
                    i => $"Item{i + 1}");
                throw new Exception("途中停止なし");
            }
            catch (InvalidOperationException error)
            {
                if (error is ProjectTransfer.DeliveryStopped interrupted)
                {
                    var receipt = ProjectTransfer.DeliveryReceipt.From("見本", queueNames, interrupted.Sent, interrupted.Unconfirmed);
                    Check(receipt.Acknowledged is ["衣装"] && (unknown
                        ? receipt.Unconfirmed == "髪" && receipt.Unsent is ["帽子"]
                        : receipt.Unconfirmed == null && receipt.Unsent is ["髪", "帽子"]),
                        "送信途中の応答喪失では対象1件を未送信・送信済み両方から除外する");
                }
                Check(error is ProjectTransfer.DeliveryStopped { Sent: 1 } stop && stop.Unconfirmed == unknown &&
                    error.Message.Contains("3 件中 1 件") && error.Message.Contains("Item2") &&
                    error.Message.Contains(unknown ? "未確認" : "2 件は渡していません") &&
                    error.Message.Contains("自動では戻りません") &&
                    (!unknown || error.Message.Contains("その後の 1 件は渡していません")) &&
                    attempted == (unknown ? 2 : 1), "失敗と送信結果不明を区別し、自動再送しない");
            }
        }
        Check(!ProjectTransfer.CanConfirm(Read(review.Replace("example", ""))), "渡す先不明");
        Check(!ProjectTransfer.CanConfirm(Read(review.Replace("review", "stop"))), "停止");
        Check(!ProjectTransfer.CanConfirm(Read(review.Replace("\"avScan\":\"review\"", "\"avScan\":\"blocked\""))), "検査でブロック");
        Check(ProjectTransfer.DependencyLines(Read("""{"checked":false,"uncheckedReason":"project","missing":[]}"""))
            .Single().Text.Contains("調べ直して"), "プロジェクトの再照合");
        var warnings = ProjectTransfer.DependencyLines(Read("""
            {"checked":true,"installed":true,"missing":[{"name":"shader","kind":"vpm"},{"name":"body","kind":"product","boothId":"2"}],
            "bundled":[{"name":"tool"}]}
            """)).ToArray();
        Check(warnings.Length == 4 && warnings[0].Text.Contains("導入済み") && warnings[1].Text.Contains("shader") &&
              warnings[2].Text.Contains("BOOTH 2") && warnings[3].Text.Contains("tool"), "渡す先の警告");
        Check(warnings.Select(w => w.Product).SequenceEqual([null, null, "2", null]), "明示された不足商品だけにリンクする");
        var checkedPackage = JsonNode.Parse("""
            {"checked":true,"installed":true,"missing":[],"bundled":[]}
            """)!.AsObject();
        Check(!ProjectTransfer.SelectedPackageInstalled(Read(checkedPackage.ToJsonString()), 1),
            "商品全体しか判定しないホストでは選択した版の再送と表示しない");
        foreach (var (caseVerdict, caseLabel) in new[]
        {
            ("missing", "未導入"), ("partial", "一部導入済み"), ("installed", "導入済み"),
            ("bundled", "共通パッケージの同梱版"), ("sharedMatch", "一致するファイルあり"), ("unknown", "判定できません")
        })
        {
            checkedPackage["selectedVerdict"] = caseVerdict;
            var selectedHint = Read(checkedPackage.ToJsonString());
            var packageWarnings = ProjectTransfer.DependencyLines(selectedHint).ToArray();
            Check(packageWarnings[0].Text == "選択したパッケージ　" + caseLabel &&
                packageWarnings[1].Text.Contains("商品全体の判定") && packageWarnings[1].Text.Contains("導入済み") &&
                packageWarnings[1].Text.Contains("改変したファイルの上書き") && packageWarnings.All(w => w.Product == null),
                "選択版と商品全体の導入状況を分けて上書き注意を残す " + caseVerdict);
            Check(ProjectTransfer.SelectedPackageInstalled(selectedHint, 1) == (caseVerdict == "installed") &&
                !ProjectTransfer.SelectedPackageInstalled(selectedHint, 2), "単品の導入済みだけを再送と表示する " + caseVerdict);
            var candidateReview = JsonNode.Parse(review)!;
            candidateReview["dependencies"] = checkedPackage.DeepClone();
            Check(ProjectTransfer.CanConfirm(Read(candidateReview.ToJsonString())), "導入判定で送信を拒否しない");
            candidateReview["packages"]![0]!["action"] = "stop";
            Check(!ProjectTransfer.CanConfirm(Read(candidateReview.ToJsonString())), "導入判定で停止を覆さない");
        }
        checkedPackage["selectedVerdict"] = "installed";
        foreach (var key in new[] { "checked", "installed", "incomplete", "bundled", "missing", "selectedVerdict" })
        {
            var changedCheck = checkedPackage.DeepClone().AsObject();
            changedCheck[key] = key == "incomplete";
            var invalidHint = Read(changedCheck.ToJsonString());
            Check(!ProjectTransfer.SelectedPackageInstalled(invalidHint, 1) &&
                ProjectTransfer.DependencyLines(invalidHint).All(line => !line.Text.Contains("選択したパッケージ")),
                "不完全な応答では選択版を判定しない " + key);
        }
        var invalidNeeds = Read("""
            {"checked":true,"missing":[{"kind":"product","name":"BOOTH 2"},{"kind":"product","boothId":2},
              {"kind":"product","boothId":" 2"},{"kind":"product","boothId":"2/3"},{"kind":"vpm","boothId":"2"},
              {"kind":"unknown","boothId":"2"}],"bundled":[{"name":"BOOTH 2","boothId":"2"}]}
            """);
        Check(ProjectTransfer.DependencyLines(invalidNeeds).All(w => w.Product == null),
            "商品名や同梱版、数値型や不正な ID、別種の依存先から商品を推測しない");
        var unverified = Read("""{"checked":false,"missing":[{"kind":"product","boothId":"2"}],"bundled":[]}""");
        Check(ProjectTransfer.DependencyLines(unverified).Single().Product == null, "未確認の依存先は開かない");
        var inspect = JsonNode.Parse("""{"op":"inspect","entries":["A/tool.unitypackage","B/tool.unitypackage"]}""")!.AsObject();
        var bundled = Read("""
            {"dependencies":{"checked":true,"bundled":[{"entry":"B/tool.unitypackage","name":"Shader"},{"name":"incomplete"}]}}
            """);
        var owners = ProjectTransfer.BundledOwners(inspect, bundled, 2);
        Check(owners.Count == 1 && owners[1] == "Shader", "同名でも書庫内のパスまで一致した同梱版だけを除く");
        Check(ProjectTransfer.BundledOwners(inspect, bundled, 1).Count == 0, "素材をまとめた検査で位置を推測しない");
        Check(ProjectTransfer.BundledOwners(inspect, Read(bundled.GetRawText().Replace("true", "false")), 2).Count == 0,
            "未確認の依存関係を使わない");
        inspect["entries"] = new JsonArray("");
        Check(ProjectTransfer.BundledOwners(inspect, bundled, 1).Count == 0, "entry 不明と単体パッケージを混同しない");
        var singleBundle = Read("""{"dependencies":{"checked":true,"bundled":[{"entry":"","name":"SDK"}]}}""");
        Check(ProjectTransfer.BundledOwners(inspect, singleBundle, 1)[0] == "SDK", "単体パッケージの重複");
        inspect["op"] = "inspectSet";
        Check(ProjectTransfer.BundledOwners(inspect, singleBundle, 1).Count == 0, "セットの判定は専用の候補を使う");
        inspect["files"] = JsonNode.Parse("""[{"entries":["A"]},{"entries":["A"]}]""");
        var setHints = Read("""{"dependencies":{"checked":true,"bundled":[{"entry":"A","index":1,"name":"Shader"}]}}""");
        var setOwners = ProjectTransfer.BundledOwners(inspect, setHints, 2);
        Check(setOwners.Count == 1 && setOwners[1] == "Shader", "異なる書庫の同じ名前を重複扱いしない");
    }
}
