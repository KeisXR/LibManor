using System;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using LibManor;

internal static class SearchChecks
{
    public static async Task Stages()
    {
        var search = new LibrarySearch("星");
        var state = new LibraryState
        {
            Items = [new() { Id = "1", Title = "ケープ", Files = ["星.zip","雪.zip"] }, new() { Id = "2", Title = "月" }],
            Worlds = [new() { Id = "3", Title = "星" }]
        };
        using var doc = JsonDocument.Parse("""[{"descriptions":["1","2"],"folders":[],"files":[]}]""");
        var full = doc.RootElement;
        var pending = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        var first = new TaskCompletionSource<LibrarySearch.Result>(TaskCreationOptions.RunContinuationsAsynchronously);
        var lookup = search.FindInStages(state, pending.Task, first.SetResult, default);
        var local = await first.Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (lookup.IsCompleted || local.Items is not [{ File: "星.zip" }] || local.Worlds.Length != 1)
            throw new InvalidOperationException("手元の一致は全文検索の前に表示");
        pending.SetResult(full);
        var (found, partial) = await lookup;
        if (partial || found.Items is not [{ File: "星.zip" }, { Description: true }] ||
            LibrarySearch.SameRows(local, found)) throw new InvalidOperationException("全文一致の追加とファイル範囲を確認");
        var fast = await search.FindInStages(state, Task.FromResult(full), _ => throw new Exception("二重表示"), default);
        if (!LibrarySearch.SameRows(found, fast.Found)) throw new InvalidOperationException("高速応答でも同じ結果");
        var failure = await search.FindInStages(state, Task.FromException<JsonElement>(new System.IO.IOException()), null, default);
        if (!failure.Partial || !LibrarySearch.SameRows(local, failure.Found)) throw new InvalidOperationException("失敗時も手元の結果を利用");
        using var cancel = new CancellationTokenSource();
        cancel.Cancel();
        try
        {
            await search.FindInStages(state, Task.FromResult(full), _ => throw new Exception("取消後の表示"), cancel.Token);
            throw new InvalidOperationException("取り消した検索が完了");
        }
        catch (OperationCanceledException) when (cancel.IsCancellationRequested) { }
        Console.WriteLine("Incremental library search OK");
    }

