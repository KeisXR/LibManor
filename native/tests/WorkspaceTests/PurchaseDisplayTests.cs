using System;
using System.Linq;
using System.Text.Json;
using LibManor;

internal static class PurchaseDisplayTests
{
    private static JsonElement Row(string json)
    {
        using var data = JsonDocument.Parse(json);
        return data.RootElement.Clone();
    }

    private static void Check(bool success, string message)
    {
        if (!success) throw new InvalidOperationException(message);
    }

    public static void Run()
    {
        var read = new PurchaseReadState();
        int cancel = 0;
        read.Start(() => cancel++);
        read.Update(4, 9);
        Check(read.CanStop && read.Running && read.Message.Contains("4 / 9"), "取得中の件数を表示する");
        read.Stop();
        read.Update(5, 9);
        read.Stop();
        read.Dismiss();
        Check(cancel == 1 && !read.CanStop && read.Running && read.Message.Contains("中止しています"),
            "中止後の進捗を無視し、結果を受け取る前に再度中止しない");
        read.Finish(Row("""{"cancelled":true,"added":5,"details":3,"pages":2,"removed":1,"skippedDetails":1}"""));
        Check(read.Warning && !read.Running && read.Message.Contains("中止しました") &&
            read.Message.Contains("新しい注文 5 件") && read.Message.Contains("詳細 3 件") &&
            read.Message.Contains("外した注文 1 件") && read.Message.Contains("読めなかった注文 1 件") &&
            read.Message.Contains("一覧 2 ページ") && read.Message.Contains("次回"), "中止後も保存分・除外・未取得を区別");
        read.Start(() => cancel++);
        read.Finish(Row("""{"notice":"BOOTH のログインが切れているようです。非公開テキスト https://example.invalid/?id=1"}"""));
        Check(read.Warning && read.Message.Contains("ログインして") && !read.Message.Contains("非公開") &&
            !read.Message.Contains("https"), "案内に拡張からの任意の文字列を含めない");
        read.Start(() => cancel++);
        read.Finish(Row("""{"notice":"購入履歴が 200 ページを超えていたため、テスト"}"""));
        Check(read.Warning && read.Message.Contains("古い注文") && !read.Message.Contains("テスト"), "上限による読み残しを説明");
        read.Start(() => cancel++);
        read.Finish(Row("""{"added":1,"details":1}"""));
        Check(!read.Warning && !read.Message.Contains("中止") && !read.Message.Contains("次回"), "再取得が成功すると以前の注意を消す");
        read.Start(() => cancel++);
        read.Finish(null);
        read.Stop();
        Check(read.Warning && !read.CanStop && cancel == 1 && read.Message.Contains("確認できませんでした"),
            "通信エラーで直前の成功を残さず、自動でやり直さない");
        read.Dismiss();
        Check(read.Message == "", "結果だけ閉じられる");
        var library = new LibraryState
        {
            Items = [new() { Id = "1" }], Worlds = [new() { Id = "2" }],
            Avatars = [new() { Id = "body" }]
        };
        var asset = Row("""{"kind":"asset"}""");
        var world = Row("""{"kind":"world"}""");
        var body = Row("""{"kind":"avatar","avatarId":"body"}""");
        Check(PurchaseDisplay.Destination(library, "1", asset).Item == library.Items[0], "アセットへ移動");
        Check(PurchaseDisplay.Destination(library, "2", world) == (null, library.Worlds[0], true), "ワールドへ移動");
        Check(PurchaseDisplay.Destination(library, "3", body).Body == library.Avatars[0], "本体 ID に対応するアバターへ移動");
        Check(PurchaseDisplay.Destination(library, "1", world).Item == null &&
            PurchaseDisplay.Destination(library, "1", Row("null")) == default &&
            PurchaseDisplay.Destination(library, "1", Row("""{"kind":"avatar"}""")) == default,
            "分類違い、除外中、本体不明の商品は一覧の同じ ID で代用しない");
        var order = Row("""{"orderedAt":"2026-12-16T11:04:37+09:00","totalYen":1400,"items":[{"priceYen":1200,"boostYen":200,"amountYen":1400}]}""");
        var item = order.GetProperty("items")[0];
        Check(PurchaseDisplay.OrderDate(order) == "2026-12-16 11:04:37", "注文日時は BOOTH の表示時刻を保つ");
        Check(PurchaseDisplay.AutomaticGift(Row("""{"detailRead":true,"giftDetected":true,"gift":false,"giftOverride":false}""")) == "自動判定（贈ったギフト）" &&
            PurchaseDisplay.AutomaticGift(Row("""{"detailRead":true,"giftDetected":false,"gift":true,"giftOverride":true}""")) == "自動判定（自分用）" &&
            PurchaseDisplay.AutomaticGift(Row("""{"detailRead":false,"giftDetected":false}""")) == "自動判定（詳細未取得）",
            "自動判定は現在の手動選択と区別し、詳細未取得は自分用と断定しない");
        Check(PurchaseDisplay.ItemPrice(item, true).Contains("商品代金 ¥1,200　BOOST ¥200") &&
            PurchaseDisplay.Payment(order, true) == "", "明細の金額と同じ支払額を重複表示しない");
        var fee = Row("""{"totalYen":1500,"items":[{"amountYen":1400}]}""");
        Check(PurchaseDisplay.Payment(fee, true).Contains("お支払 ¥1,500"), "手数料があるときの支払額");
        var multiple = Row("""{"totalYen":100,"items":[{"amountYen":100},{"amountYen":0}]}""");
        Check(PurchaseDisplay.Payment(multiple, true).Contains("お支払 ¥100"), "複数明細の合計");
        var zero = Row("""{"priceYen":0,"boostYen":0}""");
        var unknown = Row("""{"priceYen":null,"boostYen":null}""");
        Check(PurchaseDisplay.ItemPrice(zero, true) == "　商品代金 ¥0" &&
            PurchaseDisplay.ItemPrice(unknown, true).Contains("金額不明"), "不明額と無料を区別");
        var summary = Row("""{"items":3,"totalYen":500,"unknownAmountItems":1,"giftItems":1,"giftYen":0,"giftUnknownAmountItems":1,"receivedItems":2,"receivedYen":0,"receivedUnknownItems":1,"receivedUncheckedItems":1}""");
        Check(PurchaseDisplay.Total(summary, true).Contains("¥500　金額不明 1 点") &&
            PurchaseDisplay.Total(summary, true, gift: true) == "　金額不明 1 点", "贈ったギフトの金額不明を 0 円と表示しない");
        var gifts = PurchaseDisplay.Received(summary, true);
        Check(!gifts.Contains("¥") && gifts.Contains("価格未取得 1 点") && gifts.Contains("価格不明 1 点"), "参考価格の未取得と不明を区別");
        Check(PurchaseDisplay.Received(Row("""{"receivedItems":2,"receivedYen":450,"receivedUnknownItems":1}"""), true).Contains("参考価格 ¥450"), "取得済みだけの参考価格");
        var group = Row("""{"receivedItems":3,"receivedYen":400,"receivedUnknownItems":2,"receivedUncheckedItems":1}""");
        var received = PurchaseDisplay.Received(group, true, group:true);
        Check(received.Contains("参考価格 ¥400") && received.Contains("価格不明 1 点") && received.Contains("価格未取得 1 点"),
            "アバター別の未取得と未確定を重複計上しない");
        Check(PurchaseDisplay.BoothUrl("12345", true) == "https://accounts.booth.pm/orders/12345" &&
            PurchaseDisplay.BoothUrl("1234") == "https://booth.pm/ja/items/1234" &&
            new[] { "123", "1234?token", "1234/56", "１２３４", "1234567890123" }.All(id => PurchaseDisplay.BoothUrl(id) == null),
            "注文・商品のリンクは正規の数値IDだけ");
        var allGifts = Row("""{"receivedItems":2,"receivedIncluded":true}""");
        Check(PurchaseDisplay.CanQueryGiftPrices(allGifts, true) && !PurchaseDisplay.CanQueryGiftPrices(allGifts, false) &&
            !PurchaseDisplay.CanQueryGiftPrices(group, true) &&
            !PurchaseDisplay.CanQueryGiftPrices(Row("""{"receivedItems":1,"receivedIncluded":true,"receivedRunning":true}"""), true),
            "価格表示中の全期間のみ、重複のない手動取得");
        var report = PurchaseDisplay.GiftReport(Row("""{"checked":3,"unknown":1,"failed":2,"notice":"途中で停止"}"""));
        Check(report.Contains("3 件") && report.Contains("価格不明 1 件") && report.Contains("取得失敗 2 件") &&
            report.Contains("途中で停止"), "途中停止と不明・失敗を区別");
        Check(PurchaseDisplay.Total(summary, false) == "" && PurchaseDisplay.ItemPrice(item, false) == "" &&
            PurchaseDisplay.Payment(fee, false) == "" && PurchaseDisplay.Received(summary, false) == "もらったギフト 2 点", "金額非表示");
        var edition = Row("""{"variation":"Lime","groups":[{"kind":"avatar","label":"ライム"}]}""");
        Check(PurchaseDisplay.Edition(edition) == "購入した対応版　ライム（Lime）", "購入版とバリエーション");
        Check(PurchaseDisplay.Edition(Row("""{"groups":[{"kind":"unclassified","label":"分類なし"}]}""")) == "分類なし" &&
            PurchaseDisplay.Edition(Row("""{"variation":"青","groups":[{"kind":"unclassified","label":"分類なし"}]}""")) == "分類なし（青）" &&
            PurchaseDisplay.Edition(Row("""{"groups":[{"kind":"unset","label":"対応版未設定"}]}""")) == "対応版未設定" &&
            PurchaseDisplay.Edition(Row("""{"groups":[],"variation":"白"}""")) == "白",
            "購入明細は集計枠の分類なしと対応版未設定を区別し、枠がないときは作らない");
        var entry = Row("""{"kind":"undo","classifier":"rules","boothId":"42","beforeCategory":"hair","afterCategory":"accessory","beforeLinks":[{"id":"a","name":"同名"}],"afterLinks":[{"id":"b","name":"同名"}],"confidence":0.8,"unresolvedNames":["候補"]}""");
        var detail = ClassificationDisplay.Details(entry);
        var started = new DateTimeOffset(2026, 12, 31, 10, 37, 45, TimeSpan.Zero);
        Check(ClassificationDisplay.Run(Row("""{"startedAt":"2026-12-31T10:37:45.980022500+00:00","kind":"reclassify"}""")) ==
            started.ToLocalTime().ToString("yyyy/MM/dd HH:mm:ss", System.Globalization.CultureInfo.InvariantCulture) + "　再分類",
            "分類の実行日時は端末の時刻で秒まで表示");
        Check(detail.Contains("元に戻す") && !detail.Contains("再分類") && detail.Contains("規則"), "取り消しの記録と分類器");
        Check(detail.Contains("同名（a）") && detail.Contains("同名（b）") && detail.Contains("候補") &&
            detail.Contains("信頼度") && detail.Contains("商品 ID　42"), "分類の対応先、未収録の名前、信頼度");
        var logProduct = new Asset { Id = "42" };
        Check(ClassificationDisplay.Diagnostic(entry, logProduct) ==
            "boothId: 42\ncategory: hair -> accessory\nconfidence: 0.8\nunresolvedNames: 候補",
            "診断情報は4項目だけ。アバターのID・名前や実行情報を含めない");
        var mixed = Row("""
            {"boothId":"42","title":"非公開の商品名","note":"記録のメモ","undoBlocked":"理由",
             "beforeCategory":null,"afterCategory":"unknown-field","confidence":0.8125,
             "unresolvedNames":["あお","雪 (Snow)","A_B-2","C:\\private","/private","?page=2",
             "https://example.invalid","改行\n別の行","Cookie: example","bearer example",
             "abcdefghijklmnopqrstuvwxyz","name@example.invalid",null]}
            """);
        const string diagnostic = "boothId: 42\ncategory: null -> null\nconfidence: 0.8125\nunresolvedNames: ";
        Check(ClassificationDisplay.Diagnostic(mixed, logProduct) == diagnostic + "あお, 雪 (Snow), A_B-2",
            "診断では旧データの未収録名からパス・URL・クエリ・認証情報らしい値と改行を除く");
        Check(ClassificationDisplay.Diagnostic(mixed, new Asset { Id = "42", IsAdult = true }) == diagnostic &&
            ClassificationDisplay.Diagnostic(mixed, null) == diagnostic &&
            ClassificationDisplay.Diagnostic(mixed, new Asset { Id = "7" }) == diagnostic,
            "年齢制限のある商品か元の登録を確認できない場合は未収録名を含めない");
        Check(ClassificationDisplay.Diagnostic(Row("""{"boothId":"42","beforeCategory":"avatar"}"""), logProduct) ==
            "boothId: 42\ncategory: avatar -> null\nconfidence: null\nunresolvedNames: ",
            "未分類・信頼度なし・未収録名なしの診断");
        Check(ClassificationDisplay.Diagnostic(Row("""{"boothId":"42\n追加"}"""), logProduct) == null,
            "商品 ID を確認できない場合は診断情報を作らない");
        Console.WriteLine("Purchase and classification display OK");
    }
}
