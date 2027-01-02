using System;
using System.Linq;
using LibManor;

internal static class UnityArchiveSelectionTests
{
    private static void Check(bool ok, string what)
    {
        if (!ok) throw new InvalidOperationException(what);
    }

    internal static void Run()
    {
        ArchiveBack();
        Check(UnityArchiveSelection.ProjectLabel("installed") == "導入済み" &&
            UnityArchiveSelection.ProjectLabel("partial") == "一部導入済み" &&
            UnityArchiveSelection.ProjectLabel("missing") == "未導入" &&
            UnityArchiveSelection.ProjectLabel("sharedMatch") == "一致するファイルあり" &&
            UnityArchiveSelection.ProjectLabel("") == "" && UnityArchiveSelection.ProjectLabel("other") == "",
            "索引が証明できないときに未導入と表示しない");
        string longName = new string('a', 399) + "🍀";
        var paths = new UnityFileReview(true, true, ["B/outfit.unitypackage", "A/\u202eoutfit.unitypackage"]);
        Check(paths.OfferFileShortcut && paths.CanGoBack &&
            paths.Entry(1, 2) == "A/outfit.unitypackage" && paths.Entry(0, 2) == "B/outfit.unitypackage",
            "検査の表示順を変えても同名の書庫内パスを元の番号で区別し、制御文字を除く");
        Check(paths.Entry(0, 1) == null && paths.Entry(-1, 2) == null && paths.Entry(2, 2) == null &&
            new UnityFileReview(false, true, null).Entry(0, 1) == null,
            "件数不一致、範囲外、複数の素材をまとめた単体検査に書庫内の個別パスを付けない");
        foreach (var (files, target) in new[] { (true, false), (false, true), (false, false) })
        {
            var single = new UnityFileReview(files, target, null);
            Check(single.CanGoBack == (files || target) && !single.OfferFileShortcut,
                "選択画面が一つ以下なら戻る操作を重複させない");
        }
        Check(UnityArchiveSelection.DisplayEntry("a\u202eb\tc") == "ab c" &&
            UnityArchiveSelection.DisplayEntry(longName) == longName &&
            UnityArchiveSelection.DisplayEntry(longName + "x") == longName + "…",
            "書庫の表示名は制御文字を除き、サロゲートペアの途中で切らない");
        (string Name, string Entry)[] choices =
        [
            ("ベース", "A/Base.unitypackage"),
            ("服", "B/outfit.unitypackage"),
            ("服", "A/outfit.unitypackage"),
            ("色", "C/palette.png")
        ];
        var model = new UnityArchiveSelection(choices, null, "");
        Check(!model.Filtering && model.CanSelect && !model.CanClear && model.HiddenCount == 0,
            "書庫内の候補は未選択から開始");
        Check(model.CanOpenSingle(2) && !model.CanOpenSingle(-1) && !model.CanOpenSingle(choices.Length) &&
            !model.ClickName(2) && model.Chosen() is [2] && !model.CanOpenSingle(1) && !model.CanOpenSingle(2),
            "複数候補では最初の名前クリックで選択し、すべての単品ボタンを無効にする");
        Check(!model.ClickName(2) && model.Count == 0 && model.CanOpenSingle(1),
            "同じ名前の行を再度押すとチェックを外して単品ボタンに戻る");
        model.Check(3, true);
        model.Filter("  a/ ");
        Check(model.Visible.SequenceEqual([0, 2]) && model.HiddenCount == 1 && !model.CanClear &&
            !model.CanOpenSingle(0), "絞り込み外のチェックだけでも単品ボタンと表示分の解除は無効");
        Check(!model.ClickName(2) && model.Chosen().SequenceEqual([2, 3]) && model.VisibleSelected == 1,
            "隠れた選択がある間のクリックは追加選択");
        model.SetVisible(true);
        Check(model.Chosen().SequenceEqual([0, 2, 3]) && !model.CanSelect && model.CanClear && model.HiddenCount == 1,
            "絞り込んだ分だけ選択。クリック順や同名ファイルに左右されない");
        model.Filter("服");
        Check(model.Visible.SequenceEqual([1, 2]) && model.HiddenCount == 2, "表示名でも絞り込める");
        model.SetVisible(false);
        Check(model.Chosen().SequenceEqual([0, 3]) && !model.CanClear && model.CanSelect,
            "絞り込んだ分の解除で検索外の選択は残る");
        model.Filter("見つからない");
        model.SetVisible(true);
        model.SetVisible(false);
        model.Check(3, false);
        Check(!model.ClickName(0) && !model.CanClear && !model.CanSelect && model.HiddenCount == 2 &&
            model.Chosen().SequenceEqual([0, 3]), "0 件のとき検索外の選択は変えず、古い表示からは選択できない");
        Check(!model.TrySelectResultsOnly() && model.Chosen() is [0, 3],
            "検索結果がない場合に隠れた選択を消さない");
        model.Filter("服");
        model.ShowSelected(true);
        Check(!model.TrySelectResultsOnly() && model.Chosen() is [0, 3],
            "選択中のみの確認中には元の検索結果へ置き換えない");
        model.ShowSelected(false);
        Check(model.TrySelectResultsOnly() && model.Chosen() is [1, 2] && !model.CanSelectResultsOnly &&
            !model.CanOpenSingle(1) && model.HiddenCount == 0 && model.VisibleSelected == 2,
            "検索に一致した同名の 2 件を元の番号で選び、非表示分のチェックを外す");
        var manyMatches = Enumerable.Range(0, 258).Select(i => ($"file-{i}", i == 1 ? "hidden" : "shown")).ToArray();
        var packagesOnly = new UnityArchiveSelection(manyMatches, [1, 253], "shown");
        Check(!packagesOnly.TrySelectResultsOnly() && packagesOnly.Chosen() is [1, 253],
            "検査上限を超える 257 パッケージでチェックを置き換えない");
        Check(packagesOnly.TryClearHidden() && packagesOnly.Chosen() is [253] &&
            packagesOnly.HiddenCount == 0 && packagesOnly.VisibleSelected == 1 && !packagesOnly.TryClearHidden(),
            "結果が 256 件を超えても、追加表示分の選択を保ち未選択を追加せず検索外だけ解除できる");
        var subset = new UnityArchiveSelection(choices, [2, 3], "a/", materials: true);
        subset.ShowSelected(true);
        Check(!subset.TryClearHidden() && subset.Chosen() is [2, 3], "選択中のみの表示では解除しない");
        subset.ShowSelected(false);
        subset.Filter("見つからない");
        Check(!subset.TryClearHidden() && subset.Chosen() is [2, 3], "検索結果が 0 件なら全解除しない");
        subset.Filter("a/");
        Check(subset.TryClearHidden() && subset.Chosen() is [2] && subset.Visible is [0, 2] && subset.CanSelect,
            "素材の検索結果で選択したものだけを残し、検索と未選択の状態を保つ");
        subset.Check(2, false);
        subset.Check(0, true);
        subset.Filter("服");
        Check(!subset.TryClearHidden() && subset.Chosen() is [0], "検索に一致するチェックがないときも全解除しない");
        var matchedImages = new UnityArchiveSelection(manyMatches, Enumerable.Range(0, 258).ToArray(), "shown", materials: true);
        Check(matchedImages.TrySelectResultsOnly() && matchedImages.Chosen().SequenceEqual(matchedImages.Visible) &&
            matchedImages.Count == 257 && matchedImages.IsSelected(257) && !matchedImages.IsSelected(1),
            "初期全選択の素材はページをまたいで全一致分だけを 1 組にできる");
        model.Filter("  ");
        Check(!model.Filtering && model.Visible.Length == choices.Length && model.VisibleSelected == 2,
            "空白だけの検索語で元の候補に戻る");
        model.SetVisible(false);
        model.Filter("Base");
        Check(model.Count == 0 && model.Visible is [0] && model.CanOpenSingle(0) && !model.CanOpenSingle(1) &&
            !model.ClickName(1) && !model.ClickName(0) && model.Chosen() is [0],
            "検索結果が 1 件でも名前は選択、単品ボタンは表示中のパッケージだけに使える");

        var sole = new UnityArchiveSelection([choices[2]], [0], "", materials: false);
        Check(sole.Count == 0 && !sole.CanOpenSingle(0) && !sole.ClickName(1) && sole.ClickName(0) && sole.Count == 0,
            "候補が元から 1 件のパッケージは戻った直後も名前を 1 回押して再検査できる");
        var material = new UnityArchiveSelection([choices[3]], [0], "", materials: true);
        Check(material.IsSelected(0) && !material.ClickName(0) && !material.CanOpenSingle(0) &&
            !material.ClickName(0) && material.IsSelected(0),
            "素材のチェックは候補が 1 件でも復元し、解除後の名前クリックでも検査に進まない");
        var materials = new UnityArchiveSelection([choices[3], ("空", "C/sky.png")], [0, 1], "", materials: true);
        materials.SetVisible(false);
        Check(materials.Count == 0 && !materials.CanOpenSingle(1) && !materials.ClickName(1) &&
            materials.Chosen() is [1], "複数の素材を全解除しても単品ボタンは出ず、名前で選び直せる");
        var images = new UnityArchiveSelection([("色.png", "赤/色.png"), ("色.png", "青/色.png"),
            ("空.png", "空.png")], [0, 1, 2], "青", materials: true);
        Check(!images.TrySelectOnlyMaterial(0) && !images.TrySelectOnlyMaterial(-1) &&
            !images.TrySelectOnlyMaterial(3) && images.HiddenCount == 2 && images.Count == 3,
            "表示外や範囲外の素材で選択を置き換えない");
        Check(images.TrySelectOnlyMaterial(1) && images.Chosen() is [1] && images.Visible is [1] &&
            images.HiddenCount == 0 && !images.CanSelectOnlyMaterial(1) && !images.CanOpenSingle(1),
            "同名の素材から表示中の階層だけを選び、非表示分の選択を解除して決定を待つ");
        images.Filter("色");
        images.SetVisible(true);
        images.Filter("青");
        images.ShowSelected(true);
        Check(images.TrySelectOnlyMaterial(0) && images.SelectedOnly && images.Visible is [0] &&
            images.Chosen() is [0] && !images.TrySelectOnlyMaterial(1),
            "選択中のみでは1行に更新し消えた行の操作を拒否する");
        images.ShowSelected(false);
        Check(images.Visible is [1] && images.HiddenCount == 1 && images.TrySelectOnlyMaterial(1) &&
            images.Chosen() is [1] && images.HiddenCount == 0, "元の検索に戻り未選択の素材に切り替える");
        Check(!material.TrySelectOnlyMaterial(0) && !model.TrySelectOnlyMaterial(0),
            "単独素材と通常のパッケージに選択置換の操作を出さない");
        var filtered = new UnityArchiveSelection(choices, [0, 2], "Base");
        Check(filtered.Visible is [0] && filtered.HiddenCount == 1 && !filtered.ClickName(0) &&
            filtered.Chosen() is [2] && !filtered.ClickName(0) && filtered.Chosen() is [0, 2],
            "複数候補を検索で 1 件に絞った場合は戻っても検索外のチェックを維持して表示行だけ切り替える");

        var restored = new UnityArchiveSelection(choices, [3, -1, 2, 2, 99], "ＯｕｔＦｉｔ");
        Check(restored.Chosen().SequenceEqual([2, 3]) && restored.HiddenCount == 1 && restored.VisibleSelected == 1,
            "戻る操作で有効な選択と検索語を復元し、重複や範囲外の番号を除く");
        Check(!restored.ClickName(2) && restored.Chosen().SequenceEqual([3]),
            "名前を再度押すとそのチェックだけを外せる");

        var review = new UnityArchiveSelection(choices, [3, 2, 0, 2], "ＯＵＴＦＩＴ");
        review.ShowSelected(true);
        Check(review.SelectedOnly && review.Filtering && review.Visible is [0, 2, 3] &&
            review.HiddenCount == 0 && review.VisibleSelected == 3 && !review.CanSelect && review.CanClear,
            "選択中のみは検索外のチェックも書庫の元順に並べ、隠れた件数をなくす");
        review.Filter("色");
        review.SetVisible(true);
        review.Check(1, true);
        Check(!review.ClickName(1) && review.Visible is [0, 2, 3] && review.Chosen() is [0, 2, 3],
            "選択中のみの間は遅れて届いた検索や同名の未選択行を受け付けない");
        review.Check(0, false);
        review.Check(0, true);
        Check(review.SelectedOnly && review.Visible is [2, 3] && review.VisibleSelected == 2 &&
            !review.ClickName(0) && !review.IsSelected(0), "外した行はすぐ消え、古い表示から再選択できない");
        review.ShowSelected(false);
        Check(!review.SelectedOnly && review.Filtering && review.Visible is [1, 2] &&
            review.HiddenCount == 1 && review.VisibleSelected == 1 && review.CanSelect && review.CanClear,
            "解除後は元の検索語と現在の選択に対応する件数を復元する");
        review.ShowSelected(true);
        Check(!review.ClickName(3) && review.SelectedOnly && review.Visible is [2] && !review.ClickName(2) &&
            !review.SelectedOnly && review.Count == 0 && review.Visible is [1, 2] && review.HiddenCount == 0 &&
            review.CanSelect && !review.CanClear, "最後の名前クリックで直接送信せず、元の検索結果に戻る");
        review.ShowSelected(true);
        Check(!review.SelectedOnly && !review.ClickName(3) && !review.CanOpenSingle(3) && review.CanOpenSingle(1),
            "チェックがないときは選択中の一覧に入らず、表示中の行だけに単品ボタンを出す");
        review.Filter("");
        review.Check(3, true);
        review.ShowSelected(true);
        Check(review.Filtering && review.Visible is [3], "検索語が空でも選択中の表示に切り替わる");
        review.Check(3, false);
        Check(!review.SelectedOnly && !review.Filtering && review.Visible.Length == choices.Length &&
            review.Count == 0 && !review.CanClear, "最後のチェックを外して全件表示に復帰する");

        var keyboard = new UnityArchiveSelection(choices, [0, 2, 3], "Outfit");
        keyboard.ShowSelected(true);
        keyboard.Check(2, false);
        Check(keyboard.FocusAfterRemoval(2) == 3 && keyboard.Chosen() is [0, 3],
            "選択中のみで中間の行を外すと次の候補に移動し、元の番号を保つ");
        keyboard.Check(3, false);
        Check(keyboard.FocusAfterRemoval(3) == 0 && keyboard.Chosen() is [0],
            "末尾の行を外すと一つ前の候補に戻る");
        keyboard.Check(0, false);
        Check(keyboard.FocusAfterRemoval(0) == -1 && keyboard.Visible is [1, 2] && keyboard.Count == 0,
            "最後の行が検索外なら検索欄に戻る");
        keyboard.Check(2, true);
        keyboard.ShowSelected(true);
        keyboard.Check(2, false);
        Check(keyboard.FocusAfterRemoval(2) == 2 && keyboard.Count == 0 && !keyboard.SelectedOnly,
            "最後の行が検索結果にもあれば同じ行に戻り、選択し直さない");

        var many = new UnityArchiveSelection(Enumerable.Range(0, 180)
            .Select(i => ($"素材 {i}", $"{i % 2}/image{i}.png")), null, "1/");
        many.SetVisible(true);
        Check(many.Count == 90 && many.Chosen().SequenceEqual(Enumerable.Range(0, 180).Where(i => i % 2 == 1)),
            "まだ画面に追加されていない 40 件目以降も絞り込みの一括操作に含む");
        many.Filter("");
        many.SetVisible(true);
        many.Filter("0/");
        many.SetVisible(false);
        Check(many.Count == 90 && many.HiddenCount == 90 && !many.CanClear, "一括解除も画面の追加件数に依存しない");
        many.ShowSelected(true);
        Check(many.Visible.SequenceEqual(many.Chosen()) && many.Visible.Length == 90 && many.HiddenCount == 0,
            "選択の全件が検索外でもバッチ表示の上限なく確認できる");
        many.Check(79, false);
        Check(many.FocusAfterRemoval(79) == 81 && many.Visible[39] == 81 && many.Count == 89,
            "40 件目を外すと次のバッチにあった行に移る");
        many.SetVisible(false);
        Check(!many.SelectedOnly && many.Count == 0 && many.HiddenCount == 0 && !many.CanClear && many.CanSelect &&
            many.Visible.SequenceEqual(Enumerable.Range(0, 180).Where(i => i % 2 == 0)),
            "選択中のみで一括解除すると、検索外のチェックも解除して元の絞り込みへ戻る");
        Console.WriteLine("Unity archive filters and selection OK");
    }

