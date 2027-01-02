using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Nodes;
using LibManor;

internal static class PanelFilesTests
{
    internal static void Run()
    {
        static void Check(bool ok, string name)
        {
            if (!ok) throw new InvalidOperationException(name);
        }
        var root = Path.Combine(Path.GetTempPath(), "蔵");
        var folder = new FilePlace(root);
        using var dir = JsonDocument.Parse("""
          {"entries":[
            {"kind":"link","name":"alias.zip","unityProduct":"123"},
            {"kind":"dir","name":"dir.7z","label":{"title":"作品","adult":true}},
            {"kind":"file","name":"Dress.ZIP","size":18,"unityProduct":"456"},
            {"kind":"file","name":"image.png","size":15}]}
          """);
        var children = FileChild.List(folder, dir.RootElement);
        Check(children[0].UnityProduct == "" && children[2].UnityProduct == "456" && children[3].UnityProduct == "",
            "登録したファイルだけに商品一覧と独立した Unity の入口を持つ");
        Check(children.Where(row => folder.HasUnityAction(row, true, [])).Select(row => row.Name).SequenceEqual(["Dress.ZIP"]) &&
            !children.Any(row => folder.HasUnityAction(row, false, [])),
            "Unity 対応のみでは商品名・拡張子・リンクを根拠にせず、保存先内の有効な行だけを残す");
        Check(children[0].Opens == null && children[3].Opens == null, "リンクと通常ファイルは移動先にしない");
        Check(children[1].Opens?.InArchive == false && children[1].Label.Flag("adult"), "フォルダの種別と年齢制限表示");
        var zip = FilePlace.Parse(" \"" + Path.Combine(root, "Dress.ZIP") + "\" ");
        Check(zip.InArchive && children[2].Opens == zip && children[2].Size == 18, "引用符付きパスと書庫の大文字小文字");
        Check(FilePlace.Parse("x.7z").InArchive && FilePlace.Parse("x.Rar").InArchive, "7z と RAR");
        using var archive = JsonDocument.Parse("""
          {"entries":[
            {"path":"leaf","dir":false,"size":18},
            {"path":"Body","dir":false,"size":5},
            {"path":"Body/衣装/a.png","dir":false,"size":25},
            {"path":"Body/衣装/b.png","dir":false,"size":22},
            {"path":"Body/in.zip","dir":false,"size":26},
            {"path":"Body2/info.txt","dir":false,"size":6}]}
          """);
        var entries = FileChild.List(zip, archive.RootElement);
        Check(entries.Length == 3 && entries[^1].Name == "leaf", "書庫が省略した親を重複なく先頭に表示");
        var body = entries.Single(e => e.Name == "Body").Opens!;
        var inner = FileChild.List(body, archive.RootElement);
        Check(inner.Length == 2 && inner[1].Opens == null && inner[1].Name == "in.zip", "書庫内は階層が一致する名前のみ。再帰展開しない");
        var outfit = inner[0].Opens!;
        Check(outfit.DiskPath == zip.DiskPath && outfit.Inner == "Body/衣装", "書庫内の名前を OS のパスに混ぜない");
        Check(outfit.Parent(default) == body && body.Parent(default) == zip && zip.Parent(default) == folder, "書庫から上へ");
        Check(outfit.Breadcrumbs().TakeLast(4).Select(a => a.Place).SequenceEqual([folder, zip, body, outfit]), "パンくずの移動先");
        var history = new FileHistory();
        history.Commit(folder);
        history.Commit(zip);
        var zipVisit = history.Visit;
        zipVisit.SetFilter("衣装");
        zipVisit.SetUnityOnly(true);
        zipVisit.Offset = 880;
        zipVisit.NestedCount = 80;
        zipVisit.ChildCount = 120;
        history.Commit(body);
        Check(history.Visit.Filter == "" && !history.Visit.UnityOnly && history.Visit.Offset == 0, "初めて開く場所は全件を先頭から表示");
        history.Visit.SetFilter("髪");
        history.Visit.Offset = 31;
        history.Commit(body);
        Check(history.Back == zip && history.Forward == null && history.Current == body, "重複した場所は履歴に増やさない");
        history.Commit(zip, -1);
        Check(history.Visit == zipVisit && history.Visit.Filter == "衣装" && history.Visit.UnityOnly && history.Visit.Offset == 880 &&
            history.Visit.NestedCount == 80 && history.Visit.ChildCount == 120, "戻ると書庫の検索と追加表示を復元");
        Check(history.Back == folder && history.Forward == body, "戻るときに進む先を保持");
        history.Commit(body, 1);
        Check(history.Visit.Filter == "髪" && history.Visit.Offset == 31, "進むと子フォルダーの表示を復元");
        history.Commit(zip, -1);
        history.Visit.SetFilter("靴");
        Check(history.Visit.Offset == 0 && history.Visit.NestedCount == 0 && history.Visit.ChildCount == 0,
            "検索を変えると以前の結果の位置と表示件数を持ち込まない");
        history.Visit.ChildCount = 80;
        history.Visit.Offset = 102;
        history.Visit.SetUnityOnly(false);
        Check(history.Visit.Offset == 0 && history.Visit.ChildCount == 0 && history.Visit.Filter == "靴",
            "Unity 対応の切り替えでは検索語を残して一覧を初期化");
        history.Commit(folder);
        Check(history.Forward == null && history.Back == zip, "戻った後の別の移動で進む履歴を破棄");
        history.Commit(zip);
        Check(history.Visit != zipVisit && history.Visit.Filter == "", "同じ ZIP を改めて開いたときは全件表示");
        history.Commit(folder);
        history.Commit(zip with { Inner = "別の場所" }, -1);
        Check(history.Visit.Filter == "" && history.Visit.Place.Inner == "別の場所", "移動先が変われば以前の検索を復元しない");
        var session = new FileSessionState();
        int changes = 0;
        session.BaselineChanged += () => changes++;
        session.Baseline = ("one", "一件目");
        session.Baseline = ("one", "一件目");
        Check(changes == 1 && new FileSessionState().Baseline == null, "比較元は変更時だけ一覧に通知し、ライブラリをまたがない");
        session.Baseline = null;
        Check(changes == 2 && session.Baseline == null, "一覧で比較元を解除");
        session.UpdateSelection(false, [], null, false);
        session.History.Commit(folder);
        session.UpdateSelection(true, [], null, false);
        Check(session.ShowProducts, "自動表示したルートは最初の選択に追従");
        var move = new FileNavigation(body);
        session.Navigate(move);
        session.UpdateSelection(true, [], null, false);
        Check(!session.ShowProducts && session.Pending == move, "再描画で移動中の要求を消さない");
        session.History.Commit(body);
        session.Finish(move, true);
        session.History.Visit.SetFilter("衣装");
        session.History.Visit.Offset = 65;
        Check(session.CanKeepListing([]) && !session.CanKeepListing([new("1", "髪.zip", false, null)]),
            "手動表示した目次は対象ファイルに変更がなければ再読込しない");
        session.UpdateSelection(false, [], null, false);
        session.UpdateSelection(true, [], null, false);
        session.History.Commit(body);
        Check(!session.ShowProducts && session.History.Current == body && session.History.Visit.Filter == "衣装" &&
            session.History.Visit.Offset == 65, "一覧やタブの往復後も手動で開いた書庫内の場所と表示を保つ");
        session.UpdateSelection(true, [new("1", "衣装.zip", false, "赤")], null, false);
        Check(session.ShowProducts, "明示されたファイルの検索結果に切り替える");
        session.Navigate(move);
        session.Finish(move, true);
        session.UpdateSelection(true, [new("1", "衣装.zip", false, "赤")], null, false);
        Check(!session.ShowProducts, "同じ検索結果の再描画は手動閲覧を保つ");
        session.UpdateSelection(true, [new("1", "衣装.zip", false, "青")], null, false);
        Check(session.ShowProducts, "同名の別の版への切り替えを優先する");
        session.Navigate(move);
        session.FollowProducts();
        session.Finish(move, true);
        Check(!session.CanKeepListing([]), "明示した商品操作が古い目次に隠れない");
        Check(session.Pending == null && session.ShowProducts, "配布ファイルへの明示切替後は遅れて届いた成功を無視");
        session.Navigate(move);
        session.Finish(move, false);
        Check(session.ShowProducts && session.Pending == null && session.History.Current == body, "失敗は以前の表示と場所を維持");
        session.History.Commit(folder, -1);
        Check(session.History.Visit.Filter == "" && session.History.Visit.Offset == 0, "絞り込みのなかった場所は先頭に戻る");
        CheckUnitySources(root, zip);
        Console.WriteLine("File panel navigation OK");
    }

