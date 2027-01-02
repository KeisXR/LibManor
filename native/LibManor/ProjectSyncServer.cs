using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace LibManor;

public sealed partial class MainPage
{
    private async Task ShowSyncServer(bool isolated)
    {
        var owner = Host;
        var location = route;
        bool Current() => IsLoaded && client.Host == owner && ReferenceEquals(location, route);
        int method = 0;
        string? address = null, name = null;
        string feedback = "";
        bool warning = false;
        while (Current())
        {
            var state = isolated ? default : await SendSyncCommand(
                new JsonObject { ["op"] = "syncWork", ["action"] = "serverState" }, "この PC の登録を確認しています…");
            if (!Current()) return;
            var panel = new StackPanel { Spacing = 10 };
            bool registered = !isolated && state.Flag("registered");
            var dialog = new ContentDialog
            {
                XamlRoot = XamlRoot, Title = "サーバーに登録", CloseButtonText = "戻る",
                SecondaryButtonText = registered ? "登録を消す…" : "",
                PrimaryButtonText = "登録内容を確認", IsPrimaryButtonEnabled = false,
                Content = new ScrollViewer { Content = panel, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 480) }
            };
            if (feedback.Length > 0)
                panel.Children.Add(new InfoBar { IsOpen = true, IsClosable = false, Message = feedback,
                    Severity = warning ? InfoBarSeverity.Warning : InfoBarSeverity.Success });
            if (isolated)
                panel.Children.Add(InspectorNote("分離した確認用の環境です。資格情報の読み書きとサーバーへの接続はできません。"));
            else
            {
                string status = registered ? "登録済み" : state.Flag("signedIn") ? "サインイン済み" : "未登録";
                panel.Children.Add(InspectorHeading("登録の状態　" + status));
                if (state.Text("serverUrl") is { Length: > 0 } current)
                {
                    panel.Children.Add(Paragraph(current + "\n" + state.Text("username") + "　" + SyncServer.Transport(state)));
                    if (state.Flag("plainHttpAllowed")) panel.Children.Add(InspectorNote("この接続先では暗号化されていない HTTP が許可されています。"));
                }
                if (state.Flag("helperProblem"))
                    panel.Children.Add(Paragraph("Git の資格情報ヘルパーを確認してください。トークンを保存できない可能性があります。"));
            }
            var picker = new ComboBox
            {
                Header = "登録方法", HorizontalAlignment = HorizontalAlignment.Stretch,
                ItemsSource = new[] { "ペアリングコードで登録", "接続文字列で登録", "URL とユーザー名だけ保存" },
                SelectedIndex = method
            };
            var hint = InspectorNote("");
            hint.MaxLines = 0;
            hint.TextWrapping = TextWrapping.Wrap;
            var url = new TextBox { Header = "サーバーのアドレス", PlaceholderText = "https://sync.example.com",
                Text = address ?? (isolated ? "" : state.Text("serverUrl")), IsSpellCheckEnabled = false };
            var secret = new PasswordBox { IsEnabled = !isolated };
            var user = new TextBox { Text = name ?? (isolated ? "" : state.Text("username")), IsSpellCheckEnabled = false };
            var http = new CheckBox { Content = Paragraph("このサーバーに限り、暗号化されていない HTTP を許可する", 13) };
            panel.Children.Add(picker);
            panel.Children.Add(hint);
            panel.Children.Add(url);
            panel.Children.Add(secret);
            panel.Children.Add(user);
            panel.Children.Add(http);
            SyncServer Input() => new(method switch { 1 => SyncServer.Connect, 2 => SyncServer.Save, _ => SyncServer.Pair },
                method == 1 ? "" : url.Text.Trim(), method == 1 ? "" : user.Text.Trim(), http.IsChecked == true);
            void Validate() => dialog.IsPrimaryButtonEnabled = !isolated && Input().Ready(secret.Password.Length > 0);
            void ChangeMethod()
            {
                method = picker.SelectedIndex;
                secret.Password = "";
                http.IsChecked = false;
                url.Visibility = user.Visibility = method == 1 ? Visibility.Collapsed : Visibility.Visible;
                secret.Visibility = method == 2 ? Visibility.Collapsed : Visibility.Visible;
                secret.Header = method == 1 ? "接続文字列" : "ペアリングコード";
                secret.PlaceholderText = method == 1 ? "vccsync1:…" : "ABCDE-FGHJK";
                user.Header = method == 2 ? "ユーザー名" : "ユーザー名（省略時は vcc）";
                hint.Text = method switch
                {
                    1 => "vccsync1: で始まる 1 行を貼り付けます。トークンが含まれるため、他の人には渡さないでください。",
                    2 => "ブラウザでサインインする場合に使います。トークンは保存しません。",
                    _ => "サーバーで setup.sh pair（Windows は setup.ps1 pair）を実行します。表示されたコードは 10 分間、1 回だけ使えます。"
                };
                dialog.PrimaryButtonText = method == 2 ? "保存内容を確認" : "登録内容を確認";
                Validate();
            }
            picker.SelectionChanged += (_, _) => ChangeMethod();
            url.TextChanged += (_, _) => { http.IsChecked = false; Validate(); };
            user.TextChanged += (_, _) => Validate();
            secret.PasswordChanged += (_, _) => { http.IsChecked = false; Validate(); };
            ChangeMethod();
            ContentDialogResult result;
            SyncServer input;
            string value = "";
            try
            {
                result = await dialog.ShowAsync();
                if (!Current() || isolated || result == ContentDialogResult.None) return;
                input = result == ContentDialogResult.Secondary ? new SyncServer(SyncServer.Forget, "", "", false) : Input();
                if (result == ContentDialogResult.Primary) value = secret.Password;
            }
            finally { secret.Password = ""; }
            bool forget = result == ContentDialogResult.Secondary;
            address = url.Text.Trim();
            name = user.Text.Trim();
            feedback = "";
            try
            {
                var revision = state.Text("revision");
                var target = forget ? state : await owner.Send(input.Request(revision, value, false));
                if (!Current()) return;
                if (!await ConfirmServer(input.Operation, target) || !Current()) continue;
                var response = await SendSyncCommand(input.Request(revision, value, true),
                    forget ? "この PC の登録を消しています…" : "登録内容を反映しています…");
                feedback = input.Result(response);
                warning = !forget && input.Operation != SyncServer.Save && response.Text("check") != "ok";
                name = address = null;
            }
            catch (InvalidOperationException ex) { feedback = ex.Message; warning = true; }
            finally { value = ""; }
        }
    }

    private Task<bool> ConfirmServer(string operation, JsonElement target)
    {
        bool forget = operation == SyncServer.Forget, save = operation == SyncServer.Save;
        string server = target.Text("serverUrl"), user = target.Text("username");
        if (server == "" || user == "" || (!forget && target.Text("transport") is not ("https" or "lan-http" or "allowed-http")))
            throw new InvalidOperationException("接続先を確認できません。登録内容を読み直してください。");
        var panel = new StackPanel { Spacing = 8 };
        panel.Children.Add(Paragraph(server, 16));
        panel.Children.Add(Paragraph("ユーザー名　" + user));
        if (!forget)
        {
            panel.Children.Add(Paragraph(SyncServer.Transport(target)));
            if (target.Text("transport") != "https")
                panel.Children.Add(Paragraph("通信は暗号化されません。認証情報が第三者に読み取られる可能性があります。"));
        }
        panel.Children.Add(Paragraph(operation switch
        {
            SyncServer.Forget => "この PC の資格情報ストアからトークンを消します。サーバー側のトークンは残ります。",
            SyncServer.Save => "URL とユーザー名を保存します。トークンは保存しません。",
            SyncServer.Pair => "ペアリングコードを送信し、サーバーが発行するトークンをこの PC の資格情報ストアに保存します。",
            _ => "接続文字列のトークンをこのサーバーに送って確認し、この PC の資格情報ストアに保存します。"
        }));
        panel.Children.Add(InspectorNote("通常版と共有する設定です。自動同期は開始しません。"));
        return ConfirmLive(forget ? "登録を消しますか？" : save ? "接続先を保存しますか？" : "このサーバーに登録しますか？",
            new ScrollViewer { Content = panel, MaxHeight = Math.Clamp(ActualHeight - 240, 185, 400) },
            forget ? "登録を消す" : save ? "保存" : "登録");
    }
}
