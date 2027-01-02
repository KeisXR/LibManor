using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace LibManor;

internal static class UnitySetSessionTests
{
    private const string First = """{"window":"10","pid":100,"project":"Studio","version":"2022.3.22f1"}""";
    private const string Second = """{"window":"20","pid":200,"project":"Studio","version":"2022.3.22f1"}""";
    private static readonly JsonElement Plan = Read("""
        {"projectName":"Studio","items":[{"boothId":"a","title":"服","status":"ready","files":[
          {"name":"a.zip","pathKey":"a1","path":"a.zip","entries":[
            {"entry":"main","selected":true},{"entry":"extra","selected":false}]}]}]}
        """);

    private static JsonElement Read(string text)
    {
        using var document = JsonDocument.Parse(text);
        return document.RootElement.Clone();
    }

    private static JsonElement Windows(params string[] rows) =>
        Read("""{"instances":[""" + string.Join(",", rows) + "]}");

    private static void Check(bool ok, string message)
    {
        if (!ok) throw new InvalidOperationException(message);
    }

    private static async Task Reject(Func<Task> attempt, string message)
    {
        try { await attempt(); }
        catch (InvalidOperationException) { return; }
        throw new Exception(message);
    }

    internal static async Task Run()
    {
        var data = Windows(First, Second);
        int calls = 0;
        string? handle = null;
        var session = new UnitySetSession([], _ => Task.FromResult(data), target =>
        {
            calls++;
            handle = target?["window"]?.GetValue<string>();
            return Task.FromResult(Plan);
        });
        await session.Load();
        Check(session.Targets?.Selected == -1 && session.Ready == null && session.Message.Length > 0 &&
            calls == 0 && !await session.StillCurrent(), "複数の宛先が未選択なら既定の Unity で候補を作らない");
        await session.Load(1);
        Check(handle == "20" && session.Ready?.Window?.Pid == 200 && session.Message == "", "明示した窓の候補を取得");
        var manual = session.Ready!.Selection.All;
        manual[0].Selected = false;
        manual[1].Selected = true;
        session.Filters.Query = "extra";
        session.Filters.SelectedOnly = true;
        session.Filters.Queue = true;
        session.Filters.Expanded.Add("a");
        data = Windows(Second, First);
        Check(await session.StillCurrent(), "窓の順が変わっても同じ宛先を照合");
        await session.Load();
        Check(session.Targets?.Selected == 0 && session.Ready?.Selection.All is [{ Selected: false }, { Selected: true }],
            "再取得時には同じ窓の手動選択と解除を復元");
        Check(session.Filters is { Query: "extra", SelectedOnly: true, Queue: true } &&
            session.Filters.Expanded.Contains("a"), "同じ宛先の検索・選択中の商品・送信順の表示を維持");
        await session.Load(1);
        Check(handle == "10" && session.Ready?.Selection.All is [{ Selected: true }, { Selected: false }],
            "同名でも別の窓なら新しい計画の推奨に戻す");
        Check(session.Filters is { Query: "", SelectedOnly: false, Queue: false } &&
            session.Filters.Expanded.Count == 0, "別の窓には古い検索条件を引き継がない");
        var noCandidates = new UnitySelection(Read("""{"items":[]}"""));
        var filters = new UnitySetFilters { Status = "要確認", Queue = true, SelectedOnly = true, Query = "検索" };
        filters.Reconcile(noCandidates);
        Check(filters is { Status: null, Queue: false, SelectedOnly: false, Query: "検索" },
            "候補の変化で絞り込みボタンが消えたら検索だけを残す");
        data = Windows(Second);
        Check(!await session.StillCurrent(), "選んだ窓が消えたら送信を止める");
        await session.Load();
        Check(session.Ready == null && session.Targets?.Selected == -1 && session.Message.Length > 0 && calls == 3,
            "残った別の窓を自動で選ばない");
        data = Windows();
        await session.Load();
        Check(session.Ready == null && session.Message.Length > 0 && calls == 3, "全窓が閉じても既定の宛先に戻さない");

        var empty = new UnitySetSession([], _ => Task.FromResult(data), target =>
        {
            Check(target == null, "初回の未起動では窓を指定しない");
            return Task.FromResult(Read("""{"projectName":null,"items":[]}"""));
        });
        await empty.Load();
        Check(empty.Ready is { Window: null, ProjectName: "" } && await empty.StillCurrent(), "未起動のままなら再確認できる");
        data = Windows(First);
        Check(!await empty.StillCurrent(), "未起動での選択を新しく開いた単一の窓へ渡さない");

        await EditorSettings();
        await PendingRequests();
        await ScopedProject();
        CheckHiddenSelections();
        await ReselectAfterLaunch();
    }

