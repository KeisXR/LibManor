using LibManor;
using System;
using System.Text.Json;
using System.Threading.Tasks;

internal static class SetupFlowTests
{
    public static async Task CheckConnection()
    {
        bool active = true;
        int reads = 0, displays = 0;
        JsonElement? latest = null;
        var response = new TaskCompletionSource<JsonElement>();
        var watch = new SetupConnectionWatch(() => active, () => { ++reads; return response.Task; },
            status => { ++displays; latest = status; });
        static void Check(bool ok)
        {
            if (!ok) throw new InvalidOperationException("セットアップ接続表示の更新が不正です。");
        }
        var pending = watch.Refresh();
        await watch.Refresh(tick: true);
        await watch.Refresh();
        await watch.Refresh();
        Check(reads == 1 && displays == 0);
        var stale = response;
        response = new();
        response.SetResult(JsonDocument.Parse("""{"listening":true}""").RootElement.Clone());
        stale.SetResult(default);
        await pending;
        Check(reads == 2 && displays == 1 && latest!.Value.GetProperty("listening").GetBoolean());

        // A tick during a long read must not continually invalidate the only response.
        response = new();
        pending = watch.Refresh();
        await watch.Refresh(tick: true);
        response.SetException(new InvalidOperationException());
        await pending;
        Check(reads == 3 && displays == 2 && latest == null);
        response = new();
        pending = watch.Refresh();
        active = false;
        response.SetResult(default);
        await pending;
        await watch.Refresh();
        Check(reads == 4 && displays == 2);
        Console.WriteLine("Setup connection refresh OK");
    }

    public static void Run()
    {
        static void Check(bool ok)
        {
            if (!ok) throw new System.InvalidOperationException("セットアップの遷移が不正です。");
        }
        Check(SetupFlow.OnLoad(false, null) == null);
        Check(SetupFlow.OnLoad(false, new((SetupStep)99)) == null);
        var intro = SetupFlow.OnLoad(true, null)!;
        Check(intro.Step == SetupStep.Intro && intro.Back() == intro);
        var purchase = intro.Next()! with { Json = true };
        var storage = purchase.Next()!;
        var security = storage.Next()!;
        var background = security.Next()!;
        Check(purchase.Step == SetupStep.Purchase && !purchase.CanSkip && storage.CanSkip);
        Check(storage.Back() == purchase && security.Back() == storage && background.Back() == security);
        Check(!security.CanSkip && background.CanSkip && background.Next() == null);
        Check(SetupFlow.OnLoad(false, storage) == storage && SetupFlow.OnLoad(true, storage) == intro);
        Check(background.Landing(0, 0, false) == SetupLanding.Json);
        Check(new SetupFlow().Landing(0, 0, false) == SetupLanding.Booth);
        Check(background.Landing(9, 1, true) == SetupLanding.Classification);
        Check(background.Landing(9, 0, true) == SetupLanding.Avatars);
        Check(background.Landing(9, 0, false) == SetupLanding.Assets);
        System.Console.WriteLine("Trial setup navigation OK");
    }
}
