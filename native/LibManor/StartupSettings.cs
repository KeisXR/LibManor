using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private IEnumerable<Setting> StartupSettings()
    {
#if WINDOWS
        if (Presence != null)
        {
            yield return new("startup", "一般", "バックグラウンドで動作",
                "ウィンドウを閉じても、開始した受信や自動整理、プロジェクト同期を続けます。終了するにはトレイの「終了」を選びます。",
                "起動と常駐 通知領域 タスクトレイ メニューバー 閉じても動かす 閉じる 終了 プロジェクト同期");
            yield return new("launch-at-login", "一般", "ログイン時に起動",
                "Windows へのサインイン時にトレイで起動します。ブラウザ拡張、Unity、AI の受信は起動ごとにオフです。",
                "起動と常駐 スタートアップ 自動起動 ログオン");
            yield break;
        }
#endif
        yield return new("startup", "一般", "バックグラウンドで動作",
            "この環境ではウィンドウを閉じるとアプリも終了します。", "起動と常駐 ログイン時に起動", Badge:"常駐なし");
    }

    private void NotifyDesktop(string title, string message, Action open)
    {
#if WINDOWS
        Presence?.Notify(title, message, () =>
        {
            if (ready && !busy && XamlRoot != null) open();
        });
#endif
    }

#if WINDOWS
    internal WindowsPresence? Presence { get; set; }
    internal bool LibraryReady => ready;
    internal Task WarmLibrary() => LoadLibrary();
    internal void SaveWindowState() => SavePreferences();

    private event Action? StartupChanged;

    // Settings applies one switch immediately. Setup submits both choices
    // together, with no shell changes until the user presses Finish.
    private void ApplyStartup(bool background, bool? login)
    {
        var presence = Presence ?? throw new InvalidOperationException("常駐機能を利用できません。");
        var previous = prefs.BackgroundMode;
        bool starting = background && !presence.Background;
        try
        {
            if (!background)
            {
                var current = WindowsLogin.Read();
                if (current == LoginEntry.Unavailable || current == LoginEntry.Current && !WindowsLogin.Change(false))
                    throw new InvalidOperationException("ログイン時の起動を解除できません。Windows のスタートアップ設定を確認してください。");
            }
            if (starting && !presence.SetBackground(true))
                throw new InvalidOperationException("トレイにアイコンを表示できないため、常駐を開始できませんでした。");
            if (previous != background)
            {
                prefs.BackgroundMode = background;
                if (!TrySavePreferences())
                {
                    prefs.BackgroundMode = previous;
                    if (starting) presence.SetBackground(false);
                    throw new InvalidOperationException("常駐設定を保存できませんでした。空き容量と保存先を確認してください。");
                }
            }
            if (!background) presence.SetBackground(false);
            else if (login is bool enable && !WindowsLogin.Change(enable))
                throw new InvalidOperationException("常駐は有効です。ログイン時の起動を変更できませんでした。Windows のスタートアップ設定を確認してください。");
        }
        finally { StartupChanged?.Invoke(); }
    }

    private Border StartupRow(Setting setting, out FrameworkElement action)
    {
        bool login = setting.Key == "launch-at-login", loading = false;
        var presence = Presence!;
        var content = new StackPanel { Spacing = 4, VerticalAlignment = VerticalAlignment.Center };
        var title = Paragraph(setting.Title);
        title.FontWeight = Microsoft.UI.Text.FontWeights.SemiBold;
        title.IsTextSelectionEnabled = false;
        var note = InspectorNote(setting.Note);
        content.Children.Add(title);
        content.Children.Add(note);
        var toggle = new ToggleSwitch { OnContent = "", OffContent = "", MinWidth = 48,
            VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetName(toggle, setting.Title);
        void Read()
        {
            loading = true;
            var current = login ? WindowsLogin.Read() : LoginEntry.Missing;
            toggle.IsOn = login ? current == LoginEntry.Current : presence.Background;
            toggle.IsEnabled = !login || presence.Background && current is LoginEntry.Missing or LoginEntry.Current;
            note.Text = current switch
            {
                LoginEntry.Different => "別の場所にある試用版が登録されています。そちらでログイン時の起動をオフにしてください。",
                LoginEntry.Unavailable => "Windows のスタートアップ設定を確認できません。",
                _ when login && !presence.Background => "バックグラウンド動作が有効な場合だけ使用できます。",
                _ => setting.Note
            };
            loading = false;
        }
        toggle.Loaded += (_, _) => { StartupChanged += Read; Read(); };
        toggle.Unloaded += (_, _) => StartupChanged -= Read;
        toggle.Toggled += (_, _) =>
        {
            if (loading) return;
            if (login && !presence.Background) { Read(); return; }
            try { ApplyStartup(login || toggle.IsOn, login ? toggle.IsOn : null); }
            catch (InvalidOperationException error) { LiveMessage(error.Message, InfoBarSeverity.Warning); }
        };
        action = toggle;
        return new Border { Padding = new(0, 8, 0, 8), CornerRadius = new(6),
            Child = LibraryPages.Band(content, toggle, 400) };
    }
#endif
}