    public static void Run()
    {
        static void Check(bool value, string label)
        {
            if (!value) throw new InvalidOperationException(label);
        }

        static string[] ImportTargets(string query)
        {
            var search = new LibrarySearch(query);
            return LibrarySearch.ImportLocations.Where(entry => search.Matches($"{entry.Title} {entry.Path} {entry.Keywords}"))
                .Select(entry => entry.Key).ToArray();
        }
        Check(ImportTargets("無料　ＵＲＬ") is ["import-free-product"], "無料URLの追加へ移動");
        Check(ImportTargets("ｲﾝﾎﾟｰﾄ　未紐付け") is ["import-unlinked-files"], "未照合のファイルを従来の表記でも検索");
        Check(ImportTargets("管理 除外を解除") is ["import-exclusions"], "除外管理へ移動");
        Check(ImportTargets("管理・詳細 json") is ["import-json"], "管理・詳細のJSON読み込みへ移動");
        Check(ImportTargets("すきゃん") is ["import-existing-files"], "手元のファイルを検索");
        Check(ImportTargets("無料 管理・詳細").Length == 0, "異なる移動先の語は結合しない");
        Check(ImportTargets("内蔵ブラウザ").Length == 0, "廃止対象の機能は候補に出さない");
        static string[] SettingKeys(string query)
        {
            var search = new LibrarySearch(query);
            return LibrarySearch.SettingLinks.Where(link => search.Matches($"{link.Title} {link.Keywords}"))
                .Select(link => link.Key).ToArray();
        }
        Check(LibrarySearch.SettingLinks.DistinctBy(link => link.Key).Count() == LibrarySearch.SettingLinks.Length,
            "設定内の移動先が重複しない");
        Check(SettingKeys("ＭＣＰ　ＰＲＯＤＵＣＴ＿ＦＩＬＥＳ") is ["agent-perm-files"], "ファイル閲覧権限をツール名で検索");
        Check(SettingKeys("Unity 導入済み") is ["agent-perm-unity-project"], "閲覧と Unity へのインポートを区別");
        Check(SettingKeys("１日１回　更新確認") is ["asset-updates-auto"], "自動確認を頻度で検索");
        Check(SettingKeys("更新確認　商品を選択") is ["asset-updates-add"], "個別対象の選択を検索");
        Check(SettingKeys("Unity 拡張 作り直す") is ["unity-bridge-code"], "Unity の接続コードを検索");
        Check(SettingKeys("リモートへ自動同期").Length == 0, "未実装のリモート自動コピーを出さない");
        var genres = new LibraryState { AssetGenres = ["衣装", "髪型"], WorldGenres = ["Skybox"] };
        Check(LibrarySearch.GenreLocations(genres, false).Select(g => g.Title).SequenceEqual(
            ["衣装", "髪型", "無料", "ジャンル未設定"]), "商品がゼロでもジャンルを一覧と同じ順序で検索できる");
        genres.Items = [new() { Id = "1", Genre = "手作り" }, new() { Id = "2", Genre = "未分類" },
            new() { Id = "3", Genre = "手作り" }, new() { Id = "4", Genre = "無料" }];
        genres.Worlds = [new() { Id = "5", Genre = "Skybox" }];
        var locations = LibrarySearch.GenreLocations(genres, false).ToArray();
        Check(locations.Select(g => g.Genre).SequenceEqual(["衣装", "髪型", "無料", "未分類", "手作り"]),
            "既存の独自ジャンルを重複なく末尾に残す");
        var browse = new Workspace();
        browse.Update(genres);
        browse.ApplyFilters("衣装", "a", "検索語", AssetScope.Missing);
        browse.ApplyFilters(locations.Single(g => g.Title == "ジャンル未設定").Genre);
        Check(browse.Visible is [{ Id: "2" }] && browse.Query == "" && browse.Avatar == "" && browse.Scope == AssetScope.All,
            "「ジャンル未設定」は一覧の「未分類」だけを残し、以前の絞り込みを解除する");
        browse.ApplyFilters("髪型");
        Check(browse.Visible.Length == 0, "空のジャンルでは別の商品の一覧を表示しない");
        browse.ResetFilters();
        Check(browse.Visible.Length == 4, "空のジャンルからすべてのアセットに戻れる");
        browse.OpenWorlds();
        var worldLocations = LibrarySearch.GenreLocations(genres, true).ToArray();
        browse.ApplyFilters(worldLocations.First().Genre);
        Check(worldLocations.Length == 3 && browse.Visible is [{ Id: "5" }], "ワールドのジャンルでワールドだけを表示する");
        var state = new LibraryState
        {
            Avatars = [new() { Name = "白", Body = "共通", Id = "a", Aliases = ["しろ"] },
                new() { Name = "黒", Id = "b", Aliases = ["くろ"] }],
            Items = [new() { Id = "1", Title = "海の服", Files = ["Dress.zip"],
                Coverage = new() { Linked = ["a", "b"], Eligible = ["a"] } },
                new() { Id = "2", Title = "別の服", Coverage = new() }],
            Worlds = [new() { Id = "3", Title = "海の家", Files = ["Beach.unitypackage"], Coverage = new() }],
            Sets = [new() { Id = "s", Name = "旅行", AvatarIds = ["a"], Ids = ["1", "3", "missing"] },
                new() { Id = "other", Name = "別のセット", Ids = ["2"] }]
        };
        state.PrepareLive();
        Check(new LibrarySearch("　 ").Find(state).Items.Length == 0, "空検索");
        Check(new LibrarySearch("ｼﾛ 服").Find(state).Items.Single().Asset.Id == "1", "購入版の別名で検索");
        Check(new LibrarySearch("くろ").Find(state).Items.Length == 0, "購入版に含まれない別名を除外");
        var explorer = new Workspace();
        explorer.Update(state);
        explorer.Query = "ｼﾛ 服";
        Check(explorer.Visible is [{ Id: "1" }] && explorer.MatchFor(state.Items[0]) == null,
            "一覧も対応する版の別名で絞り込む。別名だけでファイルを指定しない");
        explorer.Query = "しろ ＤＲＥＳＳ";
        Check(explorer.MatchFor(explorer.Visible.Single()) is { File: "Dress.zip" },
            "アバターの別名とファイル名で該当するファイルだけを残す");
        explorer.Query = "くろ";
        Check(explorer.Visible.Length == 0, "対応表にあっても購入した版にないアバターを一覧の検索に含めない");
        var multi = new Asset { Coverage = new() { Linked = ["b"], Eligible = ["b", "a"] } };
        Check(ExplorerLabels.OtherAvatars(state, multi) is [{ Id: "a" }] &&
            ExplorerLabels.OtherAvatars(state, state.Items[0]).Length == 0,
            "先頭は既存のリンク、残りは対応版の ID から選ぶ");
        explorer.Query = "服";
        explorer.Select("1");
        explorer.Avatar = state.KeyFor(ExplorerLabels.OtherAvatars(state, multi).Single());
        Check(explorer.Visible is [{ Id: "1" }] && explorer.Query == "服" && explorer.IsSelected("1"),
            "別の対応先を選んでも一覧の検索語と一致する商品の選択が残る");
        explorer.Avatar = "";
        Check(explorer.Visible.Length == 2 && explorer.Query == "服" && explorer.IsSelected("1"),
            "対応先の絞り込みだけを解除");
        multi.Coverage.Generic = true;
        Check(ExplorerLabels.OtherAvatars(state, multi).Length == 0, "汎用品では別の対応先を出さない");
        multi.Coverage.Generic = false;
        multi.Coverage.Unset = ["b"];
        Check(ExplorerLabels.OtherAvatars(state, multi).Length == 0, "対応版未設定では別の対応先を出さない");
        Check(new LibrarySearch("りょこう").Find(state).Sets.Length == 0, "読みの推測はしない");
        Check(new LibrarySearch("旅行　しろ DRESS 海の家").Find(state).Sets.Single() is { Value.Id: "s", MemberId: null },
            "対象アバターとセット内の異なる商品を横断");
        Check(new LibrarySearch("旅行　海の家").Find(state).Sets.Single().MemberId == "3",
            "セット内で一致する商品が一つならその商品を選択");
        Check(new LibrarySearch("Ｂｅａｃｈ").Find(state).Worlds.Single().File == "Beach.unitypackage", "ファイルに一致した商品");
        using var hits = JsonDocument.Parse("""
            [{"descriptions":["1","2"],"folders":["s"],"files":[]},{"descriptions":[],"folders":[],"files":["s"]}]
            """);
        var result = new LibrarySearch("説明 ＤＲＥＳＳ").Find(state, hits.RootElement);
        Check(result.Items.Single().Description && result.Items.Single().File == "Dress.zip", "説明とファイルの AND 検索");
        Check(result.Sets.Single().Value.Id == "s" && result.Sets.Single().Reason.Contains("指定ファイル"),
            "派生フォルダーと指定ファイルの AND 検索");
        var catalog = JsonSerializer.Deserialize("""
            {"avatars":[{"id":"700","name":"暦","aliases":["こよみ"]}],
             "items":[{"id":"115","title":"夜空のドレス","shop":"星のお店","coverage":{"eligible":["700"]},
                "files":["Cape.zip","Cape_v2.zip","Dress.unitypackage","夜空.zip"],
                "folderNames":["試着資料","試着画像","制作資料"],
                "fileDetails":[{"name":"Cape.zip","variation":"春仕様","superseded":true},
                               {"name":"Cape_v2.zip","variation":"秋限定","isNew":true},
                               {"name":"Dress.unitypackage","variation":"夏仕様","status":"保存済み"},
                               {"name":"夜空.zip"}]}],
             "worlds":[{"id":"117","title":"湖畔の家","coverage":{},"descriptionSnippet":"水面がゆらめく",
                "variations":[{"name":"夕暮れ版","owned":false},{"name":"夜明け版","owned":true}],
                "files":["Town.unitypackage"],"fileDetails":[{"name":"Town.unitypackage"}]}]}
            """, LibraryJson.Default.LibraryState)!;
        catalog.PrepareLive();
        LibrarySearch.Product Item(string query) => new LibrarySearch(query).Find(catalog).Items.Single();
        Check(Item("夜空 星のお店 ｺﾖﾐ") is { File: null, MatchedFiles: [], MatchedFolders: [], Variation: false },
            "商品名・ショップ・対応先だけで一致する場合は同名のファイルを選ばない");
        Check(Item("ＣＡＰＥ") is { File: null, MatchedFiles: ["Cape.zip", "Cape_v2.zip"] },
            "一語に一致する複数ファイルはすべて一覧順に返す");
        Check(Item("夜空 cape 秋限定") is { File: "Cape_v2.zip", MatchedFiles: ["Cape_v2.zip"], Variation: true },
            "ファイル名と版名の両方を満たすものがあれば先頭以外でも選ぶ");
        Check(Item("秋限定 春仕様") is { File: null, MatchedFiles: ["Cape.zip", "Cape_v2.zip"], Variation: true },
            "複数のファイルに語が分かれる場合は一致した名前だけを提示する");
        Check(Item("試着 資料") is { File: null, MatchedFiles: [], MatchedFolders: ["試着資料"] },
            "登録フォルダーでも複数語に一致する名前を優先する");
        Check(Item("試着 DRESS") is { File: null, MatchedFiles: ["Dress.unitypackage"], MatchedFolders: ["試着資料", "試着画像"] },
            "ファイル名と登録フォルダーにまたがる検索でファイルを自動選択しない");
        Check(new LibrarySearch("水面 夕暮れ").Find(catalog).Worlds.Single() is
            { Description: true, Variation: true, File: null, MatchedFiles: [] },
            "ホストが使えない場合も説明の抜粋と商品バリエーションを照合する");
        Check(new LibrarySearch("夜明け town").Find(catalog).Worlds.Single() is
            { Variation: true, File: null, MatchedFiles: ["Town.unitypackage"] },
            "ファイルに版の記録がない場合は商品の版名で特定のファイルに誘導しない");
        Check(new LibrarySearch("夜空 秋限定 夕暮れ").Find(catalog).Items.Length == 0,
            "別の商品にしかない語は一致しない");
        catalog.Items[0].FileDetails = [new() { Name = "Cape.zip", Variation = "黒版" },
            new() { Name = "Cape.zip", Variation = "白版" }];
        Check(Item("黒版") is { Variation: true, File: null, MatchedFiles: [] } &&
            Item("Cape.zip") is { File: null, MatchedFiles: ["Cape.zip"] },
            "同名複数版を一つの配布ファイルと推測しない");
        try
        {
            new LibrarySearch("一語").Find(state, hits.RootElement);
            throw new InvalidOperationException("語数の異なる応答を拒否する");
        }
        catch (JsonException) { }
        CheckSharedEditions();
        CheckSetFiles();
        CheckReadOnlySetFile();
        CheckExplorer();
        Console.WriteLine("Library search OK");
    }

