using System;
using System.Linq;
using System.Text.Json;

namespace LibManor;

internal static class UnityDestinationTests
{
    internal static void Run()
    {
        static JsonElement Read(string text)
        {
            using var document = JsonDocument.Parse(text);
            return document.RootElement.Clone();
        }
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }

        var projects = LibraryClient.ReadProjects(Read("""
            {"projects":[
              {"id":"w","name":"Studio","version":"2022.3.22f1","kind":"world","running":"open","state":"ok",
                "avatars":[{"id":"lime"}]},
              {"id":"a","name":"Avatar - Main","version":"2022.3.22f1","kind":"avatar","running":"open","state":"ok",
                "avatars":[{"id":"lime"},{"id":"mint"}]},
              {"id":"b","name":"Other","version":"2022.3.22f1","running":"open","state":"ok","avatars":[{"id":"salt"}]},
              {"id":"lost","name":"Lost","state":"missing","avatars":[{"id":"lime"}]},
              {"id":"slow","name":"Slow","state":"timeout","avatars":[{"id":"lime"}]},
              {"id":"hidden","hidden":true,"state":"ok","avatars":[{"id":"lime"}]}
            ]}
            """));
        var world = Read("""{"window":"10","pid":100,"project":"Studio","projectId":"w","version":"2022.3.22f1"}""");
        var avatar = Read("""{"window":"20","pid":200,"project":"Avatar","projectId":"a","version":"2022.3.22f1"}""");
        var other = Read("""{"window":"30","pid":300,"project":"Other","projectId":"b","version":"2022.3.22f1"}""");
        JsonElement[] windows = [world, avatar, other];

        var product = UnityDestination.ForProduct(windows, projects, ["a","a","lost","slow","hidden"]);
        Check(product.PreferredIndex == 1 && product.LinkedProjects.Single().Id == "a",
            "短い窓名で推測せず、ホストが見出し全体から特定したプロジェクトを推奨");
        Check(UnityDestination.ForProduct(windows, projects, ["w"]).PreferredIndex == 0,
            "ワールド商品にはホストが選んだワールドを推奨");
        Check(UnityDestination.ForProduct(windows, projects, ["b","w"]).PreferredIndex == -1,
            "関連する窓が複数あるときは順番で決めない");
        Check(UnityDestination.ForProduct(windows, projects, []).LinkedProjects.Length == 0,
            "商品と無関係なプロジェクトを起動候補に混ぜない");
        Check(UnityDestination.ForProduct([], projects, ["a"]).LinkedProjects.Single().Id == "a",
            "起動中の窓がなくてもプロジェクト候補は残す");

        var set = UnityDestination.ForSet(windows, projects, ["none","mint","lime"]);
        Check(set.PreferredIndex == 1 && set.LinkedProjects.Single().Id == "a",
            "セットは対象のうち一つでも関連すれば候補。同じプロジェクトを二重に数えない");
        var mixed = UnityDestination.ForSet(windows, projects, ["salt","mint"]);
        Check(mixed.PreferredIndex == -1 && mixed.LinkedProjects.Select(p => p.Id).SequenceEqual(["a","b"]),
            "セットが複数の起動中プロジェクトに合うときは両方提示して未選択");

