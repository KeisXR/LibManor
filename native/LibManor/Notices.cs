using Microsoft.UI.Xaml;
using Microsoft.UI.Xaml.Controls;
using Microsoft.UI.Xaml.Input;
using Microsoft.UI.Xaml.Media;

namespace LibManor;

public sealed partial class MainPage
{
    private sealed record NoticeCommand(string Label, Action Run);
    private sealed record NoticePayload(LibraryClient Owner, InfoBarSeverity Severity, NoticeCommand[] Actions,
        SyncAlert? Sync = null, DownloadEntry? Download = null, bool Persist = false);
    private readonly NoticeQueue<NoticePayload> notices = new(10);
    private readonly NoticeQueue<bool> errors = new(5);
    private PendingNotice<NoticePayload>? currentNotice;
    private PendingNotice<bool>? currentError;
    private bool startupRefreshPending;
    private readonly DispatcherTimer successTimer = new();
    private NoticeClock? noticeClock;
    private NoticeHold holds;

    private void InitNotice()
    {
        void SizeBanner()
        {
            ErrorNotice.Margin = new Thickness(0, 0, 0, Notice.IsOpen && ErrorNotice.IsOpen ? 6 : 0);
            NoticeSpace.Height = Notice.IsOpen || ErrorNotice.IsOpen ? Banners.ActualHeight + 16 : 0;
        }
        Banners.SizeChanged += (_, _) => SizeBanner();
        Notice.RegisterPropertyChangedCallback(InfoBar.IsOpenProperty, (_, _) =>
        {
            SizeBanner();
            if (Notice.IsOpen) return;
            var afterCheck = CurrentImportCheck != null || currentNotice?.Value.Actions.Length > 0;
            currentNotice = null;
            StopNoticeClock();
            holds &= NoticeHold.Inactive;
            Notice.ClearValue(InfoBar.ActionButtonProperty);
            Notice.ClearValue(InfoBar.ContentProperty);
            DispatcherQueue.TryEnqueue(() =>
            {
                ResumeNotices();
                if (afterCheck && !busy && !Notice.IsOpen && externalChange) OfferRefresh();
            });
        });
        ErrorNotice.RegisterPropertyChangedCallback(InfoBar.IsOpenProperty, (_, _) =>
        {
            SizeBanner();
            if (ErrorNotice.IsOpen) return;
            currentError = null;
            ErrorNotice.ClearValue(InfoBar.ActionButtonProperty);
            DispatcherQueue.TryEnqueue(() =>
            {
                if (!ErrorNotice.IsOpen && errors.Take(Environment.TickCount64) is { } next) PresentError(next);
            });
        });
        successTimer.Tick += (_, _) => UpdateNotice();
        Notice.PointerEntered += (_, _) => SetNoticeHold(NoticeHold.Hover, true);
        Notice.PointerExited += (_, _) => SetNoticeHold(NoticeHold.Hover, false);
        Notice.GotFocus += (_, _) => SetNoticeHold(NoticeHold.Focus, true);
        Notice.LostFocus += (_, _) => DispatcherQueue.TryEnqueue(() =>
        {
            if (!Notice.IsOpen || XamlRoot == null) return;
            var focus = FocusManager.GetFocusedElement(XamlRoot) as DependencyObject;
            while (focus != null && focus != Notice) focus = VisualTreeHelper.GetParent(focus);
            SetNoticeHold(NoticeHold.Focus, focus == Notice);
        });
    }

    internal void NoticeWindowActive(bool active) => SetNoticeHold(NoticeHold.Inactive, !active);

    private void SetNoticeHold(NoticeHold reason, bool on)
    {
        holds = on ? holds | reason : holds & ~reason;
        if (noticeClock != null) UpdateNotice();
    }

    private void StopNoticeClock()
    {
        successTimer.Stop();
        noticeClock = null;
        NoticeTime.Visibility = Visibility.Collapsed;
    }

