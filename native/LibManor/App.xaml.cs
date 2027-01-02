using Microsoft.UI.Xaml;

namespace LibManor;

public partial class App : Application
{
    private Window? window;
#if WINDOWS
    private TrialInstance? instance;
#endif

    public App() => InitializeComponent();

    protected override void OnLaunched(LaunchActivatedEventArgs args)
    {
#if WINDOWS
        var command = Environment.GetCommandLineArgs();
#if LIBMANOR_TRIAL_SMOKE
        // Exercise the same parser in an isolated build without registering
        // a Windows protocol or modifying the user's default handler.
        if (command.Length == 1 && System.IO.File.Exists(System.IO.Path.Combine(DesktopHost.TrialDirectory, ".test-trial-url")))
            command = [command[0], "--trial-url", "libmanor-trial://import"];
#endif
        bool login = DesktopHost.IsTrial && command is [_, PresenceRules.LoginArgument];
        bool import = DesktopHost.IsTrial && TrialProtocolRules.IsImport(command) &&
            WindowsTrialProtocol.Read() == LoginEntry.Current;
        if (DesktopHost.IsTrial && command.Skip(1).Contains("--trial-url", StringComparer.OrdinalIgnoreCase) && !import)
        {
            Exit();
            return;
        }
        if (DesktopHost.IsTrial)
        {
            try
            {
                instance = new TrialInstance(out bool first);
                if (!first)
                {
                    if (!login) instance.Wake(import);
                    instance.Dispose();
                    Exit();
                    return;
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or WaitHandleCannotBeOpenedException)
            {
                // Keep foreground startup and the host's profile lock available.
                login = false;
            }
        }
#endif
        var page = new MainPage();
        window = new Window { Title = "LibManor  ·  " + (DesktopHost.IsTrial ? DesktopHost.TrialTitle : "Uno 開発版"), Content = page };
        window.Activated += (_, args) => page.NoticeWindowActive(args.WindowActivationState != WindowActivationState.Deactivated);
#if WINDOWS
        page.AttachTitleBar(window);
        var presence = DesktopHost.IsTrial ? new WindowsPresence(window, page) : null;
        if (presence != null)
        {
            page.Presence = presence;
            var dispatcher = window.DispatcherQueue;
            instance?.Listen(request => dispatcher.TryEnqueue(() =>
            {
                if (presence.Quitting) return;
                presence.Restore();
                if (request) page.RequestTrialImport();
            }));
            if (import) page.RequestTrialImport();
            page.ActivationRequested += presence.Restore;
            window.Closed += (_, _) => { instance?.Dispose(); presence.Dispose(); };
        }
        bool closing = false, finished = false;
        window.AppWindow.Closing += async (_, args) =>
        {
            if (finished || !DesktopHost.IsTrial) return;
            args.Cancel = true;
            if (closing) return;
            if (presence?.HideOnClose() == true) return;
            // A second close must still reach PrepareClose while the notice is up.
            if (await page.HoldFirstProjectSyncClose(() => window.Close())) return;
            closing = true;
            try
            {
                if (!await page.PrepareClose())
                {
                    presence?.ResumeAfterBlockedExit();
                    return;
                }
                finished = true;
                window.DispatcherQueue.TryEnqueue(() => window.Close());
            }
            finally { closing = false; }
        };
        window.SystemBackdrop = new Microsoft.UI.Xaml.Media.MicaBackdrop();
        var area = Microsoft.UI.Windowing.DisplayArea.Primary.WorkArea;
        int width = 1380, height = 880;
#if LIBMANOR_TRIAL_SMOKE
        // Small-window fixture. Maximize and restore to exercise both layouts
        // without changing the user's screen resolution or scaling.
        if (System.IO.File.Exists(System.IO.Path.Combine(DesktopHost.TrialDirectory, ".test-small-window")))
            (width, height) = (760, 560);
#endif
        window.AppWindow.Resize(new Windows.Graphics.SizeInt32(
            Math.Min(area.Width, width), Math.Min(area.Height, height)));
        if (presence == null) page.ActivationRequested += () => window.Activate();
#else
        page.ActivationRequested += () => window.Activate();
#endif
        window.Closed += (_, _) => page.Shutdown();
#if WINDOWS
        if (login && presence != null && WindowsLogin.Read() == LoginEntry.Current)
        {
            presence.StartAtLogin();
            return;
        }
#endif
        window.Activate();
    }
}
