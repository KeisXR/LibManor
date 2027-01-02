using System;
using System.Linq;
using LibManor;

internal static class KnowledgeAliasesTests
{
    public static void Run()
    {
        string[] existing = ["Lime", "lime", "らいむ", "らいむ", " 旧名 "];
        var aliases = KnowledgeAliases.Append(existing, " らいむ ",
            " LIME, らいむ、　ライム ，Mint\r\n MINT\n 青 緑 , ,、，");
        if (!aliases.SequenceEqual(["Lime", "lime", "らいむ", "らいむ", " 旧名 ", "ライム", "Mint", "青 緑"]))
            throw new InvalidOperationException("既存の別名はそのまま残し、追加分だけを入力順に整理する");

        var added = KnowledgeAliases.Append([], "  Lime　", " lime、LIME，りめ\r白,Ｒｉｍｅ,Rime,rime");
        if (!added.SequenceEqual(["りめ", "白", "Ｒｉｍｅ", "Rime"]))
            throw new InvalidOperationException("表示名と重複する別名を省き、幅の異なる表記は残す");

        var unchanged = KnowledgeAliases.Append(existing, "Lime", "　, 、，\r\n ");
        if (!unchanged.SequenceEqual(existing) || ReferenceEquals(unchanged, existing))
            throw new InvalidOperationException("空の入力でも編集元から独立した別名一覧を返す");

        var overLimit = KnowledgeAliases.Append(Enumerable.Range(1, 32).Select(i => i.ToString()), "", new string('あ', 81));
        if (overLimit.Length != 33 || overLimit[^1].Length != 81)
            throw new InvalidOperationException("件数と文字数の超過は切り捨てず、編集画面で案内できるようにする");
    }
}
