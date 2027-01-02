using System;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class ProjectImportTests
{
    internal static void Run()
    {
        static JsonElement Read(string json)
        {
            using var data = JsonDocument.Parse(json);
            return data.RootElement.Clone();
        }
        static void Check(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }
        static void Reject(Action run)
        {
            try { run(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("変更された候補が送信対象になりました。");
        }
        var expected = new UnityProject { Id = "a", Name = "衣装部屋", Version = "2022.3.22f1" };
        const string correct = """
            {"projectStatus":"ready","instances":[{"projectId":"a","version":"2022.3.22f1","window":"45","pid":300}],
             "projects":[{"id":"a","name":"衣装部屋","version":"2022.3.22f1","state":"ok","running":"open"}]}
            """;
        static string Other(string row) => row
            .Replace("\"instances\":[", "\"instances\":[{\"projectId\":\"b\",\"window\":\"32\",\"pid\":200},", StringComparison.Ordinal);
        int Window(string data) => UnityDestination.ProjectWindow(Read(data), expected);
        string Message(string data) => UnityDestination.ProjectStatusMessage(Read(data), expected);
        Check(Window(correct) == 0 && Window(Other(correct)) == 1, "単一窓、複数窓とも対象の登録だけを使う");
        Check(Message(Other(correct)).Contains("フォルダーが登録先と一致") &&
            Message(correct.Replace("衣装部屋", "別名")).Contains("一致しません"),
            "フォルダー確認済みの表示には窓・登録・版の一致も必要");
        foreach (var invalid in new[] { "[]", "{}", correct.Replace("衣装部屋","別名"), correct.Replace("22f1","23f1"),
            correct.Replace("\"projectId\":\"a\"", "\"projectId\":\"b\""), correct.Replace("projectId","project"),
            correct.Replace("open","closed"), correct.Replace("300","0"), correct.Replace("45","0"),
            correct.Replace("45","045"), correct.Replace("45","other"), correct.Replace("45","18446744073709551616"),
            Other(correct).Replace("200","300"), Other(correct).Replace("32","45"),
            correct.Replace("\"state\"", "\"hidden\":true,\"state\"") })
            Check(Window(invalid) == -1, "単一でも別プロジェクト・不明・登録変更・重複時は進めない");

        const string closed = """
            {"projectStatus":"closed","instances":[{"projectId":"b","window":"7","pid":8}],
             "launchProjectIds":["a","c"],"linkedProjectIds":["c"],
             "projects":[
               {"id":"a","name":"衣装部屋","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true},
               {"id":"c","name":"作業部屋","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true}]}
            """;
        UnityProject[] Launch(string json) => UnityDestination.LaunchProjects(Read(json), null, expected);
        Check(Launch(closed) is [{ Id: "a" }], "他のUnityが開いていても指定した起動可能な登録だけを表示");
        var launch = new UnityLaunchChoice();
        var noProject = new JsonObject();
        launch.ScopeInspection(noProject, null, true);
        Check(!noProject.ContainsKey("projectId"), "通常の関連付けをプロジェクト指定と混同しない");
        launch.Choose(Launch(closed).Single());
        Check(UnityDestination.ProjectWindow(Read(closed), launch.Project!) == -1 &&
            UnityDestination.ProjectWindow(Read(Other(correct)), launch.Project!) == 1,
            "起動を依頼した A が開く前に B へ渡さず、開いた後は A のみを選択");
        Reject(() => launch.Choose(new UnityProject { Id = "b", Name = expected.Name, Version = expected.Version }));
        Reject(() => launch.Choose(new UnityProject { Id = "a", Name = expected.Name, Version = "2022.3.23f1" }));
        var fixedLaunch = new UnityLaunchChoice(expected);
        Reject(fixedLaunch.Reselect);
        Check(fixedLaunch.Project == expected, "プロジェクト詳細で指定した宛先は変更しない");
        var retryLaunch = new UnityLaunchChoice();
        Reject(retryLaunch.Reselect);
        retryLaunch.Choose(expected);
        Check(retryLaunch.CanReselect && !fixedLaunch.CanReselect, "起動待ちでも通常のファイルだけ宛先を選び直せる");
        Check(Window(correct) == 0, "起動を終えた登録先のウィンドウを特定できる");
        retryLaunch.CheckReview(Read("""{"destinationProjectId":"a"}"""));
        var singleReview = new UnityFileReview(false, retryLaunch.CanReselect, null);
        var archiveReview = new UnityFileReview(true, retryLaunch.CanReselect, ["Cape.unitypackage"]);
        Check(singleReview.CanGoBack && !singleReview.OfferFileShortcut && archiveReview.OfferFileShortcut &&
            !new UnityFileReview(false, fixedLaunch.CanReselect, null).CanGoBack,
            "起動後の単体は宛先に戻り、書庫はファイルも選び直せる。登録先固定の単体は宛先に戻さない");
        retryLaunch.Files.Update(Read(correct));
        var previousTargets = retryLaunch.Files.Targets!;
        retryLaunch.Reselect();
        retryLaunch.Files.Update(Read(correct));
        Check(!retryLaunch.Files.TrySelectRow(previousTargets, 0), "戻る前の宛先の操作を引き継がない");
        Check(retryLaunch.Project == null && retryLaunch.Files.NeedsPicker && retryLaunch.Files.Selected == null,
            "選び直し後は起動中の Unity が一つでも明示的な選択が必要");
        retryLaunch.Choose(new UnityProject { Id = "c", Name = "作業部屋", Version = expected.Version });
        Check(retryLaunch.Project?.Id == "c", "選び直し後に別の登録先を指定できる");
        foreach (var op in new[] { "inspect", "inspectSet" })
        {
            var request = new JsonObject { ["op"] = op };
            var target = new JsonObject { ["window"] = "45", ["pid"] = 300 };
            Reject(() => launch.ScopeInspection(request, null, false));
            Reject(() => launch.ScopeInspection(request, target, true));
            launch.ScopeInspection(request, target, false);
            Check(request["projectId"]?.GetValue<string>() == "a", "再選択でも検査要求のプロジェクトを固定");
        }
        launch.CheckReview(Read("""{"destinationProjectId":"a"}"""));
        foreach (var reply in new[] { "{}", """{"destinationProjectId":"b"}""",
            """{"destinationProjectId":"b","destinationProjectId":"a"}""" })
            Reject(() => launch.CheckReview(Read(reply)));
        Check(Message(closed.Replace("22f1", "23f1")).Contains("一覧を更新"), "変更前の Unity の版で開くように案内しない");
        Check(UnityDestination.LaunchProjects(Read(closed), null).Length == 0, "通常の再確認では起動中なら候補を出さない");
        foreach (var invalid in new[] { closed.Replace("22f1","23f1"), closed.Replace("作業部屋","衣装部屋"),
            closed.Replace("b\"","a\""), closed.Replace("editorAvailable","noEditor"),
            closed.Replace("launchProjectIds","oldHost"), closed.Replace("\"running\":\"closed\"", "\"running\":\"maybe\""),
            closed.Replace("\"state\"", "\"syncBlocked\":true,\"state\"") })
            Check(Launch(invalid).Length == 0, "名前・版・同期・起動の条件が変わったら候補にしない");

        const string readyField = "\"projectStatus\":\"ready\",";
        const string closedField = "\"projectStatus\":\"closed\",";
        Check(Window(correct.Replace(readyField, closedField)) < 0 && Launch(closed.Replace(closedField, readyField)).Length == 0 &&
            Message(closed).Contains("開いていません"), "起動済みの確認と未起動の許可を混同しない");
        foreach (var (status, reason) in new[]
        {
            ("different", "別のフォルダー"), ("ambiguous", "同じ名前のプロジェクトが複数"),
            ("unknown", "フォルダーを確認できません"), ("changed", "登録内容が変わりました")
        })
        {
            string field = $"\"projectStatus\":\"{status}\",";
            string denied = correct.Replace(readyField, field);
            Check(Window(denied) == -1 && Launch(closed.Replace(closedField, field)).Length == 0 &&
                Message(denied).Contains(reason), "状態に応じた対処を示し、送信も起動もしない");
        }
        foreach (var invalid in new[] { "", "\"projectStatus\":true,", "\"projectStatus\":null,",
            "\"projectStatus\":\"READY\",", "\"projectStatus\":\"private-field\"," })
        {
            string denied = correct.Replace(readyField, invalid);
            Check(Window(denied) == -1 && Launch(closed.Replace(closedField, invalid)).Length == 0 &&
                Message(denied).Contains("情報がありません") && !Message(denied).Contains("private-field"),
                "旧ホストや不正な状態は拒否し、応答の内容をそのまま表示しない");
        }
        Check(Window(correct.Insert(1, closedField)) == -1 && Launch(closed.Insert(1, readyField)).Length == 0,
            "相反する状態が重複したときに最後の値だけを採用しない");

        var origin = new ProjectImport(expected, new(["Colors.zip"], ["Blue.unitypackage"]));
        var listing = Read("""
            {"files":[{"file":"Lite.zip"},{"file":"Colors.zip"}],
             "packages":[{"entry":"Cape/Blue.unitypackage"},{"entry":"Cape/Coral.unitypackage"}]}
            """);
        Check(origin.Files(listing.Rows("files")).Single().Text("file") == "Colors.zip" &&
            origin.Packages(listing.Rows("packages")).Single().Text("entry") == "Cape/Blue.unitypackage",
            "一覧から現在も存在する配布名と階層付きパッケージに絞る");
        Reject(() => origin.Files([listing.Rows("files")[0]]));
        Reject(() => origin.Packages([listing.Rows("packages")[1]]));
        Reject(() => new ProjectImport(expected, new([], ["Blue.unitypackage"])).Files(listing.Rows("files")));
        var onlyColors = new ProjectImport(expected, null).Narrow("Colors.zip");
        var cape = new Asset
        {
            Id = "cape", Files = ["Colors.zip", "Lite.zip", "Shared.zip"], FileDetails = [
                new() { Name = "Colors.zip", Status = "保存済み", Variation = "通常" },
                new() { Name = "Lite.zip", Status = "未取得", Variation = "軽量版" },
                new() { Name = "Shared.zip", Status = "保存済み", Variation = "春" },
                new() { Name = "Shared.zip", Status = "未取得", Variation = "秋" }
            ]
        };
        var verdicts = Read("""
            {"boothId":"cape","packages":[
              {"name":"Blue.unitypackage","sourcePath":"C:/cape/Colors.zip","verdict":"installed"},
              {"name":"Coral.unitypackage","sourcePath":"C:/cape/Colors.zip","verdict":"missing"},
              {"name":"Blue.unitypackage","sourcePath":"D:/cape/Lite.zip","verdict":"missing"}]}
            """);
        var current = new ProjectScan(1, true, true);
        var resultRows = ProjectMatch.Read(Read("""
            {"scannedAt":1,"stale":false,"complete":true,"products":[
              {"boothId":"cape","title":"マント","verdict":"partial","packages":[
                {"name":"Blue.unitypackage","sourcePath":"C:/cape/Colors.zip","verdict":"missing"}]},
              {"boothId":"missing","title":"マント Blue","verdict":"missing","packages":[]},
              {"boothId":"second","title":"Blue マント","verdict":"missing","packages":[]},
              {"boothId":"other","title":"マント Red","verdict":"missing","packages":[]},
              {"boothId":"unknown","title":"マント Blue","verdict":"unknown","packages":[]}]}
            """), new System.Collections.Generic.Dictionary<string, string>(),
            new System.Collections.Generic.Dictionary<string, Asset> { ["cape"] = cape });
        const string query = "マント Ｂｌｕｅ";
        var filteredMatches = ProjectMatch.Filter(resultRows, query, "すべて");
        Check(ProjectMatch.OtherStatuses(filteredMatches, "プロジェクト内", current) is [("一部", 1), ("未導入", 2)],
            "一致した商品だけを商品単位で集計し、未導入のファイルがある一部導入商品を重ねない");
        Check(ProjectMatch.OtherStatuses(filteredMatches, "未導入", current) is [("一部", 1)] &&
            ProjectMatch.OtherStatuses(filteredMatches, "すべて", current).Length == 0,
            "選択中の絞り込みには移動を出さない");
        Check(ProjectMatch.OtherStatuses(filteredMatches, "導入済み", new ProjectScan(1, true, false)) is [("一部", 1)] &&
            ProjectMatch.OtherStatuses(filteredMatches, "プロジェクト内", default).Length == 0,
            "照合途中に未導入を案内せず、古い結果からはどの操作も出さない");
        var partialHit = ProjectMatch.Filter(resultRows, query, "一部").Single().MatchFiles(query);
        Check(partialHit is { Names: ["Colors.zip"], Packages: ["Blue.unitypackage"] },
            "一部導入に移った後も検索に一致した配布ファイルと書庫内の候補を維持する");
        var whole = new ProjectImport(expected, null);
        var mixedSources = new Asset
        {
            Id = "cape", Files = ["Colors.zip", "Lite.zip"], FolderNames = ["Colors.zip"],
            FileDetails = [
                new() { Name = "Colors.zip", Status = "保存済み", Variation = "通常" },
                new() { Name = "Lite.zip", Status = "未取得", Variation = "軽量版" }
            ]
        };
        const string sourceScan = """
            {"boothId":"cape","verdict":"installed","packages":[
              {"name":"Blue","file":"Lite.zip","variation":"軽量版","verdict":"installed"},
              {"name":"Blue","file":"Colors.zip","variation":"通常","verdict":"partial"},
              {"name":"Blue","file":"Colors.zip","variation":"通常","verdict":"partial"},
              {"name":"Coral","file":"Colors.zip","variation":"通常","verdict":"missing"},
              {"name":"Old","sourcePath":"local/Colors.zip","verdict":"installed"}]}
            """;
        var sourceProduct = Read(sourceScan);
        var visibleSources = new ProjectMatch(sourceProduct, "", "", false).VisiblePackages().ToArray();
        Check(ProjectDistribution.VisibleSources(mixedSources, whole, current, sourceProduct, visibleSources)
                is [{ Name: "Colors.zip", Variation: "通常" }],
            "先頭のリモートや同名フォルダーを使わず、重複する手元の一部導入版を一度だけ示す");
        Check(ProjectDistribution.VisibleSources(mixedSources, whole, current, sourceProduct,
                [visibleSources[0], visibleSources[^1]]).Length == 0,
            "非表示の照合元や登録名のないパスを手元の候補に補わない");
        var conflict = Read(sourceScan.Replace("Coral", "Blue"));
        Check(ProjectDistribution.VisibleSources(mixedSources, whole, current, conflict,
                new ProjectMatch(conflict, "", "", false).VisiblePackages().ToArray()).Length == 0,
            "同一書庫・版・パッケージの判定が非表示の未導入を含めて矛盾したら照合元に使わない");
        mixedSources.FileDetails[1].Status = "保存済み";
        Check(ProjectDistribution.VisibleSources(mixedSources, whole, current, sourceProduct, visibleSources)
                is [{ Name: "Lite.zip" }, { Name: "Colors.zip" }] &&
            ProjectDistribution.VisibleSources(mixedSources, whole, current, sourceProduct, [visibleSources[1]])
                is [{ Name: "Colors.zip" }],
            "保存済みの照合元が複数あれば表示順で区別し、表示中の候補だけを選べる");
        Check(ProjectDistribution.VisibleSources(mixedSources, whole, new(1, true, false), sourceProduct, visibleSources).Length == 0 &&
            ProjectDistribution.VisibleSources(mixedSources, whole, new(1, false, true), sourceProduct, visibleSources).Length == 0 &&
            ProjectDistribution.VisibleSources(mixedSources, whole, current, sourceProduct, []).Length == 0,
            "照合が途中、古い結果、表示中の候補がないときは照合元なし");
        var pair = new Asset
        {
            Id = "pair", Files = ["Twin.zip"], FileDetails = [new()
            {
                Name = "Twin.zip", Status = "一部あり", SharedVariations = ["昼", "夜"],
                SharedEditions = [new() { Variation = "昼", Status = "未取得" },
                    new() { Variation = "夜", Status = "保存済み", Bytes = 640 }]
            }]
        };
        var twinProduct = Read("""
            {"boothId":"pair","packages":[
              {"name":"Night.unitypackage","sourcePath":"local/b/Twin.zip","file":"Twin.zip","variation":"夜","verdict":"installed"},
              {"name":"Older.unitypackage","sourcePath":"local/a/Twin.zip","verdict":"missing"}]}
            """);
        var split = ProjectDistribution.Read(pair, whole, current, twinProduct);
        Check(split is [{ Saved: false, Shared: false, Match: "" }, { Saved: true, Match: "導入済み" }],
            "登録された版にだけ導入判定を表示する");
        var day = whole.Narrow("Twin.zip", split[0].File);
        var night = whole.Narrow("Twin.zip", split[1].File).Narrow("Twin.zip");
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        var remoteNames = new[] { "Colors.zip", "Shared.zip", "Lite.zip", "Twin.zip", "Folder.zip" }.ToHashSet(StringComparer.Ordinal);
        cape.FolderNames = ["Folder.zip"];
        var choices = ProjectDistribution.UnityChoices(cape, whole, current, verdicts, Zip, remoteNames);
        Check(choices is [{ File.Name: "Colors.zip", Source: FileMenuSource.Local },
                          { File.Name: "Lite.zip", Source: FileMenuSource.Remote }] &&
            ProjectDistribution.UnityChoices(cape, origin, current, verdicts, Zip, remoteNames) is
                [{ File.Name: "Colors.zip", Source: FileMenuSource.Local }] &&
            ProjectDistribution.UnityChoices(cape, whole, current, verdicts, Zip, null) is [{ File.Name: "Colors.zip" }],
            "未導入候補のメニューは絞り込みを保ち、同名の登録やフォルダー、未確認のリモートを含めない");
        Check(ProjectDistribution.UnityChoices(pair, whole, current, twinProduct, Zip, remoteNames) is
                [{ File.Variation: "夜", Source: FileMenuSource.Local }] &&
            ProjectDistribution.UnityChoices(pair, day, current, twinProduct, Zip, remoteNames).Length == 0 &&
            ProjectDistribution.UnityChoices(pair, night, current, twinProduct, Zip, null) is [{ File.Variation: "夜" }],
            "同名 ZIP の未取得版をリモートの名前から推測せず保存済みの版だけを選択できる");
        Check(ProjectDistribution.UnityChoices(cape, whole, new ProjectScan(1, true, false), verdicts, Zip, remoteNames).Length == 0 &&
            ProjectDistribution.UnityChoices(cape, whole, new ProjectScan(1, false, true), verdicts, Zip, remoteNames).Length == 0 &&
            ProjectDistribution.UnityChoices(cape, whole, current, twinProduct, Zip, remoteNames).Length == 0 &&
            ProjectDistribution.UnityChoices(cape, whole, current, verdicts, _ => false, remoteNames).Length == 0,
            "照合が途中、別商品、対象外形式では未導入候補からの Unity 操作を出さない");
        Check(night.Project == expected && night.Saved(pair, false) && !day.Saved(pair, true) &&
            day.Summary(twinProduct, current, pair).Contains("未取得") &&
            ProjectDistribution.Read(pair, night, current, twinProduct) is [{ File.Variation: "夜", Saved: true }],
            "宛先と選択版をファイルタブに引き継ぐ");
        var dayRow = Read("""{"file":"Twin.zip","variation":"昼","path":""}""");
        var nightRow = Read("""{"file":"Twin.zip","variation":"夜","path":"local/b/Twin.zip"}""");
        Check(night.Files([dayRow, nightRow]).Single().Text("path") == "local/b/Twin.zip" &&
            day.Files([nightRow, dayRow]).Single().Text("path") == "", "同名の別版で置き換えない");
        Reject(() => night.Files([dayRow]));
        Reject(() => night.Files([dayRow, nightRow, nightRow]));
        Reject(() => night.Narrow("Twin.zip", split[0].File));
        Reject(() => night.Narrow("Different.zip"));
        var liveProject = new UnityProject { Id = expected.Id, Name = "現在の衣装部屋", State = "ok" };
        var direct = ProjectPanelTarget.ForArchive(pair, whole.Narrow("Twin.zip"), nightRow);
        Check(direct.Resolve(expected.Id, [liveProject], pair)?.Hit?.MatchedEdition?.Variation == "夜",
            "行から直接書庫を開いたときもプレビューに実際の版を引き継ぐ");
        Reject(() => ProjectPanelTarget.ForArchive(pair, night, dayRow));
        Reject(() => ProjectPanelTarget.ForArchive(pair, night, Read("""{"file":"Twin.zip"}""")));
        Reject(() => ProjectPanelTarget.ForArchive(pair, night, Read("""{"file":"Other.zip","variation":"夜"}""")));
        var destination = ProjectPanelTarget.Capture(pair, new(expected,
            new ProjectFileHit(["Twin.zip"], ["Night.unitypackage"]) { MatchedEdition = split[1].File }));
        Check(destination.Hit?.MatchedEdition == null && destination.Variation == "夜",
            "移動履歴は版の検索キーだけを保持する");
        var restored = destination.Resolve(expected.Id, [liveProject], pair)!;
        Check(destination.MatchesRow(pair, restored) && destination.MatchesRow(pair, whole) &&
            destination.MatchesRow(pair, night) && !destination.MatchesRow(pair, day) &&
            !destination.MatchesRow(pair, new(new UnityProject { Id = "elsewhere" }, restored.Hit)) &&
            !destination.MatchesRow(pair, new(expected, new ProjectFileHit(["Twin.zip"], ["Different.unitypackage"]))) &&
            !destination.MatchesRow(cape, whole),
            "プレビューは同じプロジェクトで対象の版とパッケージを含む行だけを強調する");
        var panelEntries = ExplorerEntry.From(restored.PanelMatch(pair));
        Check(ReferenceEquals(restored.Project, liveProject) &&
            panelEntries is [{ Edition.Variation: "夜", Saved: true }] &&
            ExplorerEntry.ForStatus([dayRow, nightRow], [], panelEntries).Files.Single().Text("variation") == "夜" &&
            restored.Narrow("Twin.zip").Packages([Read("""{"entry":"A/Night.unitypackage"}"""),
                Read("""{"entry":"A/Day.unitypackage"}""")]).Single().Text("entry") == "A/Night.unitypackage",
            "プロジェクトのプレビューから同じ版と内部名を復元する");
        Check(destination.Resolve("b", [liveProject], pair) == null &&
            destination.Resolve(expected.Id, [], pair) == null && destination.Resolve(expected.Id, [liveProject], cape) == null &&
            destination.Resolve(expected.Id, [liveProject, liveProject], pair) == null &&
            (destination with { Variation = "旧版" }).Resolve(expected.Id, [liveProject], pair) == null,
            "見つからない版・商品・宛先を別の候補に置き換えない");
        pair.FileDetails[0].SharedEditions[1].Status = "未取得";
        Check(destination.Resolve(expected.Id, [liveProject], pair)?.Hit?.MatchedEdition?.Status == "未取得",
            "戻るときに保存状態を読み直す");
        Check(ProjectDistribution.Read(cape, whole, current, verdicts) is
            [{ Saved: true, Match: "" }, { Saved: false, Match: "未導入" }, { Shared: true, Saved: false }],
            "同名の配布や混在する照合結果を単一版の導入状況と決めつけない");
        Check(ProjectDistribution.Read(cape, origin, current, verdicts) is
            [{ File.Name: "Colors.zip", Saved: true, Match: "Blue.unitypackage（導入済み）" }],
            "検索した配布の中で一致したパッケージの照合結果だけを表示");
        Check(ProjectDistribution.Read(cape, whole, default, verdicts).Length == 0 &&
            ProjectDistribution.Read(cape, whole, current, listing).Length == 0,
            "古い照合やほかの商品の結果からファイル操作を出さない");
        Check(onlyColors.Project == expected && onlyColors.Hit is { Names: ["Colors.zip"], Packages: [] } &&
            onlyColors.Files(listing.Rows("files")).Single().Text("file") == "Colors.zip" &&
            onlyColors.Packages(listing.Rows("packages")).Length == 2,
            "検索なしでも指定配布に絞り、内部名を限定しない");
        Check(origin.Narrow("Colors.zip").Narrow("Colors.zip").Hit is
            { Names: ["Colors.zip"], Packages: ["Blue.unitypackage"] }, "同じ版を再確認しても内部名を維持");
        Reject(() => new ProjectImport(expected, null).Narrow(" "));
        Reject(() => onlyColors.Narrow("Lite.zip"));
        Reject(() => origin.Narrow("colors.zip"));
        Reject(() => origin.Narrow("Colors"));
        Reject(() => onlyColors.Files([listing.Rows("files")[0]]));
        var unknown = new ProjectImport(expected, new([], ["Blue.unitypackage"]));
        Reject(() => unknown.Narrow("Colors.zip"));
        Reject(() => unknown.Packages(listing.Rows("packages")));
        var ambiguous = new ProjectImport(expected, new(["Colors.zip", "Lite.zip"], ["Blue.unitypackage"]));
        Reject(() => ambiguous.Narrow("Colors.zip"));
        Reject(() => ambiguous.Packages(listing.Rows("packages")));
        var both = new ProjectImport(expected, new(["Colors.zip"], ["Blue.unitypackage", "Coral.unitypackage"]));
        Check(both.Packages(listing.Rows("packages")).Length == 2, "同じ書庫で一致した複数の内部名を保持");
        Reject(() => both.Packages([listing.Rows("packages")[0]]));
        var missing = new ProjectImport(expected, new(["Lite.zip"], []));
        var asset = new Asset { Saved = true, FileDetails = [
            new() { Name = "Colors.zip", Status = "保存済み" }, new() { Name = "Lite.zip", Status = "未取得" }] };
        Check(missing.Summary(default, default, asset) == "Lite.zip（未取得）", "未取得版にはその版の状態を表示");
        var scan = new ProjectScan(10, true, true);
        var product = Read("""{"packages":[{"sourcePath":"D:/Assets/Colors.zip","name":"Blue.unitypackage","verdict":"missing"}]}""");
        Check(origin.Summary(product, scan, asset) == "Colors.zip　›　Blue.unitypackage（未導入）", "パッケージ単位の照合結果");
        Check(origin.Saved(asset, true) && !missing.Saved(asset, true), "別の配布物の保存状態を引き継がない");
        Console.WriteLine("Project-scoped Unity handoff OK");
    }
}
