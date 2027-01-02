using System;
using System.IO;
using System.Linq;
using System.Text.Json;
using LibManor;

if (args is ["--uno-host"]) { HostProtocol.Serve(); return; }
if (args is ["--protocol-client"]) { await HostProtocol.Check(); return; }
if (args is ["--check-trial-build", var folder])
{
    var candidate = TrialBuildCheck.Read(folder, default);
    Console.WriteLine($"Trial build {candidate.Version} Classic {candidate.Classic} history={candidate.History}");
    return;
}
if (args.Contains("--protocol")) await HostProtocol.Run();
FolderDraftTests.Run();
{
    var log = ClassificationView.Product("123");
    Check(log.Exact && log.Includes("123") && !log.Includes("9123"), "classification exact ID");
    log.Edit("123");
    Check(!log.Exact && log.Includes("9123"), "typed digits can match titles");
    log.Edit("");
    log.Move(50);
    log.Expanded[12] = 100;
    log.Scroll = 975;
    log.ReturnEntry = 63;
    var saved = log.Snapshot();
    log.Move(0);
    Check(log.Expanded.Count == 0 && log.ReturnEntry == null && log.Scroll == 0 &&
        saved.Expanded[12] == 100 && saved.ReturnEntry == 63 && saved.Offset == 50 && saved.Scroll == 975,
        "classification history owns the run and entry pages");
    saved.Edit("服");
    saved.Rendered = 120;
    var result = saved.Snapshot();
    saved.Edit("");
    Check(result.Rendered == 120 && saved.Rendered == 0 && saved.Expanded[12] == 100,
        "classification search keeps run pages without sharing result counts");
}
SearchChecks.Run();
await SearchChecks.Stages();
NoticeChecks.Run();
TrialCopyReviewTests.Run();
TrialBuildCheckTests.Run();
TrialEditionTests.Run();
SetupFlowTests.Run();
await SetupFlowTests.CheckConnection();
ExplorerFileTests.Run();
SingleLocalShortcutTests.Run();
ExplorerAnchorTests.Run();
ProductLinkTests.Run();
FileActionFilterTests.Run();
DownloadChoicesTests.Run();
DownloadSetupTests.Run();
ExistingFileSelectionTests.Run();
InspectionFindingTests.Run();
SetDestinationTests.Run();
SetEditUndoTests.Run();
SetBrowseIndexTests.Run();
ProjectImportTests.Run();
ProjectBrowseModelTests.Run();
await ProjectDiscoveryTests.Run();
AvatarHeroBlurTests.Run();
KnowledgeAliasesTests.Run();
UnityArchiveSelectionTests.Run();
await UnityPreparationTests.Run();
UnitySourceChoiceTests.Run();
PanelFilesTests.Run();
DownloadJournalTests.Run();
PurchaseDisplayTests.Run();
CatalogDisplayTests.Run();
SyncProgressTests.Run();
SyncNoticeTests.Run();
SyncRelocateTests.Run();
SyncLockActionTests.Run();
SyncNoticeFocusTests.Run();
SyncServerTests.Run();
SyncReceiveTests.Run();
SyncFirstSendTests.Run();
await ProjectTests.Run();

static void Check(bool ok, string what)
{
    if (!ok) throw new InvalidOperationException(what);
}

{
    var exe = Path.GetFullPath(Path.Combine("Trial 10", "LibManor.exe"));
    var command = PresenceRules.LoginCommand(exe);
    Check(command == $"\"{exe}\" --background", "空白を含む試用版の実行元");
    Check(PresenceRules.Registration(null, exe) == LoginEntry.Missing &&
          PresenceRules.Registration(command, exe) == LoginEntry.Current &&
          PresenceRules.Registration(command + " --other", exe) == LoginEntry.Different &&
          PresenceRules.Registration(command, exe + ".old") == LoginEntry.Different, "別の実行元・引数は変更しない");
    foreach (int flags in Enumerable.Range(0, 16))
    {
        bool a = (flags & 1) != 0, b = (flags & 2) != 0, c = (flags & 4) != 0, d = (flags & 8) != 0;
        Check(PresenceRules.KeepRunning(a,b,c,d) == (flags == 7), "トレイ準備と終了の優先");
        Check(PresenceRules.HoldSyncClose(a,b,c,d) == (flags == 3), "同期中の初回だけ案内し、終了の明示や処理中は除く");
        foreach (var item in Enum.GetValues<LoginEntry>())
            Check(PresenceRules.StartHidden(a,b,item,c,d) == (flags == 15 && item == LoginEntry.Current),
                "本人が登録した実行元でログイン起動するときだけ非表示");
    }
    Console.WriteLine("Windows startup and close rules OK");
}

{
    const string title = "LibManor  ·  Windows 試用版";
    const string prefix = title + "（プロジェクト同期：";
    Check(PresenceRules.SyncTooltip(title, "同期済み 1 件") == prefix + "同期済み 1 件）",
        "トレイの同期要約にも試用版の名前を残す");
    Check(PresenceRules.SyncTooltip(title, " 送信中 2 / 3 ") == prefix + "送信中 2 / 3）",
        "進捗の前後に空白を重ねない");
    foreach (var label in new string?[] { null, "", "　 ", "送信\n中", "送信\0中", "送信\u2028中" })
        Check(PresenceRules.SyncTooltip(title, label) == title, "停止時や不正な要約では試用版の名前だけを表示");
    var edge = new string('あ', 127 - prefix.Length - 1 - 2);
    var exact = PresenceRules.SyncTooltip(title, edge + "🌙");
    Check(exact.Length == 127 && exact == prefix + edge + "🌙）", "末尾の括弧まで収まる場合は省略しない");
    Check(PresenceRules.SyncTooltip(title, edge + "🌙続き") == prefix + edge + "…）",
        "トレイの上限で絵文字を途中で切らない");
    Check(PresenceRules.SyncTooltip(title, new string('送', 200)).Length == 127 &&
          PresenceRules.SyncTooltip(new string('名', 150), null).Length == 127,
        "Windows のヒント用バッファに終端を残す");
    Check(PresenceRules.ShellText(new string('あ', 61) + "🌙続き", 63) == new string('あ', 61) + "…" &&
          PresenceRules.ShellText(new string('あ', 256), 255).Length == 255,
        "既存の通知の見出しと本文も上限を維持する");
    Console.WriteLine("Windows trial sync tooltip rules OK");
}