    private static void CheckReadOnlySetFile()
    {
        var file = new AssetFile { Name = "Winter.zip", Status = "保存済み" };
        var item = new Asset { Id = "coat", Files = [file.Name], FileDetails = [file] };
        var folder = new AssetSetFolder("f", "衣装", [item.Id]);
        var set = new AssetSet { Id = "s", ReadOnly = true, RootIds = [item.Id], Folders = [folder] };
        folder.FilesByProduct[item.Id] = [file.Name];
        var choice = LibrarySearch.SetFiles.Capture(set, folder.Id, item);
        void Expect(AssetFile? expected, string why)
        {
            if (ReadOnlySetFile.Resolve(set, folder.Id, item, choice) != expected)
                throw new InvalidOperationException("閲覧のみのセットの商品行 " + why);
        }
        Expect(file, "フォルダーで指定した保存済み 1 件");
        if (ReadOnlySetFile.Resolve(set, null, item, choice) != null ||
            ReadOnlySetFile.Resolve(set, null, item, null) != null)
            throw new InvalidOperationException("直下の未指定行にフォルダーの使用ファイルを流用しない");
        set.Folders = [folder, folder];
        Expect(null, "重複フォルダー");
        set.Folders = [folder with { Ids = [item.Id, item.Id] }];
        Expect(null, "同じフォルダーで重複する商品");
        set.Folders = [folder];
        folder.FilesByProduct[item.Id] = [file.Name, file.Name];
        Expect(null, "同じ指定が重複");
        folder.FilesByProduct[item.Id] = [file.Name, "Extra.zip"];
        Expect(null, "指定ファイルの追加");
        folder.FilesByProduct[item.Id] = [file.Name];
        file.Status = "未取得";
        Expect(null, "未取得");
        file.Status = "保存済み";
        file.SharedVariations = ["青", "赤"];
        Expect(null, "同名の版");
        file.SharedVariations = [];
        item.FolderNames = ["WINTER.ZIP"];
        Expect(null, "同名の登録フォルダー");
        item.FolderNames = [];
        item.FileDetails = [file, new AssetFile { Name = "winter.zip", Status = "保存済み" }];
        Expect(null, "大文字と小文字だけ異なる配布ファイル");
        item.FileDetails = [file];
        Expect(file, "競合の解消後に再確認");
    }

