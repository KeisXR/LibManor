using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace LibManor;

internal static class UnityFileDestinationTests
{
    internal static async Task Run()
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
        static void Reject(Action action, string message)
        {
            try { action(); }
            catch (InvalidOperationException) { return; }
            throw new Exception(message);
        }

        var associated = new UnityPickerAssociation();
        Check(!associated.Select(false) && !associated.Requested, "空の選択で関連付けを許可した");
        Check(associated.Select(true) && associated.Requested, "関連付けの明示選択を保持できない");
        Check(!associated.Select(true) && !new UnityPickerAssociation().Requested, "関連付けの選択が再利用された");

        const string first = """{"window":"10","pid":100,"project":"衣装","version":"2022.3.22f1","scene":"A"}""";
        const string linked = """{"window":"20","pid":200,"project":"小物","projectId":"b","version":"2022.3.22f1"}""";
        static JsonElement Windows(params string[] rows) => Read($$"""
            {"instances":[{{string.Join(",", rows)}}],"linkedProjectIds":["b"],
             "projects":[{"id":"b","name":"小物","version":"2022.3.22f1","state":"ok","running":"open"}]}
            """);

        static Task<string?> Advice(string windows, string? status = null) =>
            UnityFileDestination.EditorAdvice(op => Task.FromResult(op switch
            {
                "instances" => Read(windows),
                "editors" when status != null => Read(status),
                _ => throw new Exception("この経路では既定の Unity の取得や設定を行わない")
            }));
        Check(await Advice("[]", """{"selectedPath":"  ","selectedMissing":false,"editors":[{}]}""") ==
            "既定の Unity が設定されていません。", "検出済みの候補があっても未設定なら案内");
        Check(await Advice("[]", """{"selectedPath":"old","selectedMissing":true}""") ==
            "設定した Unity が見つかりません。", "指定先消失を未設定と区別");
        Check(await Advice("[]", """{"selectedPath":"current","selectedMissing":false}""") == null &&
            await Advice("[]", "{}") == null && await Advice("[]", """{"selectedPath":"","selectedMissing":"false"}""") == null,
            "設定済み・情報不足では設定を促さない");
        Check(await Advice($"[{first}]") == null && await Advice($"[{first},{linked}]") == null &&
            await Advice("null") == null && await Advice("{}") == null,
            "起動中や検出不能なら既定の確認を省略");
        Check(await UnityFileDestination.EditorAdvice(_ => throw new InvalidOperationException("取得失敗")) == null,
            "検出の失敗を未設定と扱わない");
        var empty = new UnityFileDestination();
        Check(!empty.Update(Windows()) && !empty.NeedsPicker && !empty.Missing && empty.Selected == null,
            "初回の未起動では宛先選択を省き、窓を確定済みと扱わない");
        var single = new UnityFileDestination();
        Check(!single.Update(Windows(first)) && !single.NeedsPicker && single.Selected?.Handle == "10" &&
            single.Update(Windows(first)), "単一窓は初回に選択し、再検出時に初めて一致する");
        var replaced = first.Replace("\"pid\":100", "\"pid\":101");
        Check(!single.Update(Windows(replaced)) && single.Missing && single.NeedsPicker && single.Selected == null,
            "窓番号や名前が同じでもプロセスが変わったら自動選択しない");
        Check(!single.Update(Windows(first)) && single.NeedsPicker,
            "以前の窓を再発見しても直前は未選択なのでその場で確定しない");

        var undecided = new UnityFileDestination();
        Check(!undecided.Update(Read("[" + first + "," + linked + "]")) &&
            undecided.NeedsPicker && undecided.Selected == null && !undecided.Update(Windows(first)) &&
            undecided.Selected == null, "未選択の一覧が一窓に減っても明示選択を待つ");

        var shortcut = new UnityFileDestination();
        shortcut.Update(Windows(first, linked));
        var rendered = shortcut.Targets!;
        Check(!shortcut.TrySelectRow(rendered, -1) && !shortcut.TrySelectRow(rendered, 2) &&
            shortcut.Selected?.Handle == "20", "宛先の範囲外の行は推奨選択に影響しない");
        Check(shortcut.TrySelectRow(rendered, 1) && shortcut.TrySelectRow(rendered, 0) &&
            shortcut.Update(Windows(linked, first)) && shortcut.Selected?.Handle == "10",
            "行のボタンで推奨先と異なる窓を選べ、並び替え後も同じ窓を確認");
        Check(!shortcut.TrySelectRow(rendered, 0) && shortcut.Selected?.Handle == "10",
            "更新前の行に遅れて届いたクリックを新しい同位置の窓に適用しない");
        Check(shortcut.TrySelectRow(shortcut.Targets!, 1) && !shortcut.Update(Windows(linked, replaced)) &&
            shortcut.Selected == null && shortcut.Missing, "確定前に同名の別プロセスになったら宛先を確認し直す");

        var picker = new UnityFileDestination();
        Check(!picker.Update(Windows(first, linked)) && picker.NeedsPicker && picker.Targets?.Preferred == 1,
            "推奨先があっても複数起動時は選択画面を開く");
        picker.Select(0);
        var nextScene = first.Replace("\"A\"", "\"B\"");
        Check(picker.Update(Windows(linked, nextScene)) && picker.Selected is { Handle: "10", Scene: "B" } &&
            !picker.Missing, "並びとシーンが変わっても、推奨より明示した宛先を優先");
        foreach (var rows in new[] { Windows(linked), Windows(), Windows(linked), Windows(linked) })
            Check(!picker.Update(rows) && picker.Missing && picker.NeedsPicker && picker.Selected == null,
                "選んだ窓が消えた後に再検出を繰り返しても、残った推奨先を確定しない");
        Reject(() => picker.Select(-1), "負の窓番号を受理した");
        Reject(() => picker.Select(1), "一覧外の窓番号を受理した");
        picker.Select(0);
        Check(!picker.Missing && picker.Selected?.Handle == "20" && picker.Update(Windows(first, linked)),
            "選び直した後は新しい宛先を照合する");

        foreach (var data in new[] { Windows(), Windows(linked), Windows(first, linked) })
        {
            picker.RequireChoice();
            Check(picker.Selected == null && !picker.Update(data) && picker.Selected == null && picker.NeedsPicker,
                "検査中に宛先が変わったら未起動・単一窓・関連する複数窓のいずれでも明示選択を要求");
            Check(!picker.Update(Windows(linked)) && picker.Selected == null && picker.NeedsPicker,
                "明示選択を待つ間に以前と同じ窓が見つかっても自動確定しない");
            picker.Select(0);
            Check(picker.Update(Windows(linked)) && picker.Selected?.Handle == "20" && !picker.Missing,
                "再選択後に同じ宛先を確認できた場合だけ続行する");
        }
        Reject(() => picker.Update(Read("""{"instances":null}""")), "壊れた窓一覧を未起動として扱った");
        Check(picker.Selected == null, "再検出に失敗した場合は更新前の宛先を使わない");
        Reject(() => picker.Select(0), "無効な窓一覧から以前の窓を選べた");
        Reject(() => picker.Update(Windows(first, first)), "同じ窓を重複して受理した");
    }
}