{
    var exe = Path.GetFullPath(Path.Combine("Trial 63", "LibManor.exe"));
    const string url = "libmanor-trial://import";
    const string option = "--trial-url";
    var command = TrialProtocolRules.Command(exe);
    Check(command == $"\"{exe}\" --trial-url \"%1\"", "試用版のパスと起動 URL を個別に引用");
    Check(TrialProtocolRules.Registration(null, exe) == LoginEntry.Missing &&
          TrialProtocolRules.Registration(command, exe) == LoginEntry.Current &&
          TrialProtocolRules.Registration(command, exe + ".old") == LoginEntry.Different &&
          TrialProtocolRules.Registration(command + " --other", exe) == LoginEntry.Different &&
          TrialProtocolRules.Registration(123, exe) == LoginEntry.Different, "起動先と登録済みの引数を照合");
    Check(TrialProtocolRules.IsImport([exe, option, url]) &&
          TrialProtocolRules.IsImport([exe, option, "LIBMANOR-TRIAL://Import/"]), "試用版の起動 URL");
    Check(!TrialProtocolRules.IsImport([]) && !TrialProtocolRules.IsImport([exe, url]) &&
          !TrialProtocolRules.IsImport([exe, "--background", url]) &&
          !TrialProtocolRules.IsImport([exe, option, url, "--background"]), "起動引数の混在を拒否");
    foreach (var other in new[] { "", "vrclibman://import", "libmanor-preview://import",
             "libmanor-trial://open", "libmanor-trial://user@import", "libmanor-trial://%69mport",
             url + "//", url + "/../", url + ":17321", url + "?id=1", url + "/#page", url + " ",
             url + "\n", url + "\" --background", url + "/item/1" })
        Check(!TrialProtocolRules.IsImport([exe, option, other]), "許可されていない起動 URL を拒否");
    foreach (var invalid in new[] { "relative.exe", exe + "%1", exe + "\"", exe + "\n" })
    {
        bool rejected = false;
        try { TrialProtocolRules.Command(invalid); }
        catch (InvalidOperationException) { rejected = true; }
        Check(rejected, "Windows コマンドに使えない実行元を拒否");
    }
    Console.WriteLine("Trial protocol rules OK");
}

{
    using var status = JsonDocument.Parse("""
        {"command":"C:\\Test\\LibManor.Host.exe","argument":"--mcp","extensionEnabled":false,
         "permissions":{"allowLibrary":true,"allowFiles":true,"allowUnityProject":true,"download":"auto",
         "allowUnityImport":false,"includeAdult":false}}
        """);
    var policy = AgentAccess.Read(status.RootElement);
    Check(policy == AgentAccess.Default && policy.Download == "off", "拡張が停止中なら以前のダウンロード許可を持ち越さない");
    Check(AgentAccess.None.Save()["permissions"]!["allowLibrary"]!.GetValue<bool>() == false &&
        policy.Save()["confirmed"]!.GetValue<bool>(), "すべて制限と明示した設定の送信");
    using var snippet = JsonDocument.Parse(AgentAccess.Configuration(status.RootElement));
    var server = snippet.RootElement.GetProperty("mcpServers").GetProperty("vrclibman");
    Check(server.Text("command") == status.RootElement.Text("command") &&
        server.Rows("args").Single().GetString() == "--mcp" && server.EnumerateObject().Count() == 2, "設定のコピーには実行元とモードだけを含める");
}

using (var saved = JsonDocument.Parse("""
    {"id":"review","name":"週末","avatarId":"a","items":[
      {"boothId":"1","title":"本体","selected":true,"body":true},
      {"boothId":"2","title":"ワンピース","selected":true,"files":["Dress.zip"],"evidence":["Scene/Dress"]},
      {"boothId":"3","title":"髪","selected":false}],
     "tools":[{"kind":"faceemo","name":"FaceEmo","relation":"both"},{"kind":"optional","relation":"target"}],
     "unmatchedByKind":{"mesh":1,"prefab":2,"clip":1}}
    """))
{
    var draft = new SavedAvatarModel(saved.RootElement);
    Check(draft.Target == "a" && draft.Chosen.SetEquals(["2"]) && draft.Recorded.SetEquals(["faceemo"]),
        "本体・低確度候補・設定しか確認できないツールを自動では含めない");
    Check(draft.Products[1].Matches("ワンピ dress") && !draft.Products[1].Matches("髪") &&
        draft.Unmatched == "モデル・素材 3 件 ／ 動き・表情 1 件", "保存済みアバターの複合検索・未照合の内訳");
    draft.Chosen.UnionWith(["3","1","unknown"]);
    draft.Recorded.Clear();
    var request = draft.Create(" 休日 ", null);
    var selection = request["selection"]!;
    Check(selection["id"]!.GetValue<string>() == "review" && selection["name"]!.GetValue<string>() == "休日" &&
        selection["avatarId"] == null && selection["boothIds"]!.ToJsonString() == """["1","2","3"]""" &&
        selection["toolKinds"]!.ToJsonString() == "[]", "対象を汎用に変更し、絞り込みにかかわらず候補順に送信");
    draft.Chosen.Clear();
    CheckThrowsEmpty();
    void CheckThrowsEmpty()
    {
        try { draft.Create("空", "a"); }
        catch (InvalidOperationException) { return; }
        throw new InvalidOperationException("商品なしで作成できてしまう");
    }
    var state = JsonSerializer.Deserialize("""
        {"sets":[{"tools":[{"kind":"faceemo","name":"FaceEmo","relation":"output","boothId":"123"}]},{}]}
        """, LibraryJson.Default.LibraryState)!;
    Check(state.Sets[0].Tools.Single().BoothId == "123" && state.Sets[1].Tools.Length == 0, "ツール記録の読込と旧セット互換");
}
{
    static string[] Reviewed(string command) => ProjectTransfer.ReviewedProducts(System.Text.Json.Nodes.JsonNode.Parse(command)!.AsObject());
    Check(Reviewed("""{"op":"inspect","id":"b"}""").SequenceEqual(["b"]), "単品で渡した商品の照合");
    Check(Reviewed("""{"op":"inspectSet","setId":"s","files":[{"boothId":"b"},{"boothId":"c"},{"boothId":"b"}]}""")
        .SequenceEqual(["b","c"]) && Reviewed("""{"op":"inspectSet","id":"s"}""").Length == 0,
        "セットでは検査した商品のみを重複なく照合");
    static ClassificationWork Work(string data) => ClassificationWork.Read(JsonDocument.Parse(data).RootElement);
    Asset[] targets = [
        new() { Id = "same", Genre = "衣装", Manual = true },
        new() { Id = "auto", Genre = "衣装" },
        new() { Id = "other", Genre = "髪型", Manual = true }
    ];
    Check(ClassificationDisplay.Applicable(targets, "衣装", false).Select(a => a.Id).SequenceEqual(["auto", "other"]) &&
        ClassificationDisplay.Applicable([targets[0]], "衣装", false).Length == 0 &&
        ClassificationDisplay.Applicable(targets, "衣装", true).Length == 3 &&
        ClassificationDisplay.Applicable([targets[0]], null, false).Length == 1,
        "分類の変更対象は同じ種類・ジャンルで手動固定済みのものだけを除く。固定解除と種類変更は別操作");
    var mixed = Work("""{"stats":{"unextracted":2},"staleCount":3}""");
    var old = Work("""{"stats":{"unextracted":0},"staleCount":3}""");
    Check(mixed.Pending && mixed.Target == ClassificationTarget.Unclassified && mixed.Hint.Contains("古い分類 3 件") &&
        old.Target == ClassificationTarget.Stale && old.Action.Contains("3 件") && !Work("{}").Pending,
        "未分類を優先し、残りは旧ルールの商品のみ。空なら操作を出さない");
}

