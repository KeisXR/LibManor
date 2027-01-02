using System;
using LibManor;

internal static class ExplorerAnchorTests
{
    internal static void Run()
    {
        static void Check(bool ok, string reason)
        {
            if (!ok) throw new InvalidOperationException(reason);
        }

        var row = new ExplorerAnchor("dress", 2, 60, 60, 300);
        var clipped = row with { Top = -12.75 };
        var last = row with { Top = 290.25 };
        Check(clipped.TargetTop(60, 300) == -12.75 && last.TargetTop(60, 300) == 290.25,
            "同じ寸法では上下に見切れた位置と小数部分を保持する");
        Check(row.TargetTop(100, 500) == 100 && row.TargetTop(20, 300) == 70,
            "行の高さを除いた空間の 4 分の 1 に復帰する");
        Check(clipped.TargetTop(20, 500) == 0 && last.TargetTop(20, 500) == 480,
            "寸法が変われば見切れた行を近い側の端に揃える");
        var card = row with { Top = -150, Height = 600 };
        Check(card.TargetTop(600, 300) == -150 && card.TargetTop(700, 200) == -250 &&
            card.TargetTop(100, 300) == 100 && row.TargetTop(500, 300) == -50,
            "表示領域より大きいカードと一覧の切り替えでカード内の位置を保つ");
        Check(row.TargetTop(200, 200) == 0 && (row with { Top = 0, Height = 300 }).TargetTop(80, 400) == 0,
            "表示領域と行の高さが一致しても 0 で割らない");
        foreach (double size in new[] { 0d, -1, double.NaN, double.NegativeInfinity, double.PositiveInfinity })
        {
            Check(row.TargetTop(size, 400) == 0 && row.TargetTop(40, size) == 0 &&
                (row with { Height = size }).TargetTop(40, 400) == 0 &&
                (row with { Viewport = size }).TargetTop(40, 400) == 0, "未計測の寸法から不正なスクロール量を作らない");
        }
        Check((row with { Top = double.NaN }).TargetTop(60, 300) == 0 &&
            (row with { Top = double.PositiveInfinity }).TargetTop(40, 400) == 0, "不明な表示位置を渡さない");

        string[] ids = ["dress", "hair", "dress", "bag"];
        int reads = 0;
        Check(row.Resolve(ids.Length, i => { reads++; return ids[i]; }) == 2 && reads == 1,
            "元の行に同じ商品があれば先頭から探し直さない");
        ids[2] = "Dress";
        Check(row.Resolve(ids.Length, i => ids[i]) == 0, "並べ替え後は正確な商品 ID を探す");
        ids[0] = "coat";
        Check(row.Resolve(ids.Length, i => ids[i]) == 2 && row.Resolve(2, i => ids[i]) == 1 &&
            (row with { Index = -4 }).Resolve(ids.Length, i => ids[i]) == 0,
            "商品が消えた場合は元の位置を一覧の範囲内に収める");
        Check((row with { Id = "hair", Index = 12 }).Resolve(ids.Length, i => ids[i]) == 1 &&
            row.Resolve(0, _ => throw new InvalidOperationException()) == -1, "空の一覧や古い行番号で範囲外を参照しない");
        Console.WriteLine("Explorer anchor OK");
    }
}