        const string registrations = """
            [{"id":"a","name":"Avatar - Main","version":"2022.3.22f1","kind":"avatar","running":"open","state":"ok",
              "avatars":[{"id":"mint"}]},
             {"id":"b","name":"Other","version":"2022.3.22f1","kind":"avatar","running":"open","state":"ok",
              "avatars":[{"id":"salt"}]}]
            """;
        static JsonElement Instances(string registry, params JsonElement[] rows) =>
            Read("{\"projects\":" + registry + ",\"instances\":[" + string.Join(",", rows.Select(r => r.GetRawText())) + "]}");
        var first = UnityTargets.Read(Instances(registrations, other, avatar), ["mint"]);
        var picked = first.Windows[1];
        Check(first.Preferred == 1 && first.Selected == 1 && picked.Name == "Avatar - Main" && picked.ProjectId == "a",
            "セットで一意に結び付いた窓を登録名で表示して選択");
        var payload = picked.Target;
        payload["pid"] = 999;
        var freshTarget = picked.Target;
        Check(freshTarget.Count == 2 && freshTarget["window"]!.GetValue<string>() == "20" &&
            freshTarget["pid"]!.GetValue<long>() == 200L, "毎回独立した窓とプロセス番号だけをホストに返す");
        var both = UnityTargets.Read(Instances(registrations, avatar, other), ["mint","salt"]);
        Check(both.Preferred == -1 && both.Selected == -1, "関連する窓が複数あれば選択を待つ");
        var changedScene = Read(avatar.GetRawText().Insert(1, "\"scene\":\"衣装部屋\","));
        var refreshed = UnityTargets.Read(Instances(registrations, changedScene, other), ["salt"], picked);
        Check(refreshed.Selected == 0 && refreshed.Preferred == 1 && refreshed.Windows[0].Scene == "衣装部屋" &&
            picked.SameDestination(refreshed.Windows[0]), "窓の並びとシーンが変わっても前回の宛先を推奨より優先");
        var gone = UnityTargets.Read(Instances(registrations, other), ["salt"], picked);
        Check(gone.Preferred == 0 && gone.Selected == -1, "前回の窓が消えたときは唯一の推奨先でも勝手に切り替えない");
        Check(UnityTargets.Read(Instances(registrations, other), []).Selected == 0,
            "初回の単一窓は関連付けがなくても選択");
        var sameName = UnityTargets.Read(Instances(registrations.Replace("Other", "Avatar - Main"), avatar, other), ["mint"]);
        Check(sameName.Preferred == -1 && sameName.Selected == -1 && !sameName.Windows[0].SameDestination(sameName.Windows[1]),
            "同名・同版の登録から渡す先を推測しない");
        foreach (var empty in new[] { Read("[]"), Read("""{"instances":[]}""") })
            Check(UnityTargets.Read(empty, ["mint"], picked) is { Windows.Length: 0, Preferred: -1, Selected: -1 },
                "Unity が起動していないときの新旧応答を受け付ける");
        const string original = """{"window":"20","pid":200,"project":"Avatar - Main","version":"2022.3.22f1","scene":""}""";
        var old = UnityTargets.Read(Read("[" + original + "]"), ["mint"]);
        Check(old.Selected == 0 && old.Preferred == -1 && old.Windows[0].ProjectId == "" &&
            UnityTargets.Read(Read("[" + original + "]"), ["mint"], picked).Selected == -1,
            "単一窓の再確認で登録先 ID が欠落したら同じ窓と断定しない");
        var unnamed = UnityTargets.Read(Read("""
            [{"window":"42","pid":4294967295,"project":"Scene Test","version":"","scene":"","projectId":null}]
            """), []);
        Check(unnamed.Selected == 0 && unnamed.Windows[0].Target["pid"]!.GetValue<long>() == uint.MaxValue,
            "ホストが版を判別できない窓と符号なしのプロセス番号を扱える");
        Check(!picked.SameDestination(null), "宛先なしを一致扱いしない");
        JsonElement ProductData(string links, params JsonElement[] rows) =>
            Read(Instances(registrations, rows).GetRawText().Insert(1, "\"linkedProjectIds\":" + links + ","));
        var hinted = Read("""
            {"window":"20","pid":200,"project":"Avatar","projectId":"a","scene":"作業中","version":"2022.3.22f1",
             "editorPath":"D:\\Unity\\\u202EEditor\u0001.exe"}
            """);
        var productData = ProductData("""["a","a"]""", other, hinted);
        var singleProduct = UnityTargets.ReadProduct(productData);
        Check(singleProduct.Preferred == 1 && singleProduct.Selected == 1 &&
            UnityTargets.Read(productData, ["salt"]).Selected == 0,
            "商品はホストの関連先、セットはアバターの結び付きをそれぞれ使う");
        var chosenProduct = singleProduct.Windows[1];
        Check(chosenProduct.EditorPathLabel == @"D:\Unity\Editor.exe" &&
            chosenProduct.SameDestination(picked) && chosenProduct.Target.Count == 2 &&
            !chosenProduct.Target.ContainsKey("editorPath") && picked.EditorPathLabel == "",
            "実行ファイルのパスは制御文字を除いたヒントだけに使い、照合・送信には使わない");
        var longHint = Read(avatar.GetRawText().Insert(1, "\"editorPath\":\"" + new string('x', 420) + "\","));
        Check(UnityTargets.ReadProduct(ProductData("[]", longHint)).Windows[0].EditorPathLabel == new string('x', 400) + "…",
            "長い実行ファイルのヒントに表示上限を適用");
        foreach (string links in new[] { "[]", """["a","b"]""", """["none"]""", """["a",null]""", "null" })
            Check(UnityTargets.ReadProduct(ProductData(links, avatar, other)) is { Preferred: -1, Selected: -1 },
                "単品の関連先が特定できないときに先頭や部分的な候補を選ばない");
        var keptProduct = UnityTargets.ReadProduct(ProductData("""["b"]""", changedScene, other), chosenProduct);
        Check(keptProduct.Preferred == 1 && keptProduct.Selected == 0,
            "商品で選択した窓は推奨・並び・シーン・パスの表示が変わっても優先");
        Check(UnityTargets.ReadProduct(ProductData("""["b"]""", other), chosenProduct).Selected == -1 &&
            UnityTargets.ReadProduct(ProductData("""["a"]""", avatar), chosenProduct with { Pid = 201 }).Selected == -1,
            "単品の選択後に別の一窓だけが残っても自動では切り替えない");
        Check(UnityTargets.ReadProduct(Read("[" + original + "]")).Selected == 0 &&
            UnityTargets.ReadProduct(Read("[]")).Selected == -1 &&
            UnityTargets.ReadProduct(Instances(registrations, other, avatar)).Selected == -1,
            "旧形式・関連先情報なしの単品は一窓の場合だけ初期選択");
        foreach (var previous in new[] { picked with { Handle = "21" }, picked with { Pid = 201 },
            picked with { ProjectId = "b" }, picked with { Name = "Avatar - MAIN" }, picked with { Version = "2022.3.22f2" } })
            Check(!picked.SameDestination(previous) &&
                UnityTargets.Read(Instances(registrations, avatar), ["mint"], previous).Selected == -1,
                "PID・窓番号の再利用、同名別登録、表記変更、版変更のいずれも再選択");