using (var diff = JsonDocument.Parse("""
    {"parentName":"親","revision":[9050000000000012,200],"changes":[
      {"boothId":"a","parent":{"files":["A.zip"]},"child":null,"pullRisk":false,"pushRisk":true},
      {"boothId":"b","parent":{"files":["B.zip"]},"child":{"files":["C.zip"]},"pullRisk":true,"pushRisk":true,"conflict":true},
      {"boothId":"c","parent":null,"child":{"files":[]},"pullRisk":true,"pushRisk":false}
    ]}
    """))
{
    var sync = new SetSyncPlan(diff.RootElement);
    Check(sync.Count == 0 && sync.Parent == "親", "同期は未選択で開始");
    sync.Toggle(sync.Rows[1], true);
    sync.SelectSafe();
    Check(sync.Count == 1 && sync.Includes(sync.Rows[0]) && sync.Warning() == "", "一括選択は既存の上書き選択も解除");
    sync.Toggle(sync.Rows[1], true);
    sync.Toggle(sync.Rows[2], true);
    var request = sync.Request("s", "f");
    Check(request["revision"]!.ToJsonString() == "[9050000000000012,200]" &&
        request["confirmRisks"]!.ToJsonString() == """["b","c"]""" && sync.Warning() == "削除 1 件 ／ 上書き 1 件", "比較時の版と個別確認だけを送る");
    sync.Direction(false);
    Check(sync.Count == 0 && sync.Rows[0].Remove && sync.Rows[1].Description.StartsWith("B.zip →"), "向きの変更で選択を解除し差分を逆転");
    sync.SelectSafe();
    Check(sync.Request("s", "f")["boothIds"]!.ToJsonString() == """["c"]""", "親に反映する向きの選択");
}
{
    var state = JsonSerializer.Deserialize("""
        {"sets":[{"id":"s","hasCover":true,"coverPath":"A.png","folders":[
            {"id":"f","name":"春","ids":[],"parentId":"p","pending":2},
            {"id":"g","name":"秋","ids":[],"parentDeleted":true}]}]}
        """, LibraryJson.Default.LibraryState)!;
    var set = state.Sets.Single();
    Check(set.HasCover && set.CoverPath == "A.png" && set.Pending == 2 && set.Folders[0].ParentId == "p"
        && set.Folders[1].ParentDeleted && set.Folders[1].FilesByProduct.Count == 0, "派生情報・表紙と省略値の読み込み");
}

static ProjectTransfer.Status Transfer(string json)
{
    using var doc = JsonDocument.Parse(json);
    return ProjectTransfer.Read(doc.RootElement);
}
Check(Transfer("""{"launched":0,"waiting":true}""") == ProjectTransfer.Status.Waiting, "Unity の待機");
Check(Transfer("""{"launched":1,"waiting":false}""") == ProjectTransfer.Status.Sent, "1件の送信");
foreach (var invalid in new[] { "{}", "null", """{"launched":0,"waiting":false}""", """{"launched":1,"waiting":true}""",
    """{"launched":2,"waiting":false}""", """{"waiting":true}""", """{"launched":1}""", """{"launched":"0","waiting":true}""" })
    Check(Transfer(invalid) == ProjectTransfer.Status.Unknown, "異常な応答では成功も再試行も許可しない");

static ProjectScan ReadScan(string json)
{
    using var doc = JsonDocument.Parse(json);
    return ProjectScan.Read(doc.RootElement);
}
foreach (var old in new[] { """{"complete":true,"stale":false}""", """{"scannedAt":1,"complete":true}""",
    """{"scannedAt":1,"complete":true,"stale":true}""" })
    Check(ReadScan(old).Label("installed") == "" && ReadScan(old).Label("missing") == "", "未調査・古い結果は表示しない");
var partialScan = ReadScan("""{"scannedAt":1,"stale":false,"complete":false}""");
Check(partialScan.Label("partial") == "一部" && partialScan.Label("missing") == "不明", "照合途中は未導入と断定しない");
Check(ReadScan("""{"scannedAt":1,"stale":false,"complete":true}""").Label("missing") == "未導入", "照合完了");

using (var manual = JsonDocument.Parse("""{"scannedAt":1,"products":[1]}"""))
using (var cached = JsonDocument.Parse("""{"scannedAt":1,"products":[1],"deferred":false,"suggestions":null,"suggestedIds":null}"""))
using (var expanded = JsonDocument.Parse("""{"scannedAt":1,"products":[1],"deferred":false,"suggestions":[2],"suggestedIds":[2]}"""))
{
    var current = cached.RootElement;
    Check(ProjectScan.SameContents(manual.RootElement, current, false), "手動照合直後の同じ行を維持");
    Check(ProjectScan.SameContents(expanded.RootElement, current, false), "候補を閉じた直後の同じ行を維持");
    Check(!ProjectScan.SameContents(expanded.RootElement, current, true), "開いた候補が変われば更新");
    foreach (var json in new[] { """{"scannedAt":1,"products":[2]}""", """{"scannedAt":1,"products":[1],"deferred":true}""",
        """{"scannedAt":1,"products":[1],"stale":true}""", """{"scannedAt":1}""", "null" })
    {
        using var changed = JsonDocument.Parse(json);
        Check(!ProjectScan.SameContents(current, changed.RootElement, false), "照合結果・保留状態の変化を反映");
    }
}

