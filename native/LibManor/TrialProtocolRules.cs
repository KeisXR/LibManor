using System;
using System.IO;

namespace LibManor;

internal static class TrialProtocolRules
{
    internal const string Scheme = "libmanor-trial";
    private const string Import = Scheme + "://import";
    private const string Argument = "--trial-url";

    // Compare the original command line. Uri normalization would silently
    // accept path traversal, escapes or other spellings of the same address.
    internal static bool IsImport(string[] args) =>
        args is [{ Length: > 0 }, var option, var url] &&
        string.Equals(option, Argument, StringComparison.OrdinalIgnoreCase) &&
        (string.Equals(url, Import, StringComparison.OrdinalIgnoreCase) ||
         string.Equals(url, Import + "/", StringComparison.OrdinalIgnoreCase));

    internal static string Command(string executable)
    {
        if (!Path.IsPathFullyQualified(executable) || executable.IndexOfAny(['"', '%', '\r', '\n', '\0']) >= 0)
            throw new InvalidOperationException("試用版の実行ファイルの場所を確認してください。");
        return $"\"{executable}\" {Argument} \"%1\"";
    }

    internal static LoginEntry Registration(object? value, string executable) => value == null
        ? LoginEntry.Missing
        : string.Equals(value as string, Command(executable), StringComparison.OrdinalIgnoreCase)
            ? LoginEntry.Current : LoginEntry.Different;
}
