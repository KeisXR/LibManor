using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using FileAttributes = System.IO.FileAttributes;
using System.Linq;
using System.Security.Cryptography;
using System.Text.Json;
using System.Threading;

namespace LibManor;

// Local comparison only. Matching an unsigned manifest detects mixed files,
// not the identity of the publisher. No path from JSON is ever opened.
internal sealed record TrialBuildCheck(string Folder, Version Version, int Classic, bool History)
{
    internal sealed class CheckFailed(string message) : InvalidOperationException(message);
    internal string[] Notes { get; private init; } = [];
    internal string NoticeKey => $"{Version}/Classic-{Classic}";
    internal bool ShouldNotify(Version version, int classic, string? dismissed) =>
        Compare(version, classic) > 0 && dismissed != NoticeKey;
    internal const string Marker = "trial-build.json";
    private const string Config = "LibManor.runtimeconfig.json";
    private const string Deps = "LibManor.deps.json";
    private const string Extension = "trial-extension/manifest.json";
    private const string Unity = "trial-unity/app.vrclibman.unity/package.json";
    private const string Invalid = "Windows x64 試用版の版番号と同梱内容を確認できません。作成したフォルダーを確認してください。";
    private const string Local = "リンクやネットワーク上の場所は使えません。PC 内の試用版フォルダーを選んでください。";

    // Do not show arbitrary exception text (which may include a path or
    // manifest data). Only CheckFailed carries our own user-facing messages.
    internal static string FailureMessage(Exception error) => error switch
    {
        CheckFailed => error.Message,
        FileNotFoundException or DirectoryNotFoundException =>
            "確認用の記録または同梱ファイルが見つかりません。Classic 182 以降の発行フォルダーを指定してください。",
        UnauthorizedAccessException => "試用版のファイルを読み取る権限がありません。フォルダーのアクセス許可を確認してください。",
        IOException => "試用版のファイルを読み取れません。保存先の接続やコピーの完了を確認して、もう一度お試しください。",
        _ => "試用版の版番号や同梱内容を読み取れません。Windows x64 の発行フォルダーを確認してください。"
    };

    internal static int Number(string? digits) =>
        digits is { Length: >= 1 and <= 6 } && digits[0] != '0' && digits.All(char.IsAsciiDigit)
            ? int.Parse(digits, CultureInfo.InvariantCulture) : 0;

    internal int Compare(Version version, int classic) =>
        Version == version ? Classic.CompareTo(classic) : Version.CompareTo(version);

