using System;
using System.Threading;
using System.Threading.Tasks;

namespace LibManor;

// One per visible consumer, on the UI thread. A single scan can invalidate
// the index twice. Merge those signals without losing a change during a read.
internal sealed class UnityIndexRefresh(Func<bool> blocked, Func<Func<bool>, Task> read,
    Func<Task>? settle = null)
{
    private bool pending, running, stopped;

    internal void Stop() => stopped = true;

    internal Task Changed()
    {
        if (!stopped) pending = true;
        return Resume();
    }

    internal async Task Resume()
    {
        if (running || stopped || !pending || blocked()) return;
        running = true;
        try
        {
            while (!stopped && pending)
            {
                await (settle?.Invoke() ?? Task.Delay(200));
                if (stopped || blocked()) return;
                pending = false;
                await read(() => !stopped && !pending);
            }
        }
        finally { running = false; }
    }
}

// Inspection notifications can arrive once per archive. Wait for the last
// notification, independently of the project/installation refresh above.
internal sealed class InspectionIndexRefresh(Func<TimeSpan, CancellationToken, Task>? delay = null)
{
    private CancellationTokenSource? pending;
    private bool stopped;

    internal void Stop()
    {
        stopped = true;
        pending?.Cancel();
    }

    internal async Task Changed(Action refresh)
    {
        if (stopped) return;
        pending?.Cancel();
        using var current = new CancellationTokenSource();
        pending = current;
        try
        {
            var interval = TimeSpan.FromMilliseconds(500);
            await (delay?.Invoke(interval, current.Token) ?? Task.Delay(interval, current.Token));
            if (!current.IsCancellationRequested) refresh();
        }
        catch (OperationCanceledException) when (current.IsCancellationRequested) { }
        finally { if (pending == current) pending = null; }
    }
}
