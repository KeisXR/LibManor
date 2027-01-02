using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private bool createdEmptyForSetup;

    private bool ResumeSetup()
    {
        var flow = SetupFlow.OnLoad(createdEmptyForSetup, prefs.PendingSetup);
        if (flow == null) return false;
        createdEmptyForSetup = false;
        // LoadLibrary owns the foreground job until this dispatcher turn ends.
        var owner = Host;
        return DispatcherQueue.TryEnqueue(() =>
        {
            if (client.Host == owner && ready)
                LiveWork("初回セットアップ", () => RunSetup(flow));
        });
    }

    private static async Task SetupHelp()
    {
        const string guide = "https://github.com/KeisXR/LibManor/blob/main/how-to-use.md";
        if (!await Windows.System.Launcher.LaunchUriAsync(new Uri(guide)))
            throw new InvalidOperationException("使い方ガイドを開けませんでした。既定のブラウザを確認してください。");
    }

    private void RememberSetup(SetupFlow? flow)
    {
        var previous = prefs.PendingSetup;
        if (previous == flow) return;
        prefs.PendingSetup = flow;
        if (TrySavePreferences()) return;
        prefs.PendingSetup = previous;
        throw new InvalidOperationException("セットアップの進み具合を保存できませんでした。試用版の保存先を確認してください。");
    }

    private async Task RunSetup(SetupFlow flow)
    {
        if (!IsTrial || !ready || client.Host == null) return;
        var owner = Host;
        string problem = "";
        var dialog = new ContentDialog { XamlRoot = XamlRoot };
        var frame = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
        dialog.Content = frame;
        bool changing = false, finished = false;
        bool resumeManual = false;
        Func<Task>? separate = null;
        dialog.Closing += (_, e) => e.Cancel = changing;
        RememberSetup(flow);
        while (owner == client.Host)
        {
            await Render(flow);
            if (client.Host != owner) return;
            await dialog.ShowAsync();
            if (client.Host != owner) return;
            if (separate == null)
            {
                RememberSetup(null);
                if (finished) await FinishSetup(flow);
                else if (route.Kind == Screen.Settings) Refresh();
                return;
            }
            RememberSetup(flow);
            try { await separate(); }
            catch (Exception error) { problem = SetupError(error); }
            separate = null;
        }

        // Prepare each page before replacing the visible one. The modal stays
        // in place for Back and Next, even when a host read takes time.
        async Task Render(SetupFlow page)
        {
            var step = page.Step;
            var title = step switch
            {
                SetupStep.Intro => "LibManor へようこそ",
                SetupStep.Purchase => "BOOTH の購入リストをどう取り込みますか？",
                SetupStep.Storage => "ダウンロードしたファイルの置き場所",
                SetupStep.Security => "Unity に渡す前のセキュリティ",
                _ => "終了と起動の設定"
            };
            var panel = new Grid { RowSpacing = 12 };
            panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            panel.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star), MinHeight = 80 });
            panel.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
            FitUnityPicker(panel, 530);
            var heading = new StackPanel { Spacing = 6 };
            var caption = step == SetupStep.Intro ? "初回セットアップ" : $"初回セットアップ · {(int)step} / 4";
            var close = FileLink("セットアップを閉じる", () => dialog.Hide());
            heading.Children.Add(ImportRow(InspectorNote(caption), close, 300));
            heading.Children.Add(InspectorHeading(title, 21));
            panel.Children.Add(heading);
            var body = new StackPanel { Spacing = 10 };
            var scroll = new ScrollViewer { Content = body, HorizontalScrollMode = ScrollMode.Disabled };
            RadioButton? selectedMethod = null;
            Grid.SetRow(scroll, 1);
            panel.Children.Add(scroll);
            var footer = new StackPanel { Spacing = 8 };
            Grid.SetRow(footer, 2);
            panel.Children.Add(footer);
            var warning = Paragraph(problem, 13);
            warning.Visibility = If(problem.Length > 0);
            AutomationProperties.SetLiveSetting(warning, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Assertive);
            problem = "";
            footer.Children.Add(warning);
            var actions = new CommandStrip { Spacing = 8, HorizontalAlignment = HorizontalAlignment.Right };
            footer.Children.Add(actions);
            Func<Task<bool>>? save = null;
            var forward = ImportPrimary(new Button { Content = step switch
            {
                SetupStep.Intro => "1 の準備へ進む",
                SetupStep.Background => workspace.State.Items.Length + workspace.State.Worlds.Length > 0 ? "完了" : "完了して取り込みへ",
                _ => "次へ"
            } });
            void Enable(bool enabled) => forward.IsEnabled = enabled;
            // Close this dialog before showing confirmation, pairing or store
            // instructions. All receiver actions keep their usual consent checks.
            Button Separate(string text, Func<Task> work) => LiveButton(text, () =>
            {
                if (changing || separate != null || !panel.IsLoaded || client.Host != owner) return;
                separate = work;
                dialog.Hide();
            });
            switch (step)
            {
                case SetupStep.Intro:
                    SetupIntro(body);
                    actions.Children.Add(Separate("使い方ガイドを開く", SetupHelp));
                    break;
                case SetupStep.Purchase:
                    Task<JsonElement> ConnectionStatus() =>
                        owner.Send(new JsonObject { ["op"] = "status", ["connectionOnly"] = true });
                    var status = await ConnectionStatus();
                    if (client.Host != owner) return;
                    var extension = new RadioButton { GroupName = "SetupMethod", Content = "Chrome / Edge の拡張機能（推奨）", IsChecked = !page.Json };
                    var json = new RadioButton { GroupName = "SetupMethod", Content = "JSON ファイルから読み込む", IsChecked = page.Json };
                    var methods = new CommandStrip { Spacing = 12 };
                    methods.Children.Add(extension);
                    methods.Children.Add(json);
                    heading.Children.Add(methods);
                    selectedMethod = page.Json ? json : extension;
                    var jsonHint = InspectorNote("エクスポート済みの購入データを使います。セットアップ中に商品は取り込まれません。");
                    jsonHint.Visibility = If(page.Json);
                    body.Children.Add(jsonHint);
                    var connect = new StackPanel { Spacing = 7, Visibility = If(!page.Json) };
                    body.Children.Add(connect);
                    bool listening = false, paired = false;
                    connect.Children.Add(InspectorNote("普段のブラウザから取り込みます。アプリには BOOTH のログイン状態を保存しません。"));
                    Button InstallAction(string text, Func<Task> work, bool manual) => Separate(text, async () =>
                    {
                        resumeManual = manual;
                        await work();
                    });
                    FrameworkElement? manualSection = null;
                    var instructions = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
                    var connection = InspectorHeading("");
                    AutomationProperties.SetLiveSetting(connection, Microsoft.UI.Xaml.Automation.Peers.AutomationLiveSetting.Polite);
                    var hint = InspectorNote("");
                    connect.Children.Add(connection);
                    connect.Children.Add(hint);
                    connect.Children.Add(instructions);
                    var tools = new CommandStrip { Spacing = 6 };
                    connect.Children.Add(tools);
                    var version = Paragraph("", 13);
                    var lastSeen = SavedDetails("最後に通信した拡張機能", version);
                    connect.Children.Add(lastSeen);
                    var recovery = new ContentControl { HorizontalContentAlignment = HorizontalAlignment.Stretch };
                    connect.Children.Add(recovery);
                    var queue = DispatcherQueue;
                    var timer = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
                    bool Current() => panel.IsLoaded && ReferenceEquals(frame.Content, panel) &&
                        client.Host == owner && separate == null && !flow.Json;
                    (bool Listening, bool Paired)? controls = null;
                    var checkNow = new Button { Content = "接続を確認" };
                    var watch = new SetupConnectionWatch(Current, ConnectionStatus, Display);
                    checkNow.Click += (_, _) => _ = watch.Refresh();
                    void Display(JsonElement? result)
                    {
                        JsonElement integration = default;
                        bool known = result is { ValueKind: JsonValueKind.Object } value &&
                            value.TryGetProperty("integration", out integration) && integration.ValueKind == JsonValueKind.Object;
                        listening = owner.Listening && (!known || result!.Value.Flag("listening"));
                        bool connected = known && listening && integration.Flag("extensionBridgeConnected");
                        if (known) paired = connected || integration.Flag("paired");
                        var title = !listening ? "受信停止中" : !known ? "拡張の状態不明" :
                            connected ? "拡張接続中" : paired ? "ペアリング済み" : "受信中・未接続";
                        if (connection.Text != title) connection.Text = title;
                        hint.Text = !listening ? "2.x をトレイからも終了してから、起動ごとに受信を開始してください。" :
                            !known ? "接続状態を確認できませんでした。自動で再確認します。" :
                            connected ? "接続したブラウザで BOOTH にログインしてください。" :
                            paired ? "ペアリングした Chrome または Edge を開いてください。" :
                            "コードをコピーし、ツールバーの LibManor に貼り付けて「接続する」を押します。";
                        lastSeen.Visibility = If(known && integration.Text("extensionLastSeenAt") != "");
                        if (known) version.Text = ExtensionVersionText(integration);
                        // Keep open details and focus across polls. Fold the installer
                        // only once pairing succeeds, as in ExtensionInstructions.
                        if (controls != (listening, paired))
                        {
                            controls = (listening, paired);
                            var installation = ExtensionInstallation(null, out manualSection, InstallAction, resumeManual, paired);
                            tools.Children.Clear();
                            if (listening)
                            {
                                var copyCode = CopyPairingCodeButton(Current);
                                var showCode = Separate("ペアリングコードを表示", () => Pair(false));
                                if (paired)
                                {
                                    tools.Children.Add(Separate("BOOTH ライブラリを開く", OpenBoothLibrary));
                                    installation.Children.Insert(0, ImportButtons(copyCode, showCode));
                                }
                                else
                                {
                                    tools.Children.Add(copyCode);
                                    tools.Children.Add(showCode);
                                }
                                tools.Children.Add(checkNow);
                                tools.Children.Add(Separate("受信を停止", StopExtension));
                            }
                            else tools.Children.Add(Separate("受信を開始", StartExtension));
                            instructions.Content = paired ? SavedDetails(listening ?
                                "ペアリングコード・拡張機能の切り替え" : "拡張機能の切り替え", installation, resumeManual) : installation;
                            recovery.Content = ExtensionRecovery(listening ? Separate("コードを作り直す", () => Pair(true)) : null);
                        }
                        if (!listening) timer.Stop();
                    }
                    Display(status);
                    void Observe(bool refresh)
                    {
                        timer.Stop();
                        if (!Current() || !listening) return;
                        timer.Start();
                        if (refresh) _ = watch.Refresh();
                    }
                    void ConnectionChanged() => queue.TryEnqueue(() => _ = watch.Refresh());
                    timer.Tick += (_, _) => _ = watch.Refresh(tick: true);
                    panel.Loaded += (_, _) =>
                    {
                        owner.ConnectionChanged += ConnectionChanged;
                        Observe(refresh: false);
                    };
                    panel.Unloaded += (_, _) =>
                    {
                        owner.ConnectionChanged -= ConnectionChanged;
                        timer.Stop();
                    };
                    if (resumeManual)
                    {
                        resumeManual = false;
                        panel.Loaded += (_, _) => DispatcherQueue.TryEnqueue(() =>
                        {
                            if (manualSection?.IsLoaded == true) manualSection.StartBringIntoView();
                        });
                    }
                    void SelectMethod(bool useJson)
                    {
                        flow = flow with { Json = useJson };
                        connect.Visibility = If(!useJson);
                        jsonHint.Visibility = If(useJson);
                        Observe(refresh: true);
                        scroll.ChangeView(null, 0, null, true);
                    }
                    extension.Checked += (_, _) => SelectMethod(false);
                    json.Checked += (_, _) => SelectMethod(true);
                    break;
                case SetupStep.Storage: save = await SetupStorage(body, Enable); break;
                case SetupStep.Security: save = await SetupSecurity(body); break;
                case SetupStep.Background: save = await SetupBackground(body, Enable); break;
            }
            if (step != SetupStep.Intro)
                actions.Children.Add(LiveButton("戻る", () => Change(flow.Back())));
            if (page.CanSkip)
                actions.Children.Add(LiveButton("あとで設定する", () => Change(flow.Next())));
            actions.Children.Add(forward);
            panel.Loaded += (_, _) =>
            {
                if (step == SetupStep.Intro) forward.Focus(FocusState.Programmatic);
                else if (selectedMethod != null) selectedMethod.Focus(FocusState.Programmatic);
                else if (body.Children.OfType<RadioButton>().FirstOrDefault(r => r.IsChecked == true) is { } selected)
                    selected.Focus(FocusState.Programmatic);
                else scroll.Focus(FocusState.Programmatic);
            };
            forward.Click += (_, _) => Change(flow.Next(), save);
            async void Change(SetupFlow? target, Func<Task<bool>>? commit = null)
            {
                if (changing || !panel.IsLoaded || !ReferenceEquals(frame.Content, panel)) return;
                changing = true;
                frame.IsEnabled = false;
                warning.Visibility = Visibility.Collapsed;
                try
                {
                    if (commit != null && !await commit()) return;
                    if (target == null) finished = true;
                    else await Render(target);
                }
                catch (Exception error)
                {
                    warning.Text = SetupError(error);
                    warning.Visibility = Visibility.Visible;
                }
                finally
                {
                    changing = false;
                    frame.IsEnabled = true;
                }
                if (finished) dialog.Hide();
            }
            RememberSetup(page);
            flow = page;
            AutomationProperties.SetName(dialog, title);
            frame.Content = panel;
        }
    }

    private static string SetupError(Exception error) => error is InvalidOperationException ? error.Message :
        "設定を確認できませんでした。保存先と接続を確認して、もう一度お試しください。";

    private static void SetupIntro(StackPanel body)
    {
        body.Children.Add(Paragraph("BOOTH の購入リストをもとに、手元のアセットをアバターごとに整理できます。"));
        void Step(string number, string name, string hint)
        {
            var group = new StackPanel { Spacing = 3 };
            group.Children.Add(InspectorHeading(name, 16));
            group.Children.Add(InspectorNote(hint));
            var row = new Grid { ColumnSpacing = 12 };
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var digit = InspectorHeading(number, 15);
            digit.HorizontalAlignment = HorizontalAlignment.Center;
            digit.VerticalAlignment = VerticalAlignment.Center;
            row.Children.Add(new Border
            {
                Width = 30, Height = 30, CornerRadius = new(15), VerticalAlignment = VerticalAlignment.Center,
                Background = SettingsBrush("SelectedBrush"), Child = digit
            });
            Grid.SetColumn(group, 1);
            row.Children.Add(group);
            body.Children.Add(new Border
            {
                Padding = new(12, 10, 12, 10), CornerRadius = new(7), Child = row,
                BorderThickness = new(1), BorderBrush = SettingsBrush("RuleBrush"),
                Background = SettingsBrush("CardBackgroundFillColorDefaultBrush")
            });
        }
        Step("1", "購入リストを取り込む", "商品情報だけを読み込みます。ファイル本体のダウンロードは行いません。");
        Step("2", "手元のファイルと照合", "PC にある ZIP や unitypackage を商品と結び付けます。");
        Step("3", "アバターごとに探す", "対応する衣装や髪を一覧から Unity の Import 画面へ渡せます。");
        body.Children.Add(InspectorNote("まずは 4 つの基本設定を選びます。あとで「設定 → アプリ情報 → 使い方」からやり直せます。"));
    }

    private async Task FinishSetup(SetupFlow flow)
    {
        var status = await Request("status");
        var work = ClassificationWork.Read(status);
        var landing = flow.Landing(status.Number("products"), work.Unclassified, workspace.State.Avatars.Any(a => a.Owned));
        Navigate(landing switch
        {
            SetupLanding.Booth => new(Screen.Import, "import-booth"),
            SetupLanding.Json => new(Screen.Import, "import-json"),
            SetupLanding.Classification => new(Screen.Import, "import-classification"),
            SetupLanding.Avatars => new(Screen.Avatars),
            _ => new(Screen.Assets)
        });
        LiveMessage(landing switch
        {
            SetupLanding.Booth => "初期設定を保存しました。BOOTH の購入リストを取り込んでください。",
            SetupLanding.Json => "初期設定を保存しました。JSON ファイルを選んで取り込み内容を確認してください。",
            SetupLanding.Classification => $"未分類の商品が {work.Unclassified:N0} 件あります。「まとめて分類」で一覧に表示できます。",
            SetupLanding.Avatars => "セットアップを終えました。アバターを選ぶと、対応する衣装や髪を探せます。",
            _ => "セットアップを終えました。アセットをジャンルごとに探せます。"
        });
    }
}