    private static void CheckHiddenSelections()
    {
        var selection = new UnitySelection(Read("""
            {"items":[
              {"boothId":"a","title":"衣装","status":"ready","files":[
                {"name":"Twin.zip","pathKey":"one","path":"one","entries":[
                  {"entry":"main","selected":true},{"entry":"extra","selected":false}]},
                {"name":"別版.zip","pathKey":"two","path":"two","entries":[{"entry":"alt","selected":true}]}]},
              {"boothId":"b","title":"髪","status":"ready","files":[
                {"name":"Twin.zip","pathKey":"three","path":"three","entries":[{"entry":"main","selected":true}]}]}]}
            """));
        var filters = new UnitySetFilters { Query = "別版", SelectedOnly = true, QueueOffset = 88, QueueRendered = 2,
            Offset = 25, Rendered = 1 };
        var visible = selection.FilterProducts(filters.Query, null, true);
        filters.Queue = true;
        Check(!filters.TryClearHidden(selection, visible), "送信順を見ている間は選択を絞れない");
        filters.Queue = false;
        filters.Query = "髪";
        Check(!filters.TryClearHidden(selection, visible), "絞り込み条件が変わったら古い表示で解除しない");
        filters.Query = "見つからない";
        Check(!filters.TryClearHidden(selection, []) && selection.Summarize(visible).Ordered.Length == 3,
            "一致する商品がないときは全解除しない");
        filters.Query = "別版";
        Check(selection.Summarize(visible).HiddenCount == 1 && filters.TryClearHidden(selection, visible),
            "検索に一致しない別商品の同名パッケージだけを外す");
        Check(selection.Summarize(visible).Ordered is [{ Entry: "main" }, { Entry: "alt" }] &&
            !selection.All[1].Selected && !selection.All[3].Selected && !filters.TryClearHidden(selection, visible),
            "同じ商品の別版と未選択項目を維持して送信順を更新する");
        Check(filters.Query == "別版" && filters.SelectedOnly && filters.Offset == 25 && filters.Rendered == 1 &&
            filters.QueueOffset == 0 && filters.QueueRendered == 0, "候補の位置を変えず送信順の位置だけを戻す");
    }

    private static async Task ReselectAfterLaunch()
    {
        var selected = new UnityProject { Id = "a", Name = "Studio", Version = "2022.3.22f1" };
        var data = Windows();
        int calls = 0;
        var session = new UnitySetSession([], _ => Task.FromResult(data), target =>
        {
            calls++;
            return Task.FromResult(Plan);
        });
        await session.Load();
        var original = session.Ready!.Selection.All;
        original[0].Selected = false;
        original[1].Selected = true;
        session.Filters.Query = "extra";
        session.Opening(selected);
        await Reject(() => session.Load(), "起動確認に失敗しても他の Unity を選ばない");
        Check(session.Launch.CanReselect && session.Ready == null, "起動待ちから明示して選び直せる");
        session.ReselectProject();
        Check(!session.Launch.CanReselect && !await session.StillCurrent(), "再選択は許可でも送信でもない");
        await session.Load();
        Check(calls == 2 && session.Ready?.Selection.All is [{ Selected: false }, { Selected: true }] &&
            session.Filters.Query == "extra", "同じ未起動の候補を再取得したときは選択と検索を戻す");
        session.Opening(selected);
        session.ReselectProject();
        data = Windows(Second);
        await session.Load();
        await session.Load();
        Check(calls == 2 && session.Ready == null && session.Targets?.Selected == -1 &&
            !await session.StillCurrent(), "選び直し後に残った別の 1 窓を再確認でも自動選択しない");
        await session.Load(0);
        Check(calls == 3 && session.Ready?.Window?.Handle == "20" && await session.StillCurrent() &&
            session.Ready.Selection.All is [{ Selected: true }, { Selected: false }] &&
            session.Filters.Query == "", "手動で選んだ新しい宛先には前の選択を持ち込まない");
    }

    private static async Task EditorSettings()
    {
        var instances = Windows();
        var settings = Read("""{"selectedPath":"","selectedMissing":false}""");
        int reads = 0;
        var session = new UnitySetSession([], _ => Task.FromResult(instances), _ => Task.FromResult(Plan),
            () => { reads++; return Task.FromResult(settings); });
        await session.Load();
        Check(session.Ready is { EditorAdvice: "既定の Unity が設定されていません。" } &&
            !await session.StillCurrent(), "既定の Unity がないときも候補を確認でき、送信はしない");
        session.Ready!.Selection.All[1].Selected = true;
        session.Filters.Query = "extra";
        session.EditorChanged();
        Check(session.Ready == null && !await session.StillCurrent(), "設定変更直後の古い候補で送信しない");
        settings = Read("""{"selectedPath":"D:/Unity.exe","selectedMissing":true}""");
        await session.Load();
        Check(session.Ready?.EditorAdvice == "設定した Unity が見つかりません。" &&
            !await session.StillCurrent(), "消失した Unity にも再設定を案内する");
        settings = Read("""{"selectedPath":"D:/Unity.exe","selectedMissing":false}""");
        session.EditorChanged();
        await session.Load();
        Check(session.Ready is { EditorAdvice: null } configured && configured.Selection.All[1].Selected &&
            session.Filters.Query == "extra" && await session.StillCurrent(), "再設定後に同じ候補の手動選択と検索を復元する");
        instances = Windows(First);
        await session.Load();
        Check(reads == 3 && session.Ready is { Window.Pid: 100, EditorAdvice: null } running &&
            !running.Selection.All[1].Selected && session.Filters.Query == "",
            "起動中の別の宛先ではエディター設定を要求せず、以前の候補のチェックを移さない");
    }