        static void Reject(string raw)
        {
            var data = Read(raw);
            foreach (bool productOnly in new[] { true, false })
            {
                try { _ = productOnly ? UnityTargets.ReadProduct(data) : UnityTargets.Read(data, []); }
                catch (InvalidOperationException) { continue; }
                throw new InvalidOperationException("壊れた Unity の一覧を受け入れました。");
            }
        }
        foreach (string raw in new[] { "{}", "null", "[null]", "[{}]", """{"instances":false}""",
            """{"instances":[],"instances":[]}""", """{"instances":[],"projects":"?"}""" }) Reject(raw);
        foreach (var handle in new[] { "0", "020", "-1", "+2", "0xFF", " 10", "18446744073709551616" })
            Reject("[" + original.Replace("\"20\"", "\"" + handle + "\"") + "]");
        foreach (var pid in new[] { "0", "-1", "1.5", "\"200\"", "null", "4294967296" })
            Reject("[" + original.Replace("200", pid) + "]");
        foreach (var invalid in new[] {
            original.Replace("\"20\"", "20"), original.Replace("Avatar - Main", " "),
            original.Replace("\"2022.3.22f1\"", "null"), original.Replace("\"scene\":\"\"", "\"scene\":4"),
            original.Insert(1, "\"projectId\":12,"), original.Insert(1, "\"pid\":200,"),
            original.Insert(1, "\"window\":\"20\","), original.Replace("\"project\"", "\"missing\"")
        }) Reject("[" + invalid + "]");
        Reject("[" + original + "," + original.Replace("200", "201") + "]");
        Reject("[" + original + "," + original.Replace("\"20\"", "\"21\"") + "]");

