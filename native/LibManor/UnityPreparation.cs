using System;
using System.Threading.Tasks;

namespace LibManor;

// One operation on the UI thread. Stop is latched before signalling the host.
// A completed reply can still be pending on the dispatcher when the user goes back.
internal sealed class UnityPreparation(bool canBack, Action? cancel = null, Func<Task>? discard = null)
{
    internal bool CanBack => canBack;
    internal bool Stopped { get; private set; }
    internal bool Back { get; private set; }

    internal void Stop(bool back)
    {
        if (Stopped) return;
        Stopped = true;
        Back = back && canBack;
        cancel?.Invoke();
    }

    internal async Task<(bool Stopped, bool Back, T Value)> Finish<T>(Task<T> request)
    {
        T value;
        try { value = await request; }
        catch (InvalidOperationException) when (Stopped) { return (true, Back, default!); }
        if (!Stopped) return (false, false, value);
        // A successful inspection races with cancellation. Revoke its review
        // before re-opening a picker, including when direct handoff was offered.
        if (discard != null) await discard();
        return (true, Back, default!);
    }
}
