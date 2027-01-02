using System;
using System.IO;

namespace LibManor;

internal enum LoginEntry { Missing, Current, Different, Unavailable }

internal static class PresenceRules
{
    internal const string LoginArgument = "--background";
    internal static string LoginCommand(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.IndexOfAny(['"', '\r', '\n']) >= 0)
            throw new InvalidOperationException("実行ファイルの場所を確認してください。");
        return $"\"{path}\" {LoginArgument}";
    }

    internal static LoginEntry Registration(object? existing, string path) => existing == null
        ? LoginEntry.Missing : string.Equals(existing as string, LoginCommand(path), StringComparison.OrdinalIgnoreCase)
            ? LoginEntry.Current : LoginEntry.Different;

    internal static bool StartHidden(bool login, bool background, LoginEntry registered, bool tray, bool ready) =>
        login && background && registered == LoginEntry.Current && tray && ready;

    internal static bool KeepRunning(bool background, bool tray, bool ready, bool quitting) =>
        background && tray && ready && !quitting;

    // NOTIFYICONDATAW uses fixed UTF-16 buffers, including a trailing NUL.
    internal static string ShellText(string value, int limit)
    {
        if (value.Length <= limit) return value;
        int end = limit - 1;
        if (end > 0 && char.IsHighSurrogate(value[end - 1])) end--;
        return value[..end] + "…";
    }

    internal static string SyncTooltip(string title, string? label)
    {
        const int limit = 127;
        const string prefix = "（プロジェクト同期：";
        int room = limit - title.Length - prefix.Length - 1;
        if (room < 2 || string.IsNullOrWhiteSpace(label)) return ShellText(title, limit);
        foreach (char ch in label)
            if (char.IsControl(ch) || ch is '\u2028' or '\u2029') return ShellText(title, limit);
        return title + prefix + ShellText(label.Trim(), room) + "）";
    }

    // Only reached when HideOnClose did not keep the window in the tray.
    internal static bool HoldSyncClose(bool ready, bool running, bool quitting, bool told) =>
        ready && running && !quitting && !told;
}
