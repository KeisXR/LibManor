#if WINDOWS
using System.Security;
#if !LIBMANOR_TRIAL_SMOKE
using Microsoft.Win32;
using Microsoft.Win32.SafeHandles;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
#endif

namespace LibManor;

// This is an explicit, per-user setting. Never adopt the normal app's URL,
// an unmarked association, or a handler pointing to another trial build.
internal static class WindowsTrialProtocol
{
    private static string Executable => Environment.ProcessPath ?? "";
    private const string Failed = "試用版の起動 URL を変更できませんでした。Windows の設定とアクセス権を確認してください。";

    internal static LoginEntry Read()
    {
        if (!DesktopHost.IsTrial) return LoginEntry.Unavailable;
        try
        {
            return Inspect();
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException or InvalidOperationException)
        {
            return LoginEntry.Unavailable;
        }
    }

    internal static void Set(bool enabled)
    {
        var wanted = enabled ? LoginEntry.Current : LoginEntry.Missing;
        var current = Read();
        if (current == wanted) return;
        if (current == LoginEntry.Different)
            throw new InvalidOperationException("別の起動先が登録されています。登録した試用版で先に解除してください。");
        if (current == LoginEntry.Unavailable) throw new InvalidOperationException(Failed);
        try
        {
            Change(enabled);
            if (Read() != wanted) throw new InvalidOperationException(Failed);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SecurityException or ArgumentException)
        {
            throw new InvalidOperationException(Failed, e);
        }
    }

#if LIBMANOR_TRIAL_SMOKE
    private static string TestFile => Path.Combine(DesktopHost.TrialDirectory, "trial-url-test.txt");

    private static LoginEntry Inspect()
    {
        if (!File.Exists(TestFile)) return LoginEntry.Missing;
        if ((File.GetAttributes(TestFile) & System.IO.FileAttributes.ReparsePoint) != 0) return LoginEntry.Different;
        return TrialProtocolRules.Registration(File.ReadAllText(TestFile), Executable);
    }

    private static void Change(bool enabled)
    {
        if (enabled)
        {
            var command = TrialProtocolRules.Command(Executable);
            using var file = new StreamWriter(new FileStream(TestFile, FileMode.CreateNew, FileAccess.Write, FileShare.None));
            file.Write(command);
        }
        else if (Inspect() == LoginEntry.Current) File.Delete(TestFile);
    }
#else
    private const string Classes = @"Software\Classes";
    private const string Name = TrialProtocolRules.Scheme;
    private const string Label = "URL:LibManor Windows Trial";
    private const string Owner = "app.libmanor.uno.trial";
    private const RegistryRights RenameRights = RegistryRights.ReadKey | RegistryRights.WriteKey | RegistryRights.Delete;

    private static LoginEntry Inspect()
    {
        using var key = Registry.CurrentUser.OpenSubKey(Classes + "\\" + Name);
        if (key != null) return Matches(key) ? LoginEntry.Current : LoginEntry.Different;
        // A machine-wide association would otherwise be shadowed by HKCU.
        using var existing = Registry.ClassesRoot.OpenSubKey(Name);
        return existing == null ? LoginEntry.Missing : LoginEntry.Different;
    }

    private static bool Matches(RegistryKey key)
    {
        static bool Value(RegistryKey key, string name, string expected) =>
            key.GetValue(name, null, RegistryValueOptions.DoNotExpandEnvironmentNames) is string value &&
            key.GetValueKind(name) == RegistryValueKind.String && value == expected;
        if (key.ValueCount != 3 || key.SubKeyCount != 1 || !Value(key, "LibManorOwner", Owner) ||
            !Value(key, "", Label) || !Value(key, "URL Protocol", "")) return false;
        using var shell = key.OpenSubKey("shell");
        using var open = shell?.OpenSubKey("open");
        using var command = open?.OpenSubKey("command");
        return shell is { ValueCount: 0, SubKeyCount: 1 } && open is { ValueCount: 0, SubKeyCount: 1 } &&
            command is { ValueCount: 1, SubKeyCount: 0 } &&
            TrialProtocolRules.Registration(command.GetValue("", null, RegistryValueOptions.DoNotExpandEnvironmentNames),
                Executable) == LoginEntry.Current && command.GetValueKind("") == RegistryValueKind.String;
    }

    private static void Change(bool enabled)
    {
        using var classes = Registry.CurrentUser.CreateSubKey(Classes, writable: true);
        if (classes == null) throw new InvalidOperationException(Failed);
        if (enabled)
        {
            var command = TrialProtocolRules.Command(Executable);
            // Publish the whole command in one rename. A concurrent registration
            // wins unchanged because RegRenameKey refuses an existing name.
            var scratch = ".LibManorTrial-" + Guid.NewGuid().ToString("N");
            using var stage = classes.CreateSubKey(scratch, writable: true);
            if (stage == null || stage.ValueCount != 0 || stage.SubKeyCount != 0)
                throw new InvalidOperationException(Failed);
            bool published = false;
            try
            {
                stage.SetValue("", Label, RegistryValueKind.String);
                stage.SetValue("LibManorOwner", Owner, RegistryValueKind.String);
                stage.SetValue("URL Protocol", "", RegistryValueKind.String);
                using (var action = stage.CreateSubKey(@"shell\open\command", writable: true))
                    action.SetValue("", command, RegistryValueKind.String);
                using var prepared = classes.OpenSubKey(scratch, RenameRights);
                if (prepared == null || !Matches(prepared) || Inspect() != LoginEntry.Missing ||
                    RegRenameKey(prepared.Handle, null, Name) != 0)
                    throw new InvalidOperationException(Failed);
                published = true;
            }
            finally
            {
                if (!published) classes.DeleteSubKeyTree(scratch, throwOnMissingSubKey: false);
            }
        }
        else
        {
            using var key = classes.OpenSubKey(Name, RenameRights);
            if (key == null || !Matches(key)) throw new InvalidOperationException(Failed);
            // Remove only the key we inspected, never a replacement at Name.
            var scratch = ".LibManorTrial-" + Guid.NewGuid().ToString("N");
            if (RegRenameKey(key.Handle, null, scratch) != 0) throw new InvalidOperationException(Failed);
            classes.DeleteSubKeyTree(scratch);
        }
        SHChangeNotify(0x08000000, 0, 0, 0); // SHCNE_ASSOCCHANGED, SHCNF_IDLIST
    }

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int RegRenameKey(SafeRegistryHandle key, string? subKey, string newName);
    [DllImport("shell32.dll", ExactSpelling = true)]
    private static extern void SHChangeNotify(int eventId, uint flags, nint item1, nint item2);
#endif
}
#endif
