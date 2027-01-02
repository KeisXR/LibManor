using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private const string ManualExtensionTitle = "同梱版を手動でインストールする";

    private StackPanel ExtensionInstallation(ImportView? view, out FrameworkElement action,
        Func<string, Func<Task>, bool, Button>? setupAction = null, bool resumeManual = false, bool paired = false)
    {
        // The setup dialog already owns LiveWork. Close it before a command
        // that may ask for confirmation and rebuild it from the host afterwards.
        Button Command(string title, Func<Task> run, bool manual = false) =>
            setupAction == null ? Operation(title, run) : setupAction(title, run, manual);
        var setup = new StackPanel { Spacing = 10 };
        if (setupAction == null)
        {
            setup.Children.Add(Paragraph("ブラウザ拡張機能"));
            setup.Children.Add(InspectorNote("Chrome または Edge に LibManor を追加し、受信を開始します。ブラウザの拡張機能にペアリングコードを貼り付け、「接続する」を押してください。"));
        }
        if ((setupAction == null && view == null) || paired)
            setup.Children.Add(InspectorNote("切り替える前に、今の拡張機能の「記録」で取得中・未送信がないことを確認してから無効にしてください。別の拡張機能に設定や記録は引き継がれません。"));
        var store = new CommandStrip { Spacing = 8 };
        store.Children.Add(Command("Chrome Web Store で開く ↗", OpenExtensionListing));
        store.Children.Add(LiveButton("ストアの URL をコピー", () => CopyLibraryText("ストアの URL ", ExtensionStoreUrl)));
        setup.Children.Add(store);
        setup.Children.Add(SavedDetails("Microsoft Edge で使う場合",
            Paragraph("コピーしたストアの URL を Edge で開きます。「他のストアからの拡張機能を許可する」と表示されたら許可してください。", 13)));
        if (!IsTrial)
        {
            action = store;
            return setup;
        }

        var content = new StackPanel { Spacing = 8 };
        var section = view == null ? SavedDetails(ManualExtensionTitle, content, resumeManual) :
            ImportDisclosure(view, "import-extension-package", ManualExtensionTitle, content);
        setup.Children.Add(section);
        // Import and setup keep troubleshooting outside the switch disclosure.
        if (setupAction == null && view == null) setup.Children.Add(ExtensionRecovery());
        action = section;

        var folder = Paragraph("", 13);
        folder.IsTextSelectionEnabled = true;
        var state = InspectorNote("");
        var commands = new CommandStrip { Spacing = 8 };
        content.Children.Add(Paragraph("拡張機能のフォルダ"));
        content.Children.Add(folder);
        content.Children.Add(state);
        content.Children.Add(commands);
        content.Children.Add(Paragraph("1. Chrome は chrome://extensions、Edge は edge://extensions を開き、デベロッパーモードをオンにします。\n" +
            "2. 「パッケージ化されていない拡張機能を読み込む」を押し、上のフォルダを選びます。コピーしたパスをアドレス欄に貼り付けられます。\n" +
            "3. 本体で受信を開始し、ブラウザのツールバーから LibManor を開いて、ペアリングコードを貼り付け「接続する」を押します。", 13));
        content.Children.Add(InspectorNote("このフォルダは試用版の起動時に新しい同梱版へ更新されます。移動や削除はしないでください。" +
            "拡張機能に「更新する」が出たら押し、BOOTH のタブを再読み込みしてください。"));
#if WINDOWS
        if (Presence != null && setupAction == null)
            content.Children.Add(LiveButton("同梱拡張から試用版を起動する設定", () => Navigate(new(Screen.Settings, "trial-url"))));
#endif
        content.Children.Add(Command("ZIP でインストール", async () =>
        {
            const string releases = "https://github.com/KeisXR/LibManor/releases";
            if (await ConfirmLive("LibManor の配布ページを開きますか？",
                "本体と同じ版の拡張機能を選んでください。ZIP でインストールした拡張機能は自動更新されません。\n\n" + releases, "既定のブラウザで開く") &&
                !await Windows.System.Launcher.LaunchUriAsync(new Uri(releases)))
                throw new InvalidOperationException("配布ページを開けませんでした。既定のブラウザを確認してください。");
        }, manual: true));
        content.Children.Add(InspectorNote("ZIP でインストールした拡張機能は自動更新されません。"));

        // Only the trial host knows the managed folder. Opening this disclosure
        // must never start the receiver, change pairing, or prepare any files.
        var owner = Host;
        bool loading = false;
        bool Current() => section.IsLoaded && client.Host == owner;
        void Render(JsonElement status)
        {
            string installed = status.Text("installedVersion"), bundled = status.Text("bundledVersion");
            string path = status.Text("path");
            folder.Text = path;
            state.Text = bundled == "" ? "同梱版を確認できません。試用版の配布フォルダとファイルの組み合わせを確認してください。" :
                installed == "" ? $"「拡張機能を用意する」を押すと、このフォルダに v{bundled} を作ります。" :
                status.Flag("upToDate") ? $"v{installed} の準備ができました。ブラウザでこのフォルダを選んでください。" :
                $"現在は v{installed} です。「用意し直す」で試用版に同梱された v{bundled} に置き換えます。";
            commands.Children.Clear();
            if (installed != "" && path != "")
            {
                commands.Children.Add(LiveButton("パスをコピー", () => CopyLibraryText("パス", path)));
                commands.Children.Add(Command("フォルダを開く", () =>
                    owner.Send(new JsonObject { ["op"] = "revealExtensionPackage" }), manual: true));
            }
            if (bundled != "")
                commands.Children.Add(Command(installed == "" ? "拡張機能を用意する" : "用意し直す", async () =>
                {
                    if (installed != "" && !status.Flag("upToDate") &&
                        !await ConfirmLive("同梱版を用意し直しますか？",
                            $"試用版のフォルダにある v{installed} を v{bundled} に置き換えます。取得中・未送信の処理がないことを確認してください。", "用意し直す")) return;
                    if (client.Host != owner) return;
                    var request = new JsonObject
                    {
                        ["op"] = "prepareExtensionPackage", ["confirmed"] = true, ["expectedVersion"] = installed
                    };
                    if (setupAction == null) await Load(request);
                    else await owner.Send(request);
                }, manual: true));
        }

        async Task Load(JsonObject? request = null)
        {
            if (loading || !Current() || !section.IsExpanded) return;
            loading = true;
            try
            {
                commands.Children.Clear();
                state.Text = request == null ? "確認しています…" : "拡張機能を用意しています…";
                var result = await owner.Send(request ?? new JsonObject { ["op"] = "extensionPackage" });
                if (Current()) Render(result);
            }
            catch (Exception error)
            {
                if (!Current()) return;
                state.Text = error is InvalidOperationException ? error.Message : "拡張機能のフォルダを確認できませんでした。";
                commands.Children.Add(LiveButton("再確認", () => _ = Load()));
            }
            finally { loading = false; }
        }
        section.Loaded += async (_, _) => await Load();
        section.Expanding += (_, _) => DispatcherQueue.TryEnqueue(async () => await Load());
        return setup;
    }

    private static Expander ExtensionRecovery(Button? reset = null, ImportView? view = null, StackPanel? reconnect = null)
    {
        var details = new StackPanel { Spacing = 8 };
        var start = IsTrial ? "トレイにある通常版も終了し、試用版で受信を開始してください。" : "本体で受信を開始してください。";
        details.Children.Add(Paragraph(start + "Chrome / Edge では使う拡張機能だけを有効にします。同梱版とストア版を同時に使うと通知が重なることがあります。\n\n未接続なら現在のペアリングコードで接続します。切り替えのためにコードを作り直す必要はありません。", 13));
        if (reconnect != null) details.Children.Add(reconnect);
        details.Children.Add(Paragraph("コードを作り直すと、すべての拡張機能で再接続が必要です。先に拡張機能の「記録」で未送信の処理を確認してください。", 13));
        if (reset != null) details.Children.Add(reset);
        return view == null ? SavedDetails("接続できない場合", details) :
            ImportDisclosure(view, "import-extension-recovery", "接続できない場合", details);
    }

    private static void AddExtensionVersion(StackPanel body, JsonElement integration)
    {
        if (integration.Text("extensionLastSeenAt") != "")
            body.Children.Add(SavedDetails("最後に通信した拡張機能", Paragraph(ExtensionVersionText(integration), 13)));
    }
}
