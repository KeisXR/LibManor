using System;
using System.Text.Json;
using System.Threading.Tasks;

namespace LibManor;

// Runs on the UI thread. A real connection change supersedes a read already
// in flight. Timer ticks can be skipped, even when a slow read takes >3 s.
internal sealed class SetupConnectionWatch(Func<bool> current, Func<Task<JsonElement>> read,
    Action<JsonElement?> display)
{
    private bool reading, changed;

    internal async Task Refresh(bool tick = false)
    {
        if (!current()) return;
        if (reading)
        {
            if (!tick) changed = true;
            return;
        }
        reading = true;
        try
        {
            do
            {
                changed = false;
                JsonElement? status;
                try { status = await read(); }
                catch (Exception) { status = null; }
                if (!current()) return;
                if (!changed) display(status);
            } while (changed && current());
        }
        finally { reading = false; }
    }
}
