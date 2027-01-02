using System;
using System.IO;
using LibManor;

internal static class FolderDraftTests
{
    internal static void Run()
    {
        static void Reject(FolderDraft draft, string input)
        {
            draft.Text = input;
            try { draft.Target(); }
            catch (InvalidOperationException) { return; }
            throw new InvalidOperationException("保存先として使えない入力を受理しました。");
        }
        var local = new FolderDraft(false);
        var share = new FolderDraft(true);
        string previous = Path.GetFullPath("以前の保存先");
        string next = Path.GetFullPath("衣装 ライブラリ");
        local.Read(previous);
        local.Text = $"  \"{next}\" ";
        local.Read(previous);
        if (!local.CanApply || local.Target() != next || local.Saved != previous)
            throw new InvalidOperationException("同じ保存先の読み直しで編集中の入力が消えました。");
        local.Read(next);
        if (local.Changed || local.Text != next) throw new InvalidOperationException("古い保存先の入力が残っています。");
        Reject(local, "relative");
        Reject(local, next + "\n別の行");
        Reject(local, "//server/share/folder");
        Reject(local, "   ");
        if (local.CanApply) throw new InvalidOperationException("空の保存先です。");
        share.Read(next);
        Reject(share, "\"\"");
        share.Text = "";
        if (!share.CanApply || share.Target() != "") throw new InvalidOperationException("明示的に解除できません。");
        share.Reset(share.Saved);
        if (share.Changed || share.Target() != next) throw new InvalidOperationException("キャンセルで以前の設定に戻れません。");
        if (OperatingSystem.IsWindows())
        {
            share.Text = @"\\server\share\folder";
            if (share.Target() != share.Text) throw new InvalidOperationException("共有パスが変わりました。");
            Reject(local, share.Text);
        }
        Console.WriteLine("Library and remote path drafts OK");
    }
}