    private static void CheckSetFiles()
    {
        var item = new Asset { Id = "coat", Files = ["Colors.zip", "Lite.zip"],
            FileDetails = [new() { Name = "Colors.zip", Status = "保存済み" }, new() { Name = "Lite.zip" }] };
        var folder = new AssetSetFolder("winter", "冬", [item.Id]);
        var set = new AssetSet { Id = "s", RootIds = [item.Id], Folders = [folder] };
        if (LibrarySearch.SetFiles.Capture(set, null, item) != null)
            throw new InvalidOperationException("使用ファイル未指定なら商品全体を表示する");
        set.FilesByProduct[item.Id] = ["Colors.zip"];
        folder.FilesByProduct[item.Id] = ["Lite.zip"];
        var root = LibrarySearch.SetFiles.Capture(set, null, item)!;
        var nested = LibrarySearch.SetFiles.Capture(set, folder.Id, item)!;
        if (LibrarySearch.SetFiles.TrySection(set, [item.Id], null, out _) ||
            !LibrarySearch.SetFiles.TrySection(set, [item.Id], "", out var rootId) || rootId != null ||
            !LibrarySearch.SetFiles.TrySection(set, [item.Id], folder.Id, out var folderId) || folderId != folder.Id ||
            LibrarySearch.SetFiles.TrySection(set, [item.Id], "removed", out _))
            throw new InvalidOperationException("同じ商品の直下とフォルダを区別して復元する");
        var second = new Asset { Id = "hat", Files = ["A.zip", "B.zip"] };
        var pairFolder = new AssetSetFolder("f", "冬", [item.Id, second.Id]);
        pairFolder.FilesByProduct[item.Id] = ["Lite.zip"];
        pairFolder.FilesByProduct[second.Id] = ["B.zip"];
        var multi = new AssetSet { Id = "multi", RootIds = [item.Id], Folders = [pairFolder] };
        if (!LibrarySearch.SetFiles.TrySection(multi, [item.Id, second.Id], null, out var unique) || unique != pairFolder.Id ||
            LibrarySearch.SetFiles.TrySection(multi, [item.Id, second.Id], "", out _))
            throw new InvalidOperationException("複数選択の共通の所属先は一意な場合だけ補う");
        var entries = LibrarySearch.SetFiles.Checked(multi, pairFolder.Id, [item, second], null);
        if (entries[item.Id].Resolve([multi], item) is not { MatchedFiles: ["Lite.zip"] } ||
            entries[second.Id].Resolve([multi], second) is not { MatchedFiles: ["B.zip"] })
            throw new InvalidOperationException("複数選択でも各商品のファイル指定を保持する");
        pairFolder.FilesByProduct.Remove(second.Id);
        var refreshed = LibrarySearch.SetFiles.Checked(multi, pairFolder.Id, [item, second], entries);
        if (refreshed[second.Id].Resolve([multi], second) != null ||
            refreshed[item.Id].Resolve([multi], item) == null ||
            LibrarySearch.SetFiles.Checked(multi, pairFolder.Id, [item, second], null).ContainsKey(second.Id))
            throw new InvalidOperationException("再読み込みで指定が消えた商品は選び直すまで全件に広げない");
        if (root.Resolve([set], item) is not { File: "Colors.zip", MatchedFiles: ["Colors.zip"] } ||
            nested.Resolve([set], item) is not { File: "Lite.zip", MatchedFiles: ["Lite.zip"] })
            throw new InvalidOperationException("直下とフォルダーの使用ファイルが混ざっている");
        item.FileDetails[0].SharedVariations = ["青", "赤"];
        if (root.Resolve([set], item) is not { File: null, MatchedEdition: null, MatchedFiles: ["Colors.zip"] })
            throw new InvalidOperationException("セットのファイル名だけで同名の版を確定しない");
        folder.FilesByProduct[item.Id] = ["Colors.zip"];
        if (nested.Resolve([set], item) != null || root.Resolve([], item) != null ||
            root.Resolve([set], new Asset { Id = item.Id, Files = ["Lite.zip"] }) != null)
            throw new InvalidOperationException("変更後のセットや消えたファイルを別の配布で置き換えない");
        var state = new LibraryState { Worlds = [item], Sets = [set] };
        var colors = JsonElement.Parse("""{"file":"Colors.zip"}""");
        var lite = JsonElement.Parse("""{"file":"Lite.zip"}""");
        root.CheckListing(state, item.Id, [colors, colors]); // same name, two editions
        void Reject(LibrarySearch.SetFiles selection, params JsonElement[] rows)
        {
            try { selection.CheckListing(state, item.Id, rows); }
            catch (InvalidOperationException e) when (e.Message.Contains("ファイル指定")) { return; }
            throw new InvalidOperationException("使用ファイルの変更を検出できない");
        }
        Reject(nested, lite);
        Reject(root, colors, lite);
        set.FilesByProduct[item.Id] = ["Colors.zip", "Lite.zip"];
        Reject(root, colors);
        var pair = LibrarySearch.SetFiles.Capture(set, null, item)!;
        pair.CheckListing(state, item.Id, [lite, colors]);
        Reject(pair, colors, colors);
        Reject(pair, lite);
    }

