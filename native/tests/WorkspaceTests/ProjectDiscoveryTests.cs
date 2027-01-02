using System;
using System.Linq;
using System.Text.Json;
using System.Threading.Tasks;
using LibManor;

internal static class ProjectDiscoveryTests
{
    internal static async Task Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        static JsonElement Data(string json)
        {
            using var document = JsonDocument.Parse(json);
            return document.RootElement.Clone();
        }

        var discovery = new ProjectDiscovery();
        UnityProject[] twins = [
            new() { Id = "east", Name = "双星", ProjectFolder = @"D:\東館\双星" },
            new() { Id = "west", Name = "双星", ProjectFolder = @"D:\西館\双星" }
        ];
        Check(discovery.Pinned(["west", "east"], twins).SequenceEqual([("west", "西館 ／ 双星"), ("east", "東館 ／ 双星")]),
            "同名の固定は短い欄でも先頭の親フォルダーで区別する");
        Check(discovery.Pinned(["west"], twins).Single() == ("west", "西館 ／ 双星"),
            "片方だけ固定しても編集時と同じ表示名を保つ");
        Check(discovery.Pinned(["west"], [twins[1]]).Single() == ("west", "双星"),
            "同名の候補が消えたら元の名前に戻す");
        var sources = new ProjectDiscovery();
        var emptyList = ProjectListing.Read(Data("""{"projects":[],"alcomFound":true,"alcomPath":"VCC/\u202Esettings.json"}"""));
        Check(sources.SourceFor(emptyList.Visible) == null, "表示に使うまで検出元は公開しない");
        sources.Replace(emptyList);
        Check(sources.SourceFor(emptyList.Visible) is { Found: true, Path: "VCC/settings.json" },
            "空の一覧と未検出を区別し、表示用パスの方向制御文字を除く");
        var manualOnly = await sources.ReadAsync(() => Task.FromResult(Data("""
            {"projects":[{"id":"added","source":"manual"}],"alcomFound":false,"alcomPath":"Other/settings.json"}
            """))) ?? throw new InvalidOperationException();
        Check(sources.SourceFor(emptyList.Visible) == emptyList.Source && sources.SourceFor(manualOnly.Visible) == null,
            "固定項目用の再検出で表示中の読み取り元を置き換えない");
        sources.Replace(manualOnly);
        Check(sources.SourceFor(manualOnly.Visible) is { Found: false, Path: "Other/settings.json" } &&
            sources.SourceFor(emptyList.Visible) == null, "手動登録だけでも設定ファイルを探した場所が分かる");
        Check(ProjectListing.Read(Data("""{"projects":[]}""")).Source == null &&
            ProjectListing.Read(Data("""{"projects":[],"alcomFound":"false"}""")).Source == null,
            "取得元のない応答から ALCOM 未検出と推定しない");
        UnityProject[] registered = [new() { Id = "manual", Name = "登録済み" }];
        string[] pins = ["auto", "hidden", "manual"];
        var all = Data("""
            {"projects":[
              {"id":"manual","name":"登録済み","source":"manual","state":"missing"},
              {"id":"hidden","name":"隠した項目","hidden":true},
              {"id":"auto","name":"朝霧","source":"alcom","state":"ok"}
            ]}
            """);
        var resolved = discovery.Pinned(pins, registered);
        Check(resolved.SequenceEqual([("manual", "登録済み")]), "初回検出前は登録済みの固定だけ表示");

        var pending = new TaskCompletionSource<JsonElement>();
        var requests = 0;
        Task<JsonElement> Read() { ++requests; return pending.Task; }
        var rail = discovery.ReadAsync(Read);
        var editor = discovery.ReadAsync(Read);
        Check(requests == 1 && !editor.IsCompleted, "起動と固定編集の同時検出は1回だけ");
        pending.SetResult(all);
        var first = await rail;
        Check(first != null && ReferenceEquals(first, await editor), "同じ検出結果を共有");
        Check(first!.Hidden.Length == 1 && first.Visible[0].State == "missing", "隠した登録とフォルダー不足を区別");
        resolved = discovery.Pinned(pins, registered);
        Check(resolved.SequenceEqual([("auto", "朝霧"), ("manual", "登録済み")]), "固定順に自動検出と登録先を復元");
        Check(new ProjectDiscovery().Pinned(pins, registered).Length == 1, "別ライブラリに検出結果を持ち込まない");

