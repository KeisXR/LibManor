using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class ExplorerFileTests
{
    private static void RemoteMissing()
    {
        static void Check(bool ok, string text)
        {
            if (!ok) throw new InvalidOperationException(text);
        }
        var mixed = new Asset { Id = "10", Title = "A", Missing = true, Saved = true, FileDetails = [
            new() { Name = "A.zip", Status = "保存済み" },
            new() { Name = "B.zip", Variation = "青", Status = "未取得" },
            new() { Name = "C.vrm", Variation = "赤", Status = "未取得" },
            new() { Name = "Old.zip", Status = "未取得", Superseded = true }
        ] };
        var shared = new Asset { Id = "11", Title = "B", Missing = true, FileDetails = [
            new() { Name = "Same.zip", Status = "未取得", SharedVariations = ["青", "赤"] }
        ] };
        var simple = new Asset { Id = "12", Title = "C", Missing = true, FileDetails = [
            new() { Name = "One.zip", Status = "未取得" }
        ] };
        var list = new Workspace();
        list.Update(new() { Items = [mixed, shared, simple], RemoteConfigured = true });
        list.Scope = AssetScope.Missing;
        list.SelectAll();
        var until = Environment.TickCount64 + 60_000;
        Check(!list.SetRemoteEditions(mixed.Id, until, [("B.zip", "青")]) &&
            !list.SetRemoteEditions(mixed.Id, until, [("B.zip", "青"), ("C.vrm", "別版")]) &&
            !list.SetRemoteEditions(shared.Id, until, [("Same.zip", "")]) &&
            !list.SetRemoteEditions(simple.Id, Environment.TickCount64, [("One.zip", "")]),
            "一部・版違い・同名・期限切れでは未取得から除外しない");
        Check(list.SetRemoteEditions(mixed.Id, until, [("B.zip", "青"), ("C.vrm", "赤")]) &&
            list.SetRemoteEditions(simple.Id, until, [("One.zip", "")]) && list.RefreshMissing() &&
            list.Visible.SequenceEqual([shared]) && list.Selected.SequenceEqual([shared]),
            "手元にない現行の全版がリモートにある場合だけ、未取得の絞り込みと選択を更新する");
        list.Scope = AssetScope.Saved;
        Check(list.Visible.SequenceEqual([mixed]) && !list.NeedsDownload(mixed) && !simple.Saved,
            "リモートのみを保存済みにしない");
        list.Scope = AssetScope.Missing;
        Check(list.Selected.Length == 0, "保存済みに切り替えたときに対象外の選択を解除する");
        list.Select(shared.Id);
        Check(list.ClearRemoteEditions() && list.RefreshMissing() && list.Visible.Length == 3 &&
            list.Selected.SequenceEqual([shared]), "切断後に表示を戻しても選択を増やさない");
        list.SetRemoteEditions(simple.Id, until, [("One.zip", "")]);
        list.Update(new() { Items = [simple], RemoteConfigured = true });
        Check(list.NeedsDownload(simple), "前のライブラリの確認結果を引き継がない");
    }

    private static void SavedUnityChoices()
    {
        static ExplorerLabels.UnityChoices? Choices(Asset item, bool remote = false) =>
            ExplorerLabels.SavedUnityChoices(item, name => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase), remote);
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }
        var shared = new AssetFile
        {
            Name = "Twin.zip", Status = "保存済み", SharedVariations = ["昼版", "夜版"],
            SharedEditions = [new() { Variation = "昼版", Status = "保存済み" },
                new() { Variation = "夜版", Status = "保存済み" }]
        };
        var item = new Asset { Title = "星空", Files = ["Twin.zip"], FileDetails = [shared] };
        Check(Choices(item) is { Count: 2, Caption: "Unity 2件 ›" } both &&
            both.Hint.EndsWith("昼版　Twin.zip\n夜版　Twin.zip"),
            "同じ配布名でも確認できた保存済みの版ごとに案内する");
        shared.SharedEditions[1].Status = "未取得";
        Check(Choices(item) == null, "保存済みが 1 版なら通常のボタン");
        var local = new AssetFile { Name = "A.zip", Status = "保存済み", Variation = "青\n版" };
        item.FileDetails = [shared, local, new() { Name = "readme.txt", Status = "保存済み" }];
        Check(Choices(item) is { Count: 2 } two && !two.Hint.Contains("夜版") &&
            !two.Hint.Contains("readme") && two.Hint.EndsWith("青 版　A.zip"), "未取得や対象外の資料は含めない");
        shared.SharedEditions = [];
        Check(Choices(item) == null, "同名で版ごとの登録情報がなければ数えない");
        var other = new AssetFile { Name = "a.zip", Status = "保存済み" };
        item.FileDetails = [local, other];
        item.Files = [];
        Check(Choices(item) == null, "同一名を二重に数えない");
        other.Name = "B.zip";
        item.Files = ["Missing.zip"];
        Check(Choices(item) == null, "状態がない旧形式の配布名は除外");
        item.FileDetails = [local, other, new() { Name = "Missing.zip", Status = "未取得" }];
        Check(Choices(item, true) == null && Choices(item)?.Count == 2, "リモート候補があれば件数を断定しない");
        item.Files = [];
        item.FileDetails = Enumerable.Range(1, 100).Select(i =>
            new AssetFile { Name = i + ".zip", Status = "保存済み" }).ToArray();
        Check(Choices(item) is { Count: 100, Caption: "Unity 99+ ›" } many && many.Hint.Contains("候補 100 件") &&
            many.Hint.EndsWith("1.zip\n2.zip\n3.zip\nほか 97 件"), "件数が多くても内容の表示を 3 行に限る");
    }

    internal static void Run()
    {
        SavedUnityChoices();
        RemoteMissing();
        var product = new Asset
        {
            Id = "42", Title = "ケープ", Saved = true, Updated = true,
            Files = ["Cape_Colors.zip", "Cape_Lite.zip", "Cape_Same.zip", "Local.zip"],
            FolderNames = ["Cape_Colors.zip", "登録資料"],
            FileDetails = [
                new() { Name = "Cape_Colors.zip", Variation = "ブルー", Status = "保存済み" },
                new() { Name = "Cape_Lite.zip", Variation = "軽量版", Status = "未取得" },
                new() { Name = "Cape_Same.zip", Variation = "秋版", Status = "保存済み" },
                new() { Name = "Cape_Same.zip", Variation = "夏版", Status = "未取得" }
            ]
        };
        var list = new Workspace();
        list.Update(new() { Items = [product] });
        ExplorerEntry[] Results(string query)
        {
            list.Query = query;
            return ExplorerEntry.From(list.MatchFor(list.Visible.Single()));
        }
        static void Check(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }
        Check(ExplorerLabels.ArtworkInitial(" 【限定】 [2色]「帽子」") == "帽" &&
            ExplorerLabels.ArtworkInitial("【ケープ】") == "ケ" &&
            ExplorerLabels.ArtworkInitial("【未完") == "未" && ExplorerLabels.ArtworkInitial("  ") == "?" &&
            ExplorerLabels.ArtworkInitial("【衣装】👩‍🎨 Red") == "👩‍🎨", "先頭のタグと括弧を除き、最初の文字を崩さない");
        Asset[] wardrobe = [
            new() { Id = "c", Title = "【プルミシエル対応】星空のコート" },
            new() { Id = "d", Title = "【プルミシエル対応】星空のワンピース" },
            new() { Id = "photo", Title = "星の髪", Thumbnail = "photo.jpg" },
            new() { Id = "blue", Title = "Cape 👩‍🎨" }, new() { Id = "red", Title = "Cape 👩‍🚀" },
            new() { Id = "x", Title = "髪型" }, new() { Id = "y", Title = "髪型" },
            new() { Id = "z", Title = "単独商品" }
        ];
        var initials = ExplorerLabels.SetInitials(wardrobe.Reverse());
        Check(initials.Count == 4 && initials["c"] == "コ" && initials["d"] == "ワ" &&
            initials["blue"] == "👩‍🎨" && initials["red"] == "👩‍🚀",
            "同じ見出しに続く商品の違いを1文字で示し、実画像と完全同名はそのままにする");
        Check(Results("ケープ") is [], "商品検索では通常の Unity 操作を維持する");
        var inventory = new ActivityView { Offset = 50, Query = "ブルー", ReturnKey = "42", Scroll = 120, Tab = 2, Sort = 1 };
        inventory.Expanded.Add("42");
        var previousInventory = inventory.Snapshot();
        inventory.Expanded.Clear();
        inventory.Query = "";
        Check(previousInventory.Expanded.Contains("42") && previousInventory.Query == "ブルー" &&
            previousInventory.Tab == 2 && previousInventory.Sort == 1, "進む・戻るの保存状況を独立して保持");
        Check(previousInventory.RestorePage(Enumerable.Range(0, 54).Select(i => $"id{i}").Append("42").ToArray(), 50) == 50 &&
            previousInventory.Scroll == 120, "同じページは表示位置を維持");
        Check(previousInventory.RestorePage(["42"], 50) == 0 && previousInventory.Scroll == 0 &&
            previousInventory.ReturnKey == "42", "再読込後も同じ商品 ID のページへ復帰");
        Check(previousInventory.RestorePage([], 50) == 0 && previousInventory.ReturnKey == null,
            "対象がなくなった場合は別の商品にフォーカスを移さない");
        Check(InventoryFiles.Resolve(product, [], true).Count == 6 && InventoryFiles.Resolve(product, [], false).Count == 0,
            "商品全体と解決できない検索結果を区別");
        var scoped = InventoryFiles.Resolve(product, Results("ブルー"), false);
        Check(scoped.Files is [{ Name: "Cape_Colors.zip" }] && scoped.Folders.Length == 0,
            "版名で一致した配布ファイルだけを展開");
        Check(InventoryFiles.Resolve(product, [new("Cape_Colors.zip", true, "登録済み", false)], false)
            is { Files.Length: 0, Folders: ["Cape_Colors.zip"] }, "同名書庫をフォルダーの内訳に出さない");
        Check(InventoryFiles.Resolve(product, Results("夏版"), false).Files.Length == 2,
            "同名の別版を落とさず保存状況を確認できる");
        var view = new Workspace();
        var sibling = new Asset { Id = "43", Title = "ケープ Cape Lite ブルー 夏版" };
        view.Update(new() { Items = [product, sibling] });
        view.Query = "ケープ";
        var bound = new ExplorerRows<(Asset Item, ExplorerEntry[] Entries)>(view, null, (a, e) => (a, e));
        int replaced = 0;
        bound.CollectionChanged += (_, change) =>
        {
            Check(change.Action == System.Collections.Specialized.NotifyCollectionChangedAction.Replace &&
                bound[change.NewStartingIndex].Item == product, "検索に一致した版が変わった行だけを差し替える");
            replaced++;
        };
        bool Apply(string query)
        {
            view.Query = query;
            return bound.TryRefresh(view, null, r => r.Entries, (a, e) => (a, e));
        }
        ExplorerEntry[] CurrentEntries() => bound.Single(row => row.Item == product).Entries;
        Check(bound.Count == 2 && Apply("けーぷ") && replaced == 0, "表記だけの変更は行を維持");
        Check(Apply("Ｃａｐｅ Ｌｉｔｅ") && CurrentEntries() is [{ Name: "Cape_Lite.zip", Probe: true }] &&
            Apply("Lite") && replaced == 1, "同じ配布ファイルに一致したら行を維持");
        Check(Apply("ブルー") && CurrentEntries() is [{ Name: "Cape_Colors.zip", Saved: true }] &&
            replaced == 2, "同じ商品でも一致する版に応じて Unity 操作を更新");
        Check(Apply("夏版") && CurrentEntries() is [{ Ambiguous: true }] && replaced == 3, "同名の版に直接操作を残さない");
        view.State.ShowAdultImages = true;
        Check(!Apply("夏版"), "画像表示の設定変更は再描画");
        view.State.ShowAdultImages = false;
        view.State.RemoteConfigured = true;
        Check(!Apply("夏版"), "リモート設定変更は再描画");
        view.State.RemoteConfigured = false;
        Check(!Apply("軽量版"), "表示件数の変更は再描画");
        view.Update(new() { Items = [product, sibling] });
        Check(!Apply("ケープ"), "同じ商品が並んでもライブラリ変更は再描画");
        Check(Results("Cape LITE") is [{ Name: "Cape_Lite.zip", Status: "未取得", Probe: true, Saved: false }],
            "一部だけ一致するフォルダーと別版の保存済み状態を引き継がない");
        LibrarySearch.Product Search(string query) => new LibrarySearch(query).Find(list.State).Items.Single();
        Check(Search("Cape LITE") is { File: "Cape_Lite.zip", MatchedFiles: ["Cape_Lite.zip"], MatchedFolders: [] },
            "横断検索も全語が一致する版に絞り込み、別版のフォルダーを混ぜない");
        Check(Search("ケープ Colors") is { File: null, MatchedFiles: ["Cape_Colors.zip"], MatchedFolders: ["Cape_Colors.zip"] },
            "横断検索で両方に一致する同名のファイルとフォルダーは残す");
        Check(Results("ブルー") is [{ Name: "Cape_Colors.zip", Saved: true, Probe: false }],
            "版名でファイルだけが一致したときに同名フォルダーは含めない");
        Check(Results("Ｃｏｌｏｒｓ") is [{ Folder: false, Saved: true }, { Folder: true, Saved: false, Probe: false }],
            "同名のファイルとフォルダーは別の操作");
        Check(Results("登録") is [{ Folder: true, Name: "登録資料", Probe: false }], "登録フォルダーだけが一致");
        Check(Results("夏版") is [{ Name: "Cape_Same.zip", Ambiguous: true, Saved: false, Probe: false }],
            "同名の異なる版は商品全体の操作に戻さずファイル確認へ");
        Check(Results("Local.zip") is [{ Name: "Local.zip", Saved: false }], "古いスナップショットで保存済みと推定しない");
        using var listing = JsonDocument.Parse("""
            [{"file":"Cape_Colors.zip","variation":"ブルー","path":"C:/Cape_Colors.zip","stamp":"1","canUnityOpen":true},
             {"file":"Cape_Lite.zip","path":"","canUnityOpen":false}]
            """);
        var target = Results("ケープ 軽量版").Single();
        var files = ProjectTransfer.MatchingFiles(listing.RootElement, target.Name);
        Check(files.Length == 1 && ProjectTransfer.Sources(files).Length == 0,
            "未取得の版から保存済みの別ファイルへ進まない");
        Check(Results("") is [], "条件の解除で絞り込みを残さない");
        bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        var panelRows = SelectedFile.From(product, null).ToArray();
        Check(panelRows.Where(row => row.File == null).Select(row => row.Name).SequenceEqual(product.FolderNames) &&
            panelRows.Where(row => row.Name == "Cape_Colors.zip").ToArray() is [var savedZip, var folderZip] &&
            savedZip.Direct(Zip) && folderZip.File == null && !folderZip.Direct(Zip),
            "全ファイル表示で登録フォルダーを含め、同名の保存済み ZIP だけを Unity の対象にする");
        Check(SelectedFile.From(product, Search("Cape LITE")).ToArray() is [{ Name: "Cape_Lite.zip", File: not null }],
            "配布ファイルに絞った場合は別の登録フォルダーを表示しない");
        Check(panelRows.Where(r => r.Direct(Zip)).ToArray() is [{ Name: "Cape_Colors.zip" }] &&
            panelRows.Count(r => r.Shared) == 2 && panelRows[0].File == product.FileDetails[0],
            "複数商品の行で保存済みの一意な版だけを直接開く");
        Check(panelRows.Where(r => r.Matches(new LibrarySearch("けーぷ ＢＬＵＥ"))).Count() == 0 &&
            panelRows.Where(r => r.Matches(new LibrarySearch("けーぷ ぶるー"))).SequenceEqual(panelRows.Take(1)) &&
            panelRows.Single(r => r.Matches(new LibrarySearch("夏版"))).Shared,
            "商品名と版名で絞っても同名の別版が直接操作にならない");
        var scopedRows = SelectedFile.From(product, Search("ケープ Colors")).ToArray();
        Check(scopedRows.Length == 2 && scopedRows[0].Direct(Zip) && scopedRows[1].File == null &&
            !scopedRows[1].Direct(Zip) && !SelectedFile.From(sibling, Search("ケープ Colors")).Any(),
            "検索結果の範囲を維持し、同名フォルダーと別商品の候補を混ぜない");
        var otherItem = new Asset { Id = "99", FileDetails = [
            new() { Name = "Cape_Colors.zip", Status = "保存済み" },
            new() { Name = "cape_colors.ZIP", Status = "保存済み" },
            new() { Name = "部分.zip", Status = "一部あり" },
            new() { Name = "説明.txt", Status = "保存済み" }
        ] };
        Check(!SelectedFile.From(otherItem, null).Any(r => r.Direct(Zip)) &&
            !SelectedFile.From(new Asset { Files = ["Cape_Colors.zip"], Saved = true }, null).Single().Direct(Zip),
            "大文字違いの同名、一部保存、非対応、保存情報のない版を直接開かない");
        var merged = new Asset { Id = "88", Files = ["Twin.zip"], FileDetails = [
            new() { Name = "Twin.zip", Status = "保存済み", SharedVariations = ["金糸", "銀糸"] }
        ] };
        var mergedState = new LibraryState { Items = [merged] };
        var marked = new Asset { Title = "複数の表示", IsAdult = true, IsFree = true, Manual = true,
            Unpublished = true, Coverage = new() { Unset = ["v"] } };
        Check(ExplorerLabels.Marks(marked).SequenceEqual(["手動", "対応版未設定", "非公開", "無料", "R-18"]) &&
            ExplorerLabels.Shop(marked) == "—" && ExplorerLabels.Hint(marked, []).Contains("購入した対応版"),
            "一覧の表示順と購入版の案内を合わせる");
        Check(ExplorerLabels.Caption(merged, [new("Twin.zip", false, "版を確認", true)], null) ==
            "金糸・銀糸　Twin.zip", "同じ配布名を持つ版名を併記する");
        var combinedEntry = new ExplorerEntry("Twin.zip", false, "版を確認", true);
        var multiple = new Asset { Id = "89", Files = ["Twin.zip"], FileDetails = [
            new() { Name = "Twin.zip", Status = "一部あり", SharedVariations = ["金糸", "銀糸", "赤糸"],
                SharedEditions = [new() { Variation = "金糸", Status = "保存済み" },
                    new() { Variation = "銀糸", Status = "未取得" }, new() { Variation = "赤糸", Status = "保存済み" }] }
        ] };
        var multipleState = new LibraryState { Items = [multiple] };
        ExplorerEntry Twin(string query) => ExplorerEntry.From(new LibrarySearch(query).Find(multipleState).Items.Single())
            .Single(e => e.Name == "Twin.zip");
        var filename = Twin("Twin.zip");
        var shared = multiple.FileDetails[0];
        Check(ExplorerEntry.SetEditions(shared, false, Zip) is
            [{ IsEdition: true, Name: "Twin.zip", Variation: "金糸" }, { Variation: "赤糸" }] &&
            ExplorerEntry.SetEditions(shared, true, Zip).Length == 0 &&
            ExplorerEntry.SetEditions(shared, false, _ => false).Length == 0 &&
            ExplorerEntry.SetEditions(merged.FileDetails[0], false, Zip).Length == 0,
            "セットの明示操作には名前が一意で保存済みの版だけを出す");
        var hiddenDifference = new AssetFile { Name = "Twin.zip", Status = "保存済み",
            SharedVariations = ["金糸", "金\u202E糸"], SharedEditions = [
                new() { Variation = "金糸", Status = "保存済み" }, new() { Variation = "金\u202E糸", Status = "保存済み" }] };
        Check(ExplorerEntry.SetEditions(hiddenDifference, false, Zip).Length == 0,
            "画面で同じ表示になる版には直接操作を出さない");
        var allVersions = InventoryFiles.Resolve(multiple, [filename], false);
        Check(allVersions.Summary() == "Twin.zip（金糸）　ほか 2件" &&
            InventoryFiles.Resolve(multiple, [Twin("銀糸")], false).Summary() == "Twin.zip（銀糸）" &&
            InventoryFiles.Resolve(product, [new("Cape_Colors.zip", true, "登録済み", false)], false)
                .Summary() == "Cape_Colors.zip（フォルダ）", "内訳と同じ件数、版、フォルダーの種別を表示");
        Check(allVersions.Files is [{ IsEdition: true, Variation: "金糸", Status: "保存済み" },
            { IsEdition: true, Variation: "銀糸", Status: "未取得" }, { IsEdition: true, Variation: "赤糸", Status: "保存済み" }] &&
            InventoryFiles.Resolve(multiple, [], true).Count == 3,
            "保存状況は同じ名前の版をそれぞれの状態で数える");
        var gold = Twin("金糸");
        Check(InventoryFiles.Resolve(multiple, [gold], false).Files is
                [{ IsEdition: true, Variation: "金糸", Status: "保存済み" }] &&
            InventoryFiles.Resolve(multiple, [Twin("銀糸")], false).Files is
                [{ IsEdition: true, Variation: "銀糸", Status: "未取得" }],
            "保存状況の展開で検索した版だけを残し、保存済みの別版を選ばない");
        Check(InventoryFiles.Resolve(merged, [], true).Files is [{ SharedName: true, IsEdition: false }] &&
            InventoryFiles.Resolve(merged, [gold], false).Count == 0,
            "版別の記録がなければ名前だけで版を割り当てない");
        Check(filename.Ambiguous && filename == Twin("Twin.zip") && filename.SavedEditions() is
            [{ IsEdition: true, Variation: "金糸", Name: "Twin.zip" }, { IsEdition: true, Variation: "赤糸" }],
            "同名ファイル検索で版を明示した候補を保存済みの版だけに絞る");
        Check(Twin("糸").SavedEditions().Length == 0 && Twin("銀糸") is { Edition.Status: "未取得" } missing &&
            missing.SavedEditions().Length == 0 &&
            ExplorerEntry.From(new LibrarySearch("Twin.zip").Find(mergedState).Items.Single()).Single().SavedEditions().Length == 0,
            "版での絞り込みや版別情報のない一覧に別版のショートカットを出さない");
        Check(ExplorerEntry.SoleSavedEdition([filename], Zip) == null &&
            ExplorerEntry.SoleSavedEdition([combinedEntry], Zip) == null, "保存済みが複数または版ごとの記録がない場合は選択を残す");
        Check(ExplorerEntry.SoleProductEdition(multiple, Zip, false) == null &&
            ExplorerEntry.SoleProductEdition(merged, Zip, false) == null,
            "通常一覧でも複数の保存済み版や古い記録には版選択を残す");
        multiple.FileDetails[0].SharedEditions[2].Status = "未取得";
        var oneEdition = Twin("Twin.zip");
        var singleVersion = ExplorerEntry.SoleSavedEdition([oneEdition], Zip);
        Check(singleVersion is { IsEdition: true, Variation: "金糸", Name: "Twin.zip" } &&
            ExplorerLabels.Caption(multiple, [oneEdition], singleVersion) == "金糸　Twin.zip" &&
            ExplorerEntry.SoleSavedEdition([oneEdition, combinedEntry], Zip) == null &&
            ExplorerEntry.SoleSavedEdition([Twin("銀糸")], Zip) == null &&
            ExplorerEntry.SoleSavedEdition([oneEdition], _ => false) == null,
            "完全な同名版情報で手元の1件だけを表示し、他の版や別の検索には広げない");
        ExplorerEntry[] mixed = [new("Twin.zip", true, "", false), new("Twin.txt", false, "保存済み", false), oneEdition];
        var match = ExplorerEntry.SoleSavedEdition(mixed, Zip);
        Check(match is { IsEdition: true, Variation: "金糸" } &&
            ExplorerLabels.Caption(multiple, mixed, match) == "金糸　Twin.zip　ほか 2件" &&
            ExplorerEntry.SoleSavedEdition([.. mixed, new("Other.zip", false, "未取得", false)], Zip) == null,
            "同名のフォルダーや説明書は同名版の直接操作を妨げず、別の書庫があれば選択を残す");
        CheckProductEdition(multiple);
        multiple.FileDetails[0].SharedEditions[2].Status = "保存済み";
        multiple.FileDetails = [multiple.FileDetails[0], new() { Name = "TWIN.ZIP", Status = "未取得" }];
        Check(InventoryFiles.Resolve(multiple, [gold], false).Count == 0 &&
            InventoryFiles.Resolve(multiple, [], true).Files.All(file => !file.IsEdition),
            "大小文字違いの同名が加わっても以前の版確認を使い回さない");
        Check(Twin("Twin.zip").SavedEditions().Length == 0, "大文字小文字の違う同名は版を確認する");
        Check(ExplorerLabels.AmbiguousStatus(merged, combinedEntry) == "同名2版" &&
            ExplorerLabels.Caption(merged, [combinedEntry], null) == "金糸・銀糸　Twin.zip",
            "カードでは版名とファイル名を分けて、版数を確認ボタンと区別する");
        Check(ExplorerLabels.Caption(product, [new("Cape_Colors.zip", true, "登録済み", false)], null) ==
            "Cape_Colors.zip（フォルダ）", "フォルダーには同名のファイルの版名を足さない");
        var mergedExplorer = new Workspace();
        mergedExplorer.Update(mergedState);
        mergedExplorer.Query = "銀糸";
        Check(mergedExplorer.Visible is [var visibleTwin] &&
            ExplorerEntry.From(mergedExplorer.MatchFor(visibleTwin)) is [{ Name: "Twin.zip", Ambiguous: true }],
            "アセット一覧の事前絞り込みから同名の版を見つけ、別版の記録では直接開かない");
        var hit = new LibrarySearch("銀糸").Find(mergedState).Items.Single();
        var twin = SelectedFile.From(merged, hit).Single();
        Check(hit.File == null && hit.MatchedFiles is ["Twin.zip"] && twin.Shared && !twin.Direct(Zip) &&
            twin.Matches(new LibrarySearch("Ｔｗｉｎ 金糸")) && ExplorerEntry.From(hit).Single().Ambiguous &&
            new ExplorerShortcut(merged, Zip, "Twin.zip").SharedName,
            "ホストで一行に集約した版も版名から見つかり、ファイル指定後に確認を挟む");
        var unsupported = new Asset { Saved = true, FolderNames = ["手元.zip"], FileDetails = [
            new() { Name = "手元.txt", Status = "保存済み" },
            new() { Name = "まだ.zip", Status = "未取得" }
        ] };
        Check(!ExplorerEntry.SavedUnity(unsupported, Zip) && !ExplorerEntry.SavedUnity(new Asset { Saved = true }, Zip),
            "保存記録だけ、同名フォルダ、未取得、形式非対応で Unity を表示しない");
        Check(ExplorerEntry.SavedUnity(product, Zip) && !ExplorerEntry.SavedUnity(product, Zip, "Cape_Lite.zip") &&
            !ExplorerEntry.SavedUnity(product, Zip, recorded: ["Cape_Lite.zip"]), "選んだ範囲の中で保存状態を判定");
        var known = listing.RootElement.EnumerateArray().ToArray();
        var colors = Results("Colors");
        var readme = new ExplorerEntry("Notes.txt", false, "保存済み", false);
        var direct = ExplorerEntry.SoleLocalUnity(product, colors, Zip);
        Check(ExplorerEntry.SoleLocalUnity(product, [target, colors[0]], Zip, confirmedMissing: true) == direct &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], new("Unknown.zip", false, "未取得", false)], Zip, confirmedMissing: true) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], Results("夏版").Single()], Zip, confirmedMissing: true) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], Results("Local.zip").Single()], Zip, confirmedMissing: true) == null,
            "リモートに候補がなくても未知の名前、曖昧な版、複数の保存済み候補がある場合は選択を残す");
        Check(ExplorerEntry.SoleLocalUnity(product, [target, colors[0]], Zip, remoteConfigured: false) == direct &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], target], Zip, remoteConfigured: true) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], new("Unknown.zip", false, "未取得", false)], Zip, false) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], Results("夏版").Single()], Zip, false) == null,
            "リモート未設定で別名の未取得を確認できた場合だけ唯一の保存済み候補へ直行する");
        Check(ExplorerLabels.Caption(product, [colors[1], colors[0]], direct) == "ブルー　Cape_Colors.zip　ほか 1件",
            "複数一致時に直接操作の対象を先に見せる");
        Check(direct is { Name: "Cape_Colors.zip", Variation: "ブルー" } &&
            ExplorerEntry.SoleLocalUnity(product, [readme, colors[0]], Zip) == direct,
            "同名フォルダーや非対応形式の一致があっても保存済みの唯一の Unity 候補を開く");
        Check(ExplorerEntry.SoleLocalUnity(product, [colors[1], readme], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [readme, target], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], target], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], Results("Local.zip").Single()], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [colors[0], new("Other.zip", false, "保存済み", false)], Zip) == null,
            "候補なし・未取得・未調査・複数の Unity 候補は選択を残す");
        Check(ExplorerEntry.SoleLocalUnity(product, [readme, Results("夏版").Single()], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [readme, new("Cape_Same.zip", false, "保存済み", false)], Zip) == null &&
            ExplorerEntry.SoleLocalUnity(product, [readme, colors[0] with { Status = "一部あり" }], Zip) == null,
            "同名の別版と一部だけ保存されたファイルは直接開かない");
        var shortcut = new ExplorerShortcut(product, Zip, colors[0].Name, source: FileMenuSource.Local) { DirectMatch = direct };
        shortcut.CheckDirectMatch([known[0]]);
        var offline = JsonElement.Parse("""
            {"file":"Cape_Colors.zip","variation":"ブルー","saved":true,"path":"","stamp":""}
            """);
        var different = JsonElement.Parse("""
            {"file":"Cape_Colors.zip","variation":"別版","saved":true,"path":"","stamp":""}
            """);
        Check(shortcut.NeedsLocalReview([offline]) && !shortcut.NeedsLocalReview([known[0]]) &&
            !shortcut.NeedsLocalReview([offline, offline]) && !shortcut.NeedsLocalReview([different]),
            "直接操作では保存記録のある同じ版だけを再確認する");
        var checks = new LocalFileChecks();
        checks.Observe(product.Id, product.Title, [offline, offline]);
        Check(checks.ForRow(product, [colors[0]]) == null, "重複を一意の確認結果にしない");
        checks.Observe(product.Id, product.Title, [offline]);
        Check(checks.ForRow(product, [colors[0]]) != null &&
            checks.ForRow(product, colors) == null && checks.ForRow(product, []) == null,
            "一致したファイル行だけを再確認表示にし、商品全体と同名フォルダーには適用しない");
        checks.Observe(product.Id, product.Title, [known[0]]);
        Check(checks.ForRow(product, [colors[0]]) == null, "確認済みの行を元の操作に戻す");
        bool RejectDirect(params JsonElement[] rows)
        {
            try { shortcut.CheckDirectMatch(rows); }
            catch (InvalidOperationException) { return true; }
            return false;
        }
        using var stale = JsonDocument.Parse("""
            [{"file":"Cape_Colors.zip","variation":"別版","path":"C:/Cape_Colors.zip","stamp":"2","canUnityOpen":true},
             {"file":"Cape_Colors.zip","variation":"ブルー","path":"","copyAllowed":true,"canRemoteUnityOpen":true}]
            """);
        Check(RejectDirect() && RejectDirect(known[0], known[0]) &&
            RejectDirect(stale.RootElement[0]) && RejectDirect(stale.RootElement[1]),
            "再取得で消えた版や同名の別版、リモートのみになった版に直接進まない");
        // No explicit DirectMatch is passed by a single result or a named menu selection.
        foreach (var source in new FileMenuSource?[] { null, FileMenuSource.Local })
        {
            shortcut = new ExplorerShortcut(product, Zip, "Cape_Colors.zip", source: source);
            Check(shortcut.NeedsLocalReview([offline]) && RejectDirect(offline) &&
                !shortcut.NeedsLocalReview([stale.RootElement[1]]), "未取得と消失を区別し、再確認から直接送信しない");
            shortcut.CheckDirectMatch([known[0]]);
            Check(RejectDirect(known[0], known[0]) && RejectDirect(stale.RootElement[0]) &&
                RejectDirect(stale.RootElement[1]), "単独ヒットとメニューは版の置き換えやリモートへの変更を拒否");
        }
        using var remoteRows = JsonDocument.Parse("""
            [{"file":"Cape_Lite.zip","variation":" 軽量版 ","path":"","copyAllowed":true},
             {"file":"Cape_Lite.zip","variation":"別版","path":"","copyAllowed":true},
             {"file":"Cape_Lite.zip","variation":"軽量版","path":"D:/Cape_Lite.zip","canUnityOpen":true,"stamp":"1"}]
            """);
        var remote = remoteRows.RootElement;
        shortcut = new ExplorerShortcut(product, Zip, "Cape_Lite.zip", source: FileMenuSource.Remote);
        shortcut.CheckDirectMatch([remote[0]]);
        Check(RejectDirect(remote[1]) && RejectDirect(remote[2]) && RejectDirect(remote[0], remote[1]),
            "リモートの版名と出所を確認し、ローカルの候補や別版に切り替えない");
        shortcut = new ExplorerShortcut(merged, Zip, "Twin.zip", source: FileMenuSource.Local);
        Check(shortcut.SharedName && !RejectDirect(), "同名の候補は直接操作の照合を使わず、版選択に残す");
        shortcut = new ExplorerShortcut(otherItem, Zip, "Cape_Colors.zip", source: FileMenuSource.Local);
        Check(shortcut.SharedName, "大文字違いを含む同名の候補は名前だけで選ばない");
        var combined = ExplorerEntry.ForStatus(known, product.FolderNames, colors);
        Check(combined.Files.Length == 1 && combined.Folders is ["Cape_Colors.zip"], "同名の書庫と登録フォルダを別々に表示");
        var onlyFolder = ExplorerEntry.ForStatus(known, product.FolderNames, Results("登録"));
        Check(onlyFolder.Files.Length == 0 && onlyFolder.Folders is ["登録資料"], "フォルダだけの一致で別のファイルを表示しない");
        var both = ExplorerEntry.ForStatus([known[0], known[1], known[0]], product.FolderNames, Results("ブルー"));
        Check(both.Files.Length == 2 && both.Folders.Length == 0, "同名の版を集約せずフォルダを含めない");
        bool changed = false;
        try { ExplorerEntry.ForStatus([known[0]], product.FolderNames, Results("Lite")); }
        catch (InvalidOperationException) { changed = true; }
        Check(changed, "消えた候補から別のファイルへ切り替えない");
        Check(ExplorerEntry.RemoteNames(product, Results("Cape"), Zip) is ["Cape_Lite.zip"] &&
            ExplorerEntry.RemoteNames(product, Results("Colors"), Zip).Length == 0 &&
            ExplorerEntry.RemoteNames(product, Results("夏版"), Zip).Length == 0,
            "複数一致の未取得名だけを照合し、同名フォルダーと紛らわしい版を除外する");
        Check(ExplorerEntry.RemoteNames(product, [], Zip).Contains("Cape_Lite.zip") &&
            !ExplorerEntry.RemoteNames(product, [], Zip).Contains("Cape_Colors.zip"),
            "商品名の一致では保存済みの別名があってもリモートの版を照合する");
        var sized = new AssetFile { Name = "Cape_Colors.zip", Variation = "ブルー", Status = "保存済み", Bytes = 703 };
        var sizedItem = new Asset { FileDetails = [sized] };
        var sizedChoices = new[]
        {
            new ExplorerShortcut(sizedItem, Zip, sized.Name),
            new ExplorerShortcut(sizedItem, Zip, sized.Name, source: FileMenuSource.Local),
            new ExplorerShortcut(product, Zip, sized.Name, source: FileMenuSource.Local) { DirectMatch = sized }
        };
        var unchanged = JsonElement.Parse("""
            {"file":"Cape_Colors.zip","variation":"ブルー","path":"C:/Cape_Colors.zip","stamp":"1","canUnityOpen":true,"verifiedBytes":703}
            """);
        var resized = JsonElement.Parse("""
            {"file":"Cape_Colors.zip","variation":"ブルー","path":"C:/Cape_Colors.zip","stamp":"2","canUnityOpen":true,"verifiedBytes":704}
            """);
        sized.Bytes = 704;
        foreach (var choice in sizedChoices)
        {
            choice.CheckDirectMatch([resized]);
            Check(!choice.ChangedSingleLocal(unchanged) && choice.ChangedSingleLocal(resized) &&
                choice.ChangedSingleLocal(known[0]), "単独ヒット・メニュー・選択行では表示時の容量の変更や確認不能なら配布ファイルに戻す");
        }
        Check(!new ExplorerShortcut(product, Zip, sized.Name).ChangedSingleLocal(resized),
            "元の容量が不明な場合は容量変更とみなさない");
        sized.Status = "未取得";
        var remoteChoice = new ExplorerShortcut(sizedItem, Zip, sized.Name, source: FileMenuSource.Remote);
        remoteChoice.CheckDirectMatch([stale.RootElement[1]]);
        Check(!remoteChoice.ChangedSingleLocal(stale.RootElement[1]) && !remoteChoice.ChangedSingleLocal(unchanged),
            "リモートの選択にローカルの容量確認を適用しない");
        CheckMixedSources();
        CheckProjectSources();
        Console.WriteLine("Explorer file actions OK");
    }

    private static void CheckMixedSources()
    {
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        static void Check(bool condition, string message)
        {
            if (!condition) throw new InvalidOperationException(message);
        }
        var item = new Asset
        {
            Id = "42", Saved = true, Files = ["Colors.zip", "Lite.zip", "Notes.txt"],
            FileDetails = [
                new() { Name = "Colors.zip", Status = "保存済み" },
                new() { Name = "Lite.zip", Status = "未取得" },
                new() { Name = "Notes.txt", Status = "未取得" }
            ]
        };
        using var response = JsonDocument.Parse("""
            [{"file":"Colors.zip","variation":"ブルー","path":"D:/Colors.zip","stamp":"1","canUnityOpen":true,"copyAllowed":true},
             {"file":"Lite.zip","variation":"軽量版","path":"","remotePath":"E:/Lite.zip","remoteStamp":"2","copyAllowed":true,
              "remoteState":"remote","canRemoteUnityOpen":true},
             {"file":"Notes.txt","path":"","copyAllowed":true}]
            """);
        var files = response.RootElement.EnumerateArray().ToArray();
        var local = ProjectTransfer.Sources(files);
        var remote = ProjectTransfer.RemoteSources(files);
        var all = new ExplorerShortcut(item, Zip);
        Check(all.NeedsRemote(files) && !all.NeedsRemote([files[0], files[2]]) &&
            !new ExplorerShortcut(item, Zip, "Colors.zip").NeedsRemote(files),
            "ローカルの単一候補と非対応の未取得名だけでは共有先の照合を待たない");
        var mixed = all.Local(local).Concat(all.Remote(remote)).ToArray();
        var choices = UnitySourceChoice.From(files, mixed);
        var selected = choices.Single(c => c.Matches(new LibrarySearch("軽量版")));
        Check(choices is [{ Remote: false }, { Remote: true }] &&
            mixed[selected.Index].Text("remoteStamp") == "2" && !all.MissingLocal(mixed),
            "ローカルとリモートを両方表示し、版を絞っても選択先と更新情報を維持する");
        var set = new ExplorerShortcut(item, Zip, recorded: ["Lite.zip"]);
        Check(set.Local(local).Length == 0 && set.Remote(remote).Length == 1 && !set.MissingLocal(remote),
            "マイセットで指定した版から別のローカル版へ戻さない");
        using var swapped = JsonDocument.Parse("""
            [{"file":"Colors.zip","path":"","remotePath":"E:/Colors.zip","remoteStamp":"3","copyAllowed":true,
              "remoteState":"remote","canRemoteUnityOpen":true},
             {"file":"Lite.zip","path":"D:/Lite.zip","stamp":"4","canUnityOpen":true}]
            """);
        var changed = swapped.RootElement.EnumerateArray().ToArray();
        var nowLocal = ProjectTransfer.Sources(changed);
        var nowRemote = ProjectTransfer.RemoteSources(changed);
        var colors = new ExplorerShortcut(item, Zip, "Colors.zip", source: FileMenuSource.Local);
        var lite = new ExplorerShortcut(item, Zip, "Lite.zip", source: FileMenuSource.Remote);
        Check(colors.Local(local).Length == 1 && lite.Remote(remote).Length == 1 &&
            !colors.NeedsRemote(changed) && colors.Remote(nowRemote).Length == 0 && lite.Local(nowLocal).Length == 0,
            "メニューを開いた後で同名ファイルの保存先が逆転しても出所を切り替えない");
        Check(all.Local(nowLocal).Length == 0 && all.Remote(nowRemote).Length == 0 && all.MissingLocal(remote),
            "商品単位の操作でも記録にない側の同名候補を除外し、消えたローカルの代替を自動選択しない");
        Check(new ExplorerShortcut(item, Zip, "Colors.zip", source: FileMenuSource.Folder).Local(local).Length == 0,
            "同名フォルダーから書庫への切り替え禁止");

        var offered = new ExplorerShortcut(item, Zip, offered: ["Lite.zip"]);
        Check(!offered.ReviewRemote(files) && !all.ReviewRemote(files),
            "実在を確認できた混在候補は通常の版選択へ");
        using var states = JsonDocument.Parse("""
            [{"file":"Lite.zip","path":"","copyAllowed":true,"remoteState":"missing"},
             {"file":"Lite.zip","path":"","copyAllowed":true,"remoteState":"unreachable"},
             {"file":"Lite.zip","path":"","copyAllowed":true,"remoteState":"mismatch"},
             {"file":"Lite.zip","path":"","copyAllowed":true},
             {"file":"Lite.zip","path":"","copyAllowed":true,"remoteState":"remote","canRemoteUnityOpen":false}]
            """);
        var missing = new[] { files[0], states.RootElement[0] };
        Check(!all.ReviewRemote(missing) && offered.ReviewRemote(missing) && offered.ReviewRemote([files[0]]),
            "存在しないと確認できた版と、画面に表示していたのに消えた版を区別する");
        foreach (var unavailable in states.RootElement.EnumerateArray().Skip(1))
        {
            JsonElement[] incomplete = [files[0], unavailable];
            Check(all.ReviewRemote(incomplete) && !colors.ReviewRemote(incomplete) && !colors.NeedsRemote(incomplete),
                "未確認・不通・サイズ不一致なら勝手にローカルへ進まない。ローカル名指しなら共有先を待たない");
        }
        var fromMenu = new ExplorerShortcut(item, Zip, "Lite.zip", source: FileMenuSource.Remote,
            previousNames: ["Colors.zip", "Lite.zip"]);
        Check(!lite.CanReturn && !colors.CanReturn && fromMenu.CanReturn &&
            fromMenu.ReturnFiles(response.RootElement).Select(f => f.Text("file")).SequenceEqual(["Colors.zip", "Lite.zip"]),
            "複数のファイルを表示したメニューだけに戻る。絞り込み外のファイルは追加しない");
        bool changedList = false;
        try { fromMenu.ReturnFiles(states.RootElement); }
        catch (InvalidOperationException) { changedList = true; }
        Check(changedList, "戻る先の候補が消えても商品全体に拡大しない");
        bool duplicate = false;
        try { colors.Local([local[0], local[0]]); }
        catch (InvalidOperationException) { duplicate = true; }
        Check(duplicate, "同じ保存先を指す複数候補をファイル名だけで選ばない");
        item.FileDetails[0].Status = "一部あり";
        Check(new ExplorerShortcut(item, Zip, "Colors.zip").SharedName,
            "既知の同名版が選択時に一つになっても確認する");
    }

    private static void CheckProductEdition(Asset item)
    {
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        static void Check(bool ok, string message)
        {
            if (!ok) throw new InvalidOperationException(message);
        }
        var group = item.FileDetails.Single();
        var saved = group.SharedEditions.Single(e => e.Variation == "金糸");
        var originalBytes = saved.Bytes;
        saved.Bytes = 512;
        var exact = ExplorerEntry.SoleProductEdition(item, Zip, true)
            ?? throw new InvalidOperationException("通常一覧で保存済みの金糸を特定できません");
        Check(exact.IsEdition && exact.Variation == "金糸" && exact.Bytes == 512 &&
            ExplorerLabels.Caption(item, [], exact) == "金糸　Twin.zip　ほかの版は未取得" &&
            ExplorerLabels.Caption(item, [], null) == "", "通常一覧でも版名とほかの版の状態を先に提示");
        var other = new AssetFile { Name = "Lite.zip", Status = "未取得", Variation = "軽量版" };
        var mixed = new Asset { Files = ["Twin.zip", "Lite.zip"], FileDetails = [group, other] };
        Check(ExplorerEntry.SoleProductEdition(mixed, Zip, true) == null &&
            ExplorerEntry.SoleProductEdition(mixed, Zip, true, confirmedMissing: true)?.Variation == "金糸" &&
            ExplorerEntry.SoleProductEdition(mixed, Zip, false)?.Variation == "金糸",
            "別名の未取得 ZIP を含む場合、リモート未設定または候補なしのときだけ直接操作");
        mixed.FileDetails = [group];
        Check(ExplorerEntry.SoleProductEdition(mixed, Zip, false) == null, "保存状態不明の配布名があれば選択");
        mixed.FileDetails = [group, other];
        other.Status = "保存済み";
        Check(ExplorerEntry.SoleProductEdition(mixed, Zip, false) == null, "別名でも保存済みなら選択");
        mixed.Files = ["Twin.zip"];
        other.Status = "未取得";
        other.Name = "TWIN.ZIP";
        Check(ExplorerEntry.SoleProductEdition(mixed, Zip, false) == null, "大小文字だけ違うファイルも除外");

        const string gold = """
            {"file":"Twin.zip","variation":"金糸","path":"C:/Twin.zip","stamp":"1","saved":true,"canUnityOpen":true,"verifiedBytes":512}
            """;
        var silver = JsonElement.Parse("""{"file":"Twin.zip","variation":"銀糸","saved":false}""");
        var red = JsonElement.Parse("""{"file":"Twin.zip","variation":"赤糸","saved":false}""");
        var lite = JsonElement.Parse("""{"file":"Lite.zip","variation":"軽量版","saved":false}""");
        var extra = JsonElement.Parse("""{"file":"Other.unitypackage","saved":true,"canUnityOpen":true}""");
        var searched = new Asset { Id = "89", Files = ["Twin.zip", "Lite.zip", "Other.unitypackage"], FileDetails = [
            group, new() { Name = "Lite.zip", Status = "未取得", Variation = "軽量版" },
            new() { Name = "Other.unitypackage", Status = "保存済み" }
        ] };
        var entries = ExplorerEntry.From(new LibrarySearch("zip").Find(new LibraryState { Items = [searched] }).Items.Single());
        static bool Unity(string name) => Zip(name) || name.EndsWith(".unitypackage");
        var direct = ExplorerEntry.SoleLocalUnity(searched, entries, Unity, remoteConfigured: false);
        var inventory = InventoryFiles.Resolve(searched, entries, false);
        Check(inventory.SavedEditionSummary(Unity) == "金糸　Twin.zip　保存済み　ほか 3件" &&
            InventoryFiles.Resolve(searched, [], true).SavedEditionSummary(Unity) == null &&
            new InventoryFiles([searched.FileDetails[1], .. inventory.Files], []).SavedEditionSummary(Unity) ==
                "金糸　Twin.zip　保存済み　ほか 4件",
            "保存状況では未取得の先頭ファイルより唯一の保存済み版を先に示し、対象外の別商品を数えない");
        Check(entries.Length == 2 && direct is { IsEdition: true, Variation: "金糸", Bytes: 512 } &&
            ExplorerEntry.SoleLocalUnity(searched, entries, Unity) == null &&
            ExplorerEntry.SoleLocalUnity(searched, entries, Unity, confirmedMissing: true)?.Variation == "金糸" &&
            ExplorerEntry.SoleLocalUnity(searched, [.. entries, new("Other.unitypackage", false, "保存済み", false)], Unity, false) == null &&
            ExplorerEntry.SoleLocalUnity(searched, [.. entries, new("Unknown.zip", false, "未取得", false)], Unity, false) == null,
            "複数の書庫名に一致しても、別名の未取得分に他の保存先がなければ同名の保存済み版を直接表示");
        bool Current(params JsonElement[] rest) =>
            ExplorerEntry.StillMatchingEdition(searched, entries, [JsonElement.Parse(gold), red, silver, .. rest], exact, Unity);
        Check(Current(lite, extra) && !Current(extra) && !Current(lite, lite) &&
            !Current(JsonElement.Parse("""{"file":"Lite.zip","variation":"軽量版","saved":true}""")) &&
            !Current(JsonElement.Parse("""{"file":"Lite.zip","variation":"軽量版","saved":false,"remotePath":"remote"}""")) &&
            !Current(lite, JsonElement.Parse("""{"file":"TWIN.zip","variation":"別版","saved":true}""")) &&
            !ExplorerEntry.StillMatchingEdition(searched, entries, [JsonElement.Parse(gold.Replace("512", "513")), red, silver, lite], exact, Unity),
            "検索対象外のパッケージは除き、対象内の版・容量・保存場所・件数が変われば直接渡さない");
        bool Same(string selected, params JsonElement[] rest) =>
            ExplorerEntry.StillSoleEdition(item, [JsonElement.Parse(selected), .. rest], exact, Zip);
        Check(Same(gold, red, silver) &&
            !Same(gold, silver) && !Same(gold, silver, silver) && !Same(gold, red, silver, red) &&
            !Same(gold.Replace("512", "513"), red, silver) && !Same(gold.Replace("金糸", "金糸2"), red, silver) &&
            !Same(gold.Replace("C:/Twin.zip", ""), red, silver) &&
            !Same(gold, red, JsonElement.Parse("""{"file":"Twin.zip","variation":"銀糸","saved":true}""")) &&
            !Same(gold, red, silver, JsonElement.Parse("""{"file":"New.zip","saved":true,"canUnityOpen":true}""")),
            "表示後に版・保存先・容量・候補数が変わったり登録先が未確認になった場合は直接進めない");
        var originalStatus = group.Status;
        group.Status = "保存済み";
        Check(ExplorerEntry.SoleProductEdition(item, Zip, false)?.Variation == "金糸" &&
            Same(gold, red, silver), "名前単位で保存済みの ZIP も版別の記録を照合する");
        group.Status = originalStatus;
        saved.Bytes = originalBytes;
    }

    private static void CheckProjectSources()
    {
        static bool Zip(string name) => name.EndsWith(".zip", StringComparison.OrdinalIgnoreCase);
        static void Check(bool ok, string description)
        {
            if (!ok) throw new InvalidOperationException(description);
        }
        static void Reject(Action action)
        {
            try { action(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("プロジェクトまたは配布ファイルが変わったのに選択できました。");
        }
        const string id = "42", colors = "Colors.zip", lite = "Lite.zip", other = "Other.zip";
        var item = new Asset
        {
            Id = id, Saved = true, Files = [colors, lite, other], FileDetails =
            [
                new() { Name = colors, Variation = "通常版", Status = "保存済み" },
                new() { Name = lite, Variation = "軽量版", Status = "未取得" },
                new() { Name = other, Status = "保存済み" }
            ]
        };
        var project = new UnityProject { Id = "a", Name = "衣装部屋" };
        var hit = new ProjectFileHit([colors, lite], ["Blue.unitypackage", "Coral.unitypackage"])
        {
            PackagesByFile = new Dictionary<string, string[]>
            {
                [colors] = ["Blue.unitypackage"], [lite] = ["Coral.unitypackage"]
            }
        };
        var origin = new ProjectImport(project, hit);
        using var response = JsonDocument.Parse("""
            [{"file":"Other.zip","path":"D:/Other.zip","stamp":"x","canUnityOpen":true},
             {"file":"Colors.zip","variation":"通常版","path":"D:/Colors.zip","stamp":"1","canUnityOpen":true},
             {"file":"Lite.zip","variation":"軽量版","path":"","remotePath":"E:/Lite.zip","remoteStamp":"2",
              "copyAllowed":true,"remoteState":"remote","canRemoteUnityOpen":true}]
            """);
        var all = response.RootElement.EnumerateArray().ToArray();
        var rows = origin.Files(all);
        var scope = ExplorerShortcut.ForProject(item, origin, Zip, offered: [lite]);
        scope.CheckProject(id, origin, null, rows);
        Check(scope.NeedsRemote(rows) && !scope.ReviewRemote(rows) && !scope.CanReturn &&
            scope.Local(ProjectTransfer.Sources(all)).Single().Text("file") == colors &&
            scope.Remote(ProjectTransfer.RemoteSources(all)).Single().Text("file") == lite,
            "プロジェクトの一致範囲を保ち、ローカルとリモートを両方選べる");
        var whole = new ProjectImport(project, null);
        var product = ExplorerShortcut.ForProject(item, whole, Zip);
        product.CheckProject(id, whole, null, all);
        Reject(() => product.CheckProject(id, whole, null, [all[0], all[1]]));
        Reject(() => scope.CheckProject(id, origin, null, all));
        Reject(() => scope.CheckProject(id, origin, null, [rows[0]]));
        Reject(() => ExplorerShortcut.ForProject(item, origin, Zip, other, FileMenuSource.Local));
        Reject(() => ExplorerShortcut.ForProject(item, origin, Zip, lite, FileMenuSource.Local));
        Reject(() => ExplorerShortcut.ForProject(item, origin, Zip, lite));
        Reject(() => ExplorerShortcut.ForProject(item, new(project, new([], [])), Zip));

        var local = ExplorerShortcut.ForProject(item, origin, Zip, colors, FileMenuSource.Local, [lite]);
        var remote = ExplorerShortcut.ForProject(item, origin, Zip, lite, FileMenuSource.Remote, [lite]);
        var localOrigin = origin.Narrow(colors);
        var remoteOrigin = origin.Narrow(lite);
        local.CheckProject(id, localOrigin, colors, [rows[0]]);
        remote.CheckProject(id, remoteOrigin, lite, [rows[1]]);
        Check(!local.NeedsRemote(rows) && !local.ReviewRemote([rows[0]]) && remote.NeedsRemote(rows) &&
            remote.Local(ProjectTransfer.Sources(rows)).Length == 0 && local.Remote(ProjectTransfer.RemoteSources(rows)).Length == 0,
            "個別行の出所だけを照合し、ローカル版は別の共有先を待たない");
        Check(remote.CanReturn && remote.ReturnOrigin == origin &&
            remote.ReturnFiles(response.RootElement).Select(row => row.Text("file")).SequenceEqual([colors, lite]) &&
            remote.ReturnOrigin.Narrow(colors).Hit!.Packages.Single() == "Blue.unitypackage",
            "戻ると検索前の全商品ではなく元の一致範囲と書庫ごとのパッケージ指定を復帰");
        Reject(() => local.CheckProject("43", localOrigin, colors, [rows[0]]));
        Reject(() => local.CheckProject(id, new(new() { Id = "b" }, localOrigin.Hit), colors, [rows[0]]));
        Reject(() => local.CheckProject(id, new(project, new([colors], ["Coral.unitypackage"])), colors, [rows[0]]));
        Reject(() => remote.CheckProject(id, origin, lite, [rows[1]]));
        using var stale = JsonDocument.Parse("""
            [{"file":"Lite.zip","variation":"軽量版","path":"D:/Lite.zip","stamp":"3","copyAllowed":true,"canUnityOpen":true},
             {"file":"Colors.zip","variation":"通常版","path":"","copyAllowed":true,"remoteState":"remote","remoteStamp":"4"},
             {"file":"Lite.zip","variation":"軽量版","path":""},
             {"file":"Colors.zip","variation":"限定版","path":"D:/Colors.zip","stamp":"5","canUnityOpen":true}]
            """);
        Reject(() => remote.CheckProject(id, remoteOrigin, lite, [stale.RootElement[0]]));
        Reject(() => local.CheckProject(id, localOrigin, colors, [stale.RootElement[1]]));
        Reject(() => scope.CheckProject(id, origin, null, [rows[0], stale.RootElement[2]]));
        Reject(() => local.CheckProject(id, localOrigin, colors, [stale.RootElement[3]]));
        Reject(() => remote.CheckProject(id, remoteOrigin, lite, [rows[1], rows[1]]));
    }
}
