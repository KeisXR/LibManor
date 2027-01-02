using Microsoft.UI.Xaml.Controls;

namespace LibManor;

public sealed partial class MainPage
{
    private bool ProjectSyncRunning => client.Host?.SyncSession != null;

    private void RetireSyncAlerts(DesktopHost owner)
    {
        bool Expired(NoticePayload value) => value.Sync is { } alert &&
            (value.Owner != client || owner.SyncSession != alert.Session);
        notices.RemoveWhere(Expired);
        if (currentNotice is { } current && Expired(current.Value)) Notice.IsOpen = false;
        else if (Notice.IsOpen) UpdateNotice();
    }

    private async void ScheduleSyncAlert(DesktopHost owner, string session)
    {
        await Task.Delay(2500);
        if (!IsLoaded || client.Host != owner || owner.TakeSyncAlert(session) is not { } alert) return;
        PresentSyncAlert(owner, alert);
    }

    private void PresentSyncAlert(DesktopHost owner, SyncAlert alert)
    {
        bool opened = false;
        void Open()
        {
            if (opened || busy || !ready || client.Host != owner || owner.SyncSession != alert.Session) return;
            opened = true;
            notices.RemoveWhere(value => ReferenceEquals(value.Sync, alert));
            if (ReferenceEquals(currentNotice?.Value.Sync, alert)) Notice.IsOpen = false;
            LiveWork("プロジェクト同期を確認", () =>
            {
#if LIBMANOR_TRIAL_SMOKE
                if (alert.Session == SampleNoticeSession)
                    return OpenSampleSyncAlert(alert);
#endif
                return ShowProjectSyncNotice(alert.Session, alert.TargetIndex, alert.Conflict);
            }, compact: true);
        }

        // A background event must not replace a foreground cancellation or Unity delivery.
        var command = new NoticeCommand(alert.Conflict ? "競合を確認" : "プロジェクト同期を開く", Open);
        var item = new PendingNotice<NoticePayload>((alert.Title + "\n" + alert.Message).TrimEnd(),
            new(client, InfoBarSeverity.Warning, [command], alert));
        if (busy || Notice.IsOpen)
        {
            notices.Save(item, null, Environment.TickCount64);
            if (Notice.IsOpen) UpdateNotice();
        }
        else PresentNotice(item);
#if LIBMANOR_TRIAL_SMOKE
        if (alert.Session == SampleNoticeSession) return;
#endif
        NotifyDesktop(alert.Title, alert.Message + "\nクリックしてプロジェクト同期を開きます。", Open);
    }
}
