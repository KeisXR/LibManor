using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private void ProjectSyncItem(MenuFlyout menu, UnityProject? selected = null)
    {
        ActionItem(menu, "プロジェクト同期", () =>
            LiveWork("同期の登録を確認", () => ShowProjectSync(selected), compact: true));
#if LIBMANOR_TRIAL_SMOKE
        if (selected == null)
        {
            SyncSamples(menu);
            ActionItem(menu, "ロックと起動待ちの見本", () => LiveWork("ロックの確認見本", ShowSyncLockSample, compact: true));
            HoverSamples(menu);
            ProjectCardSamples(menu);
            TransferSamples(menu);
        }
#endif
    }

    private Task<JsonElement> SyncWork(string action, UnityProject? selected, string? revision = null)
    {
        var request = new JsonObject
        {
            ["op"] = "syncWork", ["action"] = action, ["id"] = selected?.Id,
            ["confirmed"] = revision != null, ["revision"] = revision
        };
        return action switch
        {
            "launch" => SendSyncCommand(request, "同期してから Unity を開いています…"),
            "start" => SendSyncCommand(request, "自動同期を開始しています…"),
            "stop" => SendSyncCommand(request, "自動同期を停止しています…"),
            _ => Host.Send(request)
        };
    }

    private async Task<bool> ConfirmProjectSync(string action, UnityProject? selected, JsonElement session)
    {
        if (action == "stop")
            return await ConfirmLive("自動同期を停止しますか？",
                "すべてのプロジェクトの自動送受信を止めます。登録は残ります。Unity を閉じて送信が完了してから停止してください。",
                "同期を停止");
        if (action == "launch" && selected != null)
            return await ConfirmLive("同期してから Unity を開きますか？",
                $"{selected.Name} を同期し、Unity {session.Text("version")} で開きます。実際のプロジェクトに変更が反映されます。作業中は試用版を終了しないでください。", "同期して開く");
        if (action != "start") return false;
        var targets = session.Rows("targets");
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph($"同期を有効にした全 {targets.Length} 件が対象です。登録先のサーバーと変更を自動で送受信し、各プロジェクトのファイルを更新します。"));
        foreach (var target in targets) panel.Children.Add(Paragraph("・" + target.GetString()));
        panel.Children.Add(InspectorNote("通常版をトレイからも終了してください。試用版で停止するか試用版を終了するまで自動同期が続き、その間は通常版を開けません。次回はオフで始まります。"));
        return await ConfirmLive("すべての対象で同期を開始しますか？",
            new ScrollViewer { Content = panel, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 430) },
            "同期を開始");
    }

    private Task ShowProjectSyncNotice(string? session, long? targetIndex, bool conflict) =>
        ShowProjectSync(null, focus: targetIndex is long index ? new SyncNoticeFocus(session, index, conflict) : null);

#if WINDOWS
    private FrameworkElement SyncCloseNote(Action openSettings)
    {
        var note = new StackPanel { Spacing = 5 };
        AutomationProperties.SetAutomationId(note, "project-sync-close-note");
        note.Children.Add(Paragraph("「バックグラウンドで動作」がオフのため、LibManor のウィンドウを閉じると同期も止まります。"));
        note.Children.Add(LiveButton("起動と常駐の設定を開く", openSettings));
        return note;
    }

    private void OpenSyncStartupSettings()
    {
        if (route == new Route(Screen.Settings, "startup")) Refresh();
        else Navigate(new(Screen.Settings, "startup"));
    }