        const string scopedWindow = """{"window":"20","pid":200,"version":"2022.3.22f1","projectId":"a"}""";
        const string registration = """
            {"id":"a","name":"Avatar - Main","version":"2022.3.22f1","state":"ok","running":"open","avatars":[{"id":"mint"}]}
            """;
        const string scoped = "{\"projectStatus\":\"ready\",\"instances\":[" + scopedWindow +
            "],\"projects\":[" + registration + "]}";
        var verified = UnityTargets.Read(Read(scoped), ["mint"], picked);
        Check(verified is { Preferred: 0, Selected: 0 } && verified.Windows[0].Scene == "" &&
            verified.Windows[0].SameDestination(picked) && verified.Windows[0].Name == "Avatar - Main",
            "登録先を照合済みの単一窓なら見出しとシーンを含まない応答でも宛先を復元");
        foreach (string malformed in new[] {
            "[" + scopedWindow + "]",
            scoped.Replace("\"projectStatus\":\"ready\",", ""),
            scoped.Replace("\"ready\"", "\"ambiguous\""),
            scoped.Replace("\"projectId\":\"a\"", "\"projectId\":null"),
            scoped.Replace("\"projectId\":\"a\"", "\"projectId\":\"b\""),
            scoped.Replace(scopedWindow, scopedWindow.Replace("22f1", "22f2")),
            scoped.Replace(scopedWindow, scopedWindow + "," + other.GetRawText()),
            scoped.Replace(scopedWindow, scopedWindow.Insert(1, "\"project\":null,")),
            scoped.Replace(registration, ""),
            scoped.Replace(registration, registration + "," + registration),
            scoped.Replace(registration, registration + "," + registration.Replace("\"a\"", "\"b\"")),
            scoped.Replace("Avatar - Main", " "),
            scoped.Replace("\"open\"", "\"closed\""),
            scoped.Replace("\"ok\"", "\"missing\""),
            scoped.Replace("\"name\":", "\"name\":\"Other\",\"name\":")
        }) Reject(malformed);

        foreach (string[] targets in new[] { Array.Empty<string>(), new[] { "MINT" }, new[] { "" } })
        {
            var fallback = UnityDestination.ForSet(windows, projects, targets);
            Check(fallback.PreferredIndex == -1 && fallback.LinkedProjects.Select(p => p.Id).SequenceEqual(["w","a","b"]),
                "汎用または対象なしのセットでは正常な一覧を保ち、先頭を選ばない");
        }

        int Preferred(params JsonElement[] instances) => UnityDestination.ForProduct(instances, projects, ["a"]).PreferredIndex;
        foreach (var unsafeTarget in new[]
        {
            """{"window":"20","pid":200,"project":"Avatar - Main","version":"2022.3.22f1"}""",
            """{"window":"20","pid":200,"project":"Avatar - Main","projectId":null,"version":"2022.3.22f1"}""",
            """{"window":"20","pid":200,"project":"Avatar","projectId":"a","version":"2022.3.22f2"}""",
            """{"window":"20","pid":200,"projectId":"a","version":""}""",
            """{"window":"20","pid":0,"projectId":"a","version":"2022.3.22f1"}""",
            """{"window":"20","pid":1.5,"projectId":"a","version":"2022.3.22f1"}""",
            """{"window":"","pid":200,"projectId":"a","version":"2022.3.22f1"}""",
            """{"window":"10","pid":200,"projectId":"a","version":"2022.3.22f1"}""",
            """{"window":"20","pid":100,"projectId":"a","version":"2022.3.22f1"}"""
        })
            Check(Preferred(world, Read(unsafeTarget)) == -1, "旧応答、不明・別版・不正・重複した窓は未選択");
        Check(Preferred(avatar, Read("""{"window":"99","pid":900,"projectId":"a","version":"2022.3.22f1"}""")) == -1,
            "一つのプロジェクトに対して複数の Unity がある場合は未選択");

        var duplicate = new UnityProject { Id = "d", Name = "Avatar - Main", State = "ok", Version = "2022.3.22f1" };
        Check(UnityDestination.ForProduct(windows, projects.Append(duplicate), ["a"]).PreferredIndex == -1,
            "関連先以外にも同名・同版のプロジェクトがあれば区別できない");
        duplicate.Version = "2022.3.22f2";
        Check(UnityDestination.ForProduct(windows, projects.Append(duplicate), ["a"]).PreferredIndex == 1,
            "同名でも完全な版が異なる場合は区別できる");
        foreach (var status in new[] { "closed", "maybe", "unknown", "" })
        {
            projects.Single(p => p.Id == "a").Running = status;
            Check(Preferred(world, avatar) == -1, "起動中と断定できないプロジェクトは推奨しない");
        }

