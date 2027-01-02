#if WINDOWS
using Microsoft.UI.Windowing;
using Microsoft.UI.Xaml;

namespace LibManor;

// A second launch can request a foreground window or the receiver prompt.
// No command line, credentials, product ID or path goes through these events.
internal sealed class TrialInstance : IDisposable
{
    private readonly EventWaitHandle signal, import;
    private RegisteredWaitHandle? listener, importListener;

    internal TrialInstance(out bool first)
    {
        var profile = Path.GetFileName(DesktopHost.TrialDirectory);
#if LIBMANOR_TRIAL_SMOKE
        profile += "." + typeof(DesktopHost).Module.ModuleVersionId.ToString("N");
#endif
        var name = @"Local\LibManor.WinUI." + profile;
        signal = new EventWaitHandle(false, EventResetMode.AutoReset, name, out first);
        try { import = new EventWaitHandle(false, EventResetMode.AutoReset, name + ".Import"); }
        catch { signal.Dispose(); throw; }
    }

    internal void Wake(bool requestImport) => (requestImport ? import : signal).Set();
    internal void Listen(Action<bool> activate)
    {
        listener = ThreadPool.RegisterWaitForSingleObject(
            signal, (_, _) => activate(false), null, Timeout.Infinite, false);
        importListener = ThreadPool.RegisterWaitForSingleObject(
            import, (_, _) => activate(true), null, Timeout.Infinite, false);
    }
    public void Dispose()
    {
        listener?.Unregister(null);
        importListener?.Unregister(null);
        import.Dispose();
        signal.Dispose();
    }
}

internal sealed class WindowsPresence : IDisposable
{
    private readonly Window window;
    private readonly MainPage page;
    private readonly WindowsTray tray;
    private bool shownTip, disposed, restored;
    internal bool Quitting { get; private set; }
    internal bool Background { get; private set; }

    internal WindowsPresence(Window window, MainPage page)
    {
        this.window = window;
        this.page = page;
        tray = new WindowsTray(window, Restore, Exit);
    }

    internal void Restore()
    {
        if (disposed || Quitting) return;
        restored = true;
        if (!window.AppWindow.IsVisible) window.AppWindow.Show();
        if (window.AppWindow.Presenter is OverlappedPresenter { State: OverlappedPresenterState.Minimized } presenter)
            presenter.Restore();
        window.Activate();
        WindowsTray.SetForegroundWindow(WinRT.Interop.WindowNative.GetWindowHandle(window));
    }

    // Never hide a setup prompt or an error. A manual launch always opens the UI.
    internal async void StartAtLogin()
    {
        await page.WarmLibrary();
        if (!disposed && !restored && !PresenceRules.StartHidden(true, Background, WindowsLogin.Read(),
                Background && tray.Ensure(), page.LibraryReady)) Restore();
    }

#if LIBMANOR_TRIAL_SMOKE
    internal bool CheckTrialTray(IEnumerable<string?> labels) =>
        DesktopHost.IsTrial && !disposed && !Quitting && !Background && tray.CheckTrialTray(labels);
#endif

    internal bool SetBackground(bool value)
    {
        if (value && !tray.Ensure()) return false;
        if (!value) tray.Remove();
        Background = value;
        return true;
    }

    internal void SetSyncSummary(string? label)
    {
        // Keep the latest label even while background mode is off. Only
        // SetBackground may request the icon in the first place.
        if (!disposed) tray.SetSyncSummary(label);
    }

    internal bool HideOnClose()
    {
        if (!Background || Quitting || !page.LibraryReady) return false;
        if (!PresenceRules.KeepRunning(Background, tray.Ensure(), page.LibraryReady, Quitting))
            return false;
        page.SaveWindowState();
        window.AppWindow.Hide();
        if (!shownTip)
        {
            shownTip = true;
            tray.Notify("LibManor はバックグラウンドで動作中です",
                "トレイのアイコンから開けます。アプリを終了するには、右クリックして「終了」を選びます。", () => { });
        }
        return true;
    }

    private void Exit()
    {
        if (Quitting || disposed) return;
        Quitting = true;
        window.Close();
    }

    internal void ResumeAfterBlockedExit()
    {
        Quitting = false;
        Restore();
    }

    internal void Notify(string title, string message, Action open)
    {
        if (!Background || disposed || Quitting) return;
        if (!window.AppWindow.IsVisible || window.AppWindow.Presenter is OverlappedPresenter
            { State: OverlappedPresenterState.Minimized })
            tray.Notify(title, message, open);
    }

    public void Dispose()
    {
        disposed = true;
        tray.Dispose();
    }
}
#endif
