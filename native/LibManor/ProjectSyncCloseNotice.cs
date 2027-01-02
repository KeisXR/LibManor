#if WINDOWS
using Microsoft.UI.Xaml.Automation;
using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private bool projectSyncCloseTold;
    private ContentDialog? projectSyncCloseNotice;

    internal async Task<bool> HoldFirstProjectSyncClose(Action closeAgain)
    {
        if (projectSyncCloseNotice is { } pending)
        {
            projectSyncCloseNotice = null;
            pending.Hide();
            return false;
        }
        if (!PresenceRules.HoldSyncClose(ready && !busy && !recoveryBusy && !InRecovery && XamlRoot != null,
            ProjectSyncRunning, Presence?.Quitting == true, projectSyncCloseTold || prefs.ProjectSyncCloseTold))
            return false;

        // Remember the hold before awaiting UI, even if writing the profile fails.
        projectSyncCloseTold = prefs.ProjectSyncCloseTold = true;
        SavePreferences();
        var body = new StackPanel { Spacing = 12 };
        body.Children.Add(Paragraph(Presence?.Background == true
            ? "トレイにアイコンを表示できないため、閉じると LibManor が終了し、同期も止まります。設定の「起動と常駐」で「バックグラウンドで動作」を確認してください。"
            : "いまは設定の「バックグラウンドで動作」がオフなので、閉じると LibManor が終了し、同期がオンのプロジェクトの同期も止まります。閉じたあとも同期を続けるときは、設定の「起動と常駐」で「バックグラウンドで動作」をオンにしてください。"));
        body.Children.Add(InspectorNote("この案内は 1 回だけ表示します。次からは、閉じるとそのまま終了します。"));
        var dialog = Prompt("ウィンドウを閉じると、プロジェクト同期も止まります", body, "設定を開く");
        dialog.SecondaryButtonText = "このまま閉じる";
        AutomationProperties.SetAutomationId(dialog, "project-sync-close-notice");
        projectSyncCloseNotice = dialog;
        ContentDialogResult result;
        try
        {
            result = await dialog.ShowAsync();
            if (projectSyncCloseNotice != dialog) return true;
        }
        catch (Exception error) when (error is InvalidOperationException or System.Runtime.InteropServices.COMException)
        {
            LiveMessage("ウィンドウを閉じると、プロジェクト同期も止まります。終了するにはもう一度閉じてください。", InfoBarSeverity.Warning);
            return true;
        }
        finally { projectSyncCloseNotice = null; }

        if (result == ContentDialogResult.Secondary) DispatcherQueue.TryEnqueue(() => closeAgain());
        else if (result == ContentDialogResult.Primary)
        {
            if (route == new Route(Screen.Settings, "startup")) Refresh();
            else Navigate(new(Screen.Settings, "startup"));
        }
        return true;
    }
}
#endif