        const string startup = """
            {"instances":[], "linkedProjectIds":["a","locked","unknown","noeditor","hidden","sync"],
             "launchProjectIds":["a","b","unknown","noeditor","hidden","sync"],
             "projects":[
              {"id":"a","name":"Avatar","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true,"avatars":[{"id":"lime"}]},
              {"id":"b","name":"Other","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true,"avatars":[{"id":"salt"}]},
              {"id":"locked","name":"Locked","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true,"avatars":[{"id":"mint"}]},
              {"id":"unknown","name":"Unknown","version":"2022.3.22f1","state":"ok","running":"unknown","editorAvailable":true},
              {"id":"noeditor","name":"Unavailable","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":false},
              {"id":"hidden","name":"Hidden","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true,"hidden":true},
              {"id":"sync","name":"Managed","version":"2022.3.22f1","state":"ok","running":"closed","editorAvailable":true,"syncBlocked":true}
             ]}
            """;
        var retry = Read(startup);
        var twoFolders = startup
            .Replace("\"name\":\"Avatar\"", "\"name\":\"Avatar\",\"path\":\"East/Avatar\"")
            .Replace("\"name\":\"Other\"", "\"name\":\"Avatar\",\"path\":\"West/Avatar\"");
        var conflicts = UnityDestination.LaunchOptions(Read(twoFolders), []);
        Check(conflicts.Select(o => o.Project.ProjectFolder).SequenceEqual(["East/Avatar", "West/Avatar"]) &&
            conflicts.All(o => o.Ambiguous && !o.Matches(o.Project)) &&
            UnityDestination.LaunchProjects(Read(twoFolders), []).Length == 0,
            "同名・同版の保存場所を区別して表示し、どちらも起動しない");
        Check(UnityDestination.LaunchOptions(Read(twoFolders), null).Single().Project.Id == "a",
            "同名の別登録を検出しても商品と無関係な候補は出さない");
        var changedVersion = twoFolders.Replace("\"path\":\"West/Avatar\",\"version\":\"2022.3.22f1\"",
            "\"path\":\"West/Avatar\",\"version\":\"2022.3.23f1\"");
        var east = UnityDestination.LaunchOptions(Read(changedVersion), null).Single();
        Check(east.Matches(east.Project) && !east.Matches(conflicts[1].Project) &&
            !UnityDestination.LaunchOptions(Read(changedVersion.Replace("East/Avatar", "Moved/Avatar")), null)
                .Single().Matches(east.Project), "版が異なる同名の候補と起動直前の保存先の変更を区別する");
        var hiddenMatch = Read(changedVersion.Replace("\"path\":\"East/Avatar\"", "\"launchAmbiguous\":true,\"path\":\"East/Avatar\""));
        Check(!UnityDestination.LaunchOptions(hiddenMatch, null).Single().Matches(east.Project) &&
            UnityDestination.LaunchProjects(hiddenMatch, null).Length == 0, "非表示の同名登録を含むホストの判定も尊重する");
        Check(UnityDestination.LaunchOptions(Read(twoFolders.Replace("\"id\":\"b\"", "\"id\":\"a\"")), []).Length == 0,
            "重複した登録 ID を表示しない");
        Check(UnityDestination.LaunchProjects(retry, null).Single().Id == "a",
            "未起動時は商品の関連先でホストが起動候補と認めた案件だけを表示");
        Check(UnityDestination.LaunchProjects(retry, ["salt"]).Single().Id == "b",
            "セットは商品と独立した対象アバターから起動候補を選ぶ");
        Check(UnityDestination.LaunchProjects(retry, ["mint"]).Length == 0,
            "関連先が同期管理中の場合に無関係なプロジェクトを代案にしない");
        Check(UnityDestination.LaunchProjects(retry, []).Select(p => p.Id).SequenceEqual(["a","b"]),
            "汎用セットの候補も起動できるものに限定");
        var ordinary = Read(startup.Insert(1, "\"projectStatus\":\"unknown\","));
        Check(UnityDestination.LaunchProjects(ordinary, null).Single().Id == "a" &&
            UnityDestination.LaunchProjects(ordinary, ["salt"]).Single().Id == "b",
            "商品やセットからの通常操作ではプロジェクト指定専用の状態に依存しない");
        foreach (string invalid in new[]
        {
            startup.Replace("launchProjectIds", "unknownIds"),
            startup.Replace("linkedProjectIds", "unknownIds"),
            startup.Replace("\"instances\":[]", "\"instances\":[{}]"),
            startup.Replace("\"instances\":[]", "\"instances\":null"),
            startup.Replace("\"name\":\"Other\"", "\"name\":\"Avatar\"")
        })
            Check(UnityDestination.LaunchProjects(Read(invalid), null).Length == 0,
                "古いホスト、起動状況の変化、同名・同版の候補がある場合は起動操作を出さない");
    }
}