#endif

    // The local registration and the running engine are separate. Only the
    // latter can tell us about conflicts, locks and a safe launch opportunity.
    private async Task<bool> ShowProjectSync(UnityProject? selected, bool onlyBlocked = false,
        SyncNoticeFocus? focus = null)
    {
        var owner = Host;
        var source = route;
        bool Current() => IsLoaded && client.Host == owner && route == source;
        string error = "";
        string notice = "";
        string filter = "";
        JsonElement environment = default;
        while (true)
        {
            JsonElement snapshot;
            try { snapshot = await Request("projectSyncStatus", selected?.Id); }
            catch (InvalidOperationException) when (onlyBlocked) { return false; }
            if (onlyBlocked && !snapshot.Flag("blocked")) return false;
            onlyBlocked = false;
            var session = await SyncWork("status", selected);
            if (!Current()) return true;
            bool active = session.Flag("active");
            var statuses = session.Rows("statuses").Where(s => selected == null || s.Flag("selected")).ToArray();
            bool stale = false;
            if (focus != null)
            {
                if (!focus.TryFocus(session, statuses, out bool review))
                {
                    focus = null;
                    stale = true;
                }
                else if (review)
                {
                    try { await ShowSyncConflict(ReviewTarget(null, session, statuses[0]), fromNotice: true); }
                    catch (InvalidOperationException ex) { error = ex.Message; }
                    if (!Current()) return true;
                    continue;
                }
            }
            var rows = snapshot.Rows("projects");
            var panel = new StackPanel { Spacing = 10 };
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = "プロジェクト同期", CloseButtonText = "閉じる",
                PrimaryButtonText = active ? "同期を停止…" : session.Flag("canStart") ? "同期を開始…" : "",
                SecondaryButtonText = "読み直す",
                Content = new ScrollViewer { Content = panel, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 430) }
            };
            string choice = "";
            Func<Task>? inspect = null;
            var observers = new Dictionary<long, Action<JsonElement>>();
            if (selected != null) panel.Children.Add(Paragraph(selected.Name, 17));
            if (stale) panel.Children.Add(InspectorNote("通知の対象を確認できないため、現在の同期状況を表示しています。"));
            if (error.Length > 0)
                panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Warning, Message = error });
            if (notice.Length > 0)
                panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Severity = InfoBarSeverity.Success, Message = notice });
            error = "";
            notice = "";
            void Run(Func<Task> work)
            {
                if (inspect != null || !Current()) return;
                inspect = work;
                dialog.Hide();
            }
            if (!active)
            {
                var check = LiveButton(environment.ValueKind == JsonValueKind.Object ? "もう一度確認" : "環境の確認",
                    () => Run(async () =>
                    {
                        environment = default;
                        environment = await SendSyncCommand(new JsonObject { ["op"] = "syncWork", ["action"] = "environment" },
                            "Git と Git LFS を確認しています…");
                    }));
                panel.Children.Add(LibraryPages.Band(InspectorHeading("同期の準備"), check, 288));
                if (environment.ValueKind == JsonValueKind.Object)
                {
                    foreach (var (name, key) in new[] { ("Git", "git"), ("Git LFS", "gitLfs") })
                        panel.Children.Add(Paragraph(environment.Text(key) is { Length: > 0 } version
                            ? $"{name}　{version}" : $"{name} が見つかりません。インストールを確認してください。"));
                }
                else panel.Children.Add(InspectorNote("同期には Git と Git LFS が要ります。環境の確認ではサーバーに接続しません。"));
                panel.Children.Add(LiveButton("サーバーの登録・確認…", () =>
                    Run(() => ShowSyncServer(session.Flag("isolated")))));
                if (selected == null)
                    panel.Children.Add(LiveButton("サーバーにあるプロジェクト…", () =>
                        Run(() => ShowSyncReceive(session.Flag("isolated")))));
            }
            if (active)
            {
                panel.Children.Add(Paragraph("自動同期中　この起動中のみ", 16));
#if WINDOWS
                if (Presence is { Background: false })
                    panel.Children.Add(SyncCloseNote(() => { choice = "startup"; dialog.Hide(); }));
#endif
                for (int i = 0; i < statuses.Length; i++)
                {
                    var status = statuses[i];
                    var target = ReviewTarget(selected, session, status);
                    panel.Children.Add(SyncStatusRow(status, target, selected == null,
                        session.Flag("readable") && !session.Flag("changed"),
                        Run, observers, message => notice = message, highlighted: focus != null && i == 0));
                }
                if (session.Flag("changed") || !session.Flag("readable"))
                    panel.Children.Add(InspectorNote("開始したときの登録を確認できません。同期を停止して登録を確認し、もう一度開始してください。"));
                else if (selected != null && session.Flag("included"))
                {
                    var open = LiveButton("同期してから Unity を開く", () => { choice = "launch"; dialog.Hide(); });
                    open.IsEnabled = session.Flag("canLaunch");
                    panel.Children.Add(open);
                    var reason = InspectorNote(session.Text("launchReason") is { Length: > 0 } why
                        ? why : "同期が終わり、Unity が閉じていることを確認して「読み直す」を押してください。");
                    panel.Children.Add(reason);
                    void RefreshLaunch(JsonElement row)
                    {
                        bool blocked = row.Flag("waitingLaunch") || row.Flag("lockLost") || row.Flag("running") ||
                            row.Flag("conflict") || row.Flag("recover") || row.Flag("repairNames") ||
                            (row.Flag("locked") && !row.Flag("lockSeen"));
                        open.Visibility = If(!blocked);
                        open.IsEnabled = !blocked && row.ValueKind == JsonValueKind.Object &&
                            session.Flag("canLaunch") && !row.Flag("syncing") && !row.Flag("dirty");
                        reason.Visibility = If(!blocked && !open.IsEnabled);
                    }
                    RefreshLaunch(statuses.FirstOrDefault());
                    if (statuses.Length == 1 && observers.TryGetValue(statuses[0].Number("targetIndex"), out var paint))
                        observers[statuses[0].Number("targetIndex")] = current => { paint(current); RefreshLaunch(current); };
                }
                if (statuses.Length == 0 && (selected == null || session.Flag("included")))
                    panel.Children.Add(InspectorNote("まだ同期状況を取得できません。少し待って読み直してください。"));
                panel.Children.Add(InspectorNote("このダイアログを閉じても同期と起動待ちは続きます。自動起動を取り消すには「起動待ちをやめる」を押してください。"));
            }
            else if (session.Flag("canStart"))
                panel.Children.Add(Paragraph($"自動同期はオフです。開始すると登録済みの全対象 {session.Rows("targets").Length} 件を自動で送受信します。"));
            if (!snapshot.Flag("readable"))
            {
                panel.Children.Add(Paragraph("同期設定を読み取れないため、試用版からは Unity を起動できません。"));
                panel.Children.Add(InspectorNote("保存先の接続とアクセス権を確認してください。通常版で設定を確認した後、もう一度読み直してください。"));
            }
            else if (rows.Length == 0)
            {
                if (!active && selected != null && session.TryGetProperty("registration", out var info) && info.Flag("catalog"))
                {
                    panel.Children.Add(Paragraph("ALCOM / VCC の一覧　未同期"));
                    if (info.Flag("canInspectIntake"))
                        panel.Children.Add(LiveButton("初回送信の内容を確認…", () => Run(() => InspectSyncIntake(selected))));
                }
                else panel.Children.Add(Paragraph(selected == null
                    ? "この PC に同期の登録はありません。"
                    : "このプロジェクトは同期に登録されていません。"));
            }
            else
            {
                if (selected == null)
                    panel.Children.Add(Paragraph($"登録済み・取り込み中 {rows.Length} 件", 15));
                else if (snapshot.Flag("blocked") && !active && session.Flag("canStart"))
                    panel.Children.Add(InspectorNote("変更の衝突を防ぐため、先に同期を開始してから Unity を開きます。"));
                foreach (var row in rows.OrderByDescending(p => p.Flag("blocked")))
                {
                    var section = new StackPanel { Spacing = 4 };
                    if (selected == null || rows.Length > 1) section.Children.Add(Paragraph(row.Text("name"), 16));
                    var states = new List<string> { row.Flag("enabled") ? "同期設定はオン" : "同期設定はオフ" };
                    if (!row.Flag("available")) states.Add("フォルダーを確認できません");
                    if (row.Flag("interrupted")) states.Add("取り込み保留");
                    if (row.Number("unpushed") > 0) states.Add($"未送信 {row.Number("unpushed")} 件");
                    if (row.Flag("releasePending")) states.Add("ロック解放待ち");
                    section.Children.Add(Paragraph(string.Join(" ・ ", states)));
                    if (!row.Flag("available"))
                    {
                        if (!active && row.Flag("canRelocate") && row.Text("relocateKey") != "" && !session.Flag("isolated"))
                        {
                            section.Children.Add(InspectorNote("ドライブを接続して読み直すか、移動済みのプロジェクトの場所を指定してください。"));
                            section.Children.Add(LiveButton("新しい場所を指定…", () => Run(async () =>
                            {
                                notice = await ShowSyncRelocate(row);
                            })));
                        }
                        else section.Children.Add(InspectorNote(active && row.Flag("canRelocate")
                            ? "移動先を指定するには自動同期を停止してください。"
                            : "ドライブの接続と登録したフォルダーを確認し、読み直してください。"));
#if LIBMANOR_TRIAL_SMOKE
                        if (!active && row.Flag("canRelocate") && session.Flag("isolated"))
                            section.Children.Add(LiveButton("新しい場所の確認見本…", () => Run(() =>
                                ConfirmSyncRelocate("SyncSample", @"D:\Projects\SyncSample", @"E:\Unity\SyncSample", row.Flag("enabled"), true))));
#endif
                    }
                    else if (row.Flag("interrupted"))
                        section.Children.Add(InspectorNote(active ? "自動同期を停止してから取り込みを再開してください。" :
                            selected == null ? "対象のプロジェクトを選ぶと取り込みを確認できます。" :
                            row.Flag("canInspectIntake") ? "前回の作業内容を確認して、再開または取りやめを選べます。" :
                            "対象フォルダーと Unity の起動状態を確認してください。"));
                    if (row.Number("unpushed") > 0)
                        section.Children.Add(InspectorNote("同期をオフにしたときに未送信の変更がありました。通常版で送信状況を確認してください。"));
                    if (row.Flag("releasePending"))
                        section.Children.Add(InspectorNote("通常版でサーバーに接続し、ロックの解放を待ってください。"));
                    if (!active && !session.Flag("canStart") && row.Flag("enabled") && row.Flag("available"))
                        section.Children.Add(InspectorNote("試用版で同期を開始できません。通常版で登録と同期先を確認してください。"));
                    if (!active && selected != null && rows.Length == 1 && row.Flag("canInspectIntake"))
                        section.Children.Add(LiveButton(row.Flag("interrupted") ? "続きから取り込む…" : "初回送信の内容を確認…", () =>
                        {
                            inspect = () => InspectSyncIntake(selected);
                            dialog.Hide();
                        }));
                    panel.Children.Add(new Border { BorderThickness = new Thickness(0, 1, 0, 0),
                        BorderBrush = SettingsBrush("RuleBrush"), Padding = new Thickness(0, 10, 0, 0), Child = section });
                }
            }
            if (!active)
            {
#if LIBMANOR_TRIAL_SMOKE
                if (selected != null && session.Flag("isolated"))
                {
                    panel.Children.Add(LiveButton("初回送信の確認見本…", () =>
                        Run(() => ShowSyncIntake(selected, SampleIntake(selected), true))));
                    panel.Children.Add(LiveButton("再開の確認見本…", () =>
                        Run(() => ShowSyncIntake(selected, SampleIntake(selected, true), true))));
                    panel.Children.Add(LiveButton("同期オフの確認見本…", () =>
                        Run(() => ShowProjectSwitch(selected, "off", true))));
                }
#endif
                if (selected != null && session.TryGetProperty("registration", out var registration)
                    && registration.Text("switch") is "on" or "off")
                {
                    string operation = registration.Text("switch");
                    panel.Children.Add(LiveButton(operation == "on" ? "このプロジェクトの同期をオンにする…" : "このプロジェクトの同期をオフにする…",
                        () => Run(() => ShowProjectSwitch(selected, operation))));
                }
                if (selected != null && SyncRegistration.Read(selected.Id, selected.ProjectFolder, session, snapshot) is { } edit)
                    panel.Children.Add(LiveButton(edit.Action + "…", () => Run(async () =>
                    {
                        var plan = await owner.Send(edit.Request());
                        if (!Current()) return;
                        var revision = edit.Verify(plan);
                        var body = new StackPanel { Spacing = 8 };
                        body.Children.Add(Paragraph(selected.Name, 16));
                        body.Children.Add(Paragraph(edit.Folder, 13));
                        body.Children.Add(Paragraph(edit.Adding
                            ? "この PC の同期設定に追加します。同期はオフのままで、ファイルは送信しません。"
                            : "この PC の同期設定から外します。フォルダ、.git、サーバーのデータは残ります。"));
                        body.Children.Add(InspectorNote("通常版と共有する設定です。通常版はトレイからも終了してください。"));
                        if (!await ConfirmLive(edit.Adding ? "同期の設定に追加しますか？" : "同期の設定から外しますか？",
                            new ScrollViewer { Content = body, MaxHeight = 340 }, edit.Action) || !Current()) return;
                        var result = await owner.Send(edit.Request(revision));
                        if (!result.Flag("success")) throw new InvalidOperationException("登録結果を確認できません。読み直してください。");
                        notice = edit.Adding ? "同期の設定に追加しました。同期はオフです。" : "同期の設定から外しました。";
                    })));
                panel.Children.Add(InspectorNote(session.Flag("isolated")
                    ? "動作確認用のため登録の変更、サーバーへの接続、同期の開始はできません。"
                    : "手動追加は同期エンジンが許可したフォルダだけが対象です。初回送信の確認では、許可したときだけサーバーに問い合わせます。"));
                if (selected == null && workspace.State.Projects.Length > 0)
                {
                    var projects = workspace.State.Projects.OrderByDescending(p => p.SyncBlocked).ThenBy(p => p.Name).ToArray();
                    panel.Children.Add(InspectorHeading("プロジェクトごとの登録を確認"));
                    var list = new StackPanel { Spacing = 4 };
                    void Filter(string text)
                    {
                        filter = text;
                        var search = new LibrarySearch(text);
                        var matches = projects.Where(p => search.Terms.Length == 0 ||
                            search.Matches($"{p.Name} {p.Version} {p.ProjectFolder}")).ToArray();
                        list.Children.Clear();
                        if (matches.Length == 0) list.Children.Add(InspectorNote("一致するプロジェクトがありません。"));
                        else AppendBatch(list, matches, project =>
                        {
                            var details = new StackPanel { Spacing = 2 };
                            details.Children.Add(Paragraph(project.Name + "　" + project.Version, 14));
                            var path = InspectorNote(project.ProjectFolder);
                            path.TextWrapping = TextWrapping.Wrap;
                            path.MaxLines = 0;
                            details.Children.Add(path);
                            var row = InspectorRow(details, project.Name + " の同期登録を確認");
                            ToolTipService.SetToolTip(row, project.ProjectFolder);
                            row.Click += (_, _) => Run(() => ShowProjectSync(project));
                            return row;
                        });
                    }
                    if (projects.Length > 4 || filter.Length > 0)
                    {
                        var query = new TextBox { PlaceholderText = "名前・パス・Unity の版で絞り込む", Text = filter };
                        AutomationProperties.SetName(query, query.PlaceholderText);
                        query.WatchFilter(Filter);
                        panel.Children.Add(query);
                    }
                    panel.Children.Add(list);
                    Filter(filter);
                }
            }
            var result = await ShowSyncMonitor(dialog, panel, selected, session, observers);
            if (!Current()) return true;
#if WINDOWS
            if (choice == "startup")
            {
                OpenSyncStartupSettings();
                return true;
            }
#endif
            if (inspect != null)
            {
                try { await inspect(); }
                catch (InvalidOperationException ex) { error = ex.Message; }
                if (!Current()) return true;
                continue;
            }
            if (result == ContentDialogResult.Secondary) continue;
            if (result == ContentDialogResult.Primary) choice = active ? "stop" : "start";
            if (choice != "")
            {
                if (!await ConfirmProjectSync(choice, selected, session)) continue;
                try
                {
                    var response = await SyncWork(choice, selected, session.Text("revision"));
                    if (!response.Flag("launched")) continue;
                    LiveMessage("同期して Unity を起動しました。Unity を閉じて変更を送信するまで試用版を終了しないでください。");
                }
                catch (InvalidOperationException ex) { error = ex.Message; continue; }
            }
            if (selected != null && selected.SyncBlocked != snapshot.Flag("blocked"))
                await UpdateProjects(await Request("projects"));
            return true;
        }
    }
}