    private static void CheckSharedEditions()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        var shared = new AssetFile
        {
            Name = "Twin_金.zip", Status = "一部あり", SharedVariations = ["双子の金糸", "双子の銀糸"],
            SharedEditions = [
                new() { Variation = "双子の金糸", Status = "保存済み" },
                new() { Variation = "双子の銀糸", Status = "未取得" }
            ]
        };
        var item = new Asset
        {
            Id = "15", Title = "月雫のドレス", DescriptionSnippet = "説明の手がかり",
            Files = [shared.Name], FileDetails = [shared], FolderNames = ["試着資料"],
            Variations = [new("商品限定", true)]
        };
        var state = new LibraryState { Items = [item] };
        LibrarySearch.Product Hit(string text) => new LibrarySearch(text).Find(state).Items.Single();
        var list = new Workspace();
        list.Update(state);
        list.Query = "月雫 ＴＷＩＮ 金糸";
        Check(list.MatchFor(item) is { File: null, MatchedFiles: ["Twin_金.zip"],
            MatchedEdition: { Name: "Twin_金.zip", Variation: "双子の金糸", Status: "保存済み" } },
            "同名の版を一覧で明示的な版名から特定する");
        Check(Hit("どれす 双子 銀糸") is { File: null, MatchedEdition: { Variation: "双子の銀糸", Status: "未取得" } },
            "検索された未取得の版を保存済みの別版に置き換えない");
        var silver = LibrarySearch.AvatarScope.Capture(Hit("銀糸"))!;
        Check(silver.Matches(Hit("銀糸")) && !silver.Matches(Hit("金糸")) && !silver.Matches(null) &&
            silver.Resolve(item)?.MatchedEdition is { Variation: "双子の銀糸", Status: "未取得" },
            "アバターのプレビューは同名 ZIP の選択版だけを示す");
        shared.SharedEditions[1].Status = "保存済み";
        Check(silver.Resolve(item)?.MatchedEdition?.Status == "保存済み" &&
            silver.Resolve(new Asset { Id = "別の商品", FileDetails = [shared] }) == null,
            "再読み込み時は選択した商品の最新の保存状態を使う");
        var archive = LibrarySearch.AvatarScope.Archive(item, shared.Name, "双子の金糸");
        Check(archive.Matches(Hit("金糸")) && archive.Resolve(item)?.MatchedEdition?.Variation == "双子の金糸" &&
            LibrarySearch.AvatarScope.Archive(item, shared.Name, "不明").Resolve(item) == null,
            "書庫からプレビューに戻るときも明示した版を固定する");
        var folder = LibrarySearch.AvatarScope.Capture(Hit("試着"))!;
        Check(folder.Resolve(item) is { MatchedFolders: ["試着資料"], MatchedFiles: [] } &&
            folder.Resolve(new Asset { Id = item.Id, Files = ["試着資料"] }) == null,
            "アバターの登録フォルダーとファイルの入れ替わりを拒否する");
        Check(LibrarySearch.AvatarScope.Capture(Hit("商品限定")) is { CatalogOnly: true },
            "版名だけが一致した商品から配布ファイルを推測しない");
        foreach (var text in new[] { "Twin_金.zip", "金", "双子", "双子 金", "双子 金糸 銀糸", "金糸 商品限定", "手がかり 金糸", "試着 金糸" })
            Check(Hit(text).MatchedEdition == null, "版を一意に特定できない語、説明・フォルダーとの混在を除く " + text);
        item.FileDetails = [shared, new() { Name = "TWIN_金.zip" }];
        Check(silver.Resolve(item) == null, "再読み込みで同名のファイルが増えたら版を選び直す");
        Check(Hit("金糸").MatchedEdition == null, "大文字小文字だけが異なる名前の重複を除く");
        item.FileDetails = [shared];
        shared.SharedEditions = [];
        Check(silver.Resolve(item) == null, "版の情報が消えたら別版に広げない");
        Check(Hit("金糸") is { MatchedFiles: ["Twin_金.zip"], MatchedEdition: null },
            "個別の版情報がない過去のデータでも検索し、版を確定しない");
    }

    private static void CheckExplorer()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        var dress = new Asset
        {
            Id = "12", Title = "流星ドレス", Shop = "月の店", Genre = "衣装", Avatars = ["こよみ"],
            DescriptionSnippet = "説明だけの手がかり", Variations = [new("商品限定", true)],
            Files = ["Cape.zip", "Cape_v2.zip", "流星.zip", "Shared.zip"],
            FileDetails = [
                new() { Name = "Cape.zip", Variation = "春仕様" },
                new() { Name = "Cape_v2.zip", Variation = "秋限定" },
                new() { Name = "流星.zip" }, new() { Name = "Shared.zip" }
            ],
            FolderNames = ["Shared.zip", "登録資料"]
        };
        var world = new Asset { Id = "13", Title = "部屋", Files = ["Town.zip"], FolderNames = ["登録資料"] };
        var state = new LibraryState
        {
            Items = [dress], Worlds = [world], Sets = [new() { Id = "s", Name = "散歩", Ids = ["12"] }]
        };
        var list = new Workspace();
        list.Update(state);
        LibrarySearch.Product? Match(string query)
        {
            list.Query = query;
            return list.MatchFor(list.Visible.Single());
        }
        Check(Match("") == null && Match("流星 月の店 衣装 ｺﾖﾐ") == null,
            "一覧の表示項目だけで一致した場合はファイルを絞り込まない");
        Check(Match("流星　ＣＡＰＥ 秋限定") is { File: "Cape_v2.zip", MatchedFiles: ["Cape_v2.zip"], Variation: true } selected &&
            ReferenceEquals(selected, list.MatchFor(dress)), "一覧で商品名・ファイル名・版名を組み合わせ、同じ行では結果を再利用");
        Check(Match("秋限定 春仕様") is { File: null, MatchedFiles: ["Cape.zip", "Cape_v2.zip"] },
            "別々の版にまたがる AND 条件では先頭のファイルに決めない");
        Check(Match("shared") is { File: null, MatchedFiles: ["Shared.zip"], MatchedFolders: ["Shared.zip"] },
            "同名でもファイルと登録フォルダーは区別する");
        Check(Match("登録 月の店") is { File: null, MatchedFiles: [], MatchedFolders: ["登録資料"] },
            "フォルダーだけが一致した行のファイルは未指定");
        foreach (var query in new[] { "説明だけ", "Cape 手がかり", "商品限定", "秋限定 不一致" })
        {
            list.Query = query;
            Check(list.Visible.Length == 0 && list.MatchFor(dress) == null, "横断検索専用の項目や別の語で一致を補わない");
        }
        list.Query = "cape";
        list.Scope = AssetScope.Saved;
        Check(list.Visible.Length == 0 && list.MatchFor(dress) == null, "非表示の行に一致ファイルを残さない");
        list.ResetFilters();
        Check(list.Visible.Single() == dress && list.MatchFor(dress) == null, "条件の解除に合わせてファイルの指定も解除");
        list.Query = "秋限定";
        list.OpenSet("s");
        Check(Match("cape") == null, "セット内のファイル検索では従来の操作を維持");
        list.Query = "登録資料";
        Check(list.Visible.Length == 0, "セットの絞り込み対象を変えない");
        list.OpenWorlds();
        Check(Match("Town") == null, "ワールドのファイル検索では従来の操作を維持");
        list.Query = "登録資料";
        Check(list.Visible.Length == 0, "ワールドの絞り込み対象を変えない");
        list.OpenLibrary();
        Check(list.MatchFor(dress)?.File == "Cape_v2.zip", "一覧の検索条件に戻る");
        var changed = new Asset { Id = dress.Id, FileDetails = [new() { Name = "New.zip", Variation = "秋限定" }] };
        list.Update(new() { Items = [changed] });
        Check(list.Visible.Single() == changed && list.MatchFor(changed)?.File == "New.zip" &&
            list.MatchFor(dress) == null, "再読込で同じ商品 ID の古いファイルを操作対象から外す");
    }
}
