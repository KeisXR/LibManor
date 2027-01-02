using System;
using System.IO;

namespace LibManor;

// A settings refresh can replace the controls while the other path is
// being edited. Keep only unsaved text based on the same host value.
internal sealed class FolderDraft(bool remote)
{
    internal string Saved { get; private set; } = "";
    internal string Text { get; set; } = "";
    internal bool Changed => Text != Saved;
    internal bool CanApply => Changed && (remote || Text.Trim().Length > 0);

    internal void Read(string value)
    {
        if (Saved != value || !Changed) Reset(value);
    }

    internal void Reset(string value) => Text = Saved = value;

    internal string Target()
    {
        var value = Text.Trim();
        if (remote && value.Length == 0) return "";
        if (value.Length >= 2 && value[0] == '"' && value[^1] == '"') value = value[1..^1];
        if (!Path.IsPathFullyQualified(value) || value.IndexOfAny(['"', '\r', '\n', '\0']) >= 0)
            throw new InvalidOperationException("フォルダの絶対パスを入力してください。");
        if (!remote && (value.StartsWith(@"\\") || value.StartsWith("//")))
            throw new InvalidOperationException("手元のライブラリにはローカルのフォルダを指定してください。");
        return value;
    }
}