using (var detection = JsonDocument.Parse("""
    {"projects":[
      {"id":"world","state":"ok","kind":"world","version":"2022.3.22f1","editorAvailable":true,
       "installedCount":0,"thumbnailSource":"unity_manual","bridgeNeedsRepair":true},
      {"id":"missing","state":"missing","version":"2022.3.22f1","editorAvailable":true},
      {"id":"different","state":"ok","version":"2022.3.23f1","editorAvailable":false},
      {"id":"unknown","state":"ok","editorAvailable":true},
      {"id":"hidden","state":"ok","version":"2022.3.22f1","editorAvailable":true,"hidden":true}
    ]}
    """))
{
    var projects = LibraryClient.ReadProjects(detection.RootElement);
    Check(projects.Length == 4, "非表示のプロジェクトを除外");
    var liveProject = projects.Single(p => p.Id == "world");
    Check(liveProject is { InstalledCount: 0, ThumbnailSource: "unity_manual", BridgeNeedsRepair: true } &&
        projects.Single(p => p.Id == "unknown").InstalledCount == null, "照合済みゼロと未照合、撮影元、参照切れを区別");
    var counts = new System.Collections.Generic.List<long?>();
    var scanTimes = new System.Collections.Generic.List<long>();
    liveProject.InstalledCountChanged += () => counts.Add(liveProject.InstalledCount);
    liveProject.ScannedAtChanged += () => scanTimes.Add(liveProject.ScannedAt);
    void RefreshCount(string response, long? expected)
    {
        using var doc = JsonDocument.Parse(response);
        ProjectScan.Read(doc.RootElement).Apply(liveProject, doc.RootElement);
        Check(liveProject.InstalledCount == expected, "照合後の件数と期限切れの表示");
    }
    RefreshCount("""{"scannedAt":123,"stale":false,"products":[{"verdict":"installed"},{"verdict":"partial"},{"verdict":"bundled"},{"verdict":"missing"}]}""", 2);
    RefreshCount("""{"scannedAt":223,"stale":false,"products":[{"verdict":"installed"},{"verdict":"partial"}]}""", 2);
    Check(scanTimes.SequenceEqual(new long[] { 123, 223 }) && counts.Count == 1, "導入件数が変わらない再照合でも前回の照合日時を更新する");
    RefreshCount("""{"scannedAt":123,"stale":true,"products":[]}""", null);
    RefreshCount("""{"scannedAt":123,"stale":false,"products":[]}""", 0);
    RefreshCount("""{"scannedAt":123,"stale":false,"deferred":true,"products":[]}""", null);
    RefreshCount("""{"scannedAt":123,"stale":false}""", null);
    Check(counts.SequenceEqual(new long?[] { 2, null, 0, null }), "タブは件数の変化だけを反映し、期限切れと未照合の数字を消す");
    Check(scanTimes.SequenceEqual(new long[] { 123, 223, 123 }), "同じ時刻の照合結果でツールチップを更新し直さない");
    Check(projects.Single(p => p.CanOpen) is { Id: "world", Kind: "world", Version: "2022.3.22f1" },
        "再検出後の ID、種別、版。欠損・版不一致・版不明では起動できない");
}

var editions = JsonSerializer.Deserialize("""
    {"avatars":[{"id":"a","name":"同名"},{"id":"b","name":"同名"},{"id":"c","name":"共有"}],
     "items":[{"id":"1","title":"購入","avatars":["同名","同名"],"coverage":{"linked":["a","b"],"eligible":["a","c"],"inherited":["c"]}},
              {"id":"2","title":"不明","coverage":{"linked":["a"],"unset":["a"]}},
              {"id":"3","title":"小物","coverage":{"generic":true}}],
     "sets":[{"id":"s","readOnly":true,"folders":[{"id":"f","name":"春","ids":["1"]}]}]}
    """, LibraryJson.Default.LibraryState)!;
editions.PrepareLive();
Check(!editions.Sets.Single().RecordedNames().Any(), "ファイル指定がない従来のセットとフォルダは空として検索");
var filtered = new Workspace();
filtered.Update(editions);
filtered.Avatar = editions.KeyFor(editions.Avatars[0]);
Check(filtered.Visible.Single().Id == "1" && editions.Sets.Single().ReadOnly, "購入した版だけを表示し、複雑なセットは保護");
filtered.Avatar = "b";
Check(!filtered.Visible.Any() && editions.AvatarLabel("a") != editions.AvatarLabel("b"), "同名でも ID 別に選択");
filtered.Avatar = "c";
Check(filtered.Visible.Single().Id == "1", "共通素体の対応を一覧に反映");
filtered.OpenWorlds();
filtered.Avatar = "b";
filtered.ReplaceAvatarFilter("c", "a");
Check(filtered.Avatar == "b", "統合元以外のアバター絞り込みは維持");
filtered.OpenLibrary();
Check(filtered.Avatar == "a" && filtered.Visible.Single().Id == "1", "統合後に一覧へ戻ると統合先に絞り込む");
filtered.ReplaceAvatarFilter("a", "");
Check(filtered.Avatar == "" && filtered.Visible.Length == 3, "削除済みのアバターで一覧が空にならない");
filtered.ResetFilters();
filtered.Query = "共有";
Check(filtered.Visible.Single().Id == "1", "共通素体の名前で検索");
filtered.Query = "対応版未設定";
Check(filtered.Visible.Single().Id == "2", "未設定の区分で検索");
filtered.Query = "汎用品";
Check(filtered.Visible.Single().Id == "3", "汎用の区分で検索");

