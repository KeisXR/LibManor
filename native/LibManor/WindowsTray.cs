#if WINDOWS
using System.Runtime.InteropServices;
using Microsoft.UI.Xaml;

namespace LibManor;

// WinUI owns the top-level window. Subclass only this window and leave its
// caption, input regions and close protocol to Windows App SDK.
internal sealed class WindowsTray : IDisposable
{
    private const uint Add = 0, Modify = 1, Delete = 2, SetVersion = 4;
    private const uint Message = 1, Icon = 2, Tip = 4, Info = 16, ShowTip = 128;
    private const uint Callback = 0x8000 + 342;
    private const int ContextMenu = 0x7B, Select = 0x400, KeySelect = 0x401;
    private const int BalloonClick = 0x405, BalloonHide = 0x403, BalloonTimeout = 0x404;
    private const string TrialTitle = "LibManor  ·  " + DesktopHost.TrialTitle;
    private readonly Window window;
    private readonly nint handle;
    private readonly Action restore, quit;
    private readonly SubclassProc procedure;
    private readonly uint restarted;
    private nint icon;
    private bool attached, added, requested, disposed;
    private uint clickSequence;
    private long suppressSelectUntil;
    private Action? notification;
    private string tooltip = PresenceRules.SyncTooltip(TrialTitle, null);
    private string? appliedTooltip;
    private bool retryPending;

    public WindowsTray(Window window, Action restore, Action quit)
    {
        this.window = window;
        this.restore = restore;
        this.quit = quit;
        handle = WinRT.Interop.WindowNative.GetWindowHandle(window);
        procedure = WindowMessage;
        restarted = RegisterWindowMessageW("TaskbarCreated");
    }

    private IconData Data(uint flags = 0) => new()
    {
        Size = (uint)Marshal.SizeOf<IconData>(), Window = handle, Id = 1,
        Flags = flags, CallbackMessage = Callback, Handle = icon,
        Tooltip = tooltip, Text = "", Title = ""
    };

    internal void SetSyncSummary(string? label)
    {
        if (disposed) return;
        tooltip = PresenceRules.SyncTooltip(TrialTitle, label);
        if (!requested || !added || tooltip == appliedTooltip) return;
        ApplyTooltip(retry: true);
    }

    private void ApplyTooltip(bool retry)
    {
        // Update only the hint. An existing balloon and its activation
        // callback must survive a progress update.
        var data = Data(Tip | ShowTip);
        if (Shell_NotifyIconW(Modify, ref data)) appliedTooltip = data.Tooltip;
        else if (retry && !retryPending) _ = RetryTooltip();
    }

    // A failed stop update might be the last message in this session.
    // Retry once on the UI thread, using whatever hint is current then.
    private async Task RetryTooltip()
    {
        retryPending = true;
        await Task.Delay(500);
        retryPending = false;
        if (!disposed && requested && added && tooltip != appliedTooltip)
            ApplyTooltip(retry: false);
    }

    internal bool Ensure()
    {
        if (disposed) return false;
        if (!attached)
        {
            if (!SetWindowSubclass(handle, procedure, 1, 0)) return false;
            attached = true;
        }
        if (icon == 0)
        {
            // Extract the application icon from the same binary, at tray size.
            if (ExtractIconExW(Environment.ProcessPath!, 0, 0, out icon, 1) != 1 || icon == 0) return false;
        }
        var data = Data(Message | Icon | Tip | ShowTip);
        if (added && Shell_NotifyIconW(Modify, ref data))
        {
            appliedTooltip = data.Tooltip;
            return true;
        }
        added = Shell_NotifyIconW(Add, ref data);
        if (!added) return false;
        requested = true;
        data.Version = 4;
        if (!Shell_NotifyIconW(SetVersion, ref data))
        {
            Remove();
            return false;
        }
        appliedTooltip = data.Tooltip;
        return true;
    }

    internal void Remove()
    {
        clickSequence++;
        requested = false;
        notification = null;
        appliedTooltip = null;
        if (!added) return;
        var data = Data();
        Shell_NotifyIconW(Delete, ref data);
        added = false;
    }

#if LIBMANOR_TRIAL_SMOKE
    internal bool CheckTrialTray(IEnumerable<string?> labels)
    {
        if (disposed || added || requested) return false;
        var saved = tooltip;
        try
        {
            if (!Ensure()) return false;
            foreach (var label in labels)
            {
                SetSyncSummary(label);
                if (appliedTooltip != PresenceRules.SyncTooltip(TrialTitle, label)) return false;
            }
            return true;
        }
        finally
        {
            Remove();
            tooltip = saved;
        }
    }
#endif

