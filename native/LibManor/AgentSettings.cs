using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private Border AgentSettings(string title, string note, out FrameworkElement action, string? shortcut, Func<bool> currentJump)
    {
        var owner = client;
        var panel = new StackPanel { Spacing = 12 };
        var toggle = new ToggleSwitch { IsEnabled = false, OnContent = "オン", OffContent = "オフ" };
        var help = InspectorNote(note);
        var heading = new StackPanel { Spacing = 4 };
        heading.Children.Add(Paragraph(title, 16));
        heading.Children.Add(help);
        panel.Children.Add(LibraryPages.Band(heading, toggle, 420));
        var details = new StackPanel { Spacing = 12 };
        panel.Children.Add(details);
        action = toggle;
        AutomationProperties.SetName(toggle, title);
        bool loading = false;
        int revision = 0;
        JsonElement status = default;
        bool Active() => panel.IsLoaded && owner == client;
        void Draw(JsonElement next)
        {
            var jump = shortcut;
            shortcut = null;
            status = next;
            loading = true;
            toggle.IsOn = next.Flag("enabled");
            toggle.IsEnabled = true;
            loading = false;
            help.Text = note;
            details.Children.Clear();
            if (!toggle.IsOn)
            {
                if (jump != null && currentJump())
                {
                    help.Text = "「AI エージェント連携」をオンにすると表示されます。";
                    toggle.Focus(FocusState.Keyboard);
                }
                details.Children.Add(InspectorNote("オンにする前に通常版をトレイからも終了してください。BOOTH 拡張機能と Unity エディタ拡張の受信は別々に設定できます。"));
                return;
            }
            Control? destination = null;
            void Section(string? key, string label, string description, Control control)
            {
                if (key != null && key == jump) destination = control;
                details.Children.Add(new Border { Height = 1, Background = SettingsBrush("RuleBrush") });
                var text = new StackPanel { Spacing = 5 };
                text.Children.Add(Paragraph(label, 15));
                text.Children.Add(InspectorNote(description));
                details.Children.Add(LibraryPages.Band(text, control, 490));
            }
            var permissions = LiveButton("権限を管理", () => Change(true));
            Section("ai-agent-permissions", "AI エージェントの権限", AgentAccess.Read(next).Summary(), permissions);
            if (next.Flag("canConfigure"))
                Section("ai-agent-clients", "AI エージェントの設定", "エージェントごとに接続先や手順書を確認できます。設定後はエージェントを再起動してください。",
                    LiveButton("エージェントを選ぶ", () => LiveWork("エージェントの設定を確認", ManageAgents, compact:true)));
            Section(next.Flag("canConfigure") ? null : "ai-agent-clients", "手動で設定する", "MCP サーバーの設定に貼り付けます。接続用のコードは含まれません。",
                LiveButton("設定をコピー", () => CopyLibraryText("MCP 設定", AgentAccess.Configuration(next))));
            Section("ai-agent-config", "接続用のコード", "作り直すと、接続中のエージェントは次の問い合わせから新しいコードを使います。",
                LiveButton("接続用のコードを作り直す", () => LiveWork("接続用のコード", async () =>
                {
                    if (!await ConfirmLive("接続用のコードを作り直しますか？", "古いコードは使えなくなり、進行中の Unity への受け渡しは中止されます。", "作り直す")) return;
                    try
                    {
                        await Host.Send(new JsonObject { ["op"] = "mcpRenew", ["confirmed"] = true });
                        LiveMessage("接続用のコードを作り直しました。");
                    }
                    finally { await Read(); }
                }, compact:true)));
            var about = new Expander
            {
                HorizontalAlignment = HorizontalAlignment.Stretch, Header = "AI エージェントに渡すもの",
                Content = Paragraph("許可した範囲で、商品名・ショップ・説明の冒頭・対応アバター、保存済みファイルの場所と書庫の中身、Unity プロジェクトの導入状況を渡します。除外した商品、購入金額、BOOTH のログイン状態は渡しません。", 13)
            };
            details.Children.Add(about);
            if (jump is "ai-agent-about" or "agent-perm-about")
            {
                about.IsExpanded = true;
                destination = about;
            }
            else if (jump?.StartsWith("agent-perm-", StringComparison.Ordinal) == true)
                destination = permissions;
            if (destination != null)
            {
                var version = revision;
                void Focus() => DispatcherQueue.TryEnqueue(() =>
                {
                    if (!Active() || version != revision || !destination.IsLoaded || !currentJump()) return;
                    destination.Focus(FocusState.Keyboard);
                    destination.StartBringIntoView(new BringIntoViewOptions { AnimationDesired = false });
                    if (destination == permissions && jump != "ai-agent-permissions" && !busy)
                        Change(true, jump);
                });
                if (destination.IsLoaded) Focus();
                else destination.Loaded += Ready;
                void Ready(object sender, RoutedEventArgs e)
                {
                    destination.Loaded -= Ready;
                    Focus();
                }
            }
        }
        async Task Read()
        {
            var generation = ++revision;
            try
            {
                var next = await Request("mcpStatus");
                if (generation == revision && Active()) Draw(next);
            }
            catch (Exception)
            {
                if (generation != revision || !Active()) return;
                toggle.IsEnabled = false;
                help.Text = "接続状態を確認できませんでした。";
                details.Children.Clear();
                var retry = LiveButton("再読み込み", async () => await Read());
                if (shortcut != null)
                {
                    shortcut = null;
                    retry.Loaded += (_, _) =>
                    {
                        if (Active() && generation == revision && currentJump()) retry.Focus(FocusState.Keyboard);
                    };
                }
                details.Children.Add(retry);
            }
        }
        void Change(bool enable, string? permission = null) => LiveWork(title, async () =>
        {
            var before = await Request("mcpStatus");
            if (!Active()) return;
            if (permission != null && !currentJump()) return;
            if (before.Flag("enabled") != status.Flag("enabled")) { if (Active()) Draw(before); return; }
            // A search may open the existing editor, but cannot start a receiver.
            if (permission != null && !before.Flag("enabled")) return;
            JsonObject request;
            if (enable)
            {
                var access = await ChooseAccess(before, permission);
                if (access == null) return;
                request = access.Save();
            }
            else
            {
                if (!await ConfirmLive("AI エージェント連携をオフにしますか？",
                    "エージェントからの接続を止めます。許可の設定は残り、次の起動時もオフです。", "オフにする")) return;
                request = new JsonObject { ["op"] = "mcpSettings", ["enabled"] = false, ["confirmed"] = true };
            }
            if (!Active()) return;
            try
            {
                var after = await Host.Send(request);
                if (Active()) Draw(after);
                LiveMessage(!enable ? "AI エージェント連携をオフにしました。" :
                    before.Flag("enabled") ? "AI エージェントの権限を更新しました。" : "この起動中だけ AI エージェント連携をオンにしました。");
            }
            catch { await Read(); throw; }
        }, compact:true);
        toggle.Toggled += (_, _) =>
        {
            if (loading || !toggle.IsEnabled) return;
            var requested = toggle.IsOn;
            loading = true;
            toggle.IsOn = !requested;
            loading = false;
            if (!busy) Change(requested);
        };
        panel.Loaded += async (_, _) => await Read();
        return new Border { Padding = new(0, 10, 0, 10), CornerRadius = new(6), Child = panel };
    }

    private async Task<AgentAccess?> ChooseAccess(JsonElement status, string? permission = null)
    {
        var panel = new StackPanel { Spacing = 8, MinWidth = Math.Clamp(ActualWidth - 125, 280, 432) };
        if (!status.Flag("enabled"))
            panel.Children.Add(Paragraph("この PC 内で受信を開始します。アプリを終了すると連携はオフになります。許可する操作を選んでください。"));
        var actions = new CommandStrip { Spacing = 6 };
        panel.Children.Add(actions);
        CheckBox Permission(string name, string hint)
        {
            var box = new CheckBox { Content = name };
            panel.Children.Add(box);
            panel.Children.Add(InspectorNote(hint));
            return box;
        }
        var library = Permission("ライブラリの閲覧", "商品名、説明の冒頭、対応アバターを検索できます。");
        var files = Permission("手元のファイル・パス", "ライブラリ内の保存場所と書庫に含まれるファイル名を渡します。");
        var projects = Permission("Unity プロジェクト情報", "プロジェクト名と導入済みの商品を確認できます。");
        var download = new ComboBox { Header = "BOOTH からのダウンロード",
            HorizontalAlignment = HorizontalAlignment.Stretch,
            ItemsSource = new[] { "許可しない", "確認してから許可", "確認なしで許可" },
            IsEnabled = status.Flag("extensionEnabled") };
        panel.Children.Add(download);
        var reason = InspectorNote("");
        panel.Children.Add(reason);
        download.SelectionChanged += (_, _) => reason.Text = !download.IsEnabled ?
            "利用するにはインポート画面で拡張機能の受信を開始してください。" : download.SelectedIndex switch
            {
                1 => "エージェントに会話で商品名とファイル名を示して確認を取るよう伝えます。1 件ずつ取得します。",
                2 => "会話で確認せずに 1 件ずつ取得できます。信頼するエージェントだけで使用してください。",
                _ => "エージェントからはダウンロードできません。"
            };
        var unity = Permission("Unity へのインポート", "検査に通ったファイルを Unity に渡せます。導入内容は Unity で確認してください。");
        var adult = Permission("R-18 を含める", "成人向けの商品の情報をエージェントに渡します。");
        void Set(AgentAccess value)
        {
            library.IsChecked = value.Library;
            files.IsChecked = value.Files;
            projects.IsChecked = value.Projects;
            download.SelectedIndex = value.Download switch { "auto" => 2, "ask" => 1, _ => 0 };
            unity.IsChecked = value.Import;
            adult.IsChecked = value.Adult;
        }
        actions.Children.Add(LiveButton("既定に戻す", () => Set(AgentAccess.Default)));
        actions.Children.Add(LiveButton("すべて制限する", () => Set(AgentAccess.None)));
        Set(AgentAccess.Read(status));
        var dialog = Prompt("AI エージェントの権限", new ScrollViewer { Content = panel,
            MaxHeight = Math.Clamp(ActualHeight - 230, 185, 479) }, status.Flag("enabled") ? "保存" : "オンにする", true);
        Control? target = permission switch
        {
            "agent-perm-library" or "agent-perm-page" => library,
            "agent-perm-files" => files,
            "agent-perm-unity-project" => projects,
            "agent-perm-download" => download,
            "agent-perm-unity-import" => unity,
            "agent-perm-adult" => adult,
            "agent-perm-presets" => (Button)actions.Children[0],
            _ => null
        };
        if (target != null) FocusSettingsDialog(dialog, target);
        if (await dialog.ShowAsync() != ContentDialogResult.Primary) return null;
        return new AgentAccess(library.IsChecked == true, files.IsChecked == true, projects.IsChecked == true,
            download.SelectedIndex switch { 2 => "auto", 1 => "ask", _ => "off" }, unity.IsChecked == true, adult.IsChecked == true);
    }
}