var data = JsonSerializer.Deserialize("""
    {"items":[{"id":"a","title":"衣装10","shop":"B","genre":"衣装","avatars":["ライム"]},
              {"id":"b","title":"衣装2","shop":"C","genre":"衣装","saved":true},
              {"id":"c","title":"髪型","shop":"A","genre":"髪型"}],
     "worlds":[{"id":"w","title":"広場","shop":"D","genre":"ワールド","descriptionSnippet":"広い庭",
                "variations":[{"name":"通常版","owned":true},{"name":"軽量版","owned":false}],
                "fileDetails":[{"name":"Garden2.zip","variation":"通常版","isNew":true,"status":"未取得"},
                               {"name":"Garden1.zip","superseded":true,"status":"未取得"}]},
               {"id":"f","title":"机","shop":"F","genre":"家具","saved":true}],
     "sample":true,
     "avatars":[{"id":"lime","name":"ライム","owned":true,"body":"素体"}],
     "projects":[{"id":"p","name":"改変用","manual":true,"avatarIds":["lime"]}],
     "sets":[{"id":"1","name":"セット","ids":["c"]},{"id":"2","name":"混在","ids":["a","w"],"avatarIds":["lime"]}]}
    """, LibraryJson.Default.LibraryState)!;
{
    var genres = new Workspace();
    genres.Update(data);
    genres.Sort = AssetSort.Shop;
    genres.Visit("a");
    genres.ApplyFilters("衣装", "ライム", "10", AssetScope.Recent);
    genres.Select("a");
    var selected = genres.SelectedIds;
    var anchor = genres.SelectionAnchor;
    genres.ApplyFilters("髪型");
    Check(genres.Visible.Single().Id == "c" && genres.Avatar == "" && genres.Query == "" &&
        genres.Scope == AssetScope.All && genres.Selected.Length == 0 && genres.Sort == AssetSort.Shop,
        "初めて開いたジャンルには直前の条件や選択を引き継がず、並べ替えを保つ");
    genres.ApplyFilters("衣装", "ライム", "10", AssetScope.Recent);
    genres.RestoreSelection(selected, anchor);
    Check(genres.SelectedIds.Single() == "a" && genres.SelectionAnchor == "a" &&
        genres.Query == "10" && genres.Avatar == "ライム" && genres.Scope == AssetScope.Recent,
        "ジャンルの検索・対応アバター・状態を復元してから選択と範囲の起点を戻す");
    genres.ApplyFilters(genres.Genre);
    Check(genres.Visible.Select(a => a.Id).SequenceEqual(["a", "b"]) && genres.SelectedIds.Single() == "a",
        "条件のクリアではジャンルと選択を保つ");
    genres.ApplyFilters("衣装", scope: AssetScope.Saved);
    genres.RestoreSelection(selected, anchor);
    Check(genres.Visible.Single().Id == "b" && genres.Selected.Length == 0 && genres.SelectionAnchor == null,
        "復元時に非表示になった商品は選択に残さない");
}
var w = new Workspace();
w.Update(data);
{
    var selection = new Workspace();
    selection.Update(data);
    var ids = selection.Visible.Select(a => a.Id).Take(3).ToArray();
    Check(ids.Length == 3, "アセット一覧の3行で範囲選択を確認");
    selection.Select(ids[2]);
    new ExplorerGesture(false, true) { Clicked = ids[0], Changed = ids[1] }.Apply(selection, [ids[0], ids[1]]);
    Check(selection.SelectedIds.SequenceEqual(ids) && selection.SelectionAnchor == ids[2], "上向き Shift クリックは起点を保持");
    selection.Select(ids[1], range: true);
    Check(selection.SelectedIds.SequenceEqual(ids[1..]), "Shift キーによる範囲の縮小も同じ起点を使う");
    new ExplorerGesture(true, false) { Changed = ids[1], Clicked = ids[1] }.Apply(selection, [ids[2]]);
    Check(selection.SelectedIds.SequenceEqual([ids[2]]) && selection.SelectionAnchor == ids[1], "Ctrl 解除した行が次の起点");
    new ExplorerGesture(true, true) { Clicked = ids[0] }.Apply(selection, []);
    Check(selection.SelectedIds.SequenceEqual(ids) && selection.SelectionAnchor == ids[1], "Ctrl+Shift は範囲を追加");
    new ExplorerGesture(true, false) { Changed = ids[2] }.Apply(selection, [ids[0], ids[1]]);
    new ExplorerGesture(false, true) { Changed = ids[0] }.Apply(selection, ids);
    Check(selection.SelectedIds.SequenceEqual(ids) && selection.SelectionAnchor == ids[2], "選択通知のみでも解除と範囲の起点を保持");
}
w.Genre = "衣装";
Check(w.Visible.Select(a => a.Id).SequenceEqual(["b","a"]), "商品名の数値順");
Check(w.NextPreviewId(null, true) == "b" && w.NextPreviewId("消えた商品", false) == "a", "未選択時は先頭・末尾から移動");
Check(w.NextPreviewId("b", true) == "a" && w.NextPreviewId("a", false) == "b", "リストとグリッドは同じ表示順で矢印移動");
Check(w.NextPreviewId("a", true) == "a" && w.NextPreviewId("b", false) == "b", "矢印で端を超えても反対側へ移らない");
w.Select("b");
w.Select("a", toggle: true);
Check(w.SelectedIds.SequenceEqual(["b","a"]) && w.SelectionAnchor == "a", "Ctrl+Enter で追加して範囲の起点を移す");
w.Select("a", toggle: true);
Check(w.SelectedIds.SequenceEqual(["b"]) && w.SelectionAnchor == "a", "Ctrl+Enter でその行だけを外す");
w.Select("b", toggle: true, range: true);
Check(w.SelectedIds.SequenceEqual(["b","a"]) && w.SelectionAnchor == "a", "Ctrl+Shift+Enter で起点からの範囲を加える");
w.Select("a");
Check(w.SelectedIds.SequenceEqual(["a"]), "Enter は単独選択に戻す");
w.Select("b", range: true);
Check(w.SelectedIds.SequenceEqual(["b","a"]), "上方向に範囲選択");
{
    var input = new FilterInput(w.Query);
    int edits = 0;
    input.Changed += value => { edits++; w.Query = value; };
    input.Begin();
    input.Edit("いし");
    input.Edit("異称");
    Check(input.Composing && edits == 0 && input.Text == "" && w.Query == "" &&
        w.SelectedIds.SequenceEqual(["b","a"]) && w.SelectionAnchor == "a",
        "変換中の候補で選択と範囲の起点を失わない");
    input.End("");
    Check(!input.Composing && edits == 0, "変換取消では描画をやり直さない");
    input.Begin();
    input.Edit("いしょう");
    input.End("衣装");
    input.Edit("衣装");
    Check(edits == 1 && w.Query == "衣装" && w.SelectedIds.SequenceEqual(["b","a"]) &&
        w.SelectionAnchor == "a", "確定語で一度だけ絞り込み、選択を維持");
    input.Begin();
    input.Edit("かみ");
    input.Restore("衣装");
    input.End("髪");
    Check(edits == 1 && w.Query == "衣装", "画面移動後の古い変換終了を無視");
    input.Edit("衣装2");
    Check(edits == 2 && w.SelectedIds.SequenceEqual(["b"]) && w.SelectionAnchor == null,
        "確定した絞り込みだけが非表示の選択と起点を外す");
    input.Edit("");
    w.Select("a");
    w.Select("b", range: true);
}
w.Sort = AssetSort.Shop;
Check(w.SelectedIds.SequenceEqual(["a","b"]), "並べ替えで選択を維持");
var savedRange = (w.SelectedIds, w.SelectionAnchor);
w.ClearSelection();
w.RestoreSelection(savedRange.SelectedIds, savedRange.SelectionAnchor);
w.Select("b", range: true);
Check(w.SelectedIds.SequenceEqual(["a","b"]) && w.SelectionAnchor == "a", "履歴の順序に引きずられず Shift の起点に復帰");
w.RestoreSelection(["a","b"], null);
w.Select("b", range: true);
Check(w.SelectedIds.SequenceEqual(["b"]), "全選択の復帰時は範囲の起点を作らない");
w.RestoreSelection(["b","c"], "c");
Check(w.SelectionAnchor == null && w.SelectedIds.SequenceEqual(["b"]), "非表示になった商品を範囲の起点にしない");
w.RestoreSelection(["b"], "a");
w.Select("b", range: true);
Check(w.SelectedIds.SequenceEqual(["a","b"]), "Ctrl で外した行も起点にできる");
w.OpenSet("1");
Check(w.Visible.Single().Id == "c" && w.Selected.Length == 0, "セットの表示範囲");
w.SelectAll();
w.Back();
Check(w.Genre == "衣装" && w.SelectedIds.SequenceEqual(["a","b"]), "一覧へ復帰");
w.Select("a", toggle: true);
Check(w.SelectedIds.Single() == "b", "Ctrl で解除");
w.Query = "らいむ　Ｂ";
Check(w.Visible.Single().Id == "a" && w.Selected.Length == 0, "検索語と非表示行の除外");
w.ResetFilters();
w.Saved = true;
w.SelectAll();
Check(w.SelectedIds.Single() == "b", "保存済みのみを全選択");
w.ResetFilters();
Check(data.Sample && data.Avatars.Single().Owned && data.Avatars[0].Body == "素体", "見本とアバターの取り込み");
Check(data.Projects.Single().Manual && data.Projects[0].AvatarIds.SequenceEqual(data.Sets[1].AvatarIds),
    "プロジェクトとセットの対象アバター");
