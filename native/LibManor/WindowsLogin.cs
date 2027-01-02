#if WINDOWS
using Microsoft.Win32;
using System.Security;

namespace LibManor;

// This preference belongs to the Windows shell. The trial must neither adopt
// the normal application's login item nor register itself on an ordinary launch.
internal static class WindowsLogin
{
    private const string Key = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string Name = "LibManorWinUITrial";
    private static string Executable => Environment.ProcessPath ?? "";
#if LIBMANOR_TRIAL_SMOKE
    private static string TestFile => Path.Combine(DesktopHost.TrialDirectory, "login-test.txt");
#endif

    internal static LoginEntry Read()
    {
        try
        {
#if LIBMANOR_TRIAL_SMOKE
            var entry = File.Exists(TestFile) ? File.ReadAllText(TestFile) : null;
#else
            using var key = Registry.CurrentUser.OpenSubKey(Key);
            var entry = key?.GetValue(Name, null, RegistryValueOptions.DoNotExpandEnvironmentNames);
#endif
            return PresenceRules.Registration(entry, Executable);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException or InvalidOperationException)
        {
            return LoginEntry.Unavailable;
        }
    }

    internal static bool Change(bool enabled)
    {
        if (!DesktopHost.IsTrial) return false;
        try
        {
            var command = PresenceRules.LoginCommand(Executable);
            var expected = enabled ? LoginEntry.Current : LoginEntry.Missing;
            var current = Read();
            if (current == expected) return true;
            if (current is not (LoginEntry.Missing or LoginEntry.Current)) return false;
#if LIBMANOR_TRIAL_SMOKE
            if (enabled) File.WriteAllText(TestFile, command);
            else File.Delete(TestFile);
#else
            using var key = Registry.CurrentUser.CreateSubKey(Key, writable: true);
            if (key == null || PresenceRules.Registration(key.GetValue(Name, null,
                    RegistryValueOptions.DoNotExpandEnvironmentNames), Executable) != current) return false;
            if (enabled) key.SetValue(Name, command, RegistryValueKind.String);
            else key.DeleteValue(Name, throwOnMissingValue:false);
#endif
            return Read() == expected;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException or InvalidOperationException)
        {
            return false;
        }
    }
}
#endif