    private static void CheckUnitySources(string root, FilePlace localZip)
    {
        static void Check(bool ok, string name)
        {
            if (!ok) throw new InvalidOperationException(name);
        }
        static JsonElement Read(JsonNode node)
        {
            using var document = JsonDocument.Parse(node.ToJsonString());
            return document.RootElement.Clone();
        }
        static JsonElement Rows(params JsonObject[] files) =>
            Read(new JsonArray(files.Select(file => file.DeepClone()).ToArray()));
        static void Refuse(FilePanelSource? source, string id, string path, JsonElement rows)
        {
            try { FilePanelSource.Resolve(id, path, rows, source); }
            catch (InvalidOperationException) { return; }
            throw new Exception("変更された、または一意でないファイルを選択しました");
        }

        const string id = "1234";
        var remoteRoot = root + "_remote";
        var productDir = Path.Combine(remoteRoot, id);
        var path = Path.Combine(productDir, "Dress.ZIP");
        var local = new JsonObject
        {
            ["file"] = "Dress.ZIP", ["variation"] = "A", ["path"] = localZip.DiskPath,
            ["canUnityOpen"] = true, ["stamp"] = "L1", ["downloadId"] = "101"
        };
        var remote = new JsonObject
        {
            ["file"] = "Dress.ZIP", ["variation"] = "B", ["path"] = "", ["remoteState"] = "remote",
            ["remotePath"] = path, ["remoteStamp"] = "R1", ["canRemoteUnityOpen"] = true, ["downloadId"] = "102"
        };
        var selected = FilePanelSource.Capture(id, Read(remote), remoteRoot)!;
        var registered = FilePanelSource.Capture(id, Read(local))!;
        var files = Rows(local, remote);
        var suggested = new UnlinkedEntry(localZip.DiskPath, "Dress.ZIP", false, 82, "unselected");
        var page = new UnlinkedPage(100, 101, [suggested]);
        var standalone = suggested with { Name = "Dress.UnityPackage" };
        var unlinkedRequest = standalone.OpenRequest("inspect");
        Check(!suggested.IsPackage && standalone.IsPackage && !(standalone with { Folder = true }).IsPackage &&
            unlinkedRequest["id"] == null && unlinkedRequest["projectId"] == null &&
            unlinkedRequest["path"]!.GetValue<string>() == standalone.Path &&
            unlinkedRequest["unlinked"]!["size"]!.GetValue<long>() == 82 && !unlinkedRequest.ToJsonString().Contains("unselected"),
            "未照合の単体パッケージは候補の商品を使わず登録ファイルを検査する");
        Check(page.Filter("Dress") is [var found] && found == suggested && page.Filter("Missing").Length == 0,
            "未照合の表示をファイル名で絞り込む");
        Check(page.StillListed(suggested) && !page.StillListed(suggested with { Size = 11 }) &&
            !page.StillListed(suggested with { Candidate = id }) &&
            !(page with { Files = [suggested, suggested] }).StillListed(suggested), "未照合の再確認は候補・サイズ・一意性を区別");
        Check(page.Previous == 0 && page.Last == 100 && page.Next == 101 &&
            (page with { Total = 100 }).Last == 0 && (page with { Total = 0 }).Last == 0,
            "末尾の未照合がなくなると前のページに戻る");
        Check(suggested.UnitySource(id, files) == registered && suggested.UnitySource(id, Rows(remote)) == null &&
            suggested.UnitySource(id, Rows(local, local)) == null &&
            (suggested with { Folder = true }).UnitySource(id, files) == null &&
            (suggested with { Name = "Other.zip" }).UnitySource(id, files) == null, "結び付け後に同じ手元のファイルだけを使う");
        var altered = local.DeepClone().AsObject();
        altered["verifiedBytes"] = 83;
        Check(suggested.UnitySource(id, Rows(altered)) == null, "照合後にサイズの変わったファイルは選び直す");
        var options = UnlinkedProduct.Options(Rows(
            new() { ["boothId"] = "101", ["title"] = "夜空", ["shop"] = "星座" },
            new() { ["boothId"] = "102", ["title"] = "青空", ["shop"] = "星座", ["excluded"] = true }));
        Check(UnlinkedProduct.Search(options, "夜空 星座 101") is [{ Id: "101" }] &&
            UnlinkedProduct.Search(options, "星座").Length == 1, "未照合の候補を商品名・ショップ・番号で検索し、除外済みを出さない");
        var draft = new UnlinkedPicker();
        var many = Enumerable.Range(100, 32).Select(i => new UnlinkedProduct(i.ToString(), "夜空", "星座")).ToArray();
        Check(draft.Page(many, "夜空", 0).Length == 30 && draft.HasNext && draft.Selected == null,
            "未照合の先頭 30 件を表示し、先頭の商品を自動選択しない");
        draft.Selected = many[0];
        Check(draft.Page(many, "夜空", 30) is [{ Id: "130" }, { Id: "131" }] && !draft.HasNext && draft.Selected == null,
            "31 件目以降にも移動でき、前ページの選択は引き継がない");
        draft.Selected = many[30];
        (many[30], many[31]) = (many[31], many[30]);
        Check(draft.Page(many, draft.Query, draft.Offset)[1] == draft.Selected && draft.Selected?.Id == "130",
            "未照合の別の行を整理しても検索・ページ・選択した商品を維持する");
        many[31] = many[31] with { Title = "別の商品" };
        Check(draft.Page(many, draft.Query, draft.Offset).Length == 1 && draft.Selected == null,
            "商品が変わった場合は選び直す");
        draft.Selected = many[30];
        Check(draft.Page(many[..30], draft.Query, draft.Offset).Length == 30 && !draft.HasNext &&
            draft.Offset == 0 && draft.Selected == null, "末尾の候補がなくなったら先頭に戻す");
        draft.Selected = many[0];
        Check(draft.Page(many, "星座", 0).Length == 30 && draft.Selected == null,
            "検索語を変更したら以前と同じ商品が残っても選び直す");
        Check(FilePanelSource.Resolve(id, path, files, selected).Text("variation") == "B" &&
            FilePanelSource.Resolve(id, localZip.DiskPath, files, registered).Text("variation") == "A",
            "同名のローカルとリモートは異なる版として扱う");
        Check(FilePanelSource.Capture(id, Read(remote)) == null && FilePanelSource.Capture(id, Read(local), remoteRoot) == null &&
            FilePanelSource.Capture(id, Read(remote), root) == null && FilePanelSource.Capture("", Read(remote), remoteRoot) == null,
            "出所が一致しない場合、似た名前の隣の保存先、商品未特定は候補外");
        Refuse(selected, "9999", path, files);
        Refuse(selected, id, localZip.DiskPath, files);
        Refuse(selected, id, path, Rows(local));
        Refuse(selected, id, path, Rows(remote, remote));
        Refuse(registered, id, localZip.DiskPath, Rows(local, local));
        Refuse(null, id, localZip.DiskPath, Rows(local, local));

        var sharedA = local.DeepClone().AsObject();
        sharedA["sharedLocal"] = true;
        sharedA["saved"] = true;
        sharedA["ambiguous"] = false;
        sharedA["localOnly"] = false;
        sharedA["verifiedBytes"] = 82;
        var sharedB = sharedA.DeepClone().AsObject();
        sharedB["variation"] = "B";
        sharedB["downloadId"] = "102";
        var shared = Rows(sharedB, sharedA);
        var editionA = FilePanelSource.Capture(id, Read(sharedA))!;
        var editionB = FilePanelSource.Capture(id, Read(sharedB))!;
        Check(FilePanelSource.Resolve(id, localZip.DiskPath, shared, editionA).Text("downloadId") == "101" &&
            FilePanelSource.Resolve(id, localZip.DiskPath, shared, editionB).Text("downloadId") == "102",
            "保存先の共通性を確認済みの版は、表示順に関係なく元の版で開く");
        Refuse(null, id, localZip.DiskPath, shared);
        var group = FilePanelSource.SharedFromFolder(id, localZip.DiskPath, shared)!;
        Check(group.EditionLabel == SharedLocalFile.Label && group.Edition.SharedLocal &&
            FilePanelSource.Resolve(id, localZip.DiskPath, Rows(sharedA, sharedB), group).Text("stamp") == "L1",
            "フォルダからは共通の保存先として開き、順序が変わっても検査できる");
        Check(FilePanelSource.SharedFromFolder(id, localZip.DiskPath, Rows(sharedA)) == null &&
            FilePanelSource.SharedFromFolder(id, localZip.DiskPath, Rows(sharedA, local)) == null &&
            FilePanelSource.SharedFromFolder(id, path, shared) == null, "不完全な登録や別のパスは共通の保存先にしない");
        var otherId = sharedB.DeepClone().AsObject();
        otherId["downloadId"] = "999";
        Refuse(group, id, localZip.DiskPath, Rows(sharedA, otherId));
        var larger = sharedA.DeepClone().AsObject();
        var largerB = sharedB.DeepClone().AsObject();
        larger["verifiedBytes"] = 100;
        largerB["verifiedBytes"] = 100;
        Refuse(group, id, localZip.DiskPath, Rows(larger, largerB));
        Refuse(registered, id, localZip.DiskPath, shared);
        Refuse(editionA, id, localZip.DiskPath, Rows(sharedA));
        Refuse(editionA, "9999", localZip.DiskPath, shared);
        Refuse(editionA with { Stamp = "old" }, id, localZip.DiskPath, shared);
        Refuse(editionA with { Edition = editionA.Edition with { DownloadId = "old" } }, id, localZip.DiskPath, shared);
        Check(FilePanelSource.FromHint(localZip.DiskPath, (id, null), shared) == null,
            "パスの手入力から同じ保存先の版を推測しない");
        var elsewhere = sharedA.DeepClone().AsObject();
        elsewhere["path"] = Path.Combine(root, "Other", "Dress.ZIP");
        Refuse(editionA, id, localZip.DiskPath, Rows(sharedA, sharedB, elsewhere));
        Refuse(group, id, localZip.DiskPath, Rows(sharedA, sharedB, elsewhere));
        var unverified = sharedB.DeepClone().AsObject();
        unverified["variation"] = "C";
        unverified["downloadId"] = "103";
        unverified.Remove("sharedLocal");
        Refuse(editionA, id, localZip.DiskPath, Rows(sharedA, sharedB, unverified));
        var stale = sharedB.DeepClone().AsObject();
        stale["stamp"] = "L2";
        Refuse(editionA, id, localZip.DiskPath, Rows(sharedA, stale));
        var remoteTwin = remote.DeepClone().AsObject();
        remoteTwin["variation"] = "A";
        remoteTwin["downloadId"] = "101";
        Refuse(selected, id, path, Rows(remoteTwin, remote));

        foreach (var key in new[] { "variation", "file", "downloadId", "remoteStamp", "remotePath", "remoteState", "path" })
        {
            var changed = remote.DeepClone().AsObject();
            changed[key] = "変更";
            Refuse(selected, id, path, Rows(changed));
        }
        var changedLocal = local.DeepClone().AsObject();
        changedLocal["stamp"] = "L2";
        Refuse(registered, id, localZip.DiskPath, Rows(changedLocal));
        var ambiguous = remote.DeepClone().AsObject();
        ambiguous["ambiguous"] = true;
        Refuse(selected, id, path, Rows(ambiguous));

        var folder = new JsonObject
        {
            ["path"] = productDir, ["remote"] = remoteRoot, ["label"] = new JsonObject { ["boothId"] = id },
            ["insideLibrary"] = false, ["truncated"] = false,
            ["entries"] = JsonNode.Parse("""[{"name":"Dress.ZIP","kind":"file"},{"name":"Other.zip","kind":"file"}]""")
        };
        var direct = FilePanelSource.ArchiveHint(path, Read(folder));
        Check(direct is { } remoteHint && remoteHint == (id, remoteRoot) &&
            FilePanelSource.FromHint(path, remoteHint, files) == selected &&
            FilePanelSource.FromHint(path, remoteHint, Rows(remote, remote)) == null &&
            FilePanelSource.FromHint(path, remoteHint, Rows(local)) == null,
            "手入力はリモートの親と登録を照合し、二重登録や同名の手元ファイルを選ばない");
        var localFolder = new JsonObject
        {
            ["path"] = root, ["library"] = root, ["insideLibrary"] = true, ["truncated"] = false,
            ["entries"] = new JsonArray(new JsonObject { ["name"] = "Dress.ZIP", ["kind"] = "file", ["unityProduct"] = id })
        };
        var localHint = FilePanelSource.ArchiveHint(localZip.DiskPath, Read(localFolder));
        Check(localHint is { } hint && hint.Product == id && hint.RemoteRoot == null &&
            FilePanelSource.FromHint(localZip.DiskPath, hint, files) == registered &&
            FilePanelSource.FromHint(localZip.DiskPath, hint, Rows(local, local)) == null &&
            FilePanelSource.FromHint(localZip.DiskPath, hint, Rows(remote)) == null,
            "ローカルでは親の表示名によらず一意な登録済みファイルを照合する");
        void RejectParent(Action<JsonObject> change)
        {
            var altered = localFolder.DeepClone().AsObject();
            change(altered);
            Check(FilePanelSource.ArchiveHint(localZip.DiskPath, Read(altered)) == null,
                "異なる親、同名のフォルダ、リンク、不完全な一覧や未登録のファイルを選ばない");
        }
        RejectParent(dir => dir["truncated"] = true);
        RejectParent(dir => dir.Remove("truncated"));
        RejectParent(dir => dir["path"] = productDir);
        RejectParent(dir => dir["library"] = root + "_other");
        RejectParent(dir => dir["insideLibrary"] = false);
        RejectParent(dir => dir["entries"]![0]!["kind"] = "link");
        RejectParent(dir => dir["entries"]![0]!["kind"] = "dir");
        RejectParent(dir => dir["entries"]![0]!["unityProduct"] = null);
        RejectParent(dir => dir["entries"]!.AsArray().Add(dir["entries"]![0]!.DeepClone()));
        Check(!FilePlace.Parse(Path.Combine(root, "..", "Dress.zip")).CanLookUpArchive &&
            !FilePlace.Parse("Dress.zip").CanLookUpArchive && localZip.CanLookUpArchive,
            "相対パスや親参照から商品を探さない");
        var place = new FilePlace(productDir);
        var children = FileChild.List(place, Read(folder), files);
        Check(children[0].RemoteSource == selected && children[1].RemoteSource == null, "登録済みのリモートだけを対象にする");
        Check(place.HasUnityAction(children[0], false, []) && !place.HasUnityAction(children[1], false, []),
            "リモートでは照合済みの版だけボタンと同じ条件で絞り込める");
        Check(FileChild.List(place, Read(folder), Rows(remote, remote))[0].RemoteSource == null, "同一パスが複数なら対象外");
        folder["label"] = null;
        Check(FilePanelSource.ArchiveHint(path, Read(folder)) == null, "入力した数字だけでは商品を特定しない");
        Check(FileChild.List(place, Read(folder), files)[0].RemoteSource == null, "パスの数字から商品を推測しない");

        var archive = new JsonObject
        {
            ["path"] = path, ["library"] = root, ["remote"] = remoteRoot, ["truncated"] = false,
            ["entries"] = JsonNode.Parse("""
                [{"path":"A/Blue.unitypackage"},{"path":"B/Blue.unitypackage"},{"path":"B/note.txt"}]
                """)
        };
        Check(selected.ArchiveEntries(Read(archive)).SetEquals(["A/Blue.unitypackage", "B/Blue.unitypackage"]) &&
            registered.ArchiveEntries(Read(archive)).Count == 0, "書庫の絶対パスと内側の階層を含めて区別する");
        var project = new UnityProject { Id = "p", Name = "衣装部屋", Version = "2022.3.22f1" };
        var scope = new ProjectImport(project, new(["Dress.ZIP"], ["Blue.unitypackage"]));
        var scoped = new FilePlace(path, "") { Source = selected, Origin = scope };
        var destination = new ProjectPanelTarget(project.Id, selected.Product, scope.Hit, null);
        var bound = scoped with { ProjectTarget = destination };
        var token = new JsonObject { ["root"] = remoteRoot, ["remote"] = true, ["stamp"] = "file-v1" };
        var independent = new JsonObject
        {
            ["path"] = productDir, ["remote"] = remoteRoot, ["insideLibrary"] = false,
            ["entries"] = new JsonArray(new JsonObject
            {
                ["kind"] = "file", ["name"] = "Dress.ZIP", ["librarySource"] = token.DeepClone()
            })
        };
        var tab = FileChild.List(place, Read(independent)).Single();
        Check(place.HasUnityAction(tab, false, []), "商品未登録でもホストが確認した書庫は Unity 対応に含める");
        var independentSource = new LibraryFileSource(path, remoteRoot, true, "file-v1");
        Check(tab.LibrarySource == independentSource && tab.Opens?.LibrarySource == independentSource &&
            tab.UnityProduct == "" && tab.RemoteSource == null, "商品未登録の書庫はホストの保存先を維持する");
        var tabRequest = independentSource.Request("inspect");
        Check(!tabRequest.ContainsKey("id") && !tabRequest.ContainsKey("remoteSource") &&
            tabRequest["stamp"]!.GetValue<string>() == "file-v1" && JsonNode.DeepEquals(tabRequest["librarySource"], token),
            "商品番号やリモートの版を補わず検査する");
        var directoryEntry = independent["entries"]![0]!;
        directoryEntry["kind"] = "link";
        Check(FileChild.List(place, Read(independent)).Single().LibrarySource == null, "リンクは対象外");
        directoryEntry["kind"] = "file";
        directoryEntry["unityProduct"] = id;
        Check(FileChild.List(place, Read(independent)).Single().LibrarySource == null, "商品付きの行を未登録扱いにしない");
        directoryEntry["unityProduct"] = null;
        independent["remote"] = root;
        Check(FileChild.List(place, Read(independent)).Single().LibrarySource == null, "別の保存先の情報を拒否");
        var unownedZip = archive.DeepClone().AsObject();
        Check(tab.Opens!.ImportEntries(Read(unownedZip)).Count == 0 &&
            FileChild.List(tab.Opens, Read(unownedZip)).Length > 0,
            "書庫の送信元を確認できない場合は中身の閲覧だけを維持する");
        unownedZip["librarySource"] = token.DeepClone();
        Check(tab.Opens.ImportEntries(Read(unownedZip)).SetEquals(["A/Blue.unitypackage", "B/Blue.unitypackage"]) &&
            (bound with { LibrarySource = independentSource }).ImportEntries(Read(unownedZip)).Count == 0 &&
            (bound with { LibrarySource = independentSource, Source = null }).ImportEntries(Read(unownedZip)).Count == 0,
            "商品と無関係な書庫だけを対象にし、プロジェクト指定の制約を外さない");
        unownedZip["truncated"] = true;
        Check(tab.Opens.ImportEntries(Read(unownedZip)).Count == 0, "未登録の書庫も不完全な目次なら対象外");
        unownedZip["truncated"] = false;
        unownedZip["librarySource"]!["stamp"] = "file-v2";
        Check(tab.Opens.ImportEntries(Read(unownedZip)).Count == 0, "差し替えた書庫に以前の選択を使わない");
        Check(bound.CanUseOrigin(destination) && !bound.CanUseOrigin(null) &&
            !bound.CanUseOrigin(destination with { }) && !scoped.CanUseOrigin(destination) &&
            !(bound with { Source = null }).CanUseOrigin(destination) &&
            (scoped with { Origin = null }).CanUseOrigin(null), "プロジェクトから開いた書庫は元の宛先の表示に限り操作可");
        var browser = new FileSessionState();
        var request = new FileNavigation(bound);
        browser.Navigate(request);
        browser.UpdateSelection(true, [], destination, false);
        browser.Finish(request, true);
        browser.UpdateSelection(true, [], destination, false);
        Check(!browser.ShowProducts, "同じ宛先の再描画では書庫を残す");
        browser.UpdateSelection(true, [], destination with { }, false);
        Check(browser.ShowProducts, "別の宛先の操作では前の書庫を閉じる");
        archive["entries"]!.AsArray().Add(new JsonObject { ["path"] = "A/Red.unitypackage" });
        var child = FileChild.List(scoped, Read(archive)).First().Opens!;
        var nested = bound.ImportEntries(Read(archive));
        Check(bound.NestedImports(nested, new(""), true).SequenceEqual(["A/Blue.unitypackage", "B/Blue.unitypackage"]) &&
            bound.NestedImports(nested, new("B/"), true) is ["B/Blue.unitypackage"] &&
            FileChild.List(child, Read(archive)).Where(row => child.HasUnityAction(row, false, nested))
                .Select(row => row.Name).SequenceEqual(["Blue.unitypackage"]),
            "Unity 対応のみでプロジェクトの対象外を除外し、下層の候補と検索語を両立");
        Check(bound.NestedImports(nested, new("blue")).SequenceEqual(["A/Blue.unitypackage", "B/Blue.unitypackage"]) &&
            bound.NestedImports(nested, new("B/ ＢＬＵＥ")) is ["B/Blue.unitypackage"] &&
            bound.NestedImports(nested, new("Red")).Length == 0 &&
            bound.NestedImports(nested, new("")).Length == 0, "書庫内の検索は同名の階層を区別しプロジェクトの制約を残す");
        nested.UnionWith(["A/Sub/Blue.unitypackage", "AB/Sub/Blue.unitypackage", "A/sub/Body.png"]);
        Check(child.NestedImports(nested, new(""), true).SequenceEqual(["A/Sub/Blue.unitypackage", "A/sub/Body.png"]),
            "名前の指定がなくても現在地より下だけを表示する");
        Check(child.NestedImports(nested, new("blue")) is ["A/Sub/Blue.unitypackage"] &&
            child.NestedImports(nested, new("sub png")) is ["A/sub/Body.png"] &&
            place.NestedImports(nested, new("blue")).Length == 0 &&
            bound.NestedImports([], new("blue")).Length == 0,
            "直下との重複や隣接フォルダを除外し、書庫の外や候補なしでは表示しない");
        var filtered = child.FilteredImports(nested,
            [new("Blue.unitypackage", "file", 15, null), new("Red.unitypackage", "file", 20, null),
                new("Sub", "dir", null, null)], child.NestedImports(nested, new("blue")));
        Check(filtered is ["A/Blue.unitypackage", "A/Sub/Blue.unitypackage"] &&
            child.FilteredImports(nested, [], []).Length == 0 &&
            place.FilteredImports(nested, [], filtered).Length == 0,
            "検索結果の操作は直下と下層の該当分だけを含め、他の版やフォルダを拾わない");
        static JsonElement[] Packages(params string[] paths) => paths.Select(path =>
            Read(new JsonObject { ["entry"] = path })).ToArray();
        var packageRows = Packages("B/Blue.unitypackage", filtered[1], "A/Red.unitypackage", filtered[0]);
        Check(FilePlace.ResolveImports(packageRows, filtered).Select(row => row.Text("entry"))
            .SequenceEqual(filtered.Reverse()), "再確認後の表示順でも同名ファイルの階層を保つ");
        static void RejectMatches(JsonElement[] rows, string[] expected)
        {
            try { FilePlace.ResolveImports(rows, expected); }
            catch (InvalidOperationException) { return; }
            throw new Exception("欠落・重複した検索結果を Unity に渡せてしまいました");
        }
        RejectMatches(packageRows, []);
        RejectMatches(packageRows, [filtered[0], filtered[0]]);
        RejectMatches(Packages(filtered[0], filtered[0]), filtered);
        RejectMatches(Packages(filtered[0], "B/Blue.unitypackage"), filtered);
        RejectMatches(Packages(filtered[0], filtered[1].ToLowerInvariant()), filtered);
        Check(scoped.ContainingFolder("Blue.unitypackage") == scoped &&
            scoped.ContainingFolder("A/B/Blue.unitypackage") == (scoped with { Inner = "A/B" }) &&
            scoped.ContainingFolder("A/Blue.unitypackage") != scoped.ContainingFolder("B/Blue.unitypackage"),
            "候補からの移動は同名の各階層を区別し、書庫と版と宛先を維持する");
        Check(FilePlace.Submitted($" \"{path}\" ", child) == child && !child.CanLookUpArchive &&
            FilePlace.Submitted(localZip.DiskPath, child) == localZip &&
            FilePlace.Submitted(path, null) == new FilePlace(path, "") &&
            FilePlace.Submitted(path, new FilePlace(path)).InArchive == false,
            "同じ書庫への移動は中の位置と版と宛先を保つ。別のパスや非表示の履歴からは引き継がない");
        var trail = child.Breadcrumbs().ToArray();
        int first = FilePlace.RootCrumb(trail, Read(archive));
        Check(trail[first].Place.DiskPath == remoteRoot && trail[^1].Place == child &&
            FilePlace.RootCrumb(trail, Read(new JsonObject())) == 0,
            "設定済みの保存先より上だけをメニューにまとめ、書庫内の階層と宛先を保つ");
        Check(child.Origin == scope && child.Parent(default) == scoped &&
            child.Breadcrumbs().TakeLast(2).All(crumb => crumb.Place.Origin == scope) &&
            scoped.Parent(default)?.Origin == null && FilePlace.Parse(path).Origin == null,
            "プロジェクトの宛先は同じ書庫内とパンくずだけで引き継ぐ");
        Check(child.ImportEntries(Read(archive)).SetEquals(["A/Blue.unitypackage", "B/Blue.unitypackage"]) &&
            (scoped with { Origin = null }).ImportEntries(Read(archive)).Count == 3,
            "同名の各階層を残し、プロジェクトの検索に一致しない行は送信対象から除外");
        var missing = scoped with { Origin = new(project, new(["Dress.ZIP"], ["Blue.unitypackage", "Gone.unitypackage"])) };
        Check(missing.ImportEntries(Read(archive)).Count == 0, "一致した版の一部がなくなったら送信不可");
        var visits = new FileHistory();
        visits.Commit(scoped);
        visits.Commit(scoped with { Origin = null });
        Check(visits.Back == scoped && visits.Current?.Origin == null, "同じパスの通常閲覧には前の宛先を使わない");
        archive["truncated"] = true;
        Check(selected.ArchiveEntries(Read(archive)).Count == 0, "一部だけの目次は使用しない");
        archive["truncated"] = false;
        archive["entries"]!.AsArray().Add(new JsonObject { ["path"] = "B/Blue.unitypackage" });
        Check(selected.ArchiveEntries(Read(archive)).Count == 0, "同一項目が複数ある書庫は渡せない");
        archive["entries"] = JsonNode.Parse("""[{"path":"Body/瞳.png","unityLoose":true}]""");
        Check(selected.ArchiveEntries(Read(archive)).SetEquals(["Body/瞳.png"]), "素材だけの書庫");
        archive["remote"] = root;
        Check(selected.ArchiveEntries(Read(archive)).Count == 0, "リモートの設定変更後に元の選択を使わない");
        archive["path"] = localZip.DiskPath;
        Check(registered.ArchiveEntries(Read(archive)).Count == 1, "ローカルの書庫はローカルの保存先を確認");

        var zip = new FilePlace(path, "") { Source = selected };
        var inner = FileChild.List(zip, Read(archive)).Single().Opens!;
        var history = new FileHistory();
        history.Commit(zip);
        history.Visit.SetFilter("衣装");
        history.Commit(zip with { });
        Check(history.Visit.Filter == "衣装", "商品から戻ったとき同じ場所の絞り込みを保つ");
        history.Commit(inner);
        Check(history.Visit.Filter == "", "別の階層へ絞り込みを持ち込まない");
        history.Commit(localZip with { Source = registered });
        Check(inner.Parent(default) == zip && inner.Breadcrumbs().TakeLast(2).First().Place == zip &&
            history.Back?.Source == selected && history.Current?.Source == registered && zip.Parent(default)?.Source == null,
            "書庫の中と戻る履歴では出所を保ち、書庫の外へ持ち出さない");
    }
}