w.Avatar = data.Avatars.Single().Name;
Check(w.Visible.Single().Id == "a" && w.Source.Length == 3 && w.Selected.Length == 0, "対応アバターだけに絞り込み");
w.Select("a");
w.Visit("a");
w.OpenWorlds();
Check(w.IsWorld && w.Source.Length == 2 && w.Visible.Length == 2 && !w.Selected.Any(), "ワールドを独立表示");
var garden = w.Source.Single(item => item.Id == "w");
Check(garden.DescriptionSnippet == "広い庭" && garden.Variations is [{ Owned: true, Name: "通常版" }, { Owned: false, Name: "軽量版" }]
    && garden.FileDetails is [{ Variation: "通常版", IsNew: true, Superseded: false }, { Variation: "", Superseded: true }],
    "ワールドの説明・購入版と配布ファイルごとの新旧を読み分ける");
Check(w.Source.Single(item => item.Id == "f") is { DescriptionSnippet: "", Variations.Length: 0, FileDetails.Length: 0 },
    "表示項目のない旧ワールドを空のまま読み込む");
w.Visit("f");
w.Visit("w");
w.Visit("f");
w.RecentOnly = true;
Check(w.RecentIds.SequenceEqual(["f", "w"]) && w.Visible.Select(a => a.Id).SequenceEqual(w.RecentIds),
    "最近見たワールドを新しい順で重複なく表示");
w.Query = "広";
w.SelectAll();
w.OpenSet("2");
Check(!w.IsWorld && w.Source.Select(a => a.Id).SequenceEqual(["a", "w"]) && w.Visible.Length == 2,
    "セットは両方の一覧から商品を表示");
w.Back();
Check(w.IsWorld && w.RecentOnly && w.Query == "広" && w.SelectedIds.Single() == "w", "ワールドの検索・選択を復元");
w.OpenLibrary();
Check(!w.IsWorld && w.Avatar == "ライム" && w.SelectedIds.Single() == "a" && !w.RecentOnly,
    "アセットの対応アバターと選択を復元");
w.RecentOnly = true;
w.ResetFilters();
Check(w.Visible.Length == 3 && w.Avatar == "" && !w.RecentOnly, "新しい条件もクリア");
w.RestoreSelection(["w", "unknown", "c", "a", "a"]);
Check(w.SelectedIds.SequenceEqual(["c", "a"]), "復元時は表示中の商品だけを選択");
w.Select("b", range: true);
Check(w.SelectedIds.SequenceEqual(["a", "b"]), "復元後は最後の選択から範囲指定");
w.OpenWorlds();
w.OpenSet("1");
w.Update(new LibraryState());
Check(w.IsWorld && w.CurrentSet == null && w.Selected.Length == 0 && !w.RecentIds.Any(),
    "削除済みのセットを閉じて選択と履歴から削除済みの商品を除外");
var candidates = new AssetSet[]
{
    new() { Id = "locked", ReadOnly = true, Pinned = true },
    new() { Id = "generic", Created = 12 },
    new() { Id = "matching", AvatarIds = ["a"] },
    new() { Id = "pinned", Pinned = true, AvatarIds = ["b"] },
    new() { Id = "editing", AvatarIds = ["b"] }
};
Check(Workspace.DropTargets(candidates, "editing", null, ["a"], 440).Select(s => s.Id)
    .SequenceEqual(["editing","pinned"]), "狭幅では編集中と固定中を優先し閲覧専用を除く");
Check(Workspace.DropTargets(candidates, null, "a", [], 650).Select(s => s.Id)
    .SequenceEqual(["matching","pinned","generic"]), "アバター詳細は対象を優先");
Check(Workspace.DropTargets(candidates, null, null, ["a"], 730).Select(s => s.Id)
    .SequenceEqual(["pinned","matching","generic","editing"]), "アセット一覧は固定・対応・作成順");
AssetSet[] menuSets =
[
    new() { Id = "late-edit", Name = "最新更新", Created = 11 },
    new() { Id = "z", Name = "あ", Created = 13 },
    new() { Id = "i", Name = "い", Created = 13 },
    new() { Id = "a", Name = "あ", Created = 13 },
    .. candidates
];
Check(Workspace.DropTargets(menuSets, "editing", null, ["a"], limit: 6).Select(s => s.Id)
    .SequenceEqual(["editing","pinned","matching","a","z","i"]), "商品メニューは編集中・固定・対応・作成順・名前・IDで6件");
Check(Workspace.DropTargets(menuSets.Reverse(), null, null, ["a"], limit: 6).Select(s => s.Id)
    .SequenceEqual(["pinned","matching","a","z","i","generic"]), "追加・解除で元の更新順が変わっても候補は動かない");
Console.WriteLine("Workspace OK");

var ordered = new Workspace();
ordered.Update(data);
ordered.RestoreVisits(["a","a","missing","c"]);
ordered.Sort = AssetSort.Recent;
Check(ordered.Visible.Select(a => a.Id).SequenceEqual(["a","c","b"]), "最近見た順は未閲覧も残す");
Check(ordered.Visit("b") && !ordered.Visit("b"), "最近見た順の先頭を再度開いても並べ直さない");
Check(ordered.Visible[0].Id == "b" && ordered.History.Length == 3, "再閲覧で先頭へ");
data.Items[0].Manual = true;
data.Items[1].Updated = true;
data.Items[1].Missing = true;
ordered.Scope = AssetScope.Updated;
Check(ordered.Visible.Single().Id == "b", "更新あり");
ordered.Scope = AssetScope.Missing;
Check(ordered.Visible.Single().Saved, "一部保存した商品にも未取得を表示");
ordered.Scope = AssetScope.Manual;
Check(ordered.Visible.Single().Id == "a", "手動分類");
ordered.ResetFilters();
Check(ordered.Visible.Length == 3, "分類フィルターの解除");

ShellLayout Fit(int width, bool open = true, bool compact = false, bool maximize = false) =>
    ShellLayout.Fit(width, 212, 200, false, compact, true, open, 300, maximize);
