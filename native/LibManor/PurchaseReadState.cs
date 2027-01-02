using System;
using System.Collections.Generic;
using System.Text.Json;

namespace LibManor;

// Lives only as long as the open library. Never persist extension output or
// carry a previous success into an interrupted request.
internal sealed class PurchaseReadState
{
    private Action? cancel;
    internal event Action? Changed;
    internal bool Running { get; private set; }
    internal bool CanStop => Running && cancel != null;
    internal bool Warning { get; private set; }
    internal int Current { get; private set; }
    internal int Total { get; private set; }
    internal string Message { get; private set; } = "";

    internal void Start(Action stop)
    {
        if (Running) throw new InvalidOperationException("購入履歴を読み込んでいます。");
        cancel = stop;
        Running = true;
        Warning = false;
        Update(0, 0);
    }

    internal void Update(int current, int total)
    {
        if (!CanStop) return;
        Current = Math.Max(0, current);
        Total = Math.Max(0, total);
        Message = "購入履歴を読み込んでいます" + (Total > 0 ? $"　{Current:N0} / {Total:N0}" : "…");
        Changed?.Invoke();
    }

    internal void Stop()
    {
        if (cancel is not { } stop) return;
        cancel = null;
        Message = "読み込みを中止しています。処理中のページが終わるまでお待ちください。";
        stop();
        Changed?.Invoke();
    }

    internal void Dismiss()
    {
        if (Running) return;
        Message = "";
        Changed?.Invoke();
    }

    internal void Finish(JsonElement? report)
    {
        cancel = null;
        Running = false;
        if (report is not { } row)
        {
            Warning = true;
            Message = "購入履歴の読み込み結果を確認できませんでした。接続と保存済みの注文を確認してください。";
        }
        else
        {
            var skipped = row.Number("skippedDetails");
            var notice = row.Text("notice");
            var cancelled = row.Flag("cancelled");
            Warning = cancelled || skipped > 0 || notice != "";
            var title = cancelled ? "購入履歴の読み込みを中止しました。" :
                Warning ? "購入履歴に読み残しがあります。" : "購入履歴を読み込みました。";
            var counts = $"一覧 {row.Number("pages"):N0} ページ、新しい注文 {row.Number("added"):N0} 件、詳細 {row.Number("details"):N0} 件";
            if (row.Number("removed") is > 0 and var removed) counts += $"、キャンセルなどで外した注文 {removed:N0} 件";
            if (skipped > 0) counts += $"、詳細を読めなかった注文 {skipped:N0} 件";
            var lines = new List<string> { title + " " + counts };
            // A notice may include arbitrary text from the browser. Reconstruct
            // only known guidance, never echo addresses, local paths or tokens.
            if (notice.Contains("購入履歴が 200 ページを超えていたため", StringComparison.Ordinal))
                lines.Add("200 ページ目までで止めました。それより古い注文は読んでいません。");
            if (notice.Contains("BOOTH のログインが切れている", StringComparison.Ordinal))
                lines.Add("同じブラウザで BOOTH にログインしてから、もう一度読み込んでください。");
            else if (notice.Contains("年齢確認", StringComparison.Ordinal))
                lines.Add("ブラウザで BOOTH の年齢確認を済ませてから、もう一度読み込んでください。");
            else if (notice.Length > 0 && lines.Count == 1)
                lines.Add("時間を空けてから、もう一度読み込んでください。");
            if (cancelled || skipped > 0)
                lines.Add("読み込んだ分は残ります。次回の読み込みで未取得の注文詳細を確認します。");
            Message = string.Join("\n", lines);
        }
        Changed?.Invoke();
    }
}