        var none = Data("""{"projects":[]}""");
        await discovery.ReadAsync(() => Task.FromResult(none));
        Check(discovery.Pinned(pins, registered).Length == 0, "検出されない項目は表示しない");
        await discovery.ReadAsync(() => Task.FromResult(all));
        Check(discovery.Pinned(pins, registered).SequenceEqual(resolved), "再検出すれば同じ位置に復帰");
        var obsolete = new TaskCompletionSource<JsonElement>();
        var oldRead = discovery.ReadAsync(() => obsolete.Task);
        discovery.Replace(ProjectListing.Read(none));
        obsolete.SetResult(all);
        Check(await oldRead == null && discovery.Pinned(pins, registered).Length == 0, "非表示変更より前の結果で復活させない");

        var failed = new TaskCompletionSource<JsonElement>();
        var stale = discovery.ReadAsync(() => failed.Task);
        discovery.Replace(first);
        failed.SetException(new InvalidOperationException());
        Check(await stale == null && ReferenceEquals(discovery.Latest, first), "古い失敗は新しい一覧に影響しない");

        var reported = false;
        try { await discovery.ReadAsync(() => Task.FromResult(Data("{}"))); }
        catch (InvalidOperationException) { reported = true; }
        Check(reported && discovery.Pinned(pins, registered).SequenceEqual(resolved), "壊れた応答で固定を消さない");
        var changed = Data("""{"projects":[{"id":"auto","name":"新しい表示名"}]}""");
        await discovery.ReadAsync(() => Task.FromResult(changed));
        Check(discovery.Pinned(pins, registered).SequenceEqual([("auto", "新しい表示名")]), "再試行で名前も更新");
        Check(pins.SequenceEqual(["auto", "hidden", "manual"]), "検出結果だけで保存済み ID を削除しない");
        var holds = discovery.Deliveries;
        holds.Mark("auto", 100, 500);
        var snapshot = Data("""
            {"projects":[{"id":"auto","state":"ok","installedCount":3,"scannedAt":99},
                         {"id":"other","state":"ok","installedCount":4,"scannedAt":98}]}
            """);
        var recovered = await discovery.ReadAsync(() => Task.FromResult(snapshot));
        Check(recovered!.Visible[0] is { InstalledCount: null, ScannedAt: 0 } &&
            recovered.Visible[1] is { InstalledCount: 4, ScannedAt: 98 } &&
            !new ProjectDiscovery().Deliveries.Cooling("auto", 600),
            "再検出で送信前の件数や照合時刻を戻さず、別プロジェクト・別ライブラリを巻き込まない");
        var latest = Data("""{"scannedAt":101,"stale":false,"products":[]}""");
        var places = Data("""
            [{"projectId":"auto","verdict":"installed"},{"projectId":"manual","verdict":"partial"},
             {"projectId":"other","verdict":"missing"},{"projectId":"","verdict":"installed"}]
            """);
        Check(holds.VisibleInstalls(places).Single().Text("projectId") == "manual",
            "送信を保留した宛先だけを隠し、別の一部導入済みは残す");
        var old = Data("""{"scannedAt":100,"stale":false,"products":[]}""");
        Check(!holds.Accept("auto", latest, false, 90_499) &&
            !holds.Accept("auto", old, false, 90_500) && holds.Accept("auto", latest, false, 90_500),
            "ホスト再接続でも90秒間保留し、経過後も送信より古い結果は復帰させない");
        holds.Mark("auto", 101, 91_000);
        holds.Mark("auto", 102, 100_000);
        Check(holds.Cooling("auto", 189_999) &&
            !holds.Accept("auto", Data("""{"scannedAt":103,"stale":true,"products":[]}"""), true, 100_001) &&
            !holds.Accept("auto", Data("""{"scannedAt":103,"stale":false,"products":[],"deferred":true}"""), true, 100_001) &&
            !holds.Accept("auto", Data("""{"scannedAt":103,"stale":false}"""), true, 100_001) &&
            holds.Accept("auto", Data("""{"scannedAt":102,"stale":false,"products":[]}"""), true, 100_002) &&
            !holds.Cooling("auto", 100_002),
            "再送信ごとに保留を更新し、成功した手動照合なら送信と同じ秒でも解除");
        Check(holds.VisibleInstalls(places).Select(p => p.Text("projectId")).SequenceEqual(["auto", "manual"]),
            "手動照合の成功後に新しい導入先を表示する");