Check(Fit(860).Left == 60 && Fit(861).Left != 60, "860px 以下で一時的にアイコン表示");
Check(Fit(999).Overlay && !Fit(1000).Overlay, "右パネルの重なり境界");
Check(Fit(1100).Chips && Fit(1100).CanCollapse && Fit(1100, compact:true).Genre == 52, "横ジャンルとアイコン表示");
Check(!Fit(1380).Chips && Fit(1380).List == 650, "右パネルと両サイドバーの間の幅");
Check(Fit(1380, maximize:true).Panel == Fit(1380, false).List, "最大化した右パネルは一覧のみを覆う");
var overlay = ShellLayout.Fit(1380, 212, 200, false, false, true, true, 300, false, true);
Check(overlay.Overlay && overlay.List == Fit(1380, false).List, "浮動中に列幅を消費しない");
var note = FloatRect.Place(null, 920, 640, true);
Check(note == new FloatRect(584, 16, 320, 136), "未選択時の浮動案内");
Check(note.Drag(FloatHandle.BottomRight, 50, 50, 920, 640, true) == note, "案内はサイズ固定");
// Same 700 × 820 drag as the React layout test. WinUI positions the panel
// relative to the content area below the 48px title bar.
var narrowPanel = FloatRect.Place(null, 700, 820 - 48, false);
Check(narrowPanel.Drag(FloatHandle.Move, -200, 60, 700, 820 - 48, false) == new FloatRect(64, 92 - 48, 420, 720),
    "狭幅の右パネルは 2.x と同じ下端 8px で止まり、幅と高さを保つ");
var large = FloatRect.Place(null, 1366, 825, false);
Check(large == new FloatRect(930, 16, 420, 720), "右上の初期位置");
var movedPanel = large.Drag(FloatHandle.Move, -800, 24, 1366, 825, false);
Check(movedPanel == new FloatRect(130, 40, 420, 720), "移動時にサイズが保たれる");
var leftmost = movedPanel.Drag(FloatHandle.BottomLeft, -400, 500, 1366, 825, false);
Check(leftmost == new FloatRect(8, 40, 542, 777), "左下から広げても右上が動かない");
Check(movedPanel.Drag(FloatHandle.BottomRight, -900, -900, 1366, 825, false) == new FloatRect(130, 40, 260, 220), "最小幅・高さ");
foreach (int size in new[] { 128, 320, 480, 875, 1023, 1792 })
foreach (var edge in Enum.GetValues<FloatHandle>())
foreach (int amount in new[] { -2000, -70, 0, 16, 2000 })
{
    var placed = FloatRect.Place(movedPanel, size, size, false);
    var drag = placed.Drag(edge, amount, amount, size, size, false);
    Check(drag.X >= 8 && drag.Y >= 8 && drag.X + drag.Width <= size - 8 &&
        drag.Y + drag.Height <= size - 8, "窓を縮小した場合も浮動パネルが窓の内側に収まる");
    if (edge is FloatHandle.Left or FloatHandle.BottomLeft)
        Check(drag.X + drag.Width == placed.X + placed.Width, "左辺の操作で右辺は動かない");
}
for (int width = 760; width <= 2400; width++)
{
    foreach (bool open in new[] { true, false })
    {
        var layout = Fit(width, open);
        var total = layout.Left + 6 + (layout.Chips ? 0 : layout.Genre + 6) + layout.List +
            (open && !layout.Overlay ? layout.Panel + 6 : 0);
        Check(Math.Abs(total - width) < .01, $"列幅の合計 {width}");
        Check(layout.Chips || layout.List >= 480, "ジャンルを表示する場合は一覧幅を維持");
    }
}
Check(PaneMotion.Close.Milliseconds < PaneMotion.Open.Milliseconds, "縮小は展開より短い");
foreach (var motion in new[] { PaneMotion.Open, PaneMotion.Close })
{
    Check(motion.Progress(0) == 0 && motion.Progress(1) == 1, "サイドバーの開始・終了");
    Check(motion.Progress(.1) is > .12 and < .30, "出始めに飛び出さない");
    Check(motion.Progress(.5) is > .70 and < .93, "後半に減速の余地を残す");
    Check(motion.Progress(.9) > .98, "終端で静かに止まる");
    for (int i = 1; i <= 100; ++i)
        Check(motion.Progress(i / 100d) >= motion.Progress((i - 1) / 100d), "アニメーションは逆行しない");
}
var wideTable = ExplorerMeasure.Fit(906);
Check(wideTable is { Shop: 149, Target: 140, Status: 90, Actions: 110, Columns: 4, CardWidth: 213 },
    "React wide table proportions and grid tracks");
Check(ExplorerMeasure.Fit(731).Shop > 0 && ExplorerMeasure.Fit(730) is { Shop: 0, Target: 100 } &&
    ExplorerMeasure.Fit(541).Target > 0 && ExplorerMeasure.Fit(540) is { Target: 0, Actions: 56 },
    "shop and target collapse on explorer width");
for (int width = 220; width <= 2400; width++)
{
    var m = ExplorerMeasure.Fit(width);
    Check(m.Status >= 90 && (width <= 730 || m.Status + m.Actions == 200),
        "the complete Unity command fits without moving the wide status column");
    foreach (bool editing in new[] { false, true })
    {
        int icons = editing ? 3 : 2;
        int links = m.Target > 0 ? 1 : 0;
        Check(m.ActionWidth(editing) >= icons * 25 + links * 54 + icons + links - 1,
            "row actions fit alongside the inline Unity command");
        Check(m.ActionWidth(editing) == (!editing ? m.Actions : width <= 540 ? 80 : 136),
            "compact editing keeps the preview beside the set toggle and menu");
    }
    double used = (m.CardWidth + 12) * m.Columns - 12;
    Check(m.CardWidth >= 178 && used <= width - 16 && width - 16 - used < m.Columns,
        "card gap, stable scroll lane and rounding");
    Check(Math.Abs(m.ArtHeight * 1.2 - (m.CardWidth - 20)) <= .61, "card artwork aspect ratio");
}
for (int height = 180; height <= 1000; height++)
{
    double header = ExplorerMeasure.HeaderLimit(height);
    Check(header >= 54 && header + 38 + 62 <= height, "short explorer keeps toolbar, footer and a result visible");
}
Console.WriteLine("Layout and motion OK");

