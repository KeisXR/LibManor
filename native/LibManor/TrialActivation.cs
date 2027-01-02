#if WINDOWS
using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private bool trialImportPending, askingTrialImport;
    private long trialImportDeadline;

    // A URL is only a foreground request. The authenticated extension will
    // provide the actual route after the user agrees to start the receiver.
    internal void RequestTrialImport()
    {
        if (!IsTrial || askingTrialImport || InRecovery || ExtensionEnabled) return;
        trialImportPending = true;
        trialImportDeadline = Environment.TickCount64 + 30_000;
        if (ready && !busy) DispatcherQueue.TryEnqueue(DispatchTrialImport);
    }

    private void DispatchTrialImport()
    {
        if (!trialImportPending || busy || !ready) return;
        trialImportPending = false;
        if (InRecovery || !IsLoaded || client.Host == null || ExtensionEnabled || openPending ||
            Presence is not { Quitting: false } || WindowsTrialProtocol.Read() != LoginEntry.Current) return;
        if (Environment.TickCount64 > trialImportDeadline || ImportCheckVisible)
        {
            LiveMessage("受信は停止中です。「インポート」で受信を開始し、ブラウザで「アプリで開く」をもう一度押してください。",
                InfoBarSeverity.Warning);
            return;
        }
        askingTrialImport = true;
        LiveWork("同梱拡張からの起動", async () =>
        {
            try
            {
                await StartExtension(fromBrowser: true);
                if (!ExtensionEnabled || openPending) return;
                if (route.Kind != Screen.Import) Navigate(new(Screen.Import));
                if (Environment.TickCount64 > trialImportDeadline)
                    LiveMessage("受信を開始しました。ブラウザで「アプリで開く」をもう一度押してください。");
            }
            finally { askingTrialImport = false; }
        });
    }

    private ToggleSwitch TrialProtocolSwitch(Setting setting, TextBlock note)
    {
        var toggle = new ToggleSwitch { OnContent = "", OffContent = "", MinWidth = 48 };
        bool reading = false;
        void RefreshSwitch()
        {
            reading = true;
            var entry = WindowsTrialProtocol.Read();
            toggle.IsOn = entry == LoginEntry.Current;
            toggle.IsEnabled = entry is LoginEntry.Missing or LoginEntry.Current;
            note.Text = entry switch
            {
                LoginEntry.Different => "別の起動先が登録されています。登録した試用版で先に解除してください。",
                LoginEntry.Unavailable => "Windows の起動設定を確認できません。",
                _ => setting.Note
            };
            reading = false;
        }
        toggle.Loaded += (_, _) => RefreshSwitch();
        toggle.Toggled += (_, _) =>
        {
            if (reading) return;
            var enable = toggle.IsOn;
            RefreshSwitch();
            if (busy || !toggle.IsEnabled || enable == toggle.IsOn) return;
            LiveWork("同梱拡張からの起動設定", async () =>
            {
                try
                {
                    if (!await ConfirmLive(enable ? "この試用版を起動先に登録しますか？" : "試用版の起動先を解除しますか？",
                        enable ? "試用版の同梱拡張で「アプリで開く」を使えるように、Windows の現在のユーザーに libmanor-trial://import を登録します。通常版やストア版の起動先は変わりません。\n\n以前の試用版から使っている場合は「用意し直す」を押し、ブラウザの拡張機能を再読み込みしてください。\n\n起動先　" + Environment.ProcessPath
                            : "同梱拡張からこの試用版を起動できなくなります。現在の受信状態とペアリングはそのままです。",
                        enable ? "登録する" : "解除する") || !toggle.IsLoaded) return;
                    WindowsTrialProtocol.Set(enable);
                    LiveMessage(enable ? "この試用版を起動先に登録しました。" : "試用版の起動先を解除しました。");
                }
                finally { RefreshSwitch(); }
            });
        };
        return toggle;
    }
}
#endif
