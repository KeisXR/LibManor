using System;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class SingleLocalShortcutTests
{
    internal static void Run()
    {
        static void Check(bool ok, string description)
        {
            if (!ok) throw new InvalidOperationException(description);
        }
        static bool Supported(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        var active = new AssetFile { Name = "Coat.zip", Variation = "赤 通常版", Bytes = 42, Status = "保存済み" };
        var item = new Asset
        {
            Id = "42", FileDetails = [active,
                new() { Name = "Readme.txt", Status = "保存済み" },
                new() { Name = "Lite.zip", Status = "未取得" }]
        };
        using var listing = JsonDocument.Parse("""
            [
              {"file":"Coat.zip","variation":" 赤  通常版 ","path":"D:/Coat.zip","verifiedBytes":42,"stamp":"1","canUnityOpen":true},
              {"file":"Coat.zip","variation":"青","path":"D:/Coat.zip","verifiedBytes":42},
              {"file":"Coat.zip","variation":"赤 通常版","path":"D:/Coat.zip","verifiedBytes":91},
              {"file":"Coat.zip","variation":"赤 通常版","path":"D:/Coat.zip"},
              {"file":"Lite.zip","variation":"軽量版","path":"","copyAllowed":true,"remotePath":"Z:/Lite.zip"},
              {"file":"Other.zip","variation":"赤 通常版","path":"D:/Other.zip","verifiedBytes":42},
              {"file":"Coat.zip","variation":"赤 通常版","remotePath":"Z:/Coat.zip","verifiedBytes":42},
              {"file":"Coat.zip","variation":"青","remotePath":"Z:/Coat.zip","verifiedBytes":42},
              {"file":"Coat.zip","variation":"赤 通常版","remotePath":"Z:/Coat.zip","verifiedBytes":91}
            ]
            """);
        var rows = listing.RootElement;
        var scope = new ExplorerShortcut(item, Supported);
        Check(!scope.SharedName && !scope.ChangedSingleLocal(rows[0]), "版と容量が同じなら直接開く");
        Check(scope.NeedsRemote([rows[0], rows[4]]) && !scope.ChangedSingleLocal(rows[4]),
            "通常の一覧でも未取得の別名はリモート候補に残す");
        Check(scope.ChangedSingleLocal(rows[1]) && scope.ChangedSingleLocal(rows[2]) &&
            scope.ChangedSingleLocal(rows[3]) && scope.ChangedSingleLocal(rows[5]),
            "別の版、容量の変更・確認不能、名前の変更は新しい選択が必要");
        var set = new ExplorerShortcut(item, Supported, recorded: ["Coat.zip"]);
        Check(!set.ChangedSingleLocal(rows[1]) && !set.ChangedSetFile(rows[0]) && set.ChangedSetFile(rows[1]) && set.ChangedSetFile(rows[2]) &&
            set.ChangedSetFile(rows[3]) && set.ChangedSetFile(rows[5]),
            "セットの単一指定でも表示した版・既知の容量・名前を照合する");
        var duplicate = UnitySourceChoice.From([rows[0], rows[1]], [rows[0]]);
        Check(duplicate is [{ SharedName: true }] && !set.IsOnlySharedFile([rows[0], rows[1]], rows[0]),
            "指定名に別版が増えたときは保存済みが1件でも版を選び直す");
        active.Bytes = null;
        Check(scope.ChangedSingleLocal(rows[3]) && !new ExplorerShortcut(item, Supported).ChangedSingleLocal(rows[3]),
            "表示時点で確認済みの容量だけを保持する");
        Check(set.ChangedSetFile(rows[3]) && !new ExplorerShortcut(item, Supported, recorded: ["Coat.zip"]).ChangedSetFile(rows[3]),
            "セットでも表示時点で未確認の容量だけなら選び直しは不要");
        item.FileDetails[2].Status = "保存済み";
        Check(!new ExplorerShortcut(item, Supported).ChangedSingleLocal(rows[1]), "複数の候補は選択画面に任せる");
        var named = new ExplorerShortcut(item, Supported, recorded: ["Coat.zip"]);
        Check(!named.ChangedSetFile(rows[0]) && named.ChangedSetFile(rows[1]),
            "指定外に別の保存済みファイルがあっても指定した1件だけを照合する");
        item.FileDetails[2] = new() { Name = "COAT.zip", Status = "未取得" };
        Check(new ExplorerShortcut(item, Supported).SharedName, "大文字小文字だけが違う名前も明示的に選択する");
        Check(new ExplorerShortcut(item, Supported, recorded: ["Coat.zip"]).ChangedSetFile(rows[0]),
            "大文字小文字だけが違う複数の登録を指定の1版と見なさない");
        var remote = new ExplorerShortcut(new Asset { FileDetails =
            [new() { Name = "Coat.zip", Status = "未取得", Variation = "赤 通常版", Bytes = 42 }] },
            Supported, recorded: ["Coat.zip"]);
        Check(!remote.ChangedSetFile(rows[6]) && remote.ChangedSetFile(rows[7]) && remote.ChangedSetFile(rows[8]),
            "リモートで選べる指定名1件も再取得した版と容量で判定する");
        using var siblings = JsonDocument.Parse("""
            [
              {"file":"Palette.zip","variation":"青","path":"B","stamp":"new"},
              {"file":"Palette.zip","variation":"黄","path":"Y"},
              {"file":"Other.zip","variation":"赤","path":"O"},
              {"file":"Palette.zip","variation":"赤","path":"R"}
            ]
            """);
        var editions = new AssetFile
        {
            Name = "Palette.zip", SharedVariations = ["赤", "青"],
            SharedEditions = [new() { Variation = "赤", Status = "保存済み" }, new() { Variation = "青", Status = "保存済み" }]
        }.Editions();
        var (red, blue) = (editions[0], editions[1]);
        var listingNow = siblings.RootElement.EnumerateArray().ToArray();
        var previous = ExplorerEntry.MenuEditions(listingNow, red, [red, blue]);
        Check(previous.Length == 2 && previous[0].Text("path") == "R" && previous[1].Text("stamp") == "new",
            "戻るとメニューの版だけを元の順序で再取得");
        bool stopped = false;
        try { ExplorerEntry.MenuEditions(listingNow[1..], red, [red, blue]); }
        catch (InvalidOperationException) { stopped = true; }
        Check(stopped, "版が消えたら別の版に差し替えない");
        OfflineLocalFile();
        OfflinePicker();
        SavedMenuReturn();
        SavedRowChoices();
        Console.WriteLine("Single local shortcut OK");
    }

    private static void OfflinePicker()
    {
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        var twin = new AssetFile
        {
            Name = "Twin.zip", Status = "保存済み", SharedVariations = ["金", "銀"],
            SharedEditions = [new() { Variation = "金", Status = "保存済み", Bytes = 42 },
                new() { Variation = "銀", Status = "保存済み", Bytes = 42 }]
        };
        var missing = new AssetFile { Name = "Lite.zip", Status = "未取得" };
        var product = new Asset { Files = [twin.Name, missing.Name], FileDetails = [twin, missing] };
        var displayed = ExplorerLabels.SavedUnityChoices(product, Zip, false)!;
        var preview = ExplorerLabels.LocalShortcut.Read(product, Zip);
        foreach (var status in new[] { "", "pending", "offline", "unity" })
            if (preview.ForStatus(status) != new ExplorerLabels.LocalShortcut(null, displayed) || displayed.Count != 2)
                throw new InvalidOperationException("リモート照会中も応答後も手元の 2 版から選べる");
        var local = ExplorerShortcut.ForSavedPicker(product, Zip, displayed);
        const string source = """
            [
              {"file":"Twin.zip","variation":"金","saved":true,"sharedLocal":true,"verifiedBytes":42,"canUnityOpen":true,"path":"D:/Twin.zip","stamp":"A"},
              {"file":"Twin.zip","variation":"銀","saved":true,"sharedLocal":true,"verifiedBytes":42,"canUnityOpen":true,"path":"D:/Twin.zip","stamp":"A"},
              {"file":"Lite.zip","copyAllowed":true,"saved":false}
            ]
            """;
        using var doc = JsonDocument.Parse(source);
        var rows = doc.RootElement.EnumerateArray().ToArray();
        local.CheckSavedPicker(rows);
        var menu = ExplorerLabels.RowMenuFiles(product, [], Zip, displayed);
        var scope = ExplorerShortcut.ForSavedMatches(product, Zip, menu);
        scope.CheckSavedPicker(rows);
        if (menu.Length != 2 || menu[0].Variation != "金" || menu[1].Variation != "銀" ||
            scope.RowMenuIndex(rows, [rows[0]], menu[1]) != -1)
            throw new InvalidOperationException("同じパスを参照する版の選択では確認画面を残す");
        var split = System.Text.Json.Nodes.JsonNode.Parse(source)!.AsArray();
        split[0]!["sharedLocal"] = false;
        split[1]!["sharedLocal"] = false;
        split[1]!["path"] = "D:/Silver/Twin.zip";
        using var separate = JsonDocument.Parse(split.ToJsonString());
        var reordered = separate.RootElement.EnumerateArray().Reverse().ToArray();
        var sources = scope.Local(ProjectTransfer.Sources(reordered));
        scope.CheckSavedPicker(reordered);
        if (scope.RowMenuIndex(reordered, sources, menu[1]) != 0 || scope.RowMenuIndex(reordered, sources, menu[0]) != 1)
            throw new InvalidOperationException("一覧の順序が変わっても選択した版を使う");
        Reject(() => scope.RowMenuIndex(reordered, sources, missing));
        Reject(() => scope.RowMenuIndex(reordered, sources[1..], menu[1]));
        if (!local.SavedPicker || local.NeedsRemote(rows) || local.ReviewRemote(rows) ||
            !new ExplorerShortcut(product, Zip).NeedsRemote(rows) ||
            local.Local(SharedLocalFile.Choices(rows, ProjectTransfer.Sources(rows))).Length != 1 ||
            local.IsOnlySharedFile(rows, rows[0]))
            throw new InvalidOperationException("同じ保存先でも手元の候補を確認して選ぶ。未取得の版を照会しない");
        static void Reject(Action run)
        {
            try { run(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("変わった版を選択できてしまう");
        }
        Reject(() => local.CheckSavedPicker(rows[1..]));
        foreach (var change in new[] { source.Replace("42", "43"), source.Replace("銀", "銅"),
            source.Replace("true,\"sharedLocal\"", "false,\"sharedLocal\"") })
        {
            using var changed = JsonDocument.Parse(change);
            Reject(() => local.CheckSavedPicker(changed.RootElement.EnumerateArray().ToArray()));
        }
        twin.SharedEditions[1].Status = "未取得";
        if (ExplorerLabels.RowMenuFiles(product, [], Zip, displayed).Length != 0)
            throw new InvalidOperationException("件数が変わったメニューは出さない");
        Reject(() => ExplorerShortcut.ForSavedPicker(product, Zip, displayed));
        local.CheckSavedPicker(rows);
    }

    private static void OfflineLocalFile()
    {
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        // Same-name folder and local ZIP, as in avatar-hero --explorer --remote-archive.
        var cape = new AssetFile { Name = "Cape_Colors.zip", Variation = "ブルー・コーラル", Status = "保存済み", Bytes = 42 };
        var lite = new AssetFile { Name = "Cape_Lite.zip", Variation = "軽量版", Status = "未取得" };
        var notes = new AssetFile { Name = "README.txt", Status = "保存済み" };
        var product = new Asset { Files = [cape.Name, lite.Name, notes.Name], FileDetails = [notes, lite, cape],
            Saved = true, Missing = true, FolderNames = [cape.Name] };
        var selected = ExplorerEntry.OfflineLocalFile(product, Zip)
            ?? throw new InvalidOperationException("同名フォルダと資料は手元の Unity 候補に数えない");
        var preview = ExplorerLabels.LocalShortcut.Read(product, Zip);
        foreach (var status in new[] { "", "pending", "offline", "unity" })
            if (preview.ForStatus(status) is not { File.Name: "Cape_Colors.zip", Choices: null })
                throw new InvalidOperationException("初回の行表示から共有先の応答後まで同じ ZIP を開く");
        if (preview.ForStatus("missing") != default || preview.ForStatus("remote") != default)
            throw new InvalidOperationException("共有先に Unity 候補がなければ通常の操作に戻す");
        var scope = new ExplorerShortcut(product, Zip, selected.Name, source: FileMenuSource.Local, offered: [lite.Name])
            { DirectMatch = selected };
        using var json = JsonDocument.Parse("""
            [
              {"file":"Cape_Colors.zip","variation":"ブルー・コーラル","path":"C:/Cape_Colors.zip","stamp":"a","canUnityOpen":true,"verifiedBytes":42},
              {"file":"Cape_Lite.zip","variation":"軽量版","path":"","copyAllowed":true},
              {"file":"Cape_Colors.zip","variation":"ブルー・コーラル","path":"C:/Cape_Colors.zip","stamp":"b","canUnityOpen":true,"verifiedBytes":51}
            ]
            """);
        var rows = json.RootElement;
        scope.CheckDirectMatch([rows[0]]);
        if (scope.NeedsRemote([rows[0], rows[1]]) || scope.ReviewRemote([rows[0], rows[1]]) ||
            scope.ChangedSingleLocal(rows[0]) || !scope.ChangedSingleLocal(rows[2]))
            throw new InvalidOperationException("手元を指定した場合は共有先を待たずに登録と容量を再確認する");

        void Reject(string reason)
        {
            if (ExplorerEntry.OfflineLocalFile(product, Zip) != null) throw new InvalidOperationException(reason);
        }
        foreach (var status in new[] { "保存済み", "一部あり", "情報なし" })
        {
            lite.Status = status;
            Reject("別の候補や不明な状態がある場合は絞り込まない");
        }
        lite.Status = "未取得";
        lite.SharedVariations = ["昼", "夜"];
        Reject("未取得の同名版も明示的に選ぶ");
        lite.SharedVariations = [];
        cape.SharedEditions = [new() { Variation = "旧版" }];
        Reject("版の表示情報が欠けた登録を使わない");
        cape.SharedEditions = [];
        cape.Bytes = null;
        Reject("手元の容量が不明なら再確認");
        cape.Bytes = 42;
        product.Files = [cape.Name, notes.Name];
        Reject("一覧の名前が欠けている");
        product.Files = [cape.Name, lite.Name, "Other.zip"];
        Reject("配布ファイルの状態が欠けている");
        product.Files = [cape.Name, lite.Name, "CAPE_COLORS.zip"];
        product.FileDetails = [cape, lite, new() { Name = "CAPE_COLORS.zip", Status = "未取得" }];
        Reject("大文字小文字だけの違いは判別しない");
        product.Files = [cape.Name, notes.Name];
        product.FileDetails = [cape, notes];
        Reject("未取得の別名がなければ従来のボタン");
        cape.Name = "Other.zip";
        cape.Variation = "別版";
        cape.Bytes = 51;
        cape.Status = "未取得";
        if (selected is not { Name: "Cape_Colors.zip", Variation: "ブルー・コーラル", Bytes: 42, Status: "保存済み" })
            throw new InvalidOperationException("一覧の更新で表示済みの候補を差し替えない");
    }

    private static void SavedRowChoices()
    {
        var twins = new AssetFile
        {
            Name = "Twin.zip", Status = "保存済み", SharedVariations = ["金", "銀"],
            SharedEditions = [new() { Variation = "金", Status = "保存済み" }, new() { Variation = "銀", Status = "保存済み" }]
        };
        var item = new Asset { FileDetails = [twins, new() { Name = "Coat.zip", Status = "保存済み" },
            new() { Name = "Other.zip", Status = "保存済み" }, new() { Name = "Lite.zip", Status = "未取得" }] };
        AssetFile[] Pick(string[] names, string[]? folders = null, bool variation = false)
        {
            var match = new LibrarySearch.Product(item, null, false, 1, names, folders ?? [], variation);
            return ExplorerEntry.SavedRowChoices(item, ExplorerEntry.From(match), name => name.EndsWith(".zip", StringComparison.Ordinal));
        }
        if (!Pick(["Twin.zip"]).Select(f => f.Variation).SequenceEqual(["金", "銀"]) ||
            !Pick(["Coat.zip", "Twin.zip"]).Select(f => f.Name).SequenceEqual(["Coat.zip", "Twin.zip", "Twin.zip"]))
            throw new InvalidOperationException("一覧では検索に一致した保存済みのファイルと版だけを直接選べる");
        ExplorerLabels.UnityChoices? Label(string[] names, string[]? folders = null) =>
            ExplorerLabels.MatchedUnityChoices(item,
                ExplorerEntry.From(new LibrarySearch.Product(item, null, false, 1, names, folders ?? [], false)),
                name => name.EndsWith(".zip", StringComparison.Ordinal));
        if (Label(["Coat.zip", "Twin.zip"]) is not { Count: 3, Caption: "Unity 3件 ›" } matchLabel ||
            !matchLabel.Hint.EndsWith("Coat.zip\n金　Twin.zip\n銀　Twin.zip") || matchLabel.Hint.Contains("Other.zip") ||
            Label(["Twin.zip"], ["Folder"]) != null || Label(["Coat.zip"]) != null ||
            Label(["Twin.zip", "Lite.zip"]) != null)
            throw new InvalidOperationException("一致した選択候補だけを数え、通常のファイルメニューには件数を付けない");
        if (Pick(["Twin.zip"], ["Folder"]).Length != 0 || Pick(["Twin.zip", "Lite.zip"]).Length != 0 ||
            Pick(["Twin.zip", "Notes.txt"]).Length != 0 || Pick(["Twin.zip"], variation: true).Length != 0)
            throw new InvalidOperationException("絞り込んだ版やフォルダ・未取得・非対応の一致をメニューから落とさない");
        twins.SharedEditions[0].Status = "未取得";
        if (Pick(["Twin.zip", "Coat.zip"]).Length != 0)
            throw new InvalidOperationException("版ごとの保存状況が揃っていない場合はメニューを維持する");
    }

    private static void SavedMenuReturn()
    {
        var coat = new AssetFile { Name = "Coat.zip", Variation = "通常", Status = "保存済み", Bytes = 42 };
        var palette = new AssetFile
        {
            Name = "Palette.zip", Status = "一部あり", SharedVariations = ["赤", "青", "黄"],
            SharedEditions = [new() { Variation = "赤", Status = "保存済み" },
                new() { Variation = "青", Status = "保存済み" }, new() { Variation = "黄", Status = "未取得" }]
        };
        var product = new Asset { FileDetails = [coat, palette, new() { Name = "Other.zip", Status = "未取得" }] };
        ExplorerEntry[] Entries(string[] names, string[]? folders = null, bool variation = false) =>
            ExplorerEntry.From(new LibrarySearch.Product(product, null, false, 1, names, folders ?? [], variation));
        var row = Entries(["Palette.zip"]);
        var saved = ExplorerEntry.SavedRowChoices(product, row, Zip);
        if (!saved.Select(f => f.Variation).SequenceEqual(["赤", "青"]) ||
            ExplorerLabels.MatchedUnityChoices(product, row, Zip) is not { Count: 2, Caption: "Unity 2件 ›" } label ||
            ExplorerLabels.MatchedUnityChoices(product, saved) != label ||
            !label.Hint.EndsWith("赤　Palette.zip\n青　Palette.zip") || label.Hint.Contains("黄"))
            throw new InvalidOperationException("同名の版が一部未取得でも一覧から保存済みの版だけを直接選べる");
        // registerFiles links the physical filename, so load can report
        // saved on the aggregate even when only two of three editions exist.
        palette.Status = "保存済み";
        var registered = Entries(["Palette.zip"]);
        if (!ExplorerEntry.SavedRowChoices(product, registered, Zip).Select(f => f.Variation).SequenceEqual(["赤", "青"]) ||
            ExplorerLabels.MatchedUnityChoices(product, registered, Zip) is not { Count: 2 })
            throw new InvalidOperationException("登録でファイル名が保存済みになっても保存済みの版だけを選べる");
        if (ExplorerEntry.SavedRowChoices(product, Entries(["Palette.zip", "Coat.zip"]), Zip).Length != 0 ||
            ExplorerEntry.SavedRowChoices(product, Entries(["Palette.zip"], ["Folder"]), Zip).Length != 0 ||
            ExplorerEntry.SavedRowChoices(product, Entries(["Palette.zip"], variation: true), Zip).Length != 0)
            throw new InvalidOperationException("一部未取得の版に別の一致が混ざる場合や版名検索ではメニューを維持する");
        var offered = ExplorerEntry.SavedMenuFiles(product, ["Coat.zip", "Palette.zip"]);
        var siblings = palette.Editions().Where(f => f.Status == "保存済み").ToArray();
        var flyout = ExplorerEntry.SavedMenuFiles(product, ["Coat.zip", "Palette.zip"], siblings.ToLookup(f => f.Name));
        // One named edition alongside a different ZIP must also offer Back.
        palette.SharedEditions[1].Status = "未取得";
        var red = palette.Editions().Single(f => f.Status == "保存済み");
        var named = ExplorerEntry.SavedMenuFiles(product, ["Palette.zip"], new[] { red }.ToLookup(f => f.Name));
        if (named is not [{ IsEdition: true }] || !ReferenceEquals(named[0], red) ||
            ExplorerLabels.SavedMenuLabel(named[0]) != ("赤　Palette.zip", "赤　Palette.zip"))
            throw new InvalidOperationException("保存済みが 1 版だけならその版と元のファイル名を直接指定できる");
        var longName = new AssetFile { Name = "1234567\U0001F9D1\u200D\U0001F3A8_Wardrobe_2026_v12.unitypackage", Variation = "\u202e" };
        var (caption, full) = ExplorerLabels.SavedMenuLabel(longName);
        if (full != longName.Name || caption != "1234567\U0001F9D1\u200D\U0001F3A8…12.unitypackage" || longName.Variation != "\u202e")
            throw new InvalidOperationException("長い保存名は文字の途中で切らず版番号と拡張子を残し、元データは変更しない");
        var single = ExplorerEntry.SavedMenuFiles(product, ["Palette.zip", "Coat.zip"],
            new[] { red }.ToLookup(f => f.Name));
        if (flyout.Length != 3 || !flyout.Contains(siblings[0]) || !flyout.Contains(siblings[1]) ||
            single.Length != 2 || !ReferenceEquals(single[0], red) || single[1].Name != coat.Name)
            throw new InvalidOperationException("版のボタンと同じ候補を含むメニュー全体を保持する");
        palette.SharedEditions[1].Status = "保存済み";
        coat.Variation = "変更後";
        palette.SharedEditions[2].Status = "保存済み";
        const string files = """
            [
              {"file":"Palette.zip","variation":"黄","saved":false,"copyAllowed":true},
              {"file":"Other.zip","saved":true,"canUnityOpen":true,"path":"D:/Other.zip","stamp":"X"},
              {"file":"Palette.zip","variation":"青","saved":true,"canUnityOpen":true,"path":"D:/Blue.zip","stamp":"B"},
              {"file":"Coat.zip","variation":"通常","downloadId":"123","saved":true,"verifiedBytes":42,"canUnityOpen":true,"path":"D:/Coat.zip","stamp":"C"},
              {"file":"Palette.zip","variation":"赤","saved":true,"canUnityOpen":true,"path":"D:/Red.zip","stamp":"R"}
            ]
            """;
        using var before = JsonDocument.Parse(files);
        using var now = JsonDocument.Parse(files.Replace("false,\"copyAllowed\":true", "true,\"canUnityOpen\":true,\"path\":\"D:/Yellow.zip\",\"stamp\":\"Y\""));
        var original = before.RootElement.EnumerateArray().ToArray();
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        var rowPicker = ExplorerShortcut.ForSavedMatches(product, Zip, saved);
        rowPicker.CheckSavedPicker(original);
        if (rowPicker.NeedsRemote(original) ||
            !rowPicker.Local(ProjectTransfer.Sources(original)).Select(f => f.Text("stamp")).Order().SequenceEqual(["B", "R"]))
            throw new InvalidOperationException("一覧から選択した版に別名のファイルやリモートの版を混ぜない");
        var shown = new Asset { FileDetails = [
            new() { Name = "Coat.zip", Variation = "通常", Status = "保存済み", Bytes = 42 },
            new() { Name = "Other.zip", Status = "保存済み" }, palette] };
        ExplorerEntry[] hits = [new("Palette.zip", false, "版を確認", true),
            new("Coat.zip", false, "保存済み", false), new("Other.zip", true, "登録済み", false),
            new("Readme.txt", false, "保存済み", false), new("Remote.zip", false, "未取得", false)];
        var matches = ExplorerEntry.SavedMatches(shown, hits, Zip, siblings.ToLookup(f => f.Name));
        var picker = ExplorerShortcut.ForSavedMatches(shown, Zip, matches);
        picker.CheckSavedPicker(original);
        if (matches.Length != 3 || !ReferenceEquals(matches[0], siblings[0]) ||
            !ReferenceEquals(matches[1], siblings[1]) || matches[2].Name != "Coat.zip" ||
            !picker.SavedPicker || picker.NeedsRemote(original) ||
            !picker.Local(ProjectTransfer.Sources(original)).Select(f => f.Text("stamp")).Order().SequenceEqual(["B", "C", "R"]) ||
            !ExplorerEntry.ReturnSavedMenu(original, now.RootElement, matches).Select(f => f.Text("stamp")).SequenceEqual(["R", "B", "C"]))
            throw new InvalidOperationException("検索に一致した手元の配布ファイルだけを選択・再表示する");
        bool rejected = false;
        try { picker.CheckSavedPicker(now.RootElement.EnumerateArray().ToArray()); }
        catch (InvalidOperationException) { rejected = true; }
        if (!rejected) throw new InvalidOperationException("メニューにない保存済みの版を検出して選択を中止する");
        var restored = ExplorerEntry.ReturnSavedMenu(original, now.RootElement, offered);
        var fromEdition = ExplorerEntry.ReturnSavedMenu(original, now.RootElement, flyout);
        var fromSingle = ExplorerEntry.ReturnSavedMenu(original, now.RootElement, single);
        if (!fromEdition.Select(f => f.Text("stamp")).SequenceEqual(["C", "R", "B"]) ||
            !fromSingle.Select(f => f.Text("stamp")).SequenceEqual(["R", "C"]))
            throw new InvalidOperationException("選んだ版以外の ZIP に戻れるが、表示対象外・後から保存した版は含めない");
        var previous = ExplorerEntry.MenuEditions(original, siblings[0], siblings);
        var editions = ExplorerEntry.ReturnSavedMenu(previous, now.RootElement, siblings);
        if (!restored.Select(f => f.Text("stamp")).SequenceEqual(["C", "R", "B"]) ||
            !editions.Select(f => f.Text("stamp")).SequenceEqual(["R", "B"]))
            throw new InvalidOperationException("戻ると表示済みの名前と保存済みの版だけを元の順序で再取得する");

        void Reject(string oldValue, string replacement)
        {
            using var changed = JsonDocument.Parse(files.Replace(oldValue, replacement));
            try { ExplorerEntry.ReturnSavedMenu(original, changed.RootElement, flyout); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("保存済みファイルの変更を検出できませんでした " + replacement);
        }
        Reject("123", "124");
        Reject("通常", "別の版");
        Reject("Coat.zip", "Renamed.zip");
        Reject("D:/Red.zip", "D:/Replacement.zip");
        Reject("\"B\"", "\"new\"");
        Reject("42", "52");
        Reject("\"saved\":true", "\"saved\":false");
        Reject("\"canUnityOpen\":true", "\"canUnityOpen\":false");
        Reject("\"path\":\"D:/Blue.zip\"", "\"path\":\"\",\"remotePath\":\"Z:/Blue.zip\"");
    }
}
