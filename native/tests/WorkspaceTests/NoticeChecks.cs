using System;
using LibManor;

internal static class NoticeChecks
{
    internal static void Run()
    {
        static void Check(bool value, string operation)
        {
            if (!value) throw new InvalidOperationException(operation);
        }
        var clock = new NoticeClock(100, NoticeClock.Normal, NoticeHold.None);
        Check(clock.Remaining(1100) == 2000 && clock.Remaining(3100) == 0, "通常は 3 秒");
        clock = new NoticeClock(100, NoticeClock.Normal, NoticeHold.None);
        clock.Update(2900, NoticeHold.Hover);
        clock.Update(3200, NoticeHold.Hover | NoticeHold.Focus);
        clock.Update(3500, NoticeHold.Focus | NoticeHold.Inactive);
        clock.Update(3600, NoticeHold.Inactive);
        Check(!clock.Pinned && clock.Remaining(9000) == 200, "重なった保留をすべて解除するまで残る");
        clock.Update(9000, NoticeHold.None);
        Check(clock.Remaining(10499) == 1 && clock.Remaining(10500) == 0, "再開後 1.5 秒は表示する");
        clock = new NoticeClock(0, NoticeClock.WithAction, NoticeHold.Inactive);
        clock.Update(8000, NoticeHold.None);
        Check(clock.Remaining(8000) == 7000, "非表示の間は消えない");
        clock.Update(8500, NoticeHold.Hover);
        clock.Update(9499, NoticeHold.Hover);
        Check(!clock.Pinned, "1 秒未満では固定しない");
        clock.Update(9500, NoticeHold.None);
        Check(clock.Pinned && clock.Remaining(50000) == 6500, "1 秒で固定する");

        var queue = new NoticeQueue<int>(10);
        for (int i = 0; i < 13; ++i) queue.Save(new("変更" + i, i, 7000), null, 100);
        Check(queue.Count(200) == 10 && queue.Take(200)?.Value == 12, "新しい順に 10 件");
        queue.Save(new("変更10", 14, 7100), "変更11", 200);
        Check(queue.Count(200) == 8 && queue.Take(5600)?.Value == 14 && queue.Take(5600) == null,
            "文言の重複をなくし、残り 1.5 秒未満は復帰しない");
        queue.Save(new("A", 1), "A", 0);
        Check(queue.Count(0) == 0, "同じ通知は退避しない");
        queue.Save(new("常駐", 1), null, 0);
        Check(!queue.HasExpiringItems, "常駐通知だけならタイマー不要");
        queue.Save(new("保存", 2, 7000), null, 0);
        Check(queue.HasExpiringItems && queue.Take(5500)?.Value == 2 && queue.Take(8000)?.Value == 1,
            "残り 1.5 秒の操作と常駐通知を順に戻す");
        var errors = new NoticeQueue<int>(5);
        for (int i = 0; i < 7; ++i) errors.Save(new("失敗" + i, i), null, 0);
        errors.Remove("失敗6");
        Check(errors.Count(1000000) == 4 && errors.Take(1000000)?.Value == 5, "解決済みの失敗を捨て未読は残す");
        errors.Clear();
        Check(errors.Take(1000000) == null, "ライブラリをまたがない");
        Console.WriteLine("Notice timing, holds and queue expiry OK");
    }
}