    internal void Notify(string title, string text, Action open)
    {
        if (!added || disposed) return;
        var data = Data(Info);
        data.Title = PresenceRules.ShellText(title, 63);
        data.Text = PresenceRules.ShellText(text, 255);
        data.InfoFlags = 1 | 0x10 | 0x80; // NIIF_INFO, NOSOUND, RESPECT_QUIET_TIME
        if (Shell_NotifyIconW(Modify, ref data)) notification = open;
    }

    private void Post(Action run) => window.DispatcherQueue.TryEnqueue(() =>
    {
        if (!disposed) run();
    });

    private nint WindowMessage(nint hwnd, uint message, nuint w, nint l, nuint id, nuint data)
    {
        if (message == restarted && restarted != 0 && requested)
        {
            added = false;
            appliedTooltip = null;
            Post(() => { if (requested && !Ensure()) restore(); });
        }
        if (message != Callback || !added)
            return DefSubclassProc(hwnd, message, w, l);
        int x = unchecked((short)(w & 0xffff));
        int y = unchecked((short)((w >> 16) & 0xffff));
        switch ((int)(l & 0xffff))
        {
            case Select:
                if (Environment.TickCount64 >= suppressSelectUntil)
                {
                    var pending = ++clickSequence;
                    Post(() => ClickMenu(pending, x, y));
                }
                break;
            case 0x203: // WM_LBUTTONDBLCLK
                clickSequence++;
                suppressSelectUntil = Environment.TickCount64 + GetDoubleClickTime();
                Post(restore);
                break;
            case KeySelect:
                Post(restore);
                break;
            case ContextMenu:
                clickSequence++;
                Post(() => ShowMenu(x, y));
                break;
            case BalloonClick:
                var open = notification;
                notification = null;
                Post(() => { restore(); open?.Invoke(); });
                break;
            case BalloonHide:
            case BalloonTimeout:
                notification = null;
                break;
        }
        return 0;
    }

    // 2.x opens the menu on a single click, and the library on a double click.
    private async void ClickMenu(uint pending, int x, int y)
    {
        await Task.Delay((int)GetDoubleClickTime());
        if (!disposed && added && pending == clickSequence) ShowMenu(x, y);
    }

    private void ShowMenu(int x, int y)
    {
        var menu = CreatePopupMenu();
        if (menu == 0) { restore(); return; }
        try
        {
            AppendMenuW(menu, 0, 1, "開く");
            AppendMenuW(menu, 0, 2, "終了");
            SetForegroundWindow(handle);
            uint choice = TrackPopupMenuEx(menu, 0x0100 | 0x0002, x, y, handle, 0);
            PostMessageW(handle, 0, 0, 0);
            if (choice == 1) restore();
            if (choice == 2) quit();
        }
        finally { DestroyMenu(menu); }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        Remove();
        if (attached) RemoveWindowSubclass(handle, procedure, 1);
        if (icon != 0) DestroyIcon(icon);
        icon = 0;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct IconData
    {
        public uint Size;
        public nint Window;
        public uint Id, Flags, CallbackMessage;
        public nint Handle;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Tooltip;
        public uint State, StateMask;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string Text;
        public uint Version;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Title;
        public uint InfoFlags;
        public Guid Guid;
        public nint BalloonIcon;
    }

    private delegate nint SubclassProc(nint hwnd, uint message, nuint w, nint l, nuint id, nuint data);
    [DllImport("comctl32.dll")] private static extern bool SetWindowSubclass(nint hwnd, SubclassProc fn, nuint id, nuint data);
    [DllImport("comctl32.dll")] private static extern bool RemoveWindowSubclass(nint hwnd, SubclassProc fn, nuint id);
    [DllImport("comctl32.dll")] private static extern nint DefSubclassProc(nint hwnd, uint msg, nuint w, nint l);
    [DllImport("shell32.dll", ExactSpelling = true)] private static extern bool Shell_NotifyIconW(uint message, ref IconData data);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint ExtractIconExW(string file, int index, nint large, out nint small, uint count);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern uint RegisterWindowMessageW(string name);
    [DllImport("user32.dll")] private static extern bool DestroyIcon(nint icon);
    [DllImport("user32.dll")] private static extern uint GetDoubleClickTime();
    [DllImport("user32.dll")] private static extern nint CreatePopupMenu();
    [DllImport("user32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern bool AppendMenuW(nint menu, uint flags, nuint command, string text);
    [DllImport("user32.dll")] private static extern uint TrackPopupMenuEx(nint menu, uint flags, int x, int y, nint hwnd, nint parameters);
    [DllImport("user32.dll")] private static extern bool DestroyMenu(nint menu);
    [DllImport("user32.dll")] private static extern bool PostMessageW(nint hwnd, uint msg, nuint w, nint l);
    [DllImport("user32.dll")] internal static extern bool SetForegroundWindow(nint hwnd);
}
#endif