    private void UpdateNotice()
    {
        long now = Environment.TickCount64;
        int waiting = notices.Count(now);
        int queued = waiting + pendingImportChecks.Count;
        var clock = noticeClock;
        clock?.Update(now, holds);
        var title = queued == 0 ? "" : $"次の通知 {queued} 件";
        if (clock?.Pinned == true) title = ("表示したまま　" + title).TrimEnd();
        if (Notice.Title != title) Notice.Title = title;
        if (clock != null)
        {
            var remaining = clock.Remaining(now);
            if (remaining == 0 && clock.Running) { Notice.IsOpen = false; return; }
            NoticeTime.Visibility = If(!clock.Pinned);
            NoticeTime.Maximum = clock.Duration;
            NoticeTime.Value = remaining;
        }
        bool ticking = clock != null && !clock.Pinned &&
            (clock.Running || holds.HasFlag(NoticeHold.Hover));
        if (!ticking && !notices.HasExpiringItems) { successTimer.Stop(); return; }
        var interval = TimeSpan.FromMilliseconds(ticking ? 80 : 300);
        if (successTimer.Interval != interval) successTimer.Interval = interval;
        if (!successTimer.IsEnabled) successTimer.Start();
    }

    private void SaveCurrentNotice(string? next)
    {
        // Never capture progress controls, cancellation, or a Unity send. Only
        // explicit result commands and persistent notices can go on this stack.
        var keep = Notice.IsOpen && !ImportCheckVisible && currentNotice is { } item &&
            (item.Value.Persist || item.Value.Actions.Length > 0 || item.Value.Severity == InfoBarSeverity.Warning);
        notices.Save(keep ? currentNotice : null, next, Environment.TickCount64);
    }

    private void ResumeNotices()
    {
        if (busy || Notice.IsOpen) return;
        ResumeImportCheck();
        if (Notice.IsOpen) return;
        while (notices.Take(Environment.TickCount64) is { } next)
        {
            if (next.Value.Owner != client) continue;
            PresentNotice(next);
            return;
        }
        // Give the copy result its own turn before the classification reminder.
        if (startupRefreshPending)
        {
            startupRefreshPending = false;
            if (!externalChange) OfferRefresh(onStartup: true);
        }
    }

    private void PresentNotice(PendingNotice<NoticePayload> item)
    {
        StopNoticeClock();
        currentNotice = item;
        Notice.ClearValue(InfoBar.ActionButtonProperty);
        Notice.ClearValue(InfoBar.ContentProperty);
        Notice.Message = item.Message;
        Notice.Severity = item.Value.Severity;
        Button Command(NoticeCommand action) => LiveButton(action.Label, () =>
        {
            if (busy || !Notice.IsOpen || !ReferenceEquals(item, currentNotice) || item.Value.Owner != client) return;
            Notice.IsOpen = false;
            action.Run();
        });
        if (item.Value.Actions is [var single]) Notice.ActionButton = Command(single);
        else if (item.Value.Actions.Length > 1)
        {
            var actions = new CommandStrip { Spacing = 6, Margin = new Thickness(0, 0, 0, 10) };
            foreach (var action in item.Value.Actions) actions.Children.Add(Command(action));
            Notice.Content = actions;
        }
        Notice.IsOpen = true;
        long now = Environment.TickCount64;
        if (item.Value.Severity == InfoBarSeverity.Success && !item.Value.Persist)
            noticeClock = new(now, item.Expires is long end ? Math.Max(1, end - now) : NoticeClock.Normal, holds);
        UpdateNotice();
    }

    private void ShowError(string message)
    {
        if (liveJob && Notice.Severity == InfoBarSeverity.Informational) Notice.IsOpen = false;
        errors.Save(currentError, message, Environment.TickCount64);
        PresentError(new(message, liveJob && client.Host != null));
    }

    private void PresentError(PendingNotice<bool> error)
    {
        currentError = error;
        int count = errors.Count(Environment.TickCount64);
        ErrorNotice.Title = count == 0 ? "" : $"ほかのエラー {count} 件";
        ErrorNotice.Message = error.Message;
        ErrorNotice.ClearValue(InfoBar.ActionButtonProperty);
        if (error.Value) ErrorNotice.ActionButton = LiveButton("再読み込み", () =>
        {
            if (busy || !ReferenceEquals(currentError, error) || client.Host == null) return;
            LiveWork("一覧を更新", async () =>
            {
                await ReloadLive();
                if (ReferenceEquals(currentError, error)) ErrorNotice.IsOpen = false;
            });
        });
        ErrorNotice.IsOpen = true;
    }

    private void ResetNotices()
    {
        startupRefreshPending = false;
        notices.Clear();
        recentDeliveries.Clear();
        errors.Clear();
        Notice.IsOpen = ErrorNotice.IsOpen = false;
        Notice.Message = ErrorNotice.Message = "";
        StopNoticeClock();
    }
}