    private static async Task PendingRequests()
    {
        var discovery = Task.FromResult(Windows(First, Second));
        var result = Task.FromResult(Plan);
        var session = new UnitySetSession([], _ => discovery, _ => result);
        await session.Load();
        var slow = new TaskCompletionSource<JsonElement>();
        result = slow.Task;
        var earlier = session.Load(0);
        Check(session.Ready == null && !await session.StillCurrent(), "候補の取得中は送信しない");
        result = Task.FromResult(Plan);
        await session.Load(1);
        var current = session.Ready;
        slow.SetResult(Read("""{"items":[]}"""));
        await earlier;
        Check(current?.Window?.Handle == "20" && ReferenceEquals(session.Ready, current),
            "先に選んだ窓の遅い応答が現在の候補を上書きしない");

        var delayed = new TaskCompletionSource<JsonElement>();
        discovery = delayed.Task;
        var check = session.StillCurrent();
        await session.Load(0);
        delayed.SetResult(Windows(First, Second));
        Check(!await check, "照合中に宛先を変えたら古い結果では送信しない");
        var pendingCheck = new TaskCompletionSource<JsonElement>();
        discovery = pendingCheck.Task;
        check = session.StillCurrent();
        session.CancelPending();
        pendingCheck.SetResult(Windows(First, Second));
        Check(!await check, "同じ窓が残っていても取り消した照合結果で続行しない");

        var pendingPlan = new TaskCompletionSource<JsonElement>();
        result = pendingPlan.Task;
        var reload = session.Load(1);
        session.CancelPending();
        pendingPlan.SetResult(Plan);
        await reload;
        Check(session.Ready == null, "候補取得の取り消し後に送信を有効にしない");
        var detect = new TaskCompletionSource<JsonElement>();
        discovery = detect.Task;
        var refresh = session.Load();
        session.CancelPending();
        detect.SetResult(Windows(First));
        await refresh;
        Check(session.Ready == null && session.Targets == null, "再検出を取り消した後の応答は無視");

        discovery = Task.FromResult(Windows(Second));
        foreach (var invalid in new[] { "null", "{}", """{"items":null}""", """{"items":{}}""" })
        {
            result = Task.FromResult(Read(invalid));
            await Reject(() => session.Load(), "不正な候補一覧を受理した");
            Check(session.Ready == null, "不正な応答を空の有効な選択として扱わない");
        }
        result = Task.FromResult(Plan);
        await session.Load();
        result = Task.FromException<JsonElement>(new InvalidOperationException("候補取得失敗"));
        await Reject(() => session.Load(), "候補取得の失敗が通知されなかった");
        Check(session.Ready == null, "候補取得に失敗したら以前の選択で送信しない");
        result = Task.FromResult(Plan);
        await session.Load();
        discovery = Task.FromException<JsonElement>(new InvalidOperationException("再検出失敗"));
        await Reject(() => session.Load(), "再検出の失敗が通知されなかった");
        Check(session.Ready == null && session.Targets == null, "再検出失敗時は以前の候補に送信できない");
    }

    private static async Task ScopedProject()
    {
        // scoped_reply omits the caption and scene, returning only the verified window.
        var data = Read("""
            {"projectStatus":"ready","instances":[{"window":"30","pid":300,"version":"2022.3.22f1","projectId":"a"}],
             "projects":[{"id":"a","name":"Studio","version":"2022.3.22f1","state":"ok","running":"open"}]}
            """);
        var expected = LibraryClient.ReadProjects(data)[0];
        var session = new UnitySetSession([], project =>
        {
            Check(project == expected, "起動後は登録したプロジェクトに限定して検出");
            return Task.FromResult(data);
        }, _ => Task.FromResult(Plan));
        session.Opening(expected);
        await session.Load();
        Check(session.Ready?.Window is { Handle: "30", ProjectId: "a" } && await session.StillCurrent(),
            "フォルダーまで確認済みの登録先を使用");
        await Reject(() => session.Load(0), "登録先に限定中は手動で窓を選べない");
        data = Read("""{"projectStatus":"different","instances":[],"projects":[]}""");
        await Reject(() => session.Load(), "登録先と違うフォルダーを受理した");
        Check(session.Ready == null && session.Launch.Project == expected, "登録の照合に失敗しても宛先の制約は維持");
    }
}