    private static void ArchiveBack()
    {
        var history = new UnityLaunchChoice().Archives;
        var edition = new FileEdition("衣装", "衣装.zip", "版A", "1", false);
        var file = new UnityArchiveHistory.Source("100", edition, "A/衣装.zip", false);
        var scope = new UnityArchiveHistory.Scope(file, "first", "zip", "", "cape", "room");
        var other = scope with { File = file with { Edition = edition with { Variation = "版B" } } };
        var blue = System.Text.Json.JsonElement.Parse("""{"entry":"Cape/Blue.unitypackage","size":24}""");
        var pink = System.Text.Json.JsonElement.Parse("""{"entry":"Cape/Pink.unitypackage","size":24}""");
        var changed = System.Text.Json.JsonElement.Parse("""{"entry":"Cape/Pink.unitypackage","size":48}""");
        var page = new UnityFileFilter { Query = "Blue", SelectedOnly = true, Checked = [1],
            Offset = 55, Rendered = 80, SearchPage = (12, 40) };
        history.Save(scope, [blue, pink], page);
        history.Save(other, [blue, pink], new UnityFileFilter());
        Check(history.Take(scope, [blue, pink]) is { Query: "Blue", SelectedOnly: true, Checked: [1],
            Offset: 55, Rendered: 80, SearchPage: (12, 40) } &&
            history.Take(other, [blue, pink]) is { Checked: [] } && history.Take(scope, [blue, pink]) == null,
            "同じ商品で版を往復しても、各版の選択・検索・表示位置だけを個別に復元する");
        foreach (var mismatch in new[] { scope with { Stamp = "next" }, scope with { Project = null },
            scope with { Destination = "elsewhere" }, scope with { Seed = "pink" }, scope with { Kind = "looseZip" } })
        {
            history.Save(scope, [blue, pink], page);
            Check(history.Take(mismatch, [blue, pink]) == null, "変更後の書庫や別条件にはチェックを引き継がない");
        }
        history.Save(scope, [blue, pink], page);
        Check(history.Take(scope, [pink, blue]) == null, "書庫の順序が変わったら前の番号を使わない");
        history.Save(scope, [blue, pink], page);
        Check(history.Take(scope, [blue, changed]) == null, "容量変更後の復元を拒否");
        const string requested = "Cape/Blue.unitypackage";
        Check(UnityArchiveSelection.ConfirmsEntry([blue, pink], "Ｂｌｕｅ", requested) &&
            !UnityArchiveSelection.ConfirmsEntry([blue, pink], "Cape", requested) &&
            !UnityArchiveSelection.ConfirmsEntry([blue, blue], "Blue", requested) &&
            !UnityArchiveSelection.ConfirmsEntry([pink], "Blue", requested) &&
            !UnityArchiveSelection.ConfirmsEntry([blue], "Blue", "Other/Blue.unitypackage") &&
            !UnityArchiveSelection.ConfirmsEntry([blue], "", requested),
            "書庫内の検索が最新の目次でも指定されたパス 1 件だけに一致する場合に限る");
    }
}