        bool blocked = true;
        int reads = 0, published = 0, publications = 0;
        var settle = new TaskCompletionSource();
        var reading = new TaskCompletionSource();
        var start = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var refresh = new UnityIndexRefresh(() => blocked, async current =>
        {
            ++reads;
            start.TrySetResult();
            await reading.Task;
            if (current()) { published = reads; ++publications; }
        }, () => settle.Task);
        await refresh.Changed();
        Check(reads == 0, "作業中は照合結果を要求しない");
        blocked = false;
        var job = refresh.Resume();
        await refresh.Changed();
        await refresh.Changed();
        settle.SetResult();
        await start.Task.WaitAsync(TimeSpan.FromSeconds(2));
        Check(reads == 1, "照合から連続した変更通知をまとめる");
        await refresh.Changed();
        await refresh.Changed();
        Check(reads == 1, "前の読み取り中は並列に問い合わせない");
        reading.SetResult();
        await job;
        Check(reads == 2 && published == 2 && publications == 1, "読み取り中の変更があれば最新の結果だけを反映する");
        reading = new TaskCompletionSource();
        job = refresh.Changed();
        refresh.Stop();
        reading.SetResult();
        await job;
        await refresh.Changed();
        Check(reads == 3 && published == 2, "タブ移動後に前の商品やプロジェクトを表示しない");

        var quiet = new TaskCompletionSource();
        var inspections = new InspectionIndexRefresh((interval, token) =>
        {
            Check(interval == TimeSpan.FromMilliseconds(500), "静的検査の更新を最後の通知から 500ms 待つ");
            return quiet.Task.WaitAsync(token);
        });
        int labels = 0;
        var earlier = inspections.Changed(() => labels += 10);
        var second = inspections.Changed(() => labels++);
        await earlier.WaitAsync(TimeSpan.FromSeconds(2));
        Check(labels == 0 && !second.IsCompleted, "前の通知を取り消し、最新の待機を残す");
        quiet.SetResult();
        await second;
        Check(labels == 1, "連続する検査完了で最後の表示だけ更新する");
        quiet = new TaskCompletionSource();
        var last = inspections.Changed(() => labels++);
        inspections.Stop();
        await last.WaitAsync(TimeSpan.FromSeconds(2));
        await inspections.Changed(() => labels++);
        Check(labels == 1, "終了後に検査表示を再読込しない");

        var counts = new ProjectDiscovery { CountsPending = true };
        var list = ProjectListing.Read(Data("""
            {"projects":[{"id":"a","state":"ok","installedCount":4,"scannedAt":42},
                         {"id":"b","state":"ok","installedCount":1},
                         {"id":"c","state":"missing"},
                         {"id":"d","state":"ok","installedCount":9}]}
            """));
        counts.Deliveries.Mark("d", 100, 500);
        counts.Replace(list);
        var updates = 0;
        foreach (var project in list.Visible) project.InstalledCountChanged += () => updates++;
        var totals = Data("""{"counts":{"a":0,"c":2,"d":3,"hidden":10}}""");
        counts.ApplyCounts(list.Visible.ToArray(), totals);
        counts.ApplyCounts(list.Visible, Data("""{"projects":[]}"""));
        counts.ApplyCounts(list.Visible, Data("""{"counts":{"a":5,"b":-1}}"""));
        counts.ApplyCounts(list.Visible, Data("""{"counts":{"a":1,"a":2}}"""));
        Check(updates == 0 && counts.CountsPending, "別の一覧と不完全な件数応答を反映しない");
        await counts.ReadAsync(() => Task.FromResult(none));
        counts.ApplyCounts(list.Visible, totals);
        counts.ApplyCounts(list.Visible, totals);
        Check(!counts.CountsPending && updates == 2 && list.Visible[0] is { InstalledCount: 0, ScannedAt: 42 } &&
            list.Visible.Skip(1).All(p => p.InstalledCount == null) && counts.Deliveries.Pending("d"),
            "表示中の件数だけ差し替え、未照合・非表示・送信後保留は 0 件と区別する");
        counts.ApplyCounts(list.Visible, Data("""{"counts":{"b":3}}"""));
        Check(updates == 4 && list.Visible[0].InstalledCount == null && list.Visible[1].InstalledCount == 3,
            "古くなった件数を消し、新しい確定値を表示する");
        Console.WriteLine("Project discovery, cached install refresh and saved pins OK");
    }
}