    private static void CheckPath(string path, bool file = false)
    {
        var attributes = File.GetAttributes(path);
        if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Offline | FileAttributes.Device)) != 0 ||
            attributes.HasFlag(FileAttributes.Directory) == file) throw new CheckFailed(Local);
    }

    private static DirectoryInfo LocalFolder(string path)
    {
        if (!Path.IsPathFullyQualified(path) || path.StartsWith(@"\\") || path.StartsWith("//"))
            throw new CheckFailed(Local);
        var folder = new DirectoryInfo(path);
        if (OperatingSystem.IsWindows() && (folder.FullName.StartsWith(@"\\") ||
            new DriveInfo(folder.Root.FullName).DriveType is not (DriveType.Fixed or DriveType.Removable)))
            throw new CheckFailed(Local);
        var parents = new Stack<string>();
        for (DirectoryInfo? dir = folder; dir != null; dir = dir.Parent) parents.Push(dir.FullName);
        foreach (var parent in parents) CheckPath(parent);
        return folder;
    }

    // Only look beside the running build, at startup or on request. The name is
    // a discovery hint, never evidence that the candidate was published.
    internal static TrialBuildCheck? Nearby(string current, Version version, int classic, CancellationToken stop)
    {
        stop.ThrowIfCancellationRequested();
        var active = LocalFolder(current);
        if (active.Parent == null || classic <= 0) throw new CheckFailed(Invalid);
        string prefix = $"LibManor-{version}-WinUI-Classic-", suffix = "-x64";
        int highest = classic;
        string? candidate = null;
        foreach (var dir in active.Parent.EnumerateDirectories(prefix + "*" + suffix))
        {
            stop.ThrowIfCancellationRequested();
            if (!dir.Name.StartsWith(prefix, StringComparison.OrdinalIgnoreCase) ||
                !dir.Name.EndsWith(suffix, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(dir.FullName, active.FullName, StringComparison.OrdinalIgnoreCase)) continue;
            int number = Number(dir.Name[prefix.Length..^suffix.Length]);
            if (number <= highest) continue;
            candidate = dir.FullName;
            highest = number;
        }
        if (candidate == null) return null;
        try
        {
            var result = Read(candidate, stop);
            if (result.Version != version || result.Classic != highest)
                throw new CheckFailed("フォルダー名と同梱された版番号が一致しません。別のフォルダーを指定してください。");
            return result;
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or
            InvalidOperationException or JsonException or FormatException)
        {
            throw new CheckFailed($"同じ場所の Classic {highest} のフォルダーを確認できません。{FailureMessage(error)}");
        }
    }

    private static JsonElement Field(JsonElement data, string name)
    {
        if (data.ValueKind != JsonValueKind.Object || !data.TryGetProperty(name, out var value) ||
            data.EnumerateObject().Count(p => p.NameEquals(name)) != 1)
            throw new CheckFailed(Invalid);
        return value;
    }

    internal static TrialBuildCheck Read(string path, CancellationToken stop)
    {
        stop.ThrowIfCancellationRequested();
        string folder = LocalFolder(path).FullName;
        FileStream Open(string name, int maxBytes)
        {
            stop.ThrowIfCancellationRequested();
            var full = folder;
            var parts = name.Split('/');
            foreach (var part in parts[..^1]) CheckPath(full = Path.Combine(full, part));
            full = Path.Combine(full, parts[^1]);
            CheckPath(full, file: true);
            var file = new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.Read);
            if (file.Length is > 0 && file.Length <= maxBytes) return file;
            file.Dispose();
            throw new CheckFailed(Invalid);
        }
        var json = new JsonDocumentOptions { MaxDepth = 24 };
        using var marker = Open(Marker, 8192);
        using var receipt = JsonDocument.Parse(marker, json);
        var data = receipt.RootElement;
        if (Field(data, "schema").GetRawText() != "1" ||
            !Field(data, "product").ValueEquals("app.libmanor.uno.trial") ||
            !Field(data, "target").ValueEquals("win-x64") ||
            Field(data, "history").ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new CheckFailed(Invalid);
        bool history = Field(data, "history").GetBoolean();
        string? product = Field(data, "version").GetString();
        int classic = Number(Field(data, "classic").GetRawText());
        if (classic == 0 || !Version.TryParse(product, out var version) || version.Build < 0 ||
            version.Revision >= 0 || product != version.ToString()) throw new CheckFailed(Invalid);
        var hashes = Field(data, "sha256");
        string[] files = ["LibManor.exe", "LibManor.dll", "LibManor.Host.exe", Config, Deps,
            "WINUI_NOTICES.txt", Extension, Unity];
        if (history) files = [.. files, "git/manifest.json"];
        if (hashes.ValueKind != JsonValueKind.Object || hashes.EnumerateObject().Count() != files.Length)
            throw new CheckFailed(Invalid);
        foreach (var name in files)
        {
            bool parse = name is Config or Deps or Extension or Unity;
            using var file = Open(name, parse ? 4 << 20 : 128 << 20);
            var actual = Convert.ToHexStringLower(SHA256.HashData(file));
            if (!Field(hashes, name).ValueEquals(actual))
                throw new CheckFailed("主要ファイルが作成時の記録と一致しません。試用版を別の空のフォルダーに用意し直してください。");
            if (!parse) continue;
            file.Position = 0;
            using var doc = JsonDocument.Parse(file, json);
            var root = doc.RootElement;
            if (name == Config)
            {
                var props = Field(Field(root, "runtimeOptions"), "configProperties");
                var build = Field(props, "LibManor.TrialClassic");
                if (Field(props, "LibManor.Trial").ValueKind != JsonValueKind.True ||
                    Number(build.ValueKind == JsonValueKind.String ? build.GetString() : build.GetRawText()) != classic)
                    throw new CheckFailed(Invalid);
            }
            else if (name == Deps)
            {
                string? target = Field(Field(root, "runtimeTarget"), "name").GetString();
                if (target == null || !target.EndsWith("/win-x64", StringComparison.Ordinal) ||
                    Field(Field(Field(root, "targets"), target), "LibManor/" + product).ValueKind != JsonValueKind.Object)
                    throw new CheckFailed(Invalid);
            }
            else if (!Field(root, "version").ValueEquals(product) ||
                !Field(root, "name").ValueEquals(name == Unity ? "app.vrclibman.unity" : "LibManor"))
                throw new CheckFailed(Invalid);
        }
        return new(folder, version, classic, history) { Notes = ReadNotes(data) };
    }

    // Older trials have no notes. Never render rich text or control characters
    // from an unsigned local build, even if its file hashes match.
    private static string[] ReadNotes(JsonElement data)
    {
        if (!data.TryGetProperty("notes", out _)) return [];
        var notes = Field(data, "notes");
        if (notes.ValueKind != JsonValueKind.Array || notes.GetArrayLength() is < 1 or > 6) throw new CheckFailed(Invalid);
        return notes.EnumerateArray().Select(note =>
        {
            if (note.ValueKind != JsonValueKind.String || note.GetString() is not { Length: > 0 and <= 180 } text ||
                text != text.Trim() || text.Any(c => char.IsControl(c) ||
                    char.GetUnicodeCategory(c) is UnicodeCategory.Format or UnicodeCategory.LineSeparator or UnicodeCategory.ParagraphSeparator))
                throw new CheckFailed(Invalid);
            return text;
        }).ToArray();
    }
}