if (args.Contains("--interop"))
{
    var dir = Directory.CreateTempSubdirectory("LibManor-Uno-");
    Environment.SetEnvironmentVariable("LIBMANOR_UNO_DATA_DIR", dir.FullName);
    try
    {
        var client = new LibraryClient();
        var sample = await client.LoadAsync();
        Check(sample.Sample && sample.Avatars.Any(a => a.Owned) && sample.Worlds.Length > 0,
            "Rust から見本のアバターとワールドを取得");
        var ids = sample.Items.Where(a => a.Genre == "衣装").Take(2).Select(a => a.Id).ToArray();
        Check(ids.Length == 2, "初回の衣装一覧");
        Check(sample.Items.Any(a => a.Manual) && sample.Items.Any(a => a.Updated && a.Status == "更新あり")
            && sample.Items.Any(a => a.Saved && a.Missing && a.Status == "一部あり"),
            "保存状態・更新・手動分類");
        Check(sample.Purchases.Length > 0 && sample.Logs.Length > 0, "見本の購入履歴とログ");
        await client.ClassifyAsync(ids, "髪型");
        var moved = (await new LibraryClient().LoadAsync()).Items.Where(a => ids.Contains(a.Id)).ToArray();
        Check(moved.Length == 2 && moved.All(a => a.Manual && a.Genre == "髪型"), "分類を一括変更して再読込");
        var restored = await client.ClassifyAsync(ids, null);
        Check(restored.Items.Where(a => ids.Contains(a.Id)).All(a => !a.Manual && a.Genre == "衣装"),
            "確認用の変更だけを元に戻す");
        var created = await client.CreateAsync("衣装の候補", ids, "salt");
        var id = created.ChangedId ?? throw new InvalidOperationException("セット ID");
        Check(created.Sets.Single(s => s.Id == id).Name == "衣装の候補", "作成したセット名");
        Check(created.Sets.Single(s => s.Id == id).AvatarIds.SequenceEqual(["salt"]), "対象アバター");
        var picked = sample.Items.First(a => a.Id == ids[0]).Files;
        await client.SetProductFilesAsync(created.Sets.Single(s => s.Id == id), null, ids[0], [picked[0]]);
        var folderSet = (await client.SetFolderAsync(id, null, "春")).Sets.Single(s => s.Id == id);
        var folderId = folderSet.Folders.Single().Id;
        var both = (await client.AddAsync(id, [ids[0]], folderId)).Sets.Single(s => s.Id == id);
        Check(both.FilesFor(folderId, ids[0]).Length == 0, "直下の指定をフォルダに引き継がない");
        await client.SetProductFilesAsync(both, folderId, ids[0], [picked[1]]);
        var savedFiles = (await client.LoadAsync()).Sets.Single(s => s.Id == id);
        Check(savedFiles.FilesFor(null, ids[0]).SequenceEqual([picked[0]]) &&
            savedFiles.FilesFor(folderId, ids[0]).SequenceEqual([picked[1]]) &&
            savedFiles.RecordedNames().SequenceEqual(picked), "同じ商品のファイル指定を場所別に復元");
        await client.RemoveAsync(id, [ids[0]], folderId);
        await client.SetFolderAsync(id, folderId, "春", remove: true);
        var extra = sample.Items.First(a => !ids.Contains(a.Id)).Id;
        var added = await client.AddAsync(id, [ids[0], extra]);
        Check(added.Sets.Single(s => s.Id == id).Ids.SequenceEqual([.. ids, extra]), "追加済みの商品を維持");
        await client.PinAsync(id);
        await client.PinGenreAsync("衣装");
        Check((await new LibraryClient().LoadAsync()).PinnedGenres.Single() == "衣装", "ジャンルの固定");
        Check((await client.PinGenreAsync("衣装")).PinnedGenres.Length == 0, "ジャンルの固定解除");
        var set = (await new LibraryClient().LoadAsync()).Sets.Single(s => s.Id == id);
        Check(set.Pinned && set.Ids.SequenceEqual([.. ids, extra]), "固定状態と内容を再読込");
        var world = sample.Worlds[0];
        var workspace = new Workspace();
        workspace.Update(await client.AddAsync(id, [world.Id]));
        workspace.OpenWorlds();
        workspace.Select(world.Id);
        workspace.OpenSet(id);
        Check(workspace.Source.Any(a => a.Id == world.Id) && workspace.Source.Length == 4, "ワールドを既存のセットに追加");
        workspace.Back();
        Check(workspace.IsWorld && workspace.SelectedIds.Single() == world.Id, "ワールド一覧へ復帰");
        Check(sample.Projects.Any(p => p.Kind == "world" && p.Modified > 0), "ワールドの見本プロジェクト");
        var renamed = await client.RenameAsync(id, "ソルトの夏服");
        Check(renamed.Sets.Single().Name == "ソルトの夏服" && renamed.Sets.Single().AvatarIds.SequenceEqual(["salt"]),
            "名前変更後も対象アバターを保持");
        var duplicate = await client.DuplicateAsync(id);
        var copyId = duplicate.ChangedId ?? throw new InvalidOperationException("複製セット ID");
        Check(copyId != id && !duplicate.Sets.Single(s => s.Id == copyId).Pinned, "複製したセットは未固定");
        Check(duplicate.Sets.Single(s => s.Id == copyId).FilesFor(null, ids[0]).SequenceEqual([picked[0]]), "ファイル指定も複製");
        var removed = await client.RemoveAsync(copyId, ids);
        Check(removed.Sets.Single(s => s.Id == copyId).Ids.SequenceEqual([extra, world.Id]) &&
            removed.Sets.Single(s => s.Id == id).Ids.Length == 4, "複製だけから複数商品を外す");
        var deleted = await client.DeleteAsync(copyId);
        Check(deleted.Sets.Single().Id == id && deleted.Items.Length == sample.Items.Length, "元のセットと商品を残す");
        var imports = LibraryClient.Imports();
        const string json = """{"boothId":"90001","title":"テスト衣装","files":[{"filename":"Dress.zip","sizeBytes":3}]}""";
        var plan = (await imports.ImportAsync(json)).Report!;
        Check(plan.Added == 1 && !plan.Applied && (await imports.LoadAsync()).Items.Length == 0, "確認だけでは取り込まない");
        var imported = await imports.ImportAsync(json, plan.Revision);
        Check(imported.Report!.Applied && imported.Items.Single().Id == "90001" && !imported.Sample, "JSON を専用 DB に取り込み");
        Check(imported.AssetGenres.Contains("髪型") && !imported.WorldGenres.Contains("髪型"), "商品がない分類先も一覧で選択できる");
        var reclassified = await imports.ClassifyAsync(["90001"], "髪型");
        Check(reclassified.Items.Single().Genre == "髪型", "空のジャンルに移動");
        var same = await imports.ImportAsync(json);
        var reimported = await imports.ImportAsync(json, same.Report!.Revision);
        Check(reimported.Items.Single().Genre == "髪型" && reimported.Items.Single().Manual, "再取り込み後も手動分類を保つ");
        var storage = dir.CreateSubdirectory("storage");
        await File.WriteAllTextAsync(Path.Combine(storage.FullName, "Dress.zip"), "abc");
        var links = (await imports.MatchAsync(storage.FullName)).Report!;
        Check(links.Matches.Single().Bytes == 3, "ファイルの照合");
        await imports.MatchAsync(storage.FullName, links.Revision, links.Matches);
        Check((await imports.LoadAsync()).Items.Single().Saved && (await client.LoadAsync()).Sample, "保存状態を保持し、見本は維持");
        Console.WriteLine("Rust interop OK");
    }
    finally { dir.Delete(recursive: true); }
}
