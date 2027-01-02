using System;
using System.Threading.Tasks;
using LibManor;

internal static class UnityPreparationTests
{
    internal static async Task Run()
    {
        static void Check(bool value, string reason)
        {
            if (!value) throw new InvalidOperationException(reason);
        }

        int signals = 0, revoked = 0;
        var reply = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        var cleanup = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var preparation = new UnityPreparation(true, () => ++signals, () => { ++revoked; return cleanup.Task; });
        preparation.Stop(true);
        preparation.Stop(false);
        Check(signals == 1 && preparation.Back, "連打で取り消しの要求や戻り先を変更しない");
        reply.SetResult("directHandoff");
        var finishing = preparation.Finish(reply.Task);
        Check(!finishing.IsCompleted && revoked == 1, "成功した検査を破棄する前に選択画面に戻らない");
        cleanup.SetResult();
        var late = await finishing;
        Check(late is { Stopped: true, Back: true, Value: null }, "遅れて届いた検査結果は送信に使えない");

        var failed = Task.FromException<int>(new InvalidOperationException("中止"));
        var cancelled = new UnityPreparation(true, discard: () => throw new Exception("検査結果は作られていない"));
        cancelled.Stop(false);
        Check(await cancelled.Finish(failed) is { Stopped: true, Back: false }, "中止では選択画面に戻らない");
        var single = new UnityPreparation(false);
        single.Stop(true);
        Check(await single.Finish(Task.FromResult(true)) is { Stopped: true, Back: false, Value: false },
            "選び直す候補がなければ終了");

        var normal = new UnityPreparation(true, () => ++signals, () => { ++revoked; return Task.CompletedTask; });
        Check(await normal.Finish(Task.FromResult(5)) is { Stopped: false, Value: 5 } && signals == 1 && revoked == 1,
            "通常の完了では取り消しを通知しない");
        try { await new UnityPreparation(true).Finish(failed); throw new Exception("検査エラーが失われた"); }
        catch (InvalidOperationException e) when (e.Message == "中止") { }
        var disconnected = new UnityPreparation(true, discard: () => Task.FromException(new InvalidOperationException("通信切断")));
        disconnected.Stop(true);
        try { await disconnected.Finish(Task.FromResult(1)); throw new Exception("結果の破棄を確認できていない"); }
        catch (InvalidOperationException e) when (e.Message == "通信切断") { }
        Console.WriteLine("Unity preparation return, cancellation and late review disposal OK");
    }
}
