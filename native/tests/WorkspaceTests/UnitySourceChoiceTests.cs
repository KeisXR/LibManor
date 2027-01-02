using System;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class UnitySourceChoiceTests
{
    private static void Check(bool ok, string what)
    {
        if (!ok) throw new InvalidOperationException(what);
    }

    internal static void Run()
    {
        CheckSharedLocal();
        CheckSharedArchive();
        CheckExpandedEntries();
        CheckPreviewDrafts();
        using var response = JsonDocument.Parse("""
            [
              {"file":"Twin.zip","variation":"双星・昼版","size":300},
              {"file":"Cape.zip","variation":"マント","canUnityOpen":true,"path":"D:\\Cape.zip","stamp":"a","verifiedBytes":8192},
              {"file":"twin.ZIP","variation":"双星・夜版","canUnityOpen":true,"path":"D:\\Night\\twin.ZIP","stamp":"b","verifiedBytes":106496},
              {"file":"Blue.zip","variation":"A\u202e版","canRemoteUnityOpen":true,"remoteState":"remote",
               "remotePath":"E:\\Shared\\Blue.zip","remoteStamp":"c","verifiedBytes":0},
              {"file":"Blue.zip","variation":"A版","path":"D:\\fail","verifiedBytes":-1}
            ]
            """);
        var rows = response.RootElement.EnumerateArray().ToArray();
        using var hints = JsonDocument.Parse("""
            [{"file":"Cape.zip","variation":"通常版","path":"D:\\Coast\\Cape.zip","stamp":"L","canUnityOpen":true,
              "packageEntries":["A/Blue.unitypackage","B/Coral.unitypackage","C/Coral.unitypackage"]},
             {"file":"Cape.zip","variation":"別版","path":"D:\\Other\\Cape.zip","stamp":"R","canUnityOpen":true}]
            """);
        var files = hints.RootElement.EnumerateArray().ToArray();
        var indexed = UnitySourceChoice.From(files, files);
        var terms = new LibrarySearch("通常版 ＣＯＲＡＬ");
        Check(indexed.Single(c => c.Matches(terms)) is { Index: 0, HasEntries: true } &&
            !indexed[0].Matches(new("Blue Coral")), "同じ商品の異なるパッケージや別の版で条件を補わない");
        var preview = indexed[0].Preview(terms);
        var all = new LibrarySearch("");
        var coral = indexed[0].PreviewActions(terms);
        Check(preview.Count == 2 && coral is ["B/Coral.unitypackage", "C/Coral.unitypackage"] &&
            indexed[0].PreviewActions(all) is ["A/Blue.unitypackage", "B/Coral.unitypackage", "C/Coral.unitypackage"] &&
            indexed[0].Preview(all).Count == 3 && indexed[1].PreviewActions(all).Length == 0,
            "表示の先頭3件を選べ、同名パッケージは書庫内パスで区別する");
        Check((indexed[0] with { Remote = true }).PreviewActions(all).Length == 0 &&
            (indexed[0] with { SharedLocal = true }).PreviewActions(all).Length == 0 &&
            indexed[0].PreviewActions(new("Blue")).Length == 0, "リモート、共通保存先、単独の一致に候補を重ねない");
        var exact = indexed[0].ShortcutQuery(terms, coral[1]);
        var stale = new UnityFileFilter
        {
            Query = "通常版 ＣＯＲＡＬ", RemoteOnly = false, Offset = 360, Previous = 1,
            ShortcutEntry = coral[1], PreviewBatch = new(coral, null)
        };
        var retry = indexed[0].DiscardPreview(stale);
        Check(retry is { ReviewArchive: true, HasEntries: false, Index: 0, Edition: "通常版", Remote: false } &&
            retry.Path == indexed[0].Path && !retry.Matches(terms) && retry.Matches(new("通常版")) &&
            retry.Preview(terms).Query.Length == 0 && retry.PreviewActions(all).Length == 0 &&
            retry.SingleEntry(new("Blue")) == null && indexed[0].HasEntries &&
            stale is { Query: "通常版 ＣＯＲＡＬ", RemoteOnly: false, Offset: 0, Previous: 0, ShortcutEntry: null, PreviewBatch: null },
            "書庫の再照合失敗時は版・保存先・検索語を維持し、古い索引と単体・一括の選択だけを破棄する");
        bool obsoleteRejected = false;
        try { retry.ShortcutQuery(terms, coral[1]); }
        catch (InvalidOperationException) { obsoleteRejected = true; }
        Check(obsoleteRejected, "古い索引のショートカットを再送しない");
        using var current = JsonDocument.Parse("""[{"entry":"B/Coral.unitypackage"},{"entry":"C/Coral.unitypackage"}]""");
        var packages = current.RootElement.EnumerateArray().ToArray();
        var history = new UnityArchiveHistory();
        var source = new UnityArchiveHistory.Source("100", FileEdition.From("衣装", files[0]), retry.Path, retry.Remote);
        var before = new UnityArchiveHistory.Scope(source, "L", "zip", "", "", null);
        var after = before with { ReviewArchive = retry.ReviewArchive };
        history.Save(before, packages, new UnityFileFilter { Checked = [1] });
        Check(history.Take(after, packages) == null, "再照合失敗前のチェックを引き継がない");
        history.Save(after, packages, new UnityFileFilter { Query = "B/", Checked = [0] });
        Check(history.Take(after, packages) is { Query: "B/", Checked: [0] }, "選び直した後の戻るでは新しい選択だけを復元する");
        using var extra = JsonDocument.Parse("""[{"entry":"A/Blue.unitypackage"},{"entry":"D/Coral.unitypackage"}]""");
        var blue = extra.RootElement[0];
        var other = extra.RootElement[1];
        Check(UnityArchiveSelection.ConfirmPreviewBatch([packages[1], blue, packages[0]], preview.Query, coral)
                .SequenceEqual([0, 2]) &&
            UnityArchiveSelection.ConfirmPreviewBatch(packages, "", coral).SequenceEqual([0, 1]),
            "索引の並びによらず書庫の順で表示中の一致分だけを選ぶ");
        var group = new UnityPreviewBatch([.. coral, "A/Blue.unitypackage"], [coral[0], coral[1]]);
        Check(UnityArchiveSelection.ConfirmPreviewBatch([packages[1], blue, packages[0]], "", group)
                .SequenceEqual([0, 2]) &&
            UnityArchiveSelection.ConfirmPreviewBatch([packages[1], blue, packages[0]], "", group with { Subset = [coral[0]] })
                .SequenceEqual([2]) &&
            UnityArchiveSelection.ConfirmPreviewBatch([packages[1], blue, packages[0]], "", group with { Subset = null })
                .SequenceEqual([0, 1, 2]), "一部選択と全件を区別し、元の書庫順に渡す");
        void RejectSubset(JsonElement[] actual, UnityPreviewBatch batch)
        {
            try { UnityArchiveSelection.ConfirmPreviewBatch(actual, "", batch); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("表示と異なる書庫か無効な選択を受け付けた");
        }
        RejectSubset(packages, group); // Even an unchecked entry disappearing invalidates the preview.
        RejectSubset([.. packages, other], group);
        RejectSubset([.. packages, blue, other], group);
        RejectSubset([.. packages, blue], group with { Subset = [] });
        RejectSubset([.. packages, blue], group with { Subset = [coral[0], coral[0]] });
        RejectSubset([.. packages, blue], group with { Subset = [coral[0], "D/Coral.unitypackage"] });
        void RejectBatch(JsonElement[] actual, string query, string[] expected)
        {
            try { UnityArchiveSelection.ConfirmPreviewBatch(actual, query, expected); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("表示と異なる複数パッケージを受け付けた");
        }
        RejectBatch([packages[0]], preview.Query, coral);
        RejectBatch([.. packages, other], preview.Query, coral);
        RejectBatch([.. packages, blue], "", coral);
        RejectBatch([packages[0], other], preview.Query, coral);
        RejectBatch([.. packages, packages[0]], preview.Query, coral);
        RejectBatch(packages, "", [coral[0]]);
        RejectBatch([packages[0], packages[0]], "", [coral[0], coral[0]]);
        Check(exact == coral[1] && UnityArchiveSelection.ConfirmsEntry(packages, exact, coral[1]) &&
            !UnityArchiveSelection.ConfirmsEntry([packages[0]], exact, coral[1]) &&
            !UnityArchiveSelection.ConfirmsEntry([.. packages, packages[1]], exact, coral[1]) &&
            indexed[0].ShortcutQuery(new("通常版 Blue"), "A/Blue.unitypackage") == new LibrarySearch("Blue").Query,
            "直接選択には最新の書庫で一意な一致が必要。単独検索は元の検索条件も再照合する");
        bool rejected = false;
        try { indexed[0].ShortcutQuery(terms, "A/Blue.unitypackage"); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "非表示の項目を渡さない");
        Check(preview.Summary == "B/Coral.unitypackage\nC/Coral.unitypackage" &&
            preview.Query == new LibrarySearch("Coral").Query && !preview.ShowPath, "書庫に渡すのは中身に一致した語だけ");
        Check(indexed[0].Preview(new("Coast/ Blue")) is { ShowPath: true, Summary: "A/Blue.unitypackage" } &&
            indexed[0].Preview(new("通常版")).Query.Length == 0 &&
            indexed[0].Preview(new("")).Summary.EndsWith("ほか 1 件") &&
            !indexed[1].HasEntries && !indexed[1].Matches(new("Coral")), "パスと版を区別し、未索引の同名版へ内容を流用しない");
        var limited = UnitySourceChoice.From(files, files, new(["Cape.zip"], ["Blue.unitypackage"]));
        Check(!limited[0].Matches(new("Coral")) && limited[0].Preview(new("")).Summary == "A/Blue.unitypackage",
            "プロジェクト側で絞り込んだ対象を超えて候補を見せない");
        Check(indexed[0].SingleEntry(new("通常版 ＢＬＵＥ")) == "A/Blue.unitypackage" &&
            indexed[0].SingleEntry(new("Coast/ Blue")) == "A/Blue.unitypackage" &&
            indexed[0].SingleEntry(terms) == null && indexed[0].SingleEntry(new("B/Coral")) == "B/Coral.unitypackage",
            "版や保存先の条件を除いた検索で1件だけなら、同名の別フォルダを区別して書庫内の元のパスを使う");
        Check(indexed[1].SingleEntry(new("Blue")) == null && limited[0].SingleEntry(new("Blue")) == "A/Blue.unitypackage" &&
            limited[0].SingleEntry(new("Coral")) == null && limited[0].SingleEntry(new("")) == null &&
            limited[0].SingleEntry(new("通常版")) == null && limited[0].SingleEntry(new("Coast/")) == null,
            "索引なし・対象外の項目・書庫の中身を指定しない検索では直接選択しない");
        using var ambiguous = JsonDocument.Parse($$"""
            [{"file":"Wardrobe.zip","path":"D:\\Wardrobe.zip","packageEntries":[
              "Duplicate.unitypackage","Duplicate.unitypackage","Same.unitypackage","ＳＡＭＥ.unitypackage",
              "Raw/Ｓｋｙ.UNITYPACKAGE","San\u202eitized.unitypackage","Plain.txt",
              "Long/{{new string('a', 200)}}/{{new string('b', 200)}}/Top.unitypackage"]}]
            """);
        var paths = ambiguous.RootElement.EnumerateArray().ToArray();
        var strict = UnitySourceChoice.From(paths, paths).Single();
        Check(strict.PreviewActions(new("Same")).Length == 0 && strict.PreviewActions(all).Length == 0 &&
            strict.PreviewActions(new("unitypackage")).Length == 0, "表記ゆれや重複パスは候補から直接選択しない");
        Check(strict.SingleEntry(new("Sky")) == "Raw/Ｓｋｙ.UNITYPACKAGE" &&
            strict.SingleEntry(new("Same")) == null && strict.SingleEntry(new("Duplicate")) == null,
            "検索用に正規化した文字列を渡さず、表記ゆれで複数一致する場合も同一パスの重複も除く");
        Check(strict.Preview(new("Sanitized")).Summary == "Sanitized.unitypackage" &&
            strict.SingleEntry(new("Sanitized")) == null && strict.Preview(new("Long/")).Summary.EndsWith("…") &&
            strict.SingleEntry(new("Long/")) == null && strict.SingleEntry(new("Plain")) == null,
            "制御文字の除去や省略が必要な表示とパッケージ以外は候補を表示しても直接選択しない");
        var local = ProjectTransfer.Sources(rows);
        var choices = UnitySourceChoice.From(rows, local);
        Check(choices is [{ SharedName: false, Bytes: 8192 }, { SharedName: true, SharedLabel: false, Bytes: 106496 }],
            "未保存の同名版も確認対象に含め、容量は実ファイルの値を表示する");
        var query = new LibrarySearch("ＴＷＩＮ 夜版 night/");
        var match = choices.Single(c => c.Matches(query));
        Check(match.Index == 1 && local[match.Index].Text("stamp") == "b" && match.Matches(new LibrarySearch(@"D:\Night")),
            "版・名前・保存先での検索後も元の候補と確認情報の組を保つ");
        Check(choices[0].Matches(new LibrarySearch("まんと")) && !choices[0].Matches(query),
            "かなの表記をそろえて版名を探す");
        var pair = new[] { rows[0], rows[2] };
        Check(UnitySourceChoice.From(pair, ProjectTransfer.Sources(pair)) is [{ SharedName: true, Index: 0 }],
            "開けるのが一つだけでも同名の別版があれば利用者が版を選ぶ");
        var remote = UnitySourceChoice.From(rows, ProjectTransfer.RemoteSources(rows)).Single();
        Check(remote.Remote && remote.SharedLabel && remote.Title == "A版" && remote.Path == @"E:\Shared\Blue.zip" &&
            remote.Bytes == 0 && rows[3].Text("variation") != remote.Title, "表示用の整形で同じラベルになる場合は保存先で区別する");
        var mixed = UnitySourceChoice.From(rows, [.. local, rows[3]]);
        var byLabel = new LibrarySearch("りもーと Ｂｌｕｅ A版");
        var hit = mixed.Single(c => c.Matches(byLabel));
        Check(hit.Index == 2 && hit.Remote && hit.MatchesLabel(byLabel) &&
            hit.Matches(new LibrarySearch(@"リモート Shared/")) && !hit.MatchesLabel(new LibrarySearch(@"リモート Shared/")),
            "保存先の表示名と版名で絞り込め、保存先のパスが一致理由のときだけ区別できる");
        Check(mixed.Single(c => c.Matches(new LibrarySearch("ローカル まんと"))).Index == 0 &&
            mixed.All(c => c.AtLocation(null)) && mixed.Count(c => c.AtLocation(false)) == 2 &&
            mixed.Single(c => c.AtLocation(true)).Index == 2 &&
            !(mixed[0] with { Name = "リモート.zip" }).AtLocation(true),
            "文字列とは別に保存先で絞り込み、選択位置を詰め直さない");
        Check(UnitySourceChoice.VerifiedBytes(rows[0]) == null && UnitySourceChoice.VerifiedBytes(rows[4]) == null &&
            UnitySourceChoice.VerifiedBytes(default) == null, "未照合または無効な容量を表示しない");
    }

    private static void CheckPreviewDrafts()
    {
        using var data = JsonDocument.Parse("""
            {"file":"Color.zip","packageEntries":["A.unitypackage","B.unitypackage","C.unitypackage","D.unitypackage","E.unitypackage"]}
            """);
        var file = data.RootElement;
        var choice = UnitySourceChoice.From([file], [file]).Single();
        var state = new UnityFileFilter();
        var all = new LibrarySearch("");
        var first = choice.PreviewActions(all);
        var names = choice.PreviewActions(all, 5);
        using var listing = JsonDocument.Parse("""
            [{"entry":"E.unitypackage"},{"entry":"D.unitypackage"},{"entry":"C.unitypackage"},
             {"entry":"B.unitypackage"},{"entry":"A.unitypackage"}]
            """);
        var rows = listing.RootElement.EnumerateArray().ToArray();
        var draft = state.Draft(choice, all, names.Length, first)!;
        Check(first.Length == 3 && draft.Batch(first) == null && draft.Batch(names) is { Subset: null },
            "省略された ZIP には全件を検査するボタンを出さない");
        var bulk = new UnityPreviewChecks(names);
        Check(!bulk.TrySetChecks(first, true) && !bulk.TrySetChecks(names.Reverse().ToArray(), true) &&
            !bulk.Edited && bulk.Count == 0, "一部の表示や並びの変わった候補から全選択しない");
        Check(bulk.TrySetChecks(names, true) && bulk.Edited && bulk.Count == 5 && draft.Count == 0,
            "すべての候補を表示した書庫だけを選択する");
        bulk.Check(names[1], false);
        Check(!bulk.TrySetChecks(first, false) && bulk.Count == 4 &&
            bulk.Resolve(rows, "").SequenceEqual([0, 1, 2, 4]), "非表示のチェックを解除せず、除外した分以外を書庫順に渡す");
        Check(bulk.TrySetChecks(names, false) && bulk.Resolve(rows, "").Length == 0,
            "一括解除後に書庫を開いても以前のチェックを復活させない");
        bulk.Check(first[1], true);
        Check(bulk.TrySetChecks(first, false) && bulk.Count == 0 && bulk.Batch(first) == null,
            "一部表示でも表示中のチェックだけなら解除できる");
        draft.Check(first[0], true);
        draft.Check(first[2], true);
        var requested = draft.Batch(first)!;
        Check(requested.Expected.SequenceEqual(names) && requested.Subset?.Length == 2 &&
            UnityArchiveSelection.ConfirmPreviewBatch(rows, "", requested).SequenceEqual([2, 4]) &&
            draft.Resolve(rows, "").SequenceEqual([2, 4]), "先頭 3 件で選んだ 2 件を検査・書庫表示に引き継ぐ");
        bool rejected = false;
        try { UnityArchiveSelection.ConfirmPreviewBatch(rows[1..], "", requested); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "省略された 5 件目が消えても検査を続けない");
        draft.ReturnFromArchive(rows, "", [0, 3]);
        Check(!draft.Edited && draft.Count == 2 && draft.Contains(names[4]) && draft.Contains(names[1]) &&
            draft.RequiredLimit == 5 && draft.Batch(first) == null, "書庫で選び直した分だけを復元し、隠れたまま検査しない");
        state.RevealChecked(choice.Index, draft.RequiredLimit);
        Check(state.PackageLimit(choice.Index) == 5 &&
            UnityArchiveSelection.ConfirmPreviewBatch(rows, "", draft.Batch(names)!).SequenceEqual([0, 3]),
            "配布ファイルに戻ったら選択の末尾まで表示し、最新の 2 件だけを検査する");
        draft.Check(names[4], false);
        Check(draft.Edited && draft.Resolve(rows, "").SequenceEqual([3]) &&
            state.Draft(choice with { Index = 1 }, all, 5, first) is { Count: 0 },
            "再編集と別の配布ファイルを区別する");
        draft.ReturnFromArchive(rows, "", []);
        Check(!draft.Edited && draft.Count == 0, "書庫で全解除したら以前の選択を復元しない");
        using var extra = JsonDocument.Parse("""{"entry":"outside.unitypackage"}""");
        var outside = extra.RootElement;
        draft.ReturnFromArchive([.. rows, outside], "", [5]);
        Check(draft.ArchiveOnly && draft.Batch(names) == null, "一覧の候補と違う書庫の選択を混ぜない");
        var limited = new UnityPreviewChecks(names);
        limited.ReturnFromArchive([.. rows, outside], ".unitypackage", [0]);
        Check(limited.ArchiveOnly, "書庫の再照合失敗時は一部の選択だけを引き継がない");
        using var filtered = JsonDocument.Parse("""
            [{"entry":"Cape/A.unitypackage"},{"entry":"Cape/B.unitypackage"},{"entry":"C.unitypackage"}]
            """);
        var byFolder = new UnityPreviewChecks(["Cape/A.unitypackage", "Cape/B.unitypackage"]);
        byFolder.ReturnFromArchive(filtered.RootElement.EnumerateArray().ToArray(), "Cape/", [1, 2]);
        Check(byFolder.ArchiveOnly && byFolder.Count == 0 &&
            !byFolder.TrySetChecks(["Cape/A.unitypackage", "Cape/B.unitypackage"], true) &&
            !byFolder.TrySetChecks(["Cape/A.unitypackage", "Cape/B.unitypackage"], false),
            "検索外の選択を含む場合は書庫でのみ確認する");
        state.ResetPackages();
        Check(state.Draft(0) == null && state.Draft(1) == null && state.PackageLimit(0) == 3,
            "条件を変えると全てのチェックと展開件数を消す");
        Check(state.Draft(choice with { Remote = true }, all, 5, first) == null &&
            state.Draft(choice with { SharedLocal = true }, all, 5, first) == null &&
            state.Draft(choice, all, 257, first) == null,
            "リモート・共通保存先・上限を超える書庫は除外する");
    }

    private static void CheckExpandedEntries()
    {
        using var data = JsonDocument.Parse("""
            {"file":"Color.zip","packageEntries":["A.unitypackage","B.unitypackage","C.unitypackage","D.unitypackage",
                "Folder/D.unitypackage","E.unitypackage","Ｅ.unitypackage","F.unitypackage"]}
            """);
        var file = data.RootElement;
        var names = file.GetProperty("packageEntries").EnumerateArray().Select(e => e.GetString()!).ToArray();
        var choice = UnitySourceChoice.From([file], [file]).Single();
        var page = new UnityFileFilter();
        var search = new LibrarySearch("");
        Check(choice.PreviewActions(search, page.PackageLimit(0)).SequenceEqual(names.Take(3)), "最初は先頭3件だけ表示する");
        void Reject(UnitySourceChoice source, int index, string term = "")
        {
            try { source.ShortcutQuery(new LibrarySearch(term), names[index], page.PackageLimit(0)); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("非表示または曖昧なパスを直接選択できないこと");
        }
        Reject(choice, 4);
        page.ShowMorePackages(0);
        Check(page.PackageLimit(1) == 3 && choice.PreviewActions(search, page.PackageLimit(0))
            .SequenceEqual([names[0], names[1], names[2], names[4], names[7]]) &&
            choice.ShortcutQuery(search, names[7], page.PackageLimit(0)) == names[7],
            "指定書庫のみ展開し、後続の曖昧なパスを除いて、末尾の完全なパスを選べる");
        Reject(choice, 3);
        Reject(choice, 5);
        Reject(choice, 7, "Folder");
        Reject(choice with { Remote = true }, 7);
        Reject(choice with { SharedLocal = true }, 7, "F.unitypackage");
        page.ResetPackages();
        Reject(choice, 7);
    }

    private static void CheckSharedArchive()
    {
        string path = System.IO.Path.GetFullPath("Twin.zip").Replace('\\', '/');
        const string blue = "A/Blue.unitypackage", red = "B/Red.unitypackage";
        const string hints = """["A/Blue.unitypackage","B/Red.unitypackage"]""";
        string one = $$"""
            {"file":"Twin.zip","variation":"金糸","downloadId":"10","path":"{{path}}","saved":true,"stamp":"now",
             "canUnityOpen":true,"verifiedBytes":89,"sharedLocal":true,"packageEntries":{{hints}}}
            """;
        string two = one.Replace("金糸", "銀糸").Replace("\"10\"", "\"20\"");
        string third = two.Replace("銀糸", "銅糸").Replace("\"20\"", "\"30\"");
        JsonElement Catalog(params string[] rows) => JsonElement.Parse("[" + string.Join(",", rows) + "]");
        var listing = Catalog(one, two);
        UnitySourceChoice Choice(JsonElement catalog, ProjectFileHit? hit = null, JsonElement? full = null)
        {
            var files = catalog.EnumerateArray().ToArray();
            var sources = SharedLocalFile.Choices(files, ProjectTransfer.Sources(files));
            return UnitySourceChoice.From(files, sources, hit, "42", full ?? catalog).Single();
        }
        var choice = Choice(listing);
        var search = new LibrarySearch("銀糸 Blue");
        Check(choice.CanPickEntry && !choice.CanPickBatch && choice.PreviewActions(new("")) is [blue, red] &&
            choice.SingleEntry(search) == blue && choice.ShortcutQuery(search, blue) == new LibrarySearch("Blue").Query &&
            choice.ConfirmSharedIndex("42", path, "now", blue, Catalog(two, one)),
            "全版が一致した同じ保存先で、版名を含む検索から書庫内の1件を選択できる。一括は許可しない");
        bool Rejected(JsonElement now, UnitySourceChoice candidate, string name = blue)
        {
            try { return !candidate.ConfirmSharedIndex("42", path, "now", name, now); }
            catch (InvalidOperationException) { return true; }
        }
        var limited = Choice(listing, new ProjectFileHit(["Twin.zip"], ["Blue.unitypackage"]));
        var missing = Catalog(one, two, third.Replace(path, ""));
        Check(limited.SingleEntry(new("Blue")) == blue && Rejected(listing, limited, red) &&
            !Choice(listing, full: Catalog(one, two, third)).CanPickEntry && !Choice(missing).CanPickEntry,
            "プロジェクトの対象外や、一部の版しか見えていないグループには広げない");
        foreach (var changed in new[] {
            Catalog(one), Catalog(one, two, third), missing, Catalog(one, two.Replace("銀糸", "別版")),
            Catalog(one, two.Replace("\"20\"", "\"21\"")),
            Catalog(one.Replace("now", "later"), two.Replace("now", "later")),
            Catalog(one.Replace("89", "90"), two.Replace("89", "90")),
            Catalog(one, two.Replace(hints, "[]")), Catalog(one, two.Replace(red, "Changed.unitypackage")),
            Catalog(one.Replace(red, "New.unitypackage"), two.Replace(red, "New.unitypackage"))
        })
            Check(Rejected(changed, choice), "選ばなかった版だけの変化でも照合を中止する");
        Check(!Choice(Catalog(one, two.Replace(hints, "[]"))).CanPickEntry &&
            !Choice(Catalog(one.Replace(red, blue), two.Replace(red, blue))).CanPickEntry &&
            !choice.DiscardPreview(new UnityFileFilter()).CanPickEntry,
            "版ごとの索引の欠落や重複、再選択中はショートカットを出さない");
        const string actual = """
            {"kind":"zip","stamp":"now","truncated":false,"packages":[{"entry":"B/Red.unitypackage"},{"entry":"A/Blue.unitypackage"}]}
            """;
        Check(limited.MatchesSharedArchive(JsonElement.Parse(actual)) &&
            !limited.MatchesSharedArchive(JsonElement.Parse(actual.Replace(red, "other.unitypackage"))) &&
            !limited.MatchesSharedArchive(JsonElement.Parse(actual.Replace("false", "true"))) &&
            !limited.MatchesSharedArchive(JsonElement.Parse(actual.Replace("now", "later"))) &&
            !limited.MatchesSharedArchive(JsonElement.Parse(actual.Replace(red, blue))),
            "書庫順は異なっても全項目が一致すること。絞り込みの対象外も含め、変更や重複を拒否する");
    }

    private static void CheckSharedLocal()
    {
        const string one = """{"file":"Twin.zip","variation":"金糸","path":"D:/Twin.zip","saved":true,"stamp":"now","canUnityOpen":true,"verifiedBytes":89,"sharedLocal":true}""";
        string two = one.Replace("金糸", "銀糸");
        const string other = """{"file":"Other.zip","path":"D:/Other.zip","stamp":"other","canUnityOpen":true}""";
        var listing = JsonElement.Parse($"[{one},{other},{two}]");
        var files = listing.EnumerateArray().ToArray();
        var sources = SharedLocalFile.Choices(files, ProjectTransfer.Sources(files));
        var choices = UnitySourceChoice.From(files, sources);
        Check(choices is [{ Index: 0, SharedLocal: true, SharedLabel: true }, { Index: 1, Name: "Other.zip" }] &&
            choices[0].Matches(new("金糸")) && choices[0].Matches(new("銀糸")) &&
            choices[0].Preview(new("銀糸")).ShowPath, "同じ ZIP の保存先は 1 件で、どちらの版名でも検索できる");
        var identity = FileEdition.From("衣装", files[2]);
        var item = new Asset { FileDetails = [new AssetFile { Name = "Twin.zip", Status = "保存済み",
            SharedVariations = ["銀糸", "金糸"], Bytes = 89 }] };
        var shortcut = new ExplorerShortcut(item, _ => true);
        var set = new ExplorerShortcut(item, _ => true, recorded: ["Twin.zip"]);
        item.FileDetails[0].SharedVariations[0] = "別版";
        var changedShortcut = new ExplorerShortcut(item, _ => true);
        Check(shortcut.IsOnlySharedFile([files[0], files[2]], sources[0]) &&
            !shortcut.IsOnlySharedFile([files[0]], sources[0]) &&
            !shortcut.IsOnlySharedFile(files, sources[0]) &&
            !changedShortcut.IsOnlySharedFile([files[0], files[2]], sources[0]) &&
            !set.IsOnlySharedFile([files[0], files[2]], sources[0]),
            "表示時の版が同じ実体にすべて揃う場合のみファイル選択を省く");
        Check(identity.SharedLocal && !identity.DisplayLabel.Contains("銀糸") &&
            identity.MatchesLocal(listing, "D:/Twin.zip", "now") && !identity.MatchesLocal(listing, "D:/Twin.zip", "old"),
            "共通ファイルの中身を片方の版と断定せず、選択元と更新情報は再照合する");
        foreach (var invalid in new[] { one, two.Replace("now", "old"), two.Replace("89", "88"),
            two.Replace("D:/", "d:/"), two.Replace("銀糸", " 金糸 "), two.Replace("銀糸", ""),
            two.Replace("true", "false"), two.Replace("Twin.zip", "Else.zip"),
            two.Replace("{", "{\"ambiguous\":true,"), two.Replace("{", "{\"localOnly\":true,") })
        {
            var changed = JsonElement.Parse($"[{one},{invalid},{other}]");
            var rows = changed.EnumerateArray().ToArray();
            Check(!identity.MatchesLocal(changed, "D:/Twin.zip", "now") &&
                SharedLocalFile.Choices(rows, ProjectTransfer.Sources(rows)) is [var only] && only.Text("file") == "Other.zip",
                "確認できない共有先を除外しても、同じ商品の別の保存先には進める " + invalid);
        }
    }
}
